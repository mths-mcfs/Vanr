import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AiRoute } from "@vanr/contract";
import { ACP_HARNESS_FEATURE } from "@vanr/core/runner-protocol";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { PRICES } from "@vanr/engine/models/prices";
import type { ModelProvider } from "@vanr/engine/models/types";
import { asc, eq } from "drizzle-orm";
import type { AgentRow } from "../agents";
import { openDm } from "../channels";
import type { AppDeps } from "../context";
import { createWorkspace, joinWorkspace } from "../members";
import {
  createAiExecutionAccount,
  grantAiExecutionAccount,
  revokeAiExecutionGrant,
  revokeOwnerConsent,
  setOwnerWorkspaceConsent,
} from "../runners/ai-accounts";
import { RunnerHub, type RunnerSocket, type RunnerSocketData } from "../runners/hub";
import { isPrivateOwnerDm, runHarnessFor } from "../runners/plans";
import { postgresLedger } from "../usage-ledger";
import { checkSectorPlanBudget, recordPlanCall, reserveCall } from "./budget";
import { complete, completeForSector } from "./complete";
import { createInferenceService } from "./inference-service";
import { HarnessError, remoteProvider } from "./remote-harness";
import type { RuntimeHost } from "./state";

interface SentRequest {
  type: string;
  id: string;
  op: string;
  args: Record<string, unknown>;
}

const fullAccess: (typeof schema.runners.$inferInsert)["access"] = {
  folders: [],
  tools: {
    commands: true,
    claude: true,
    codex: true,
    antigravity: true,
    acp: true,
    opencode: true,
    cursor: true,
    cline: true,
    copilot: true,
    hermes: true,
    browser: true,
  },
};

const ana = { id: "u_ana_inf", name: "Ana", email: "ana-inf@example.com" };
const bob = { id: "u_bob_inf", name: "Bob", email: "bob-inf@example.com" };

let opened: OpenDb;
let wsId = "";
let principal!: AgentRow;
let groupChannelId = "";
let anaDmId = "";
let bobDmId = "";
let hub: RunnerHub;
let seq = 0;

function makeSocket(
  runnerId: string,
  handler: (frame: SentRequest, socket: RunnerSocket) => void,
): { socket: RunnerSocket; sent: SentRequest[] } {
  const sent: SentRequest[] = [];
  const data: RunnerSocketData = {
    kind: "runner",
    runnerId,
    workspaceId: wsId,
    lastFrameAt: Date.now(),
    helloTimer: null,
    pingTimer: null,
    closed: false,
  };
  const socket = {
    data,
    send(raw: string) {
      const parsed = JSON.parse(raw) as SentRequest;
      sent.push(parsed);
      if (parsed.type === "request") {
        queueMicrotask(() => handler(parsed, socket));
      }
      return raw.length;
    },
    close() {
      data.closed = true;
      hub.unregister(socket);
    },
  } as unknown as RunnerSocket;
  return { socket, sent };
}

async function seedRunner(
  pairedByUserId: string,
  handler: (frame: SentRequest, socket: RunnerSocket) => void,
  opts: {
    scope?: "personal" | "workspace";
    online?: boolean;
    paused?: boolean;
    features?: string[];
  } = {},
) {
  const id = `rnr_inf_${++seq}`;
  await opened.db.insert(schema.runners).values({
    id,
    workspaceId: wsId,
    name: `runner-${id}`,
    tokenHash: `tok-${id}`,
    storeKey: `key-${id}`,
    pairedByUserId,
    scope: opts.scope ?? "workspace",
    paused: opts.paused ?? false,
    executors: ["claude_code", "codex", "antigravity"],
    access: fullAccess,
    cli: {
      claude_code: { login: "subscription", plan: null, version: "1.0.0" },
      codex: { login: "subscription", plan: null, version: "1.0.0" },
      antigravity: { login: "subscription", plan: null, version: "1.0.0" },
    },
  });
  const sock = makeSocket(id, handler);
  if (opts.online !== false) {
    hub.register(id, sock.socket, opts.features ?? [ACP_HARNESS_FEATURE]);
  }
  return { id, ...sock };
}

async function seedSector(overrides: Partial<typeof schema.sectors.$inferInsert> = {}) {
  const id = `sec_inf_${++seq}`;
  await opened.db.insert(schema.sectors).values({
    id,
    workspaceId: wsId,
    name: `Sector ${seq}`,
    slug: `sector-${seq}`,
    ...overrides,
  });
  return id;
}

function makeHost(
  providerFor: RuntimeHost["opts"]["providerFor"] = async () => ({ error: "no_credential" }),
): RuntimeHost {
  const ledger = postgresLedger(opened.db, PRICES);
  const deps = {
    db: opened.db,
    runners: hub,
    ledger,
    now: () => new Date("2026-06-15T12:00:00.000Z"),
    hub: { toChannel() {}, toUser() {}, toWorkspace() {} },
    config: { toolSearch: "off" },
  } as unknown as AppDeps;
  const host = {
    deps,
    opts: { providerFor },
    live: new Map(),
    byKey: new Map(),
    unfailed: [],
    unresolvedFinishes: [],
    approvalWaiters: new Map(),
    approvalRevisers: new Map(),
    questionWaiters: new Map(),
    runEndListeners: [],
    fences: new Map(),
    steering: new Map(),
    stopped: false,
    track() {},
    admit: async (_k: string, fn: () => Promise<unknown>) => fn(),
    seesUsage: async () => true,
    budgetCheck: async () => "ok" as const,
    reserveCall: (req: Parameters<typeof reserveCall>[1]) => reserveCall(host, req),
  } as unknown as RuntimeHost;
  return host;
}

function okTurnHandler(text: string, model = "opus") {
  return (frame: SentRequest, socket: RunnerSocket) => {
    hub.onResult(socket, {
      id: frame.id,
      ok: true,
      data: {
        text,
        usage: { inputTokens: 20, outputTokens: 10, cachedTokens: 0 },
        model,
      },
    });
  };
}

function errorTurnHandler(code: "plan_limit" | "no_slot" | "not_logged_in" | "internal", message: string) {
  return (frame: SentRequest, socket: RunnerSocket) => {
    hub.onResult(socket, {
      id: frame.id,
      ok: false,
      error: { code, message },
    });
  };
}

async function seedWorkspaceHarnessAccount(opts: {
  runnerId: string;
  executor?: "claude_code" | "codex" | "antigravity";
  model?: string | null;
  sectorId?: string | null;
  purposes: ("principal" | "sector" | "process" | "debate" | "desk" | "utility")[];
}) {
  const account = await createAiExecutionAccount(opened.db, {
    workspaceId: wsId,
    actorUserId: ana.id,
    label: `acct-${++seq}`,
    kind: "runner_harness",
    sharing: "workspace",
    runnerId: opts.runnerId,
    executor: opts.executor ?? "claude_code",
    model: opts.model ?? null,
  });
  await setOwnerWorkspaceConsent(opened.db, {
    workspaceId: wsId,
    actorUserId: ana.id,
    accountId: account.id,
  });
  const grant = await grantAiExecutionAccount(opened.db, {
    workspaceId: wsId,
    actorUserId: ana.id,
    accountId: account.id,
    sectorId: opts.sectorId ?? null,
    purposes: opts.purposes,
  });
  return { account, grant };
}

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  hub = new RunnerHub();
  await opened.db.insert(schema.users).values([ana, bob]);
  const created = await createWorkspace(opened.db, { name: "InfWs", context: "", user: ana });
  wsId = created.workspaceId;
  await joinWorkspace(opened.db, { workspaceId: wsId, userId: bob.id, name: bob.name, role: "member" });
  const [agt] = await opened.db.select().from(schema.agents).where(eq(schema.agents.workspaceId, wsId));
  if (!agt) throw new Error("missing principal");
  principal = agt;
  groupChannelId = newId("ch");
  await opened.db.insert(schema.channels).values({
    id: groupChannelId,
    workspaceId: wsId,
    name: "team-chat",
    kind: "channel",
    visibility: "public",
    createdBy: ana.id,
  });
  anaDmId = await openDm(opened.db, {
    workspaceId: wsId,
    userId: ana.id,
    other: { type: "agent", id: principal.id },
  });
  bobDmId = await openDm(opened.db, {
    workspaceId: wsId,
    userId: bob.id,
    other: { type: "agent", id: principal.id },
  });
}, 60_000);

afterAll(async () => {
  hub.closeAll();
  await opened?.close();
});

describe("zero API key end-to-end via authorized harness accounts", () => {
  test("Principal, Process, and Debate/Sector complete with zero API key and respect SectorExecutionProfile", async () => {
    const runnerDefault = await seedRunner(ana.id, okTurnHandler("from-default"));
    const runnerPreferred = await seedRunner(ana.id, okTurnHandler("from-preferred", "gpt-5.3-codex"));
    const sectorId = await seedSector({
      executionProfile: {
        runnerId: runnerPreferred.id,
        model: "gpt-5.3-codex",
        effort: "high",
      },
    });
    const procId = newId("prc");
    const procRunId = newId("prun");
    const draftSpec = {
      version: 1,
      name: "P",
      triggers: [{ kind: "manual" }],
      entry: "s",
      steps: [],
      edges: [],
    };
    await opened.db.insert(schema.processes).values({
      id: procId,
      workspaceId: wsId,
      sectorId,
      name: "P",
      draftSpec,
    });
    await opened.db.insert(schema.processVersions).values({
      id: newId("pver"),
      workspaceId: wsId,
      processId: procId,
      n: 1,
      spec: draftSpec,
      specHash: "hash1",
      author: { type: "person", id: ana.id },
    });
    await opened.db.insert(schema.processRuns).values({
      id: procRunId,
      workspaceId: wsId,
      sectorId,
      processId: procId,
      version: 1,
      status: "running",
      trigger: "manual",
      input: {},
      startedBy: { type: "person", id: ana.id },
    });
    const acctDefault = await seedWorkspaceHarnessAccount({
      runnerId: runnerDefault.id,
      executor: "claude_code",
      purposes: ["principal", "sector", "process", "debate"],
    });
    const acctPreferred = await seedWorkspaceHarnessAccount({
      runnerId: runnerPreferred.id,
      executor: "codex",
      sectorId,
      purposes: ["sector", "process", "debate"],
    });

    const host = makeHost();

    const principalRes = await complete(host, {
      agent: principal,
      initiatedBy: bob.id,
      channelId: groupChannelId,
      system: "sys",
      prompt: "hello principal",
      what: "principal check",
      source: "chat",
    });
    expect(principalRes.ok).toBe(true);
    if (principalRes.ok) expect(principalRes.text).toBe("from-default");
    const principalFrame = runnerDefault.sent.find((f) => f.op === "harness.turn");
    expect(principalFrame?.args.network).toEqual({ mode: "off", domains: [] });
    expect(principalFrame?.args.tools).toEqual([]);

    const processRes = await completeForSector(host, {
      workspaceId: wsId,
      sectorId,
      initiatedBy: ana.id,
      processRunId: procRunId,
      system: "sys",
      prompt: "run step",
      what: "process step",
      source: "other",
    });
    expect(processRes.ok).toBe(true);
    if (processRes.ok) expect(processRes.text).toBe("from-preferred");
    const procFrame = runnerPreferred.sent.find((f) => f.op === "harness.turn");
    expect(procFrame?.args.model).toBe("gpt-5.3-codex");

    const debateRes = await completeForSector(host, {
      workspaceId: wsId,
      sectorId,
      initiatedBy: ana.id,
      system: "sys",
      prompt: "debate topic",
      what: "debate turn",
      source: "debate",
    });
    expect(debateRes.ok).toBe(true);
    if (debateRes.ok) expect(debateRes.text).toBe("from-preferred");

    const reqs = await opened.db
      .select()
      .from(schema.inferenceRequests)
      .where(eq(schema.inferenceRequests.workspaceId, wsId));
    expect(
      reqs.some(
        (r) =>
          r.purpose === "principal" &&
          r.selectedAccountId === acctDefault.account.id &&
          r.status === "completed",
      ),
    ).toBe(true);
    expect(
      reqs.some(
        (r) =>
          r.purpose === "process" &&
          r.selectedAccountId === acctPreferred.account.id &&
          r.status === "completed",
      ),
    ).toBe(true);
    expect(
      reqs.some(
        (r) =>
          r.purpose === "debate" &&
          r.selectedAccountId === acctPreferred.account.id &&
          r.status === "completed",
      ),
    ).toBe(true);

    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: acctDefault.grant.id,
    });
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: acctPreferred.grant.id,
    });
  });
});

describe("3-state failover, 3 execution modes, and paid fallback gating", () => {
  test.each([
    ["plan_limit", "refused"],
    ["no_slot", "not_started"],
    ["not_logged_in", "refused"],
  ] as const)("pre-start %s fails over to next eligible harness lane", async (code, expectedClass) => {
    const r1 = await seedRunner(ana.id, errorTurnHandler(code, `prestart ${code}`));
    const r2 = await seedRunner(ana.id, okTurnHandler(`recovered-${code}`));
    const a1 = await seedWorkspaceHarnessAccount({ runnerId: r1.id, purposes: ["utility"] });
    const a2 = await seedWorkspaceHarnessAccount({ runnerId: r2.id, purposes: ["utility"] });
    const host = makeHost();
    const svc = createInferenceService(host);
    const route: AiRoute = {
      allowPaidFallback: false,
      purpose: "utility",
      sectorId: null,
      lanes: [
        { kind: "harness", accountId: a1.account.id, runnerId: r1.id, executor: "claude_code", priority: 1 },
        { kind: "harness", accountId: a2.account.id, runnerId: r2.id, executor: "claude_code", priority: 2 },
      ],
    };
    const res = await svc.complete({
      workspaceId: wsId,
      route,
      actorUserId: ana.id,
      runLane: async (resolved) => {
        if (!resolved.remote) throw new Error("expected remote");
        const provider = remoteProvider(host.deps, {
          runId: newId("run"),
          agent: { id: principal.id, handle: principal.handle },
          sectorId: null,
          harness: resolved.remote,
          invoke: async () => ({ content: "", isError: false }),
        });
        let text = "";
        for await (const ev of provider.stream({
          model: "opus",
          system: "s",
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          tools: [],
          maxTokens: 100,
          signal: new AbortController().signal,
        })) {
          if (ev.type === "turn")
            text = ev.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
        }
        return text;
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toBe(`recovered-${code}`);
      expect(res.attemptNumber).toBe(2);
      const attempts = await opened.db
        .select()
        .from(schema.inferenceAttempts)
        .where(eq(schema.inferenceAttempts.requestId, res.requestId))
        .orderBy(asc(schema.inferenceAttempts.attemptNumber));
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toMatchObject({ attemptNumber: 1, status: "failed", failureClass: expectedClass });
      expect(attempts[1]).toMatchObject({ attemptNumber: 2, status: "completed", accountId: a2.account.id });
    }
    await revokeAiExecutionGrant(opened.db, { workspaceId: wsId, actorUserId: ana.id, grantId: a1.grant.id });
    await revokeAiExecutionGrant(opened.db, { workspaceId: wsId, actorUserId: ana.id, grantId: a2.grant.id });
  });

  test("unknown failure (mid-turn socket drop, post-event plan_limit, or reached error) always fails closed without trying lane 2", async () => {
    const rDrop = await seedRunner(ana.id, (_frame, socket) => {
      hub.unregister(socket);
    });
    const rPostEvent = await seedRunner(ana.id, (frame, socket) => {
      hub.onHarnessEvent(socket, { id: frame.id, event: { kind: "text", text: "partial" } });
      hub.onResult(socket, {
        id: frame.id,
        ok: false,
        error: { code: "plan_limit", message: "limit hit mid-turn" },
      });
    });
    const rBackup = await seedRunner(ana.id, okTurnHandler("should-never-run"));
    const aDrop = await seedWorkspaceHarnessAccount({ runnerId: rDrop.id, purposes: ["utility"] });
    const aPost = await seedWorkspaceHarnessAccount({ runnerId: rPostEvent.id, purposes: ["utility"] });
    const aBackup = await seedWorkspaceHarnessAccount({ runnerId: rBackup.id, purposes: ["utility"] });

    const host = makeHost();
    const svc = createInferenceService(host);

    for (const [firstAccount, firstRunner] of [
      [aDrop.account.id, rDrop.id],
      [aPost.account.id, rPostEvent.id],
    ] as const) {
      let lane2Calls = 0;
      const route: AiRoute = {
        allowPaidFallback: true,
        purpose: "utility",
        sectorId: null,
        lanes: [
          {
            kind: "harness",
            accountId: firstAccount,
            runnerId: firstRunner,
            executor: "claude_code",
            priority: 1,
          },
          {
            kind: "harness",
            accountId: aBackup.account.id,
            runnerId: rBackup.id,
            executor: "claude_code",
            priority: 2,
          },
          { kind: "api", priority: 3 },
        ],
      };
      const res = await svc.complete({
        workspaceId: wsId,
        route,
        actorUserId: ana.id,
        runLane: async (resolved) => {
          if (resolved.laneIndex > 0) {
            lane2Calls++;
            return "unexpected";
          }
          if (!resolved.remote) throw new Error("expected remote");
          const provider = remoteProvider(host.deps, {
            runId: newId("run"),
            agent: { id: principal.id, handle: principal.handle },
            sectorId: null,
            harness: resolved.remote,
            invoke: async () => ({ content: "", isError: false }),
          });
          for await (const _ev of provider.stream({
            model: "opus",
            system: "s",
            messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            tools: [],
            maxTokens: 100,
            signal: new AbortController().signal,
          })) {
          }
          return "ok";
        },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.failureClass).toBe("unknown");
      expect(lane2Calls).toBe(0);
      expect(rBackup.sent).toHaveLength(0);
    }

    const rEmpty = await seedRunner(ana.id, errorTurnHandler("internal", "ambiguous crash"));
    const aEmpty = await seedWorkspaceHarnessAccount({ runnerId: rEmpty.id, purposes: ["utility"] });
    let backupOnAmbiguous = 0;
    const ambiguous = await svc.complete({
      workspaceId: wsId,
      route: {
        allowPaidFallback: true,
        purpose: "utility",
        sectorId: null,
        lanes: [
          {
            kind: "harness",
            accountId: aEmpty.account.id,
            runnerId: rEmpty.id,
            executor: "claude_code",
            priority: 1,
          },
          { kind: "api", priority: 2 },
        ],
      },
      actorUserId: ana.id,
      runLane: async (resolved) => {
        if (resolved.lane.kind === "api") {
          backupOnAmbiguous++;
          return "paid";
        }
        throw new HarnessError("harness_failed", "empty output crash", "claude_code", rEmpty.id, {
          reached: true,
        });
      },
    });
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.failureClass).toBe("unknown");
    expect(backupOnAmbiguous).toBe(0);

    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: aDrop.grant.id,
    });
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: aPost.grant.id,
    });
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: aBackup.grant.id,
    });
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: aEmpty.grant.id,
    });
  });

  test("paid API fallback is blocked by default and allowed only when route.allowPaidFallback is true with explicit api lane", async () => {
    const rLimit = await seedRunner(ana.id, errorTurnHandler("plan_limit", "quota full"));
    const aLimit = await seedWorkspaceHarnessAccount({ runnerId: rLimit.id, purposes: ["utility"] });
    const host = makeHost();
    const svc = createInferenceService(host);

    const resolvedDefault = await svc.resolveRoute({
      workspaceId: wsId,
      purpose: "utility",
      sectorId: null,
      actorUserId: ana.id,
    });
    expect(resolvedDefault.allowPaidFallback).toBe(false);
    expect(resolvedDefault.lanes.every((l) => l.kind === "harness")).toBe(true);

    let apiCalls = 0;
    const blocked = await svc.complete({
      workspaceId: wsId,
      route: {
        allowPaidFallback: false,
        purpose: "utility",
        sectorId: null,
        lanes: [
          {
            kind: "harness",
            accountId: aLimit.account.id,
            runnerId: rLimit.id,
            executor: "claude_code",
            priority: 1,
          },
          { kind: "api", priority: 2 },
        ],
      },
      actorUserId: ana.id,
      runLane: async (resolved) => {
        if (resolved.lane.kind === "api") {
          apiCalls++;
          return "paid-ok";
        }
        throw new HarnessError("plan_limit", "quota", "claude_code", rLimit.id, {
          reached: false,
          failureClass: "refused",
        });
      },
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.paidFallbackBlocked).toBe(true);
    expect(apiCalls).toBe(0);

    const allowed = await svc.complete({
      workspaceId: wsId,
      route: {
        allowPaidFallback: true,
        purpose: "utility",
        sectorId: null,
        lanes: [
          {
            kind: "harness",
            accountId: aLimit.account.id,
            runnerId: rLimit.id,
            executor: "claude_code",
            priority: 1,
          },
          { kind: "api", priority: 2 },
        ],
      },
      actorUserId: ana.id,
      runLane: async (resolved) => {
        if (resolved.lane.kind === "api") {
          apiCalls++;
          return "paid-ok";
        }
        throw new HarnessError("plan_limit", "quota", "claude_code", rLimit.id, {
          reached: false,
          failureClass: "refused",
        });
      },
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.value).toBe("paid-ok");
    expect(apiCalls).toBe(1);

    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: aLimit.grant.id,
    });
  });

  test("all 3 AgentLoopPort modes persist matching mode in inference_requests", async () => {
    const host = makeHost();
    const svc = createInferenceService(host);
    const route: AiRoute = {
      allowPaidFallback: true,
      purpose: "utility",
      sectorId: null,
      lanes: [{ kind: "api", priority: 1 }],
    };
    const r1 = await svc.complete({
      workspaceId: wsId,
      route,
      actorUserId: ana.id,
      runLane: async () => "c",
    });
    const r2 = await svc.runServerManagedLoop({
      workspaceId: wsId,
      route,
      actorUserId: ana.id,
      runLane: async () => "s",
    });
    const r3 = await svc.runHarnessManagedLoop({
      workspaceId: wsId,
      route,
      actorUserId: ana.id,
      runLane: async () => "h",
    });
    expect([r1.ok, r2.ok, r3.ok]).toEqual([true, true, true]);
    if (r1.ok && r2.ok && r3.ok) {
      const modes = await Promise.all(
        [r1.requestId, r2.requestId, r3.requestId].map(async (id) => {
          const [row] = await opened.db
            .select({ mode: schema.inferenceRequests.mode, status: schema.inferenceRequests.status })
            .from(schema.inferenceRequests)
            .where(eq(schema.inferenceRequests.id, id));
          return row;
        }),
      );
      expect(modes).toEqual([
        { mode: "completion", status: "completed" },
        { mode: "server_managed_loop", status: "completed" },
        { mode: "harness_managed_loop", status: "completed" },
      ]);
    }
  });
});

describe("continuous two-key revalidation and Principal isolation", () => {
  test("revoking Key 1 (owner consent) or Key 2 (admin grant) before execute refuses dispatch", async () => {
    const r = await seedRunner(ana.id, okTurnHandler("never"));
    const host = makeHost();
    const svc = createInferenceService(host);

    const k1 = await seedWorkspaceHarnessAccount({ runnerId: r.id, purposes: ["utility"] });
    const route1 = await svc.resolveRoute({
      workspaceId: wsId,
      purpose: "utility",
      sectorId: null,
      actorUserId: ana.id,
    });
    await revokeOwnerConsent(opened.db, { workspaceId: wsId, actorUserId: ana.id, accountId: k1.account.id });
    let dispatched1 = 0;
    const res1 = await svc.complete({
      workspaceId: wsId,
      route: route1,
      actorUserId: ana.id,
      runLane: async () => {
        dispatched1++;
        return "bad";
      },
    });
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.errorCode).toBe("owner_consent_revoked");
    expect(dispatched1).toBe(0);
    await revokeAiExecutionGrant(opened.db, { workspaceId: wsId, actorUserId: ana.id, grantId: k1.grant.id });

    const k2 = await seedWorkspaceHarnessAccount({ runnerId: r.id, purposes: ["utility"] });
    const route2 = await svc.resolveRoute({
      workspaceId: wsId,
      purpose: "utility",
      sectorId: null,
      actorUserId: ana.id,
    });
    await revokeAiExecutionGrant(opened.db, { workspaceId: wsId, actorUserId: ana.id, grantId: k2.grant.id });
    let dispatched2 = 0;
    const res2 = await svc.complete({
      workspaceId: wsId,
      route: route2,
      actorUserId: ana.id,
      runLane: async () => {
        dispatched2++;
        return "bad";
      },
    });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.errorCode).toBe("no_active_grant");
    expect(dispatched2).toBe(0);
  });

  test("personal account is strictly isolated to Principal in owner's private DM and strips runner tools", async () => {
    const personalRunner = await seedRunner(ana.id, okTurnHandler("private-ok"), { scope: "personal" });
    const personalAcct = await createAiExecutionAccount(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      label: "ana-personal",
      kind: "runner_harness",
      sharing: "personal",
      runnerId: personalRunner.id,
      executor: "claude_code",
    });
    const host = makeHost();
    const svc = createInferenceService(host);

    const [groupCh] = await opened.db
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.id, groupChannelId));
    const [anaDm] = await opened.db.select().from(schema.channels).where(eq(schema.channels.id, anaDmId));
    const [bobDm] = await opened.db.select().from(schema.channels).where(eq(schema.channels.id, bobDmId));
    if (!groupCh || !anaDm || !bobDm) throw new Error("missing channels");

    expect(isPrivateOwnerDm(anaDm, principal.id, ana.id)).toBe(true);
    expect(isPrivateOwnerDm(groupCh, principal.id, ana.id)).toBe(false);
    expect(isPrivateOwnerDm(bobDm, principal.id, ana.id)).toBe(false);
    expect(isPrivateOwnerDm(anaDm, principal.id, bob.id)).toBe(false);

    const dmRes = await complete(host, {
      agent: principal,
      initiatedBy: ana.id,
      channelId: anaDmId,
      system: "sys",
      prompt: "dm",
      what: "dm check",
      source: "chat",
    });
    expect(dmRes.ok).toBe(true);
    if (dmRes.ok) expect(dmRes.text).toBe("private-ok");

    const groupRoute = await svc.resolveRoute({
      workspaceId: wsId,
      purpose: "principal",
      sectorId: null,
      actorUserId: ana.id,
      isPrivateDm: false,
      hasApiCandidate: false,
    });
    expect(groupRoute.lanes).toHaveLength(0);

    const directGroup = await svc.complete({
      workspaceId: wsId,
      route: {
        allowPaidFallback: false,
        purpose: "principal",
        sectorId: null,
        lanes: [
          {
            kind: "harness",
            accountId: personalAcct.id,
            runnerId: personalRunner.id,
            executor: "claude_code",
            priority: 1,
          },
        ],
      },
      actorUserId: ana.id,
      isPrivateDm: false,
      runLane: async () => "leak",
    });
    expect(directGroup.ok).toBe(false);
    if (!directGroup.ok) expect(directGroup.errorCode).toBe("personal_purpose_forbidden");

    const directBob = await svc.complete({
      workspaceId: wsId,
      route: {
        allowPaidFallback: false,
        purpose: "principal",
        sectorId: null,
        lanes: [
          {
            kind: "harness",
            accountId: personalAcct.id,
            runnerId: personalRunner.id,
            executor: "claude_code",
            priority: 1,
          },
        ],
      },
      actorUserId: bob.id,
      isPrivateDm: true,
      runLane: async () => "leak",
    });
    expect(directBob.ok).toBe(false);
    if (!directBob.ok) expect(directBob.errorCode).toBe("personal_owner_mismatch");

    const sectorId = await seedSector();
    const directSector = await svc.complete({
      workspaceId: wsId,
      route: {
        allowPaidFallback: false,
        purpose: "sector",
        sectorId,
        lanes: [
          {
            kind: "harness",
            accountId: personalAcct.id,
            runnerId: personalRunner.id,
            executor: "claude_code",
            priority: 1,
          },
        ],
      },
      actorUserId: ana.id,
      isPrivateDm: true,
      runLane: async () => "leak",
    });
    expect(directSector.ok).toBe(false);
    if (!directSector.ok) expect(directSector.errorCode).toBe("personal_sector_forbidden");

    const primaryWithEnv: AgentRow = {
      ...principal,
      harnessKind: "claude_code",
      environmentId: personalRunner.id,
    };
    expect(await runHarnessFor(host.deps, primaryWithEnv, ana.id, { isPrivateDm: false })).toMatchObject({
      kind: "unavailable",
      code: "personal_plan",
    });
    expect(await runHarnessFor(host.deps, primaryWithEnv, ana.id, { isPrivateDm: true })).toMatchObject({
      kind: "remote",
      executor: "claude_code",
    });

    const toolProbeRunner = await seedRunner(ana.id, (frame, socket) => {
      hub.onHarnessTool(socket, { id: frame.id, callId: "c1", name: "execute_code", input: {} });
      hub.onHarnessTool(socket, { id: frame.id, callId: "c2", name: "read_file", input: {} });
      hub.onHarnessTool(socket, { id: frame.id, callId: "c3", name: "browser_open", input: {} });
      hub.onResult(socket, {
        id: frame.id,
        ok: true,
        data: { text: "safe", usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 }, model: "opus" },
      });
    });
    const [runnerRow] = await opened.db
      .select()
      .from(schema.runners)
      .where(eq(schema.runners.id, toolProbeRunner.id));
    if (!runnerRow) throw new Error("missing runner");
    const invoked: string[] = [];
    const provider = remoteProvider(host.deps, {
      runId: newId("run"),
      agent: { id: principal.id, handle: principal.handle },
      sectorId: null,
      harness: { kind: "remote", executor: "claude_code", runner: runnerRow, model: null },
      inferenceOnly: true,
      invoke: async (name) => {
        invoked.push(name);
        return { content: "ok", isError: false };
      },
    });
    for await (const _ev of provider.stream({
      model: "opus",
      system: "s",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [
        { name: "search_wiki", description: "ok", inputSchema: {} },
        { name: "execute_code", description: "blocked", inputSchema: {} },
        { name: "read_file", description: "blocked", inputSchema: {} },
        { name: "browser_open", description: "blocked", inputSchema: {} },
      ],
      maxTokens: 100,
      signal: new AbortController().signal,
    })) {
    }
    const turnFrame = toolProbeRunner.sent.find((f) => f.op === "harness.turn");
    expect(((turnFrame?.args.tools ?? []) as { name: string }[]).map((t) => t.name)).toEqual(["search_wiki"]);
    expect(turnFrame?.args.network).toEqual({ mode: "off", domains: [] });
    expect(invoked).toEqual([]);

    await opened.db
      .update(schema.aiExecutionAccounts)
      .set({ status: "revoked" })
      .where(eq(schema.aiExecutionAccounts.id, personalAcct.id));
  });
});

describe("sector budget enforcement in budget.ts", () => {
  test("paused and cap-exhausted sectors block plan/harness execution and recordPlanCall attributes sectorId", async () => {
    const r = await seedRunner(ana.id, okTurnHandler("sector-ok"));
    const pausedSector = await seedSector({ status: "paused", budgetPerMonthUsd: 50 });
    const cappedSector = await seedSector({ status: "active", budgetPerMonthUsd: 5 });
    const activeSector = await seedSector({ status: "active", budgetPerMonthUsd: 20 });
    const gPaused = await seedWorkspaceHarnessAccount({
      runnerId: r.id,
      sectorId: pausedSector,
      purposes: ["sector"],
    });
    const gCapped = await seedWorkspaceHarnessAccount({
      runnerId: r.id,
      sectorId: cappedSector,
      purposes: ["sector"],
    });
    const gActive = await seedWorkspaceHarnessAccount({
      runnerId: r.id,
      sectorId: activeSector,
      purposes: ["sector"],
    });

    const host = makeHost();

    expect(await checkSectorPlanBudget(host, { workspaceId: wsId, sectorId: pausedSector })).toMatchObject({
      ok: false,
      scope: { kind: "sector", id: pausedSector },
    });
    const pausedRes = await completeForSector(host, {
      workspaceId: wsId,
      sectorId: pausedSector,
      initiatedBy: ana.id,
      system: "sys",
      prompt: "hi",
      what: "paused",
      source: "other",
    });
    expect(pausedRes.ok).toBe(false);
    if (!pausedRes.ok) expect(pausedRes.code).toBe("budget");
    expect(r.sent).toHaveLength(0);

    await host.deps.ledger.record(
      {
        workspaceId: wsId,
        agentId: null,
        userId: ana.id,
        runId: null,
        channelId: null,
        assignmentId: null,
        sectorId: cappedSector,
        source: "other",
        model: "claude-sonnet-4-5",
        usage: { inputTokens: 2_000_000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
        keySource: "workspace",
        at: host.deps.now(),
      },
      [{ kind: "sector", id: cappedSector, limitUsd: 5, period: "month" }],
    );

    expect(await checkSectorPlanBudget(host, { workspaceId: wsId, sectorId: cappedSector })).toMatchObject({
      ok: false,
      scope: { kind: "sector", id: cappedSector },
    });
    const cappedRes = await completeForSector(host, {
      workspaceId: wsId,
      sectorId: cappedSector,
      initiatedBy: ana.id,
      system: "sys",
      prompt: "hi",
      what: "capped",
      source: "other",
    });
    expect(cappedRes.ok).toBe(false);
    if (!cappedRes.ok) expect(cappedRes.code).toBe("budget");
    expect(r.sent).toHaveLength(0);

    const activeRunId = newId("run");
    await opened.db.insert(schema.runs).values({
      id: activeRunId,
      workspaceId: wsId,
      sectorId: activeSector,
      status: "running",
      what: "plan attribution",
      model: "claude_code:opus",
      createdAt: host.deps.now(),
      startedAt: host.deps.now(),
    });
    await recordPlanCall(
      host,
      {
        agent: null,
        workspaceId: wsId,
        model: "claude_code:opus",
        userId: ana.id,
        runId: activeRunId,
        channelId: null,
        sectorId: activeSector,
        source: "other",
        usage: { inputTokens: 100, outputTokens: 50, cachedTokens: 0, cacheWriteTokens: 0 },
        keySource: "workspace",
      },
      "claude_code:opus",
    );
    const [line] = await opened.db
      .select()
      .from(schema.usageLines)
      .where(eq(schema.usageLines.runId, activeRunId));
    expect(line).toMatchObject({ sectorId: activeSector, keySource: "plan" });

    const effortCalls: (string | undefined)[] = [];
    const apiSector = await seedSector({ executionProfile: { effort: "low", model: "gpt-6-luna" } });
    const apiProvider: ModelProvider = {
      kind: "openai",
      keySource: "workspace",
      async *stream() {
        yield {
          type: "turn",
          stop: "end_turn",
          raw: null,
          content: [{ type: "text", text: "api-ok" }],
          usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, cacheWriteTokens: 0 },
        };
      },
    };
    const apiHost = makeHost(async (q) => {
      effortCalls.push(q.effort);
      return apiProvider;
    });
    const apiRes = await completeForSector(apiHost, {
      workspaceId: wsId,
      sectorId: apiSector,
      initiatedBy: ana.id,
      system: "sys",
      prompt: "hi",
      what: "effort check",
      source: "other",
    });
    expect(apiRes.ok).toBe(true);
    expect(effortCalls).toEqual(["low"]);

    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: gPaused.grant.id,
    });
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: gCapped.grant.id,
    });
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: gActive.grant.id,
    });
  });
});
