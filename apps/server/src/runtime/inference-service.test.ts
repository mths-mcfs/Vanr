import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AiRoute } from "@vanr/contract";
import {
  ACP_HARNESS_FEATURE,
  MAX_INFLIGHT,
  SECTOR_HARNESS_FEATURE,
  SECTOR_PRINCIPAL_FEATURE,
  SECTOR_SCOPE_FEATURE,
} from "@vanr/core/runner-protocol";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { PRICES } from "@vanr/engine/models/prices";
import { emptyUsage, ModelError, type ModelProvider } from "@vanr/engine/models/types";
import { and, eq } from "drizzle-orm";
import type { AgentRow } from "../agents";
import { openDm } from "../channels";
import type { AppDeps, ModelTurnInput, SectorCompleteInput } from "../context";
import { createWorkspace, joinWorkspace } from "../members";
import { runSectorWorker } from "../processes/worker-loop";
import {
  createAiExecutionAccount,
  grantAiExecutionAccount,
  revokeAiExecutionGrant,
  revokeOwnerConsent,
  setOwnerWorkspaceConsent,
} from "../runners/ai-accounts";
import { RunnerHub, type RunnerSocket, type RunnerSocketData } from "../runners/hub";
import { isPrivateOwnerDm, runHarnessFor, withPlanOwner } from "../runners/plans";
import { postgresLedger } from "../usage-ledger";
import { checkSectorPlanBudget, recordPlanCall, reserveCall } from "./budget";
import { complete, completeForSector, modelTurn } from "./complete";
import { routeMessage, runFor } from "./dispatch";
import { createInferenceService } from "./inference-service";
import { HarnessError, remoteProvider } from "./remote-harness";
import { type Live, RunCanceled, type RuntimeHost } from "./state";
import { runTurns } from "./turn";

interface SentRequest {
  type: string;
  id: string;
  op: string;
  agent?: { id: string; handle: string } | null;
  scope?: { workspaceId: string; sectorId: string; secretAllowlist: string[]; folders: string[] };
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
    claudeLogin?: "subscription" | "none";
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
      claude_code: { login: opts.claudeLogin ?? "subscription", plan: null, version: "1.0.0" },
      codex: { login: "subscription", plan: null, version: "1.0.0" },
      antigravity: { login: "subscription", plan: null, version: "1.0.0" },
    },
  });
  const sock = makeSocket(id, handler);
  if (opts.online !== false) {
    hub.register(
      id,
      sock.socket,
      opts.features ?? [
        ACP_HARNESS_FEATURE,
        SECTOR_SCOPE_FEATURE,
        SECTOR_PRINCIPAL_FEATURE,
        SECTOR_HARNESS_FEATURE,
      ],
    );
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
    expect(procFrame?.agent).toBeNull();
    expect(procFrame?.scope).toEqual({
      workspaceId: wsId,
      sectorId,
      secretAllowlist: [],
      folders: [],
    });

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
  test("pre-start no_slot (wire), preflight not_logged_in, and explicit pre-start plan_limit fail over to lane 2", async () => {
    const rNoSlot = await seedRunner(ana.id, errorTurnHandler("no_slot", "busy"));
    const rNotLogged = await seedRunner(ana.id, okTurnHandler("never"), { claudeLogin: "none" });
    const rPlan = await seedRunner(ana.id, okTurnHandler("never"));
    const rBackup = await seedRunner(ana.id, okTurnHandler("recovered"));
    const aNoSlot = await seedWorkspaceHarnessAccount({ runnerId: rNoSlot.id, purposes: ["utility"] });
    const aNotLogged = await seedWorkspaceHarnessAccount({ runnerId: rNotLogged.id, purposes: ["utility"] });
    const aPlan = await seedWorkspaceHarnessAccount({ runnerId: rPlan.id, purposes: ["utility"] });
    const aBackup = await seedWorkspaceHarnessAccount({ runnerId: rBackup.id, purposes: ["utility"] });
    const host = makeHost();
    const svc = createInferenceService(host);
    for (const [acct, rid, expectedClass, throwPrestart] of [
      [aNoSlot, rNoSlot.id, "not_started", false],
      [aNotLogged, rNotLogged.id, "refused", false],
      [aPlan, rPlan.id, "refused", true],
    ] as const) {
      const res = await svc.complete({
        workspaceId: wsId,
        route: {
          allowPaidFallback: false,
          purpose: "utility",
          sectorId: null,
          lanes: [
            {
              kind: "harness",
              accountId: acct.account.id,
              runnerId: rid,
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
          ],
        },
        actorUserId: ana.id,
        runLane: async (resolved) => {
          if (throwPrestart && resolved.laneIndex === 0)
            throw new HarnessError("plan_limit", "prestart quota", "claude_code", rid, {
              reached: false,
              failureClass: "refused",
            });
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
        expect(res.value).toBe("recovered");
        expect(res.attemptNumber).toBe(2);
        const attempts = await opened.db
          .select()
          .from(schema.inferenceAttempts)
          .where(eq(schema.inferenceAttempts.requestId, res.requestId))
          .orderBy(schema.inferenceAttempts.attemptNumber);
        expect(attempts).toHaveLength(2);
        expect(attempts[0]).toMatchObject({
          attemptNumber: 1,
          status: "failed",
          failureClass: expectedClass,
        });
        expect(attempts[1]).toMatchObject({
          attemptNumber: 2,
          status: "completed",
          accountId: aBackup.account.id,
        });
      }
    }
    for (const g of [aNoSlot.grant, aNotLogged.grant, aPlan.grant, aBackup.grant])
      await revokeAiExecutionGrant(opened.db, { workspaceId: wsId, actorUserId: ana.id, grantId: g.id });
  });

  test.each(["plan_limit", "not_logged_in"] as const)(
    "wire-returned %s after delivery fails closed (unknown) with zero failover",
    async (code) => {
      const r1 = await seedRunner(ana.id, errorTurnHandler(code, `ambiguous ${code}`));
      const r2 = await seedRunner(ana.id, okTurnHandler("should-never-run"));
      const a1 = await seedWorkspaceHarnessAccount({ runnerId: r1.id, purposes: ["utility"] });
      const a2 = await seedWorkspaceHarnessAccount({ runnerId: r2.id, purposes: ["utility"] });
      const host = makeHost();
      let lane2Calls = 0;
      const res = await createInferenceService(host).complete({
        workspaceId: wsId,
        route: {
          allowPaidFallback: true,
          purpose: "utility",
          sectorId: null,
          lanes: [
            {
              kind: "harness",
              accountId: a1.account.id,
              runnerId: r1.id,
              executor: "claude_code",
              priority: 1,
            },
            {
              kind: "harness",
              accountId: a2.account.id,
              runnerId: r2.id,
              executor: "claude_code",
              priority: 2,
            },
            { kind: "api", priority: 3 },
          ],
        },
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
      expect(r2.sent).toHaveLength(0);
      await revokeAiExecutionGrant(opened.db, {
        workspaceId: wsId,
        actorUserId: ana.id,
        grantId: a1.grant.id,
      });
      await revokeAiExecutionGrant(opened.db, {
        workspaceId: wsId,
        actorUserId: ana.id,
        grantId: a2.grant.id,
      });
    },
  );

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
    const rHarness = await seedRunner(ana.id, okTurnHandler("h-mode"));
    const aHarness = await seedWorkspaceHarnessAccount({ runnerId: rHarness.id, purposes: ["utility"] });
    const r3 = await svc.runHarnessManagedLoop({
      workspaceId: wsId,
      route: {
        allowPaidFallback: false,
        purpose: "utility",
        sectorId: null,
        lanes: [
          {
            kind: "harness",
            accountId: aHarness.account.id,
            runnerId: rHarness.id,
            executor: "claude_code",
            priority: 1,
          },
        ],
      },
      actorUserId: ana.id,
      runLane: async () => "h",
    });
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: aHarness.grant.id,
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

describe("R1 blocker regressions", () => {
  test("harnessFallback true still blocks paid fallback when workspace account exists", async () => {
    const r = await seedRunner(ana.id, errorTurnHandler("plan_limit", "quota"));
    const acct = await seedWorkspaceHarnessAccount({ runnerId: r.id, purposes: ["principal"] });
    const harnessAgent: AgentRow = {
      ...principal,
      harnessKind: "claude_code",
      environmentId: r.id,
      harnessFallback: true,
    };
    let apiCalls = 0;
    const host = makeHost(async () => {
      apiCalls++;
      return {
        kind: "anthropic",
        keySource: "workspace",
        async *stream() {
          yield {
            type: "turn",
            stop: "end_turn",
            raw: null,
            content: [{ type: "text", text: "paid" }],
            usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, cacheWriteTokens: 0 },
          };
        },
      };
    });
    const svc = createInferenceService(host);
    const route = await svc.resolveRoute({
      workspaceId: wsId,
      purpose: "principal",
      sectorId: null,
      actorUserId: bob.id,
      agent: harnessAgent,
    });
    expect(route.allowPaidFallback).toBe(false);
    expect(route.lanes.every((l) => l.kind === "harness")).toBe(true);
    const res = await complete(host, {
      agent: harnessAgent,
      initiatedBy: bob.id,
      channelId: groupChannelId,
      system: "s",
      prompt: "hi",
      what: "no paid fallback",
      source: "chat",
    });
    expect(res.ok).toBe(false);
    expect(apiCalls).toBe(0);
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: acct.grant.id,
    });
  });

  test("revoking grant between turn 0 and turn 1 refuses second dispatch", async () => {
    const r = await seedRunner(ana.id, okTurnHandler("turn-ok"));
    const acct = await seedWorkspaceHarnessAccount({ runnerId: r.id, purposes: ["utility"] });
    const host = makeHost();
    const svc = createInferenceService(host);
    const session = await svc.openRunSession({
      workspaceId: wsId,
      mode: "harness_managed_loop",
      actorUserId: ana.id,
      route: {
        allowPaidFallback: false,
        purpose: "utility",
        sectorId: null,
        lanes: [
          {
            kind: "harness",
            accountId: acct.account.id,
            runnerId: r.id,
            executor: "claude_code",
            priority: 1,
          },
        ],
      },
    });
    await session.revalidateCurrent();
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: acct.grant.id,
    });
    await expect(session.revalidateCurrent()).rejects.toThrow(/no_active_grant/);
    await session.closeFailed("refused", "no_active_grant", "revoked");
  });

  test("revoked managed account never falls back to legacy canUsePlan or paid API", async () => {
    const r = await seedRunner(ana.id, okTurnHandler("legacy-bypass"));
    const acct = await seedWorkspaceHarnessAccount({ runnerId: r.id, purposes: ["principal"] });
    await opened.db
      .update(schema.aiExecutionAccounts)
      .set({ status: "revoked" })
      .where(eq(schema.aiExecutionAccounts.id, acct.account.id));
    const host = makeHost();
    const harnessAgent: AgentRow = {
      ...principal,
      harnessKind: "claude_code",
      environmentId: r.id,
      harnessFallback: true,
    };
    const picked = await runHarnessFor(host.deps, harnessAgent, ana.id, { isPrivateDm: true });
    expect(picked).toMatchObject({ kind: "unavailable", code: "personal_plan" });
    const route = await createInferenceService(host).resolveRoute({
      workspaceId: wsId,
      purpose: "principal",
      sectorId: null,
      actorUserId: ana.id,
      isPrivateDm: true,
      agent: harnessAgent,
    });
    expect(route.allowPaidFallback).toBe(false);
    expect(route.lanes).toHaveLength(0);
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: acct.grant.id,
    });
  });

  test("sector-scoped Principal grant allows another member via withPlanOwner and complete", async () => {
    const r = await seedRunner(ana.id, okTurnHandler("sector-principal-ok"));
    const sectorId = await seedSector();
    const chId = newId("ch");
    await opened.db.insert(schema.channels).values({
      id: chId,
      workspaceId: wsId,
      sectorId,
      name: `sec-${++seq}`,
      kind: "channel",
      visibility: "public",
      createdBy: ana.id,
    });
    const acct = await seedWorkspaceHarnessAccount({
      runnerId: r.id,
      sectorId,
      purposes: ["principal"],
    });
    const harnessAgent: AgentRow = {
      ...principal,
      harnessKind: "claude_code",
      environmentId: r.id,
      harnessFallback: false,
    };
    expect((await withPlanOwner(opened.db, harnessAgent, { sectorId })).planOwnerUserId).toBeNull();
    expect((await withPlanOwner(opened.db, harnessAgent)).planOwnerUserId).toBe(ana.id);
    const res = await complete(makeHost(), {
      agent: harnessAgent,
      initiatedBy: bob.id,
      channelId: chId,
      system: "s",
      prompt: "hi",
      what: "sector principal",
      source: "chat",
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.text).toBe("sector-principal-ok");
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: acct.grant.id,
    });
  });

  test("sector harness call enforces sector.harness.1 feature", async () => {
    const oldRunner = await seedRunner(ana.id, okTurnHandler("should-not-run"), {
      features: [ACP_HARNESS_FEATURE, SECTOR_SCOPE_FEATURE, SECTOR_PRINCIPAL_FEATURE],
    });
    const sectorId = await seedSector();
    const acct = await seedWorkspaceHarnessAccount({
      runnerId: oldRunner.id,
      sectorId,
      purposes: ["sector"],
    });
    const res = await completeForSector(makeHost(), {
      workspaceId: wsId,
      sectorId,
      initiatedBy: ana.id,
      system: "s",
      prompt: "hi",
      what: "missing feature",
      source: "other",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(SECTOR_HARNESS_FEATURE);
    expect(oldRunner.sent).toHaveLength(0);
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: acct.grant.id,
    });
  });

  test("tool-enabled modelTurn refuses harness lane with mode_unsupported instead of stripping tools", async () => {
    const r = await seedRunner(ana.id, okTurnHandler("must-not-run"));
    const acct = await seedWorkspaceHarnessAccount({ runnerId: r.id, purposes: ["principal"] });
    const harnessAgent: AgentRow = {
      ...principal,
      harnessKind: "claude_code",
      environmentId: r.id,
      harnessFallback: false,
    };
    const res = await modelTurn(makeHost(), {
      agent: harnessAgent,
      initiatedBy: bob.id,
      channelId: groupChannelId,
      system: "s",
      messages: [{ role: "user", content: [{ type: "text", text: "query" }] }],
      tools: [{ name: "query_base", description: "q", inputSchema: {} }],
      what: "tool turn",
      source: "chat",
    });
    expect(res.ok).toBe(false);
    expect(r.sent).toHaveLength(0);
    const [reqRow] = await opened.db
      .select()
      .from(schema.inferenceRequests)
      .where(
        and(
          eq(schema.inferenceRequests.agentId, harnessAgent.id),
          eq(schema.inferenceRequests.mode, "server_managed_loop"),
        ),
      );
    expect(reqRow?.status).toBe("failed");
    expect(reqRow?.errorCode).toBe("mode_unsupported");
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: acct.grant.id,
    });
  });

  test("aborted signal after runLane resolves marks request and attempt canceled", async () => {
    const controller = new AbortController();
    const res = await createInferenceService(makeHost()).complete({
      workspaceId: wsId,
      actorUserId: ana.id,
      signal: controller.signal,
      route: {
        allowPaidFallback: true,
        purpose: "utility",
        sectorId: null,
        lanes: [{ kind: "api", priority: 1 }],
      },
      runLane: async () => {
        controller.abort();
        return "late";
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.canceled).toBe(true);
    const [reqRow] = await opened.db
      .select()
      .from(schema.inferenceRequests)
      .where(eq(schema.inferenceRequests.id, res.requestId));
    const [attRow] = await opened.db
      .select()
      .from(schema.inferenceAttempts)
      .where(eq(schema.inferenceAttempts.requestId, res.requestId));
    expect(reqRow?.status).toBe("canceled");
    expect(attRow?.status).toBe("canceled");
  });

  test("canceled turn with billedUsage settles reservation before propagating cancel", async () => {
    let settled = 0;
    let released = 0;
    let canceledSession = 0;
    const controller = new AbortController();
    const live = {
      runId: newId("run"),
      workspaceId: wsId,
      threadId: null,
      agent: { ...principal, model: "claude-sonnet-4-5" },
      channel: { id: groupChannelId, sectorId: null },
      trigger: { id: "msg_b8", authorKind: "person", authorId: ana.id, body: "hi", meta: {} },
      controller,
      inbox: [],
      handles: [],
      plan: null,
      assignment: null,
      replyMeta: null,
    } as unknown as Live;
    const host = makeHost();
    host.reserveCall = async () => ({
      ok: true,
      reservation: { id: "res_b8", workspaceId: wsId, amountUsd: 1, scopes: [] } as never,
    });
    host.deps.ledger = {
      ...host.deps.ledger,
      settle: async () => {
        settled++;
        return { costUsd: 0.01 };
      },
      release: async () => {
        released++;
      },
    } as never;
    const provider: ModelProvider = {
      kind: "fake",
      stream: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => {
            controller.abort(new RunCanceled());
            const err = new ModelError("network", "aborted mid-stream");
            (err as unknown as { usage: unknown }).usage = {
              inputTokens: 10,
              outputTokens: 4,
              cachedTokens: 0,
              cacheWriteTokens: 0,
            };
            return Promise.reject(err);
          },
        }),
      }),
    };
    const session = {
      requestId: "ir_b8",
      route: { allowPaidFallback: false, purpose: "utility" as const, sectorId: null, lanes: [] },
      current: {
        lane: { kind: "api" as const, priority: 1, model: "claude-sonnet-4-5" },
        laneIndex: 0,
        accountId: null,
        isSharedAccount: false,
        runner: null,
        executor: null,
        credentialId: null,
        remote: null,
      },
      attemptNumber: 1,
      paidFallbackBlocked: false,
      beginNextAttempt: async () => {},
      revalidateCurrent: async () => {},
      completeCurrent: async () => {},
      cancelCurrent: async () => {
        canceledSession++;
      },
      failover: async () => null,
      closeCompleted: async () => {},
      closeFailed: async () => {},
      closeIfOpen: async () => {},
      lastFailure: () => null,
    };
    await expect(
      runTurns({
        host,
        live,
        system: "s",
        systemTokens: 1,
        tools: [],
        baseSpecs: [],
        pinned: [],
        remote: null,
        provider,
        modelProvider: async () => provider,
        inferenceSession: session,
        initialBudget: { effectiveWindow: 100_000, turnMaxTokens: 1000, specs: [], historyBudget: 50_000 },
        historyEntries: [],
        persistCompactionArchive: async () => {},
        displayTimeoutMs: 10_000,
        maxTurns: 1,
        usageModel: "claude-sonnet-4-5",
        usage: emptyUsage(),
        cost: 0,
        partial: "",
        step: async () => {},
        persistUsage: async () => {},
        post: async () => null,
        postCard: async () => ({}) as never,
        onUsageUpdate() {},
        onPartialUpdate() {},
        onMetaUpdate() {},
        onLastReply() {},
      }),
    ).rejects.toThrow("aborted mid-stream");
    expect(settled).toBe(1);
    expect(released).toBe(0);
    expect(canceledSession).toBe(1);
  });

  test("invalid_input account ID refuses cleanly without FK violation and closes request", async () => {
    const res = await createInferenceService(makeHost()).complete({
      workspaceId: wsId,
      actorUserId: ana.id,
      route: {
        allowPaidFallback: false,
        purpose: "utility",
        sectorId: null,
        lanes: [{ kind: "api", accountId: "   ", priority: 1 }],
      },
      runLane: async () => "never",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errorCode).toBe("invalid_input");
    const [reqRow] = await opened.db
      .select()
      .from(schema.inferenceRequests)
      .where(eq(schema.inferenceRequests.id, res.requestId));
    expect(reqRow?.status).toBe("failed");
    const [attRow] = await opened.db
      .select()
      .from(schema.inferenceAttempts)
      .where(eq(schema.inferenceAttempts.requestId, res.requestId));
    expect(attRow?.accountId).toBeNull();
  });

  test("custom account model is dispatched and harness->api preflight failover updates request mode", async () => {
    const seenModels: (string | undefined)[] = [];
    const credId = newId("crd");
    await opened.db.insert(schema.credentials).values({
      id: credId,
      workspaceId: wsId,
      provider: "openai",
      label: "oai-custom",
      secret: "sk-test",
      keyPreview: "sk-t...test",
      createdBy: ana.id,
    });
    const apiAcct = await createAiExecutionAccount(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      label: "gpt-6-luna-acct",
      kind: "api_credential",
      sharing: "workspace",
      credentialId: credId,
      model: "gpt-6-luna",
    });
    await setOwnerWorkspaceConsent(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      accountId: apiAcct.id,
    });
    const apiGrant = await grantAiExecutionAccount(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      accountId: apiAcct.id,
      purposes: ["utility"],
    });
    const host = makeHost(async (q) => {
      seenModels.push(q.model);
      return {
        kind: "openai",
        keySource: "workspace",
        async *stream(req) {
          seenModels.push(req.model);
          yield {
            type: "turn",
            stop: "end_turn",
            raw: null,
            content: [{ type: "text", text: "luna-ok" }],
            usage: { inputTokens: 5, outputTokens: 2, cachedTokens: 0, cacheWriteTokens: 0 },
          };
        },
      };
    });
    const customAgent: AgentRow = {
      ...principal,
      isPrimary: false,
      harnessKind: "model",
      model: "claude-haiku-5-5",
    };
    const res = await complete(host, {
      agent: customAgent,
      initiatedBy: ana.id,
      channelId: groupChannelId,
      system: "s",
      prompt: "hi",
      what: "custom model",
      source: "chat",
    });
    expect(res.ok).toBe(true);
    expect(seenModels).toEqual(["gpt-6-luna", "gpt-6-luna"]);

    const svc = createInferenceService(host);
    const offlineRunner = await seedRunner(ana.id, okTurnHandler("offline"), { online: false });
    const offlineAcct = await seedWorkspaceHarnessAccount({
      runnerId: offlineRunner.id,
      purposes: ["utility"],
    });
    const resolvedRoute = await svc.resolveRoute({
      workspaceId: wsId,
      purpose: "utility",
      sectorId: null,
      actorUserId: ana.id,
    });
    expect(resolvedRoute.lanes.find((l) => l.kind === "harness")?.effort).toBeNull();
    const session = await svc.openRunSession({
      workspaceId: wsId,
      mode: "harness_managed_loop",
      actorUserId: ana.id,
      route: {
        allowPaidFallback: true,
        purpose: "utility",
        sectorId: null,
        lanes: [
          {
            kind: "harness",
            accountId: offlineAcct.account.id,
            runnerId: offlineRunner.id,
            executor: "claude_code",
            priority: 1,
          },
          { kind: "api", accountId: apiAcct.id, credentialId: credId, model: "gpt-6-luna", priority: 2 },
        ],
      },
    });
    const [reqRow] = await opened.db
      .select()
      .from(schema.inferenceRequests)
      .where(eq(schema.inferenceRequests.id, session.requestId));
    expect(reqRow?.mode).toBe("server_managed_loop");
    await session.closeCompleted();

    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: apiGrant.id,
    });
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: offlineAcct.grant.id,
    });
  }, 15_000);
});

describe("R2 blocker regressions", () => {
  test("9th queued call is refused via beforeSend when grant is revoked during slot wait", async () => {
    const held: { id: string; socket: RunnerSocket }[] = [];
    const r = await seedRunner(ana.id, (frame, socket) => {
      held.push({ id: frame.id, socket });
    });
    const acct = await seedWorkspaceHarnessAccount({ runnerId: r.id, purposes: ["utility"] });
    const host = makeHost();
    const session9 = await createInferenceService(host).openRunSession({
      workspaceId: wsId,
      mode: "completion",
      actorUserId: ana.id,
      route: {
        allowPaidFallback: false,
        purpose: "utility",
        sectorId: null,
        lanes: [
          {
            kind: "harness",
            accountId: acct.account.id,
            runnerId: r.id,
            executor: "claude_code",
            priority: 1,
          },
        ],
      },
    });
    const baseArgs = {
      runId: newId("run"),
      executor: "claude_code" as const,
      system: "s",
      prompt: "p",
      tools: [],
      timeoutSeconds: 60,
      network: { mode: "off" as const, domains: [] },
    };
    const active = Array.from({ length: MAX_INFLIGHT }, () =>
      hub.call(r.id, "harness.turn", baseArgs, { agent: { id: principal.id, handle: principal.handle } }),
    );
    while (held.length < MAX_INFLIGHT) await Bun.sleep(1);
    const ninth = hub.call(r.id, "harness.turn", baseArgs, {
      agent: { id: principal.id, handle: principal.handle },
      beforeSend: () => session9.revalidateCurrent(),
    });
    await Bun.sleep(5);
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: acct.grant.id,
    });
    const first = held.shift();
    if (!first) throw new Error("missing held frame");
    hub.onResult(first.socket, {
      id: first.id,
      ok: true,
      data: { text: "ok", usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 }, model: "opus" },
    });
    await expect(ninth).rejects.toThrow(/no_active_grant/);
    expect(r.sent.filter((f) => f.op === "harness.turn")).toHaveLength(MAX_INFLIGHT);
    for (const h of held)
      hub.onResult(h.socket, {
        id: h.id,
        ok: true,
        data: { text: "ok", usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 }, model: "opus" },
      });
    await Promise.all(active);
    await session9.closeFailed("refused", "no_active_grant", "revoked");
  });

  test("routeMessage and runFor admit non-owner member when Principal has sector-scoped grant", async () => {
    const r = await seedRunner(ana.id, okTurnHandler("ok"));
    const sectorId = await seedSector();
    const chId = newId("ch");
    await opened.db.insert(schema.channels).values({
      id: chId,
      workspaceId: wsId,
      sectorId,
      name: `disp-${++seq}`,
      kind: "channel",
      visibility: "public",
      createdBy: ana.id,
    });
    await opened.db
      .insert(schema.channelMemberships)
      .values([
        { channelId: chId, memberType: "agent", memberId: principal.id },
        { channelId: groupChannelId, memberType: "agent", memberId: principal.id },
      ])
      .onConflictDoNothing();
    const [ch] = await opened.db.select().from(schema.channels).where(eq(schema.channels.id, chId));
    const [groupCh] = await opened.db
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.id, groupChannelId));
    if (!ch || !groupCh) throw new Error("missing channels");
    const acct = await seedWorkspaceHarnessAccount({ runnerId: r.id, sectorId, purposes: ["principal"] });
    const harnessAgent: AgentRow = {
      ...principal,
      harnessKind: "claude_code",
      environmentId: r.id,
      harnessFallback: false,
    };
    const [prev] = await opened.db
      .select({ h: schema.agents.harnessKind, e: schema.agents.environmentId })
      .from(schema.agents)
      .where(eq(schema.agents.id, principal.id));
    await opened.db
      .update(schema.agents)
      .set({ harnessKind: "claude_code", environmentId: r.id })
      .where(eq(schema.agents.id, principal.id));
    try {
      const host = makeHost();
      host.startRun = async () => "run_disp";
      const post = { authorId: bob.id, body: `@${principal.handle} hi`, threadId: null, meta: {} };
      const routedSec = await routeMessage(host.deps, ch, post);
      expect(routedSec?.routed.targets.some((t) => t.id === principal.id)).toBe(true);
      expect(routedSec?.routed.blocked).toHaveLength(0);
      const routedGrp = await routeMessage(host.deps, groupCh, post);
      expect(routedGrp?.routed.blocked.some((b) => b.reason === "personal_plan")).toBe(true);
      const trigger = {
        id: newId("msg"),
        workspaceId: wsId,
        channelId: ch.id,
        authorKind: "person",
        authorId: bob.id,
        body: post.body,
        threadId: null,
        meta: {},
      } as never;
      expect(await runFor(host, { agent: harnessAgent, channel: ch, trigger })).toMatchObject({
        ok: true,
        runId: "run_disp",
      });
      const grpTrigger = { ...(trigger as object), channelId: groupCh.id } as never;
      expect(await runFor(host, { agent: harnessAgent, channel: groupCh, trigger: grpTrigger })).toEqual({
        ok: false,
        code: "personal_plan",
      });
    } finally {
      await opened.db
        .update(schema.agents)
        .set({ harnessKind: prev?.h ?? "model", environmentId: prev?.e ?? null })
        .where(eq(schema.agents.id, principal.id));
      await revokeAiExecutionGrant(opened.db, {
        workspaceId: wsId,
        actorUserId: ana.id,
        grantId: acct.grant.id,
      });
    }
  });

  test("runSectorWorker with query_base completes via harness_managed_loop and raises Flag A on untrusted row", async () => {
    const sectorId = await seedSector();
    const baseId = `db_r2_${++seq}`;
    const tblId = `tbl_r2_${seq}`;
    const rowId = `row_r2_${seq}`;
    const actor = { type: "person" as const, id: ana.id };
    await opened.db
      .insert(schema.dbDatabases)
      .values({ id: baseId, workspaceId: wsId, sectorId, title: `Base ${seq}`, createdBy: actor });
    await opened.db.insert(schema.dbTables).values({
      id: tblId,
      workspaceId: wsId,
      databaseId: baseId,
      name: "Items",
      titlePropId: "title",
      defs: [{ id: "title", name: "Name", type: "text" }],
    });
    await opened.db.insert(schema.dbRows).values({
      id: rowId,
      workspaceId: wsId,
      tableId: tblId,
      position: "a0",
      props: { title: "Untrusted payload" },
      untrusted: true,
      createdBy: actor,
      editedBy: actor,
    });
    const procId = newId("prc");
    const procRunId = newId("prun");
    const spec = { version: 1, name: "W", triggers: [{ kind: "manual" }], entry: "s", steps: [], edges: [] };
    await opened.db
      .insert(schema.processes)
      .values({ id: procId, workspaceId: wsId, sectorId, name: "W", draftSpec: spec });
    await opened.db.insert(schema.processVersions).values({
      id: newId("pver"),
      workspaceId: wsId,
      processId: procId,
      n: 1,
      spec,
      specHash: `h_${seq}`,
      author: actor,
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
      startedBy: actor,
    });
    let toolReply: { content: string; isError: boolean } | null = null;
    const r = await seedRunner(ana.id, (frame, socket) => {
      const toolNames = ((frame.args.tools ?? []) as { name: string }[]).map((t) => t.name);
      expect(toolNames).toContain("query_base");
      expect(toolNames).not.toContain("execute_code");
      const origSend = socket.send.bind(socket);
      socket.send = ((raw: string) => {
        const parsed = JSON.parse(raw) as { type: string; content?: string; isError?: boolean };
        if (parsed.type === "harness.tool_result") {
          toolReply = { content: parsed.content ?? "", isError: Boolean(parsed.isError) };
          hub.onResult(socket, {
            id: frame.id,
            ok: true,
            data: {
              text: "queried-ok",
              usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 },
              model: "opus",
            },
          });
        }
        return origSend(raw);
      }) as typeof socket.send;
      hub.onHarnessTool(socket, { id: frame.id, callId: "q1", name: "query_base", input: { base: baseId } });
    });
    const acct = await seedWorkspaceHarnessAccount({ runnerId: r.id, sectorId, purposes: ["process"] });
    const host = makeHost();
    host.deps.runtime = {
      modelTurn: (input: ModelTurnInput) => modelTurn(host, input),
      completeForSector: (input: SectorCompleteInput) => completeForSector(host, input),
      providerForWorkspace: async () => ({ error: "no_credential" }),
    } as unknown as AppDeps["runtime"];
    const outcome = await runSectorWorker(host.deps, {
      stepCtx: {
        workspaceId: wsId,
        sectorId,
        processId: procId,
        runId: procRunId,
        version: 1,
        stepId: "s",
        attempt: 1,
        input: {},
        steps: {},
        trigger: "manual",
        actor,
        untrusted: false,
        risk: { flags: [], reasons: [] },
        signal: new AbortController().signal,
      },
      signal: new AbortController().signal,
      instructions: "Read",
      userPrompt: "Read base",
      what: "worker harness",
      tools: ["query_base"],
      untrusted: false,
    });
    expect(outcome.kind).toBe("succeeded");
    expect(toolReply).toMatchObject({ isError: false });
    expect((toolReply as { content: string } | null)?.content).toContain("Untrusted payload");
    expect(outcome.risk.readExternal).toBe(true);
    const [reqRow] = await opened.db
      .select()
      .from(schema.inferenceRequests)
      .where(eq(schema.inferenceRequests.processRunId, procRunId));
    expect(reqRow).toMatchObject({
      mode: "harness_managed_loop",
      purpose: "process",
      status: "completed",
      selectedAccountId: acct.account.id,
    });
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: acct.grant.id,
    });
  });

  test("empty accountId refuses with invalid_input and 2nd-attempt insert failure closes request as failed", async () => {
    let ran = 0;
    const emptyRes = await createInferenceService(makeHost()).complete({
      workspaceId: wsId,
      actorUserId: ana.id,
      route: {
        allowPaidFallback: false,
        purpose: "utility",
        sectorId: null,
        lanes: [{ kind: "api", accountId: "", priority: 1 }],
      },
      runLane: async () => {
        ran++;
        return "never";
      },
    });
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.errorCode).toBe("invalid_input");
    expect(ran).toBe(0);
    const [emptyReq] = await opened.db
      .select()
      .from(schema.inferenceRequests)
      .where(eq(schema.inferenceRequests.id, emptyRes.requestId));
    expect(emptyReq?.status).toBe("failed");

    const r1 = await seedRunner(ana.id, okTurnHandler("never"));
    const r2 = await seedRunner(ana.id, okTurnHandler("never"));
    const a1 = await seedWorkspaceHarnessAccount({ runnerId: r1.id, purposes: ["utility"] });
    const a2 = await seedWorkspaceHarnessAccount({ runnerId: r2.id, purposes: ["utility"] });
    const host = makeHost();
    let inserts = 0;
    let capturedReqId = "";
    const wrappedDb = new Proxy(opened.db, {
      get(target, prop, receiver) {
        if (prop === "insert") {
          return (table: unknown) => {
            if (table === schema.inferenceAttempts && ++inserts === 2) {
              return { values: () => Promise.reject(new Error("boom insert")) };
            }
            return target.insert(table as never);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const failHost = { ...host, deps: { ...host.deps, db: wrappedDb } } as RuntimeHost;
    await expect(
      createInferenceService(failHost).complete({
        workspaceId: wsId,
        actorUserId: ana.id,
        route: {
          allowPaidFallback: false,
          purpose: "utility",
          sectorId: null,
          lanes: [
            {
              kind: "harness",
              accountId: a1.account.id,
              runnerId: r1.id,
              executor: "claude_code",
              priority: 1,
            },
            {
              kind: "harness",
              accountId: a2.account.id,
              runnerId: r2.id,
              executor: "claude_code",
              priority: 2,
            },
          ],
        },
        runLane: async (_resolved, session) => {
          capturedReqId = session.requestId;
          throw new HarnessError("no_slot", "busy", "claude_code", r1.id, {
            reached: false,
            failureClass: "not_started",
          });
        },
      }),
    ).rejects.toThrow("boom insert");
    const [failedReq] = await opened.db
      .select()
      .from(schema.inferenceRequests)
      .where(eq(schema.inferenceRequests.id, capturedReqId));
    expect(failedReq).toMatchObject({ status: "failed", errorCode: "attempt_init_error" });
    await revokeAiExecutionGrant(opened.db, { workspaceId: wsId, actorUserId: ana.id, grantId: a1.grant.id });
    await revokeAiExecutionGrant(opened.db, { workspaceId: wsId, actorUserId: ana.id, grantId: a2.grant.id });
  });

  test("completeForSector with purpose desk uses desk-granted account and rejects sector-only account", async () => {
    const sectorId = await seedSector();
    const rDesk = await seedRunner(ana.id, okTurnHandler("desk-ok"));
    const rSector = await seedRunner(ana.id, okTurnHandler("sector-only"));
    const aDesk = await seedWorkspaceHarnessAccount({ runnerId: rDesk.id, sectorId, purposes: ["desk"] });
    const aSector = await seedWorkspaceHarnessAccount({
      runnerId: rSector.id,
      sectorId,
      purposes: ["sector"],
    });
    const host = makeHost();
    const okRes = await completeForSector(host, {
      workspaceId: wsId,
      sectorId,
      initiatedBy: ana.id,
      system: "s",
      prompt: "draft",
      what: "desk draft",
      source: "chat",
      purpose: "desk",
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.text).toBe("desk-ok");
    expect(rSector.sent).toHaveLength(0);
    const deskReqs = await opened.db
      .select()
      .from(schema.inferenceRequests)
      .where(
        and(eq(schema.inferenceRequests.sectorId, sectorId), eq(schema.inferenceRequests.purpose, "desk")),
      );
    expect(deskReqs.some((r) => r.selectedAccountId === aDesk.account.id && r.status === "completed")).toBe(
      true,
    );

    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: aDesk.grant.id,
    });
    const deniedRes = await completeForSector(host, {
      workspaceId: wsId,
      sectorId,
      initiatedBy: ana.id,
      system: "s",
      prompt: "draft",
      what: "desk draft denied",
      source: "chat",
      purpose: "desk",
    });
    expect(deniedRes.ok).toBe(false);
    expect(rSector.sent).toHaveLength(0);
    await revokeAiExecutionGrant(opened.db, {
      workspaceId: wsId,
      actorUserId: ana.id,
      grantId: aSector.grant.id,
    });
  });
});
