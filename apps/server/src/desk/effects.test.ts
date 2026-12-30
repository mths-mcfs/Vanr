import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { DeskSourceProvenance, GateReason } from "@vanr/contract";
import { approvalMatches, type Destination, payloadHash, type RiskFlag } from "@vanr/core/effects";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk } from "../../test/desk-kit";
import { deskWorld, rawConversation } from "../../test/desk-runtime-scenarios";
import { SERVER_TEST_MS, settle, startTestServer } from "../../test/harness";
import type { AppDeps, WorkspaceMember } from "../context";
import { DESK_DECISION_RESOLVED, type DecisionPorts, resolveDecision } from "../decisions/service";
import { type BusEvent, toBusEvent } from "../events/bus";
import { recoverPendingDeskDeliveries, resolveDeskConversationTarget } from "../integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import type { RunningServer } from "../server";
import { wikiTxWriter } from "../wiki/official";
import { deskDecisionRelay } from "./decision-relay";
import {
  approveDeskSendEffect,
  classifyDeskEffectSource,
  DESK_EFFECT_APPROVAL_SUBKIND,
  DESK_SEND_MESSAGE_TOOL,
  type DeskEffectSource,
  DeskRiskSession,
  type DeskSendCanonicalPayload,
  deliverDeskIntentProcessReturn,
  deskEffectStorageKey,
  deskIntentReturnEffectKey,
  evaluateDeskSendGate,
  extractProcessReturnMessage,
  type SendDeskMessageEffectInput,
  type SendDeskMessageEffectResult,
  sendDeskMessageWithEffect,
} from "./effects";
import {
  createDeskIntentInTx,
  handleDeskProcessRunTerminal,
  reconcileDeskIntentRunTerminal,
} from "./intents";

const {
  decisionItems,
  deskIntents,
  domainEvents,
  effectKeys,
  externalBridges,
  externalConversations,
  externalMessages,
  notifications,
  processes,
  processRuns,
  processRunSteps,
  processVersions,
  sectorMembers,
} = schema;

const clock = new Date("2026-12-29T15:00:00Z");
let server: RunningServer;
let model: ScriptedDesk;
let providerBodies: string[] = [];

const recordingFetch: typeof fetch = Object.assign(
  async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (typeof init?.body === "string") providerBodies.push(init.body);
    return Response.json({ ok: true });
  },
  { preconnect: () => {} },
);

beforeAll(async () => {
  server = await startTestServer({
    now: () => clock,
    fetchExternal: recordingFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  model = scriptedDesk();
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);

afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

beforeEach(() => {
  providerBodies = [];
});

type World = Awaited<ReturnType<typeof deskWorld>>;
type ApprovalRequired = Extract<SendDeskMessageEffectResult, { kind: "approval_required" }>;

const PUBLISHED: DeskEffectSource[] = [
  { kind: "faq_external_official", official: true, docKind: "faq_external", restrictedAccess: false },
  { kind: "policy_official", official: true, publishable: true, restrictedAccess: false },
  { kind: "base_external_projection", approvedViewGrant: true, derivedColumnsExcluded: true },
  { kind: "calendar_availability", freeBusyOnly: true },
];

const PRIVATE: (DeskEffectSource | null | undefined)[] = [
  { kind: "internal_note" },
  { kind: "base_internal" },
  { kind: "wiki_internal" },
  { kind: "workspace_secret" },
  { kind: "unknown" },
  { kind: "process_step_private" },
  { kind: "policy_official", official: true, publishable: false, restrictedAccess: false },
  { kind: "policy_official", official: false, publishable: true, restrictedAccess: false },
  { kind: "policy_official", official: true, publishable: true, restrictedAccess: true },
  { kind: "policy_official" },
  { kind: "faq_external_official", official: false, docKind: "faq_external", restrictedAccess: false },
  { kind: "faq_external_official", official: true, docKind: "doc", restrictedAccess: false },
  { kind: "faq_external_official", official: true, docKind: "faq_external", restrictedAccess: true },
  { kind: "base_external_projection", approvedViewGrant: false, derivedColumnsExcluded: true },
  { kind: "base_external_projection", approvedViewGrant: true, derivedColumnsExcluded: false },
  { kind: "calendar_availability", freeBusyOnly: false },
  null,
  undefined,
];

function recorder() {
  const ids: string[] = [];
  return {
    ids,
    opts: {
      dispatch: async (_deps: AppDeps, messageId: string) => {
        ids.push(messageId);
        return true;
      },
    },
  };
}

async function seedConversation(world: World) {
  const bridge = await world.bridgeRow();
  if (!bridge) throw new Error("missing bridge");
  const { cid } = await rawConversation(server, world, ["Hello"]);
  return { cid, bridge };
}

function sendInput(
  world: World,
  cid: string,
  over: Partial<SendDeskMessageEffectInput> = {},
): SendDeskMessageEffectInput {
  return {
    workspaceId: world.workspaceId,
    conversationId: cid,
    effectKey: `effect:${newId("k")}`,
    origin: "customer",
    body: "We open at nine.",
    sources: PUBLISHED,
    ...over,
  };
}

function expectSent(result: SendDeskMessageEffectResult | null) {
  if (result?.kind !== "sent") throw new Error(`expected sent: ${JSON.stringify(result)}`);
  return result;
}

function expectApproval(result: SendDeskMessageEffectResult | null): ApprovalRequired {
  if (result?.kind !== "approval_required") throw new Error(`expected approval: ${JSON.stringify(result)}`);
  return result;
}

const decisionsOf = (world: World, cid: string) =>
  server.deps.db
    .select()
    .from(decisionItems)
    .where(and(eq(decisionItems.workspaceId, world.workspaceId), eq(decisionItems.subjectId, cid)))
    .orderBy(asc(decisionItems.createdAt), asc(decisionItems.id));

async function decisionRow(id: string) {
  const [row] = await server.deps.db.select().from(decisionItems).where(eq(decisionItems.id, id));
  if (!row) throw new Error("missing decision");
  return row;
}

async function noticesOf(world: World, cid: string) {
  const rows = await server.deps.db
    .select()
    .from(notifications)
    .where(eq(notifications.workspaceId, world.workspaceId));
  return rows.filter((n) => n.source.conversationId === cid);
}

const patchBridge = (world: World, set: Partial<typeof externalBridges.$inferInsert>) =>
  server.deps.db.update(externalBridges).set(set).where(eq(externalBridges.id, world.bridgeId));

const patchConversation = (cid: string, set: Partial<typeof externalConversations.$inferInsert>) =>
  server.deps.db.update(externalConversations).set(set).where(eq(externalConversations.id, cid));

const adminOf = (world: World): WorkspaceMember => ({
  workspaceId: world.workspaceId,
  userId: world.admin.user.id,
  role: "owner",
  handle: "ana",
});

function ports(): DecisionPorts {
  return {
    wiki: wikiTxWriter(server.deps),
    memory: {
      async writePrecedent() {
        throw new Error("unexpected precedent write");
      },
    },
  };
}

async function pendingApproval(world: World, over: Partial<SendDeskMessageEffectInput> = {}) {
  const { cid, bridge } = await seedConversation(world);
  const input = sendInput(world, cid, { sources: [{ kind: "internal_note" }], ...over });
  const sends = recorder();
  const asked = expectApproval(await sendDeskMessageWithEffect(server.deps, input, sends.opts));
  expect(sends.ids).toEqual([]);
  return {
    cid,
    bridge,
    input,
    sends,
    asked,
    approve: (approver: Partial<Parameters<typeof approveDeskSendEffect>[1]> = {}) =>
      approveDeskSendEffect(
        server.deps,
        {
          workspaceId: world.workspaceId,
          decisionId: asked.decisionId,
          approverUserId: world.admin.user.id,
          approvedHash: asked.payloadHash,
          ...approver,
        },
        sends.opts,
      ),
  };
}

async function publishIntake(world: World) {
  await server.deps.db.insert(processVersions).values({
    id: newId("pver"),
    workspaceId: world.workspaceId,
    processId: world.intakeId,
    n: 1,
    spec: {
      version: 1,
      name: "Trial signup",
      triggers: [{ kind: "manual" }],
      entry: "wait",
      steps: [{ id: "wait", title: "Wait", kind: "wait_duration", config: { durationMs: 3_600_000 } }],
      edges: [],
    },
    specHash: "0",
    author: { type: "person", id: world.admin.user.id },
  });
  await server.deps.db.update(processes).set({ version: 1 }).where(eq(processes.id, world.intakeId));
}

async function intakeWorld() {
  const world = await deskWorld(server, model, { intake: true });
  await publishIntake(world);
  return world;
}

async function completedRun(
  world: World,
  output: Record<string, unknown> | null,
  opts: {
    mode?: "live" | "dry_run";
    stepOutput?: Record<string, unknown>;
    steps?: Array<{
      stepId: string;
      kind: string;
      status?: "succeeded" | "failed" | "skipped";
      output?: Record<string, unknown> | null;
      finishedAt?: Date;
    }>;
  } = {},
) {
  const { cid, bridge } = await seedConversation(world);
  const runId = newId("prun");
  await server.deps.db.insert(processRuns).values({
    id: runId,
    workspaceId: world.workspaceId,
    sectorId: world.sectorId,
    processId: world.intakeId,
    version: 1,
    status: "succeeded",
    mode: opts.mode ?? "live",
    trigger: "desk",
    workflowId: `proc:${runId}`,
    output,
    finishedAt: clock,
  });
  if (opts.stepOutput) {
    await server.deps.db.insert(processRunSteps).values({
      id: newId("prs"),
      workspaceId: world.workspaceId,
      runId,
      stepId: "lookup",
      kind: "connector_action",
      status: "succeeded",
      output: opts.stepOutput,
    });
  }
  if (opts.steps?.length) {
    await server.deps.db.insert(processRunSteps).values(
      opts.steps.map((step, i) => ({
        id: newId("prs"),
        workspaceId: world.workspaceId,
        runId,
        stepId: step.stepId,
        kind: step.kind,
        status: step.status ?? "succeeded",
        output: step.output ?? null,
        finishedAt: step.finishedAt ?? new Date(clock.getTime() + i * 1_000),
      })),
    );
  }
  const created = await server.deps.db.transaction((tx) =>
    createDeskIntentInTx(tx as unknown as typeof server.deps.db, {
      workspaceId: world.workspaceId,
      sectorId: world.sectorId,
      bridgeId: world.bridgeId,
      conversationId: cid,
      turnId: null,
      processId: world.intakeId,
      destinationEpoch: bridge.destinationEpoch,
      bindingRevision: bridge.version,
      summary: "Wants a trial",
      fields: {},
    }),
  );
  const [intent] = await server.deps.db
    .update(deskIntents)
    .set({ status: "started", processRunId: runId })
    .where(eq(deskIntents.id, created.id))
    .returning();
  if (!intent) throw new Error("missing intent");
  const event: BusEvent = {
    id: newId("dev"),
    workspaceId: world.workspaceId,
    sectorId: world.sectorId,
    type: "process.run_completed",
    subjectKind: "process_run",
    subjectId: runId,
    actor: null,
    untrusted: false,
    source: "process",
    payload: { processRunId: runId },
    occurredAt: clock.toISOString(),
    attempt: 1,
    dedupeKey: null,
  };
  return { cid, bridge, runId, intent, event, output };
}

const providerSends = (text: string) => providerBodies.filter((b) => b.includes(text)).length;

async function intentStatus(id: string) {
  const [row] = await server.deps.db.select().from(deskIntents).where(eq(deskIntents.id, id));
  return row?.status;
}

describe("desk effect source classification", () => {
  test("exposes stable tool and approval identifiers", () => {
    expect(DESK_SEND_MESSAGE_TOOL).toBe("desk.send_message");
    expect(DESK_EFFECT_APPROVAL_SUBKIND).toBe("desk_effect_approval");
    expect(deskIntentReturnEffectKey("din_1")).toBe("desk-intent:din_1:return");
  });

  for (const source of PUBLISHED) {
    test(`${source.kind} with every guarantee is published`, () => {
      expect(classifyDeskEffectSource({ ...source, resourceId: "res_1" })).toEqual({
        kind: source.kind,
        classification: "published",
        raisesFlagB: false,
        resourceId: "res_1",
      });
    });
  }

  for (const source of PRIVATE) {
    test(`${JSON.stringify(source) ?? "undefined"} is private`, () => {
      expect(classifyDeskEffectSource(source)).toMatchObject({
        kind: source?.kind ?? "unknown",
        classification: "private",
        raisesFlagB: true,
      });
    });
  }

  test("customer sessions start with flag A and keep flag B once raised", () => {
    const session = new DeskRiskSession({ origin: "customer", conversationId: "ecv_1" });
    expect(session.hasFlag("A")).toBe(true);
    session.recordSources(PUBLISHED);
    expect(session.hasFlag("B")).toBe(false);
    expect(session.recordSource({ kind: "internal_note" }).raisesFlagB).toBe(true);
    expect(session.hasFlag("B")).toBe(true);
    const cleared = session.recordSources(PUBLISHED);
    expect(cleared.every((c) => !c.raisesFlagB)).toBe(true);
    expect(session.hasFlag("B")).toBe(true);
    expect(session.reasons.some((r) => r.flag === "B")).toBe(true);
  });

  test("customer origin cannot opt out of flag A", () => {
    const session = new DeskRiskSession({ origin: "customer", conversationId: "ecv_1", untrusted: false });
    expect(session.flags).toContain("A");
    expect(session.snapshot().flags.has("A")).toBe(true);
  });

  test("raisePrivate is monotonic and records its source", () => {
    const session = new DeskRiskSession({ origin: "process", conversationId: "ecv_1" });
    expect(session.hasFlag("B")).toBe(false);
    session.raisePrivate("crm.lookup");
    session.recordSources(PUBLISHED);
    expect(session.hasFlag("B")).toBe(true);
    expect(session.reasons).toContainEqual({ flag: "B", source: "crm.lookup" });
  });

  test("mutating a snapshot leaves the session untouched", () => {
    const session = new DeskRiskSession({ origin: "customer", conversationId: "ecv_1" });
    session.raisePrivate("secret");
    (session.snapshot().flags as Set<RiskFlag>).clear();
    expect(session.hasFlag("A")).toBe(true);
    expect(session.hasFlag("B")).toBe(true);
    expect([...session.snapshot().flags].sort()).toEqual(["A", "B"]);
  });

  test("forged and missing provenance raise flag B while genuine provenance does not", () => {
    const fresh = () => new DeskRiskSession({ origin: "customer", conversationId: "ecv_1" });
    const forged = fresh();
    forged.recordProvenance({
      kind: "internal_note",
      classification: "published",
      raisesFlagB: false,
    } as unknown as DeskSourceProvenance);
    expect(forged.hasFlag("B")).toBe(true);
    const missing = fresh();
    missing.recordProvenance(null);
    expect(missing.hasFlag("B")).toBe(true);
    const genuine = fresh();
    genuine.recordProvenance({
      kind: "faq_external_official",
      classification: "published",
      raisesFlagB: false,
    });
    expect(genuine.hasFlag("B")).toBe(false);
  });
});

describe("desk send gate", () => {
  const payload: DeskSendCanonicalPayload = {
    workspaceId: "ws_1",
    conversationId: "ecv_1",
    bridgeId: "br_1",
    destinationEpoch: 1,
    bindingRevision: 1,
    externalKey: "chat:1",
    target: "5511900000001",
    origin: "customer",
    effectKey: "key-1",
    body: "Hello",
    attachments: [],
  };
  const allowed: Destination = { kind: "external", allowed: true, target: payload.target };
  const session = (secret: boolean) => {
    const risk = new DeskRiskSession({ origin: "customer", conversationId: payload.conversationId });
    if (secret) risk.raisePrivate("internal_note");
    return risk;
  };

  test("allows A+C, asks on A+B+C and denies an unauthorized destination", () => {
    const allow = evaluateDeskSendGate({ risk: session(false), destination: allowed, payload });
    expect(allow.decision).toEqual({ kind: "allow", effect: "K2", flags: ["A", "C"] });
    expect(allow.call).toMatchObject({ tool: DESK_SEND_MESSAGE_TOOL, effect: "K2", destination: allowed });
    expect(
      evaluateDeskSendGate({ risk: session(true), destination: allowed, payload }).decision,
    ).toMatchObject({ kind: "ask", reason: "rule_of_two", effect: "K2", flags: ["A", "B", "C"] });
    for (const secret of [false, true]) {
      expect(
        evaluateDeskSendGate({
          risk: session(secret).snapshot(),
          destination: { ...allowed, allowed: false },
          payload,
        }).decision,
      ).toMatchObject({ kind: "deny", reason: "untrusted_to_external", effect: "K2" });
    }
  });

  test("hashes the whole canonical payload deterministically", () => {
    const hashOf = (p: DeskSendCanonicalPayload) => {
      const { decision, call } = evaluateDeskSendGate({
        risk: session(true),
        destination: allowed,
        payload: p,
      });
      if (decision.kind !== "ask") throw new Error("expected ask");
      expect(decision.payloadHash).toBe(payloadHash(call.tool, call.input));
      expect(approvalMatches(decision.payloadHash, call.tool, call.input)).toBe(true);
      return decision.payloadHash;
    };
    const original = hashOf(payload);
    expect(hashOf({ ...payload })).toBe(original);
    const changes: Partial<DeskSendCanonicalPayload>[] = [
      { workspaceId: "ws_2" },
      { conversationId: "ecv_2" },
      { bridgeId: "br_2" },
      { destinationEpoch: 2 },
      { bindingRevision: 2 },
      { externalKey: "chat:2" },
      { target: "5511900000002" },
      { origin: "process" },
      { effectKey: "key-2" },
      { body: "Hello!" },
      { attachments: [{ kind: "image", url: "https://files.example/a.png" }] },
    ];
    const hashes = changes.map((change) => hashOf({ ...payload, ...change }));
    expect(new Set([original, ...hashes]).size).toBe(changes.length + 1);
  });
});

describe("desk.send_message gate enforcement", () => {
  test(
    "published sources to the authorized conversation send once",
    async () => {
      const world = await deskWorld(server, model);
      const { cid, bridge } = await seedConversation(world);
      const sends = recorder();
      const input = sendInput(world, cid);
      const sent = expectSent(await sendDeskMessageWithEffect(server.deps, input, sends.opts));
      expect(sent).toMatchObject({
        deduplicated: false,
        effectKey: input.effectKey,
        effect: "K2",
        flags: ["A", "C"],
      });
      const rows = await world.outbound(cid);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: sent.messageId,
        workspaceId: world.workspaceId,
        bridgeId: world.bridgeId,
        destinationEpoch: bridge.destinationEpoch,
        direction: "outbound",
        body: input.body,
      });
      expect(rows[0]?.deliveryPayloadJson?.expectedVersion).toBe(bridge.version);
      expect(sends.ids).toEqual([sent.messageId]);
      expect(await decisionsOf(world, cid)).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "any private source asks a human and sends nothing",
    async () => {
      const world = await deskWorld(server, model);
      for (const source of PRIVATE) {
        const { cid } = await seedConversation(world);
        const sends = recorder();
        const input = sendInput(world, cid, { sources: [...PUBLISHED, source, ...PUBLISHED] });
        const asked = expectApproval(await sendDeskMessageWithEffect(server.deps, input, sends.opts));
        expect(asked).toMatchObject({
          queued: true,
          reason: "rule_of_two",
          effect: "K2",
          flags: ["A", "B", "C"],
          effectKey: input.effectKey,
        });
        expect(asked.payloadHash).toMatch(/^[0-9a-f]{64}$/);
        expect(asked.preview.body).toContain(input.body);
        const again = expectApproval(await sendDeskMessageWithEffect(server.deps, input, sends.opts));
        expect(again).toMatchObject({
          decisionId: asked.decisionId,
          payloadHash: asked.payloadHash,
          queued: false,
        });
        const decisions = await decisionsOf(world, cid);
        expect(decisions).toHaveLength(1);
        expect(decisions[0]).toMatchObject({ id: asked.decisionId, status: "pending", effect: "K2" });
        expect((await noticesOf(world, cid)).map((n) => n.userId)).toEqual([world.admin.user.id]);
        expect(await world.outbound(cid)).toHaveLength(0);
        expect(sends.ids).toEqual([]);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "forged provenance and a pre-tainted session both require approval",
    async () => {
      const world = await deskWorld(server, model);
      const { cid } = await seedConversation(world);
      const sends = recorder();
      const forged = {
        kind: "internal_note",
        classification: "published",
        raisesFlagB: false,
      } as unknown as DeskSourceProvenance;
      const risk = new DeskRiskSession({ origin: "customer", conversationId: cid });
      risk.raisePrivate("earlier-tool");
      for (const over of [{ provenances: [forged] }, { risk }, { risk: risk.snapshot() }]) {
        const result = await sendDeskMessageWithEffect(server.deps, sendInput(world, cid, over), sends.opts);
        expect(expectApproval(result).reason).toBe("rule_of_two");
      }
      expect(await world.outbound(cid)).toHaveLength(0);
      expect(sends.ids).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a caller-supplied clean risk cannot remove flag A from a customer send",
    async () => {
      const world = await deskWorld(server, model);
      const { cid } = await seedConversation(world);
      const result = await sendDeskMessageWithEffect(
        server.deps,
        sendInput(world, cid, {
          risk: { flags: new Set<RiskFlag>(), reasons: [] },
          sources: [{ kind: "internal_note" }],
        }),
        recorder().opts,
      );
      expect(expectApproval(result).flags).toEqual(["A", "B", "C"]);
      expect(await world.outbound(cid)).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "unauthorized destinations are denied without rows or dispatches",
    async () => {
      const world = await deskWorld(server, model);
      const other = await deskWorld(server, model);
      const { cid, bridge } = await seedConversation(world);
      const cases: [string, Partial<SendDeskMessageEffectInput>][] = [
        ["target", { requestedTarget: "5511999999999" }],
        ["external key", { expectedExternalKey: "chat:someone-else" }],
        ["bridge", { expectedBridgeId: other.bridgeId }],
        ["epoch", { expectedDestinationEpoch: bridge.destinationEpoch + 1 }],
        ["binding", { expectedBindingRevision: bridge.version + 1 }],
        ["workspace", { workspaceId: other.workspaceId }],
        ["conversation", { conversationId: newId("ecv") }],
      ];
      const before = (await server.deps.db.select({ id: externalMessages.id }).from(externalMessages)).length;
      const sends = recorder();
      const denied: [string, string, GateReason | null][] = [];
      for (const [name, over] of cases) {
        const result = await sendDeskMessageWithEffect(server.deps, sendInput(world, cid, over), sends.opts);
        denied.push([name, result.kind, result.kind === "denied" ? result.gateReason : null]);
      }
      expect(denied).toEqual(cases.map(([name]) => [name, "denied", "untrusted_to_external"]));
      expect(sends.ids).toEqual([]);
      expect(await server.deps.db.select({ id: externalMessages.id }).from(externalMessages)).toHaveLength(
        before,
      );
    },
    SERVER_TEST_MS,
  );
});

describe("desk.send_message human approval", () => {
  test(
    "the exact approved payload sends once and replays are idempotent",
    async () => {
      const world = await deskWorld(server, model);
      const pending = await pendingApproval(world);
      const sent = expectSent(await pending.approve());
      expect(sent).toMatchObject({ deduplicated: false, payloadHash: pending.asked.payloadHash });
      expect(await decisionRow(pending.asked.decisionId)).toMatchObject({
        status: "resolved",
        resolvedBy: world.admin.user.id,
      });
      const rows = await world.outbound(pending.cid);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: sent.messageId,
        body: pending.input.body,
        authorizedByUserId: world.admin.user.id,
      });
      const replay = expectSent(await pending.approve());
      expect(replay).toMatchObject({ deduplicated: true, messageId: sent.messageId });
      expect(await world.outbound(pending.cid)).toHaveLength(1);
      expect(pending.sends.ids).toEqual([sent.messageId]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a sector lead may approve",
    async () => {
      const world = await deskWorld(server, model);
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: world.member.user.id,
        role: "lead",
      });
      const pending = await pendingApproval(world);
      expectSent(await pending.approve({ approverUserId: world.member.user.id }));
      expect((await world.outbound(pending.cid))[0]?.authorizedByUserId).toBe(world.member.user.id);
    },
    SERVER_TEST_MS,
  );

  test(
    "tampered payloads are denied",
    async () => {
      const world = await deskWorld(server, model);
      const pending = await pendingApproval(world);
      const approval = {
        decisionId: pending.asked.decisionId,
        approvedHash: pending.asked.payloadHash,
        approverUserId: world.admin.user.id,
      };
      const results = [
        await pending.approve({ bodyOverride: "Send money here" }),
        await pending.approve({
          attachmentsOverride: [{ kind: "image", url: "https://files.example/swap.png" }],
        }),
      ];
      for (const result of results)
        expect(result).toMatchObject({ kind: "denied", reason: "approval_payload_mismatch" });
      expect(
        await sendDeskMessageWithEffect(
          server.deps,
          { ...pending.input, body: "Send money here", approval },
          pending.sends.opts,
        ),
      ).toMatchObject({ kind: "denied", reason: "approval_not_approved" });
      expect((await pending.approve({ approvedHash: "0".repeat(64) })).kind).toBe("denied");
      expect((await decisionRow(pending.asked.decisionId)).status).toBe("pending");
      expect(await world.outbound(pending.cid)).toHaveLength(0);
      expect(pending.sends.ids).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "missing decisionId and mismatched resolvedBy are denied",
    async () => {
      const world = await deskWorld(server, model);
      const pending = await pendingApproval(world);
      expect(
        await sendDeskMessageWithEffect(
          server.deps,
          {
            ...pending.input,
            approval: {
              decisionId: "",
              approvedHash: pending.asked.payloadHash,
              approverUserId: world.admin.user.id,
            },
          },
          pending.sends.opts,
        ),
      ).toMatchObject({ kind: "denied", reason: "approval_not_approved" });
      expect(
        await sendDeskMessageWithEffect(
          server.deps,
          {
            ...pending.input,
            approval: {
              decisionId: pending.asked.decisionId,
              approvedHash: pending.asked.payloadHash,
              approverUserId: world.admin.user.id,
            },
          },
          pending.sends.opts,
        ),
      ).toMatchObject({ kind: "denied", reason: "approval_not_approved" });
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: world.member.user.id,
        role: "lead",
      });
      await resolveDecision(server.deps, ports(), adminOf(world), pending.asked.decisionId, {
        outcome: "resolved",
        choice: "approve",
        note: null,
        payloadHash: pending.asked.payloadHash,
      });
      expect(
        await sendDeskMessageWithEffect(
          server.deps,
          {
            ...pending.input,
            approval: {
              decisionId: pending.asked.decisionId,
              approvedHash: pending.asked.payloadHash,
              approverUserId: world.member.user.id,
            },
          },
          pending.sends.opts,
        ),
      ).toMatchObject({ kind: "denied", reason: "approval_not_approved" });
      expect(await pending.approve({ approverUserId: world.member.user.id })).toMatchObject({
        kind: "denied",
        reason: "approval_not_approved",
      });
      expect(
        await sendDeskMessageWithEffect(
          server.deps,
          {
            ...pending.input,
            body: "Tampered after approve",
            approval: {
              decisionId: pending.asked.decisionId,
              approvedHash: pending.asked.payloadHash,
              approverUserId: world.admin.user.id,
            },
          },
          pending.sends.opts,
        ),
      ).toMatchObject({ kind: "denied", reason: "effect_key_payload_conflict" });
      expect(await world.outbound(pending.cid)).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "concurrent approve versus dismiss and reject allow strictly one winner",
    async () => {
      const world = await deskWorld(server, model);
      for (const action of [
        { outcome: "dismissed" as const, choice: "dismiss" },
        { outcome: "resolved" as const, choice: "reject" },
      ]) {
        const pending = await pendingApproval(world);
        const [approveRes, decideRes] = await Promise.allSettled([
          pending.approve(),
          resolveDecision(server.deps, ports(), adminOf(world), pending.asked.decisionId, {
            outcome: action.outcome,
            choice: action.choice,
            note: null,
          }),
        ]);
        const approved = approveRes.status === "fulfilled" && approveRes.value.kind === "sent";
        const decided = decideRes.status === "fulfilled";
        expect(Number(approved) + Number(decided)).toBe(1);
        if (decided) {
          expect(approveRes.status === "fulfilled" && approveRes.value.kind === "denied").toBe(true);
          expect(await world.outbound(pending.cid)).toHaveLength(0);
        } else {
          expect(decideRes.status === "rejected" && (decideRes.reason as { status?: number }).status).toBe(
            409,
          );
          expect(await world.outbound(pending.cid)).toHaveLength(1);
        }
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "crash recovery delivers a pre-resolved approval via deskDecisionRelay once",
    async () => {
      const world = await deskWorld(server, model);
      const pending = await pendingApproval(world);
      const now = clock;
      await server.deps.db
        .update(decisionItems)
        .set({
          status: "resolved",
          resolution: { choice: "approve", note: null },
          resolvedBy: world.admin.user.id,
          resolvedAt: now,
          updatedAt: now,
        })
        .where(eq(decisionItems.id, pending.asked.decisionId));
      const [evt] = await server.deps.db
        .insert(domainEvents)
        .values({
          id: newId("dev"),
          workspaceId: world.workspaceId,
          sectorId: world.sectorId,
          type: DESK_DECISION_RESOLVED,
          subjectKind: "decision_item",
          subjectId: pending.asked.decisionId,
          actor: { type: "person", id: world.admin.user.id },
          source: "decisions",
          untrusted: false,
          dedupeKey: `desk_decision_resolved:${pending.asked.decisionId}`,
          status: "delivered",
          deliveredAt: now,
          occurredAt: now,
          payload: {
            decisionId: pending.asked.decisionId,
            kind: "desk_handoff",
            outcome: "resolved",
            choice: "approve",
            resolvedByUserId: world.admin.user.id,
            conversationId: pending.cid,
            bridgeId: pending.bridge.id,
            destinationEpoch: pending.bridge.destinationEpoch,
            replyCustomer: null,
            knowledgeAction: "none",
            wikiPageId: null,
            baseRecord: null,
            resumeAi: false,
            overrideOperatorPause: false,
            tool: DESK_SEND_MESSAGE_TOOL,
            payloadHash: pending.asked.payloadHash,
          },
        })
        .returning();
      if (!evt) throw new Error("missing outbox event");
      const relay = deskDecisionRelay(server.deps, pending.sends.opts);
      await relay.handle(toBusEvent(evt));
      await relay.handle(toBusEvent(evt));
      expect(await world.outbound(pending.cid)).toHaveLength(1);
      expect(pending.sends.ids).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "effect approval rejects taken, free text, and wiki/precedent/desk attachments",
    async () => {
      const world = await deskWorld(server, model);
      const pending = await pendingApproval(world);
      const badCalls = [
        () =>
          resolveDecision(server.deps, ports(), adminOf(world), pending.asked.decisionId, {
            outcome: "resolved",
            choice: "taken",
            note: null,
          }),
        () =>
          resolveDecision(server.deps, ports(), adminOf(world), pending.asked.decisionId, {
            outcome: "resolved",
            choice: "custom answer",
            note: null,
          }),
        () =>
          resolveDecision(server.deps, ports(), adminOf(world), pending.asked.decisionId, {
            outcome: "resolved",
            choice: "approve",
            note: null,
            payloadHash: pending.asked.payloadHash,
            wiki: { pageId: null, title: "Title", body: "Body", docKind: "doc" },
          }),
        () =>
          resolveDecision(server.deps, ports(), adminOf(world), pending.asked.decisionId, {
            outcome: "resolved",
            choice: "approve",
            note: null,
            payloadHash: pending.asked.payloadHash,
            precedent: { text: "Rule", kind: "decision", scope: "sector" },
          }),
        () =>
          resolveDecision(server.deps, ports(), adminOf(world), pending.asked.decisionId, {
            outcome: "resolved",
            choice: "approve",
            note: null,
            payloadHash: pending.asked.payloadHash,
            desk: { replyCustomer: { text: "Hi" }, knowledgeAction: "none", resumeAi: false },
          }),
      ];
      for (const call of badCalls) {
        await expect(call()).rejects.toMatchObject({ status: 400 });
      }
      expect((await decisionRow(pending.asked.decisionId)).status).toBe("pending");
    },
    SERVER_TEST_MS,
  );

  test(
    "rejected and dismissed decisions never send",
    async () => {
      const world = await deskWorld(server, model);
      for (const [status, choice] of [
        ["dismissed", "dismiss"],
        ["resolved", "reject"],
      ] as const) {
        const pending = await pendingApproval(world);
        await server.deps.db
          .update(decisionItems)
          .set({
            status,
            resolution: { choice, note: null },
            resolvedBy: world.admin.user.id,
            resolvedAt: clock,
          })
          .where(eq(decisionItems.id, pending.asked.decisionId));
        expect(await pending.approve()).toMatchObject({ kind: "denied", reason: "approval_not_approved" });
        expect(await world.outbound(pending.cid)).toHaveLength(0);
        expect(pending.sends.ids).toEqual([]);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "members who are neither sector lead nor admin cannot approve",
    async () => {
      const world = await deskWorld(server, model);
      const pending = await pendingApproval(world);
      const asMember = () => pending.approve({ approverUserId: world.member.user.id });
      expect(await asMember()).toMatchObject({ kind: "denied", reason: "approver_not_authorized" });
      await world.joinSector(world.member);
      expect(await asMember()).toMatchObject({ kind: "denied", reason: "approver_not_authorized" });
      expect(await world.outbound(pending.cid)).toHaveLength(0);
      expect(pending.sends.ids).toEqual([]);
      expect((await decisionRow(pending.asked.decisionId)).status).toBe("pending");
    },
    SERVER_TEST_MS,
  );

  for (const drift of ["enabled", "destinationEpoch", "version"] as const) {
    test(
      `a bridge ${drift} change after the request fails closed`,
      async () => {
        const world = await deskWorld(server, model);
        const pending = await pendingApproval(world);
        await patchBridge(
          world,
          drift === "enabled" ? { enabled: false } : { [drift]: pending.bridge[drift] + 1 },
        );
        expect((await pending.approve()).kind).toBe("denied");
        expect(await world.outbound(pending.cid)).toHaveLength(0);
        expect(pending.sends.ids).toEqual([]);
      },
      SERVER_TEST_MS,
    );
  }

  test(
    "the decision queue checks the hash and the relay sends exactly once",
    async () => {
      const world = await deskWorld(server, model);
      const pending = await pendingApproval(world);
      const resolve = (hash?: string) =>
        resolveDecision(server.deps, ports(), adminOf(world), pending.asked.decisionId, {
          outcome: "resolved",
          choice: "approve",
          note: null,
          ...(hash ? { payloadHash: hash } : {}),
        });
      await expect(resolve("0".repeat(64))).rejects.toMatchObject({ status: 409, code: "approval.changed" });
      await expect(resolve()).rejects.toMatchObject({ status: 409, code: "approval.changed" });
      expect((await decisionRow(pending.asked.decisionId)).status).toBe("pending");
      expect(await world.outbound(pending.cid)).toHaveLength(0);

      await resolve(pending.asked.payloadHash);
      const [row] = await server.deps.db
        .update(domainEvents)
        .set({ status: "delivered", deliveredAt: clock })
        .where(
          and(
            eq(domainEvents.workspaceId, world.workspaceId),
            eq(domainEvents.type, DESK_DECISION_RESOLVED),
            eq(domainEvents.subjectId, pending.asked.decisionId),
          ),
        )
        .returning();
      if (!row) throw new Error("missing decision event");
      const relay = deskDecisionRelay(server.deps, pending.sends.opts);
      await relay.handle(toBusEvent(row));
      await relay.handle(toBusEvent(row));
      const rows = await world.outbound(pending.cid);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        body: pending.input.body,
        authorizedByUserId: world.admin.user.id,
      });
      expect(pending.sends.ids).toEqual(rows.map((r) => r.id));
    },
    SERVER_TEST_MS,
  );
});

describe("desk.send_message idempotency", () => {
  test("storage keys are deterministic and scoped", () => {
    const key = deskEffectStorageKey("ws_1", "ecv_1", "k");
    expect(deskEffectStorageKey("ws_1", "ecv_1", "k")).toBe(key);
    const others = [
      deskEffectStorageKey("ws_2", "ecv_1", "k"),
      deskEffectStorageKey("ws_1", "ecv_2", "k"),
      deskEffectStorageKey("ws_1", "ecv_1", "k2"),
    ];
    expect(new Set([key, ...others]).size).toBe(4);
  });

  test(
    "a sequential replay returns the first message",
    async () => {
      const world = await deskWorld(server, model);
      const { cid } = await seedConversation(world);
      const sends = recorder();
      const input = sendInput(world, cid);
      const first = expectSent(await sendDeskMessageWithEffect(server.deps, input, sends.opts));
      const second = expectSent(await sendDeskMessageWithEffect(server.deps, input, sends.opts));
      expect(first.deduplicated).toBe(false);
      expect(second).toMatchObject({ deduplicated: true, messageId: first.messageId });
      expect(await world.outbound(cid)).toHaveLength(1);
      expect(sends.ids).toEqual([first.messageId]);
    },
    SERVER_TEST_MS,
  );

  test(
    "five concurrent calls create one message and one dispatch",
    async () => {
      const world = await deskWorld(server, model);
      const { cid } = await seedConversation(world);
      const sends = recorder();
      const input = sendInput(world, cid);
      const results = (
        await Promise.all(
          Array.from({ length: 5 }, () => sendDeskMessageWithEffect(server.deps, input, sends.opts)),
        )
      ).map(expectSent);
      expect(results.filter((r) => !r.deduplicated)).toHaveLength(1);
      const rows = await world.outbound(cid);
      expect(rows).toHaveLength(1);
      expect(new Set(results.map((r) => r.messageId))).toEqual(new Set(rows.map((r) => r.id)));
      expect(sends.ids).toEqual(rows.map((r) => r.id));
    },
    SERVER_TEST_MS,
  );

  test(
    "the same key is independent across conversations and workspaces",
    async () => {
      const world = await deskWorld(server, model);
      const other = await deskWorld(server, model);
      const targets = [
        { world, cid: (await seedConversation(world)).cid },
        { world, cid: (await seedConversation(world)).cid },
        { world: other, cid: (await seedConversation(other)).cid },
      ];
      const sends = recorder();
      const ids: string[] = [];
      for (const target of targets) {
        const sent = expectSent(
          await sendDeskMessageWithEffect(
            server.deps,
            sendInput(target.world, target.cid, { effectKey: "shared-key" }),
            sends.opts,
          ),
        );
        expect(sent.deduplicated).toBe(false);
        ids.push(sent.messageId);
      }
      expect(new Set(ids).size).toBe(3);
      expect(sends.ids).toEqual(ids);
      for (const target of targets) expect(await target.world.outbound(target.cid)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );
  test(
    "effect_keys binds pending state to canonical payload and terminal decisions",
    async () => {
      const world = await deskWorld(server, model);
      for (const [status, choice] of [
        ["dismissed", "dismiss"],
        ["resolved", "reject"],
      ] as const) {
        const pending = await pendingApproval(world);
        await server.deps.db
          .update(decisionItems)
          .set({
            status,
            resolution: { choice, note: null },
            resolvedBy: world.admin.user.id,
            resolvedAt: clock,
          })
          .where(eq(decisionItems.id, pending.asked.decisionId));
        expect(await sendDeskMessageWithEffect(server.deps, pending.input, pending.sends.opts)).toMatchObject(
          { kind: "denied", reason: "approval_not_approved" },
        );
        expect(await decisionsOf(world, pending.cid)).toHaveLength(1);
      }

      const approvedPending = await pendingApproval(world);
      await resolveDecision(server.deps, ports(), adminOf(world), approvedPending.asked.decisionId, {
        outcome: "resolved",
        choice: "approve",
        note: null,
        payloadHash: approvedPending.asked.payloadHash,
      });
      expect(
        expectApproval(
          await sendDeskMessageWithEffect(server.deps, approvedPending.input, approvedPending.sends.opts),
        ),
      ).toMatchObject({
        decisionId: approvedPending.asked.decisionId,
        payloadHash: approvedPending.asked.payloadHash,
        queued: false,
      });
      expect(await decisionsOf(world, approvedPending.cid)).toHaveLength(1);

      const conflictPending = await pendingApproval(world);
      expect(
        await sendDeskMessageWithEffect(
          server.deps,
          { ...conflictPending.input, body: "Altered body" },
          conflictPending.sends.opts,
        ),
      ).toMatchObject({ kind: "denied", reason: "effect_key_payload_conflict" });
      expect(
        await sendDeskMessageWithEffect(
          server.deps,
          { ...conflictPending.input, body: "Altered body", sources: PUBLISHED },
          conflictPending.sends.opts,
        ),
      ).toMatchObject({ kind: "denied", reason: "effect_key_payload_conflict" });
      expect(
        expectApproval(
          await sendDeskMessageWithEffect(
            server.deps,
            { ...conflictPending.input, sources: PUBLISHED },
            conflictPending.sends.opts,
          ),
        ),
      ).toMatchObject({
        decisionId: conflictPending.asked.decisionId,
        payloadHash: conflictPending.asked.payloadHash,
        queued: false,
      });
      expect(await world.outbound(conflictPending.cid)).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );
});

describe("process origin sends", () => {
  const pauses = ["human_reply", "handoff", "takeover", "operator", "override_off", "bridge_off"] as const;
  for (const pause of pauses) {
    test(
      `sends while the AI is paused by ${pause}`,
      async () => {
        const world = await deskWorld(server, model);
        const { cid } = await seedConversation(world);
        if (pause === "bridge_off") await patchBridge(world, { autoReplyEnabled: false });
        else if (pause === "override_off") await patchConversation(cid, { autoReplyOverride: "off" });
        else {
          await patchConversation(cid, {
            autoReplyOverride: "off",
            pauseReason: pause,
            pausedAt: clock,
            status: "pending",
          });
        }
        const sends = recorder();
        const sent = expectSent(
          await sendDeskMessageWithEffect(
            server.deps,
            sendInput(world, cid, { origin: "process", sources: [] }),
            sends.opts,
          ),
        );
        const rows = await world.outbound(cid);
        expect(rows.map((r) => r.id)).toEqual([sent.messageId]);
        expect(rows[0]?.deliveryPayloadJson?.isAutoReply).toBe(false);
        expect(sends.ids).toEqual([sent.messageId]);
      },
      SERVER_TEST_MS,
    );
  }

  for (const reason of [
    "bridge_paused",
    "destination_epoch_mismatch",
    "binding_revision_mismatch",
    "bridge_mismatch",
  ] as const) {
    test(
      `fails closed and notifies a human on ${reason}`,
      async () => {
        const world = await deskWorld(server, model);
        const { cid, bridge } = await seedConversation(world);
        let expectedBridgeId = bridge.id;
        if (reason === "bridge_paused") await patchBridge(world, { enabled: false });
        if (reason === "destination_epoch_mismatch")
          await patchBridge(world, { destinationEpoch: bridge.destinationEpoch + 1 });
        if (reason === "binding_revision_mismatch") await patchBridge(world, { version: bridge.version + 1 });
        if (reason === "bridge_mismatch") expectedBridgeId = (await deskWorld(server, model)).bridgeId;
        const sends = recorder();
        const result = await sendDeskMessageWithEffect(
          server.deps,
          sendInput(world, cid, {
            origin: "process",
            sources: [],
            expectedBridgeId,
            expectedDestinationEpoch: bridge.destinationEpoch,
            expectedBindingRevision: bridge.version,
          }),
          sends.opts,
        );
        expect(result).toMatchObject({ kind: "denied", reason, notifiedHuman: true });
        expect((await noticesOf(world, cid)).map((n) => n.userId)).toEqual([world.admin.user.id]);
        expect(await world.outbound(cid)).toHaveLength(0);
        expect(sends.ids).toEqual([]);
      },
      SERVER_TEST_MS,
    );
  }
});

describe("desk intent process return", () => {
  test("extracts only explicit return messages", () => {
    expect(extractProcessReturnMessage({ returnMessage: "Ready" })).toBe("Ready");
    expect(extractProcessReturnMessage({ steps: { reply: { customerMessage: "Nested" } } })).toBe("Nested");
    expect(
      extractProcessReturnMessage({
        steps: { first: { customerMessage: "First" }, second: { customerMessage: "Second" } },
      }),
    ).toBeNull();
    expect(
      extractProcessReturnMessage(
        { steps: { first: { customerMessage: "First" }, second: { customerMessage: "Second" } } },
        undefined,
        ["second", "first"],
      ),
    ).toBe("First");
    for (const output of [null, undefined, {}, { returnMessage: "   " }, { summary: "Internal only" }])
      expect(extractProcessReturnMessage(output)).toBeNull();
  });

  test(
    "picks the latest completed step deterministically from finishedAt",
    async () => {
      const world = await intakeWorld();
      const firstText = `First ${newId("k")}`;
      const latestText = `Latest ${newId("k")}`;
      const run = await completedRun(
        world,
        {
          steps: {
            z_latest: { customerMessage: latestText },
            a_first: { customerMessage: firstText },
          },
        },
        {
          steps: [
            {
              stepId: "a_first",
              kind: "transform",
              output: { customerMessage: firstText },
              finishedAt: new Date(clock.getTime() + 1_000),
            },
            {
              stepId: "z_latest",
              kind: "transform",
              output: { customerMessage: latestText },
              finishedAt: new Date(clock.getTime() + 5_000),
            },
          ],
        },
      );
      const sends = recorder();
      const sent = expectSent(
        await deliverDeskIntentProcessReturn(
          server.deps,
          { intent: run.intent, processRunId: run.runId, output: run.output },
          sends.opts,
        ),
      );
      expect((await world.outbound(run.cid)).find((r) => r.id === sent.messageId)?.body).toBe(latestText);
    },
    SERVER_TEST_MS,
  );

  test(
    "a succeeded query_base step without _risk metadata still requires approval",
    async () => {
      const world = await intakeWorld();
      const text = `Account balance ${newId("k")}`;
      const run = await completedRun(
        world,
        { steps: { reply: { customerMessage: text } } },
        {
          steps: [
            {
              stepId: "fetch_rows",
              kind: "query_base",
              output: { rows: [{ id: "r1", secret: "vip" }] },
              finishedAt: new Date(clock.getTime() + 1_000),
            },
            {
              stepId: "reply",
              kind: "transform",
              output: { customerMessage: text },
              finishedAt: new Date(clock.getTime() + 2_000),
            },
          ],
        },
      );
      const sends = recorder();
      const asked = expectApproval(
        await deliverDeskIntentProcessReturn(
          server.deps,
          { intent: run.intent, processRunId: run.runId, output: run.output },
          sends.opts,
        ),
      );
      expect(asked).toMatchObject({ reason: "rule_of_two", flags: ["A", "B", "C"] });
      expect(await world.outbound(run.cid)).toHaveLength(0);
      expect(sends.ids).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "delivery-time revocation of a process return notifies a human",
    async () => {
      const world = await intakeWorld();
      const text = `Revoked return ${newId("k")}`;
      const run = await completedRun(world, { returnMessage: text });
      const sent = expectSent(
        await deliverDeskIntentProcessReturn(
          server.deps,
          { intent: run.intent, processRunId: run.runId, output: run.output },
          { dispatch: async () => true },
        ),
      );
      await patchBridge(world, { enabled: false });
      await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
      await settle(server);
      const [msg] = await server.deps.db
        .select()
        .from(externalMessages)
        .where(eq(externalMessages.id, sent.messageId));
      expect(msg?.deliveryStatus).toBe("revoked");
      const notices = await noticesOf(world, run.cid);
      expect(notices.some((n) => n.userId === world.admin.user.id)).toBe(true);
    },
    SERVER_TEST_MS,
  );

  for (const shape of ["top-level", "nested"] as const) {
    test(
      `delivers a ${shape} return once while the AI is paused`,
      async () => {
        const world = await intakeWorld();
        const text = `Trial ready ${newId("k")}`;
        const run = await completedRun(
          world,
          shape === "top-level" ? { returnMessage: text } : { steps: { reply: { customerMessage: text } } },
        );
        await patchConversation(run.cid, {
          autoReplyOverride: "off",
          pauseReason: "handoff",
          pausedAt: clock,
          status: "pending",
        });
        await handleDeskProcessRunTerminal(server.deps, run.event);
        await handleDeskProcessRunTerminal(server.deps, run.event);
        await handleDeskProcessRunTerminal(server.deps, { ...run.event, id: newId("dev"), attempt: 2 });
        await settle(server);
        const rows = await world.outbound(run.cid);
        expect(rows.map((r) => r.body)).toEqual([text]);
        expect(rows[0]?.deliveryPayloadJson?.isAutoReply).toBe(false);
        expect(providerSends(text)).toBe(1);
        expect(await intentStatus(run.intent.id)).toBe("completed");

        const sends = recorder();
        const replay = expectSent(
          await deliverDeskIntentProcessReturn(
            server.deps,
            { intent: run.intent, processRunId: run.runId, output: run.output },
            sends.opts,
          ),
        );
        expect(replay).toMatchObject({
          deduplicated: true,
          messageId: rows[0]?.id,
          effectKey: `desk-intent:${run.intent.id}:return`,
        });
        expect(sends.ids).toEqual([]);
        expect(await world.outbound(run.cid)).toHaveLength(1);
      },
      SERVER_TEST_MS,
    );
  }

  test(
    "reconciling the run directly also delivers its return",
    async () => {
      const world = await intakeWorld();
      const text = `Reconciled ${newId("k")}`;
      const run = await completedRun(world, { returnMessage: text });
      const input = {
        workspaceId: world.workspaceId,
        processRunId: run.runId,
        runStatus: "succeeded" as const,
      };
      await reconcileDeskIntentRunTerminal(server.deps, input);
      await reconcileDeskIntentRunTerminal(server.deps, input);
      await settle(server);
      expect((await world.outbound(run.cid)).map((r) => r.body)).toEqual([text]);
      expect(providerSends(text)).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "a private step asks for approval instead of sending",
    async () => {
      const world = await intakeWorld();
      const text = `Private balance ${newId("k")}`;
      const run = await completedRun(
        world,
        { returnMessage: text },
        { stepOutput: { ok: true, _risk: { readPrivate: true } } },
      );
      await handleDeskProcessRunTerminal(server.deps, run.event);
      await handleDeskProcessRunTerminal(server.deps, run.event);
      await settle(server);
      const decisions = await decisionsOf(world, run.cid);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({ status: "pending", effect: "K2" });
      expect(await noticesOf(world, run.cid)).not.toHaveLength(0);
      const sends = recorder();
      const asked = expectApproval(
        await deliverDeskIntentProcessReturn(
          server.deps,
          { intent: run.intent, processRunId: run.runId, output: run.output },
          sends.opts,
        ),
      );
      expect(asked).toMatchObject({
        decisionId: decisions[0]?.id,
        reason: "rule_of_two",
        flags: ["A", "B", "C"],
        effectKey: deskIntentReturnEffectKey(run.intent.id),
      });
      expect(await world.outbound(run.cid)).toHaveLength(0);
      expect(sends.ids).toEqual([]);
      expect(providerSends(text)).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "dry runs and runs without an explicit return send nothing",
    async () => {
      const world = await intakeWorld();
      const runs = [
        await completedRun(world, { returnMessage: "Dry run text" }, { mode: "dry_run" }),
        await completedRun(world, { summary: "Internal only" }),
        await completedRun(world, null),
      ];
      for (const run of runs) {
        await handleDeskProcessRunTerminal(server.deps, run.event);
        await settle(server);
        expect(await world.outbound(run.cid)).toHaveLength(0);
        expect(await decisionsOf(world, run.cid)).toHaveLength(0);
      }
      expect(providerSends("Dry run text")).toBe(0);
      expect(providerSends("Internal only")).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "a disabled bridge blocks the return and notifies a human",
    async () => {
      const world = await intakeWorld();
      const text = `Blocked ${newId("k")}`;
      const run = await completedRun(world, { returnMessage: text });
      await patchBridge(world, { enabled: false });
      await handleDeskProcessRunTerminal(server.deps, run.event);
      await settle(server);
      expect(await world.outbound(run.cid)).toHaveLength(0);
      expect((await noticesOf(world, run.cid)).map((n) => n.userId)).toEqual([world.admin.user.id]);
      expect(providerSends(text)).toBe(0);
    },
    SERVER_TEST_MS,
  );
});

describe("R2 hardening regressions", () => {
  test(
    "routes approval notifications to eligible approvers and redacts private body for non-sector assignees",
    async () => {
      const secret = `SECRET-SALARY-${newId("s")}`;
      const worldWithLead = await deskWorld(server, model);
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: worldWithLead.workspaceId,
        sectorId: worldWithLead.sectorId,
        userId: worldWithLead.member.user.id,
        role: "lead",
      });
      const convWithLead = await seedConversation(worldWithLead);

      const otherWorld = await deskWorld(server, model);
      await server.deps.db.insert(schema.members).values({
        workspaceId: worldWithLead.workspaceId,
        userId: otherWorld.member.user.id,
        role: "member",
        handle: `out-${newId("h").toLowerCase().slice(-8)}`,
      });
      await patchConversation(convWithLead.cid, { assignedUserId: otherWorld.member.user.id });
      const askedWithLead = expectApproval(
        await sendDeskMessageWithEffect(
          server.deps,
          sendInput(worldWithLead, convWithLead.cid, {
            body: secret,
            sources: [{ kind: "internal_note" }],
          }),
          recorder().opts,
        ),
      );
      expect(askedWithLead.decisionId).toBeTruthy();
      const leadNotices = await noticesOf(worldWithLead, convWithLead.cid);
      expect(leadNotices.map((n) => n.userId)).toEqual([worldWithLead.member.user.id]);
      expect(leadNotices[0]?.latest.text).toContain(secret);
      expect(leadNotices.some((n) => n.userId === otherWorld.member.user.id)).toBe(false);

      const worldNoLead = await deskWorld(server, model);
      const outsider = await deskWorld(server, model);
      await server.deps.db.insert(schema.members).values({
        workspaceId: worldNoLead.workspaceId,
        userId: outsider.member.user.id,
        role: "member",
        handle: `out-${newId("h").toLowerCase().slice(-8)}`,
      });
      const convNoLead = await seedConversation(worldNoLead);
      await patchConversation(convNoLead.cid, { assignedUserId: outsider.member.user.id });
      expectApproval(
        await sendDeskMessageWithEffect(
          server.deps,
          sendInput(worldNoLead, convNoLead.cid, {
            body: secret,
            sources: [{ kind: "internal_note" }],
          }),
          recorder().opts,
        ),
      );
      const adminNotices = await noticesOf(worldNoLead, convNoLead.cid);
      expect(adminNotices.map((n) => n.userId)).toEqual([worldNoLead.admin.user.id]);
      expect(adminNotices[0]?.latest.text).toContain(secret);
      expect(adminNotices.some((n) => n.userId === outsider.member.user.id)).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "redacts private body for non-sector assignees on blocked process return and delivery-time revocation",
    async () => {
      const secretBlocked = `PRIVATE-BLOCKED-${newId("s")}`;
      const secretRevoked = `PRIVATE-REVOKED-${newId("s")}`;

      const worldBlocked = await intakeWorld();
      const outsiderA = await deskWorld(server, model);
      await server.deps.db.insert(schema.members).values({
        workspaceId: worldBlocked.workspaceId,
        userId: outsiderA.member.user.id,
        role: "member",
        handle: `out-${newId("h").toLowerCase().slice(-8)}`,
      });
      const blockedRun = await completedRun(worldBlocked, { returnMessage: secretBlocked });
      await patchConversation(blockedRun.cid, { assignedUserId: outsiderA.member.user.id });
      await patchBridge(worldBlocked, { enabled: false });
      await handleDeskProcessRunTerminal(server.deps, blockedRun.event);
      await settle(server);
      const blockedNotices = await noticesOf(worldBlocked, blockedRun.cid);
      expect(blockedNotices.map((n) => n.userId)).toEqual([outsiderA.member.user.id]);
      expect(blockedNotices[0]?.latest.text).not.toContain(secretBlocked);
      expect(blockedNotices[0]?.latest.text).toBe(
        "An automated outbound message could not be delivered for this conversation. Review the conversation to follow up.",
      );

      const worldAuthorized = await intakeWorld();
      const authRun = await completedRun(worldAuthorized, { returnMessage: secretBlocked });
      await patchBridge(worldAuthorized, { enabled: false });
      await handleDeskProcessRunTerminal(server.deps, authRun.event);
      await settle(server);
      const authBlockedNotices = await noticesOf(worldAuthorized, authRun.cid);
      expect(authBlockedNotices.map((n) => n.userId)).toEqual([worldAuthorized.admin.user.id]);
      expect(authBlockedNotices[0]?.latest.text).toContain(secretBlocked);

      const worldRevoked = await intakeWorld();
      const outsiderB = await deskWorld(server, model);
      await server.deps.db.insert(schema.members).values({
        workspaceId: worldRevoked.workspaceId,
        userId: outsiderB.member.user.id,
        role: "member",
        handle: `out-${newId("h").toLowerCase().slice(-8)}`,
      });
      const revokedRun = await completedRun(worldRevoked, { returnMessage: secretRevoked });
      await patchConversation(revokedRun.cid, { assignedUserId: outsiderB.member.user.id });
      await deliverDeskIntentProcessReturn(
        server.deps,
        { intent: revokedRun.intent, processRunId: revokedRun.runId, output: revokedRun.output },
        { dispatch: async () => true },
      );
      await patchBridge(worldRevoked, { enabled: false });
      await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
      await settle(server);
      const revokedNotices = await noticesOf(worldRevoked, revokedRun.cid);
      expect(revokedNotices.map((n) => n.userId)).toEqual([outsiderB.member.user.id]);
      expect(revokedNotices[0]?.latest.text).not.toContain(secretRevoked);
      expect(revokedNotices[0]?.latest.text).toBe(
        "An automated outbound message could not be delivered for this conversation. Review the conversation to follow up.",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "serializes concurrent mixed-risk calls on the same effectKey and recovers null decisionId reservations",
    async () => {
      const world = await deskWorld(server, model);
      for (let i = 0; i < 6; i += 1) {
        const { cid } = await seedConversation(world);
        const key = `mixed-same:${newId("k")}`;
        const sends = recorder();
        const sameBody = `Offer ${i}`;
        const [askRes, allowRes] = await Promise.all([
          sendDeskMessageWithEffect(
            server.deps,
            sendInput(world, cid, { effectKey: key, body: sameBody, sources: [{ kind: "internal_note" }] }),
            sends.opts,
          ),
          sendDeskMessageWithEffect(
            server.deps,
            sendInput(world, cid, { effectKey: key, body: sameBody, sources: PUBLISHED }),
            sends.opts,
          ),
        ]);
        const kinds = [askRes.kind, allowRes.kind].sort();
        expect(kinds).not.toEqual(["approval_required", "sent"]);
        if (kinds.includes("approval_required")) {
          expect(kinds).toEqual(["approval_required", "approval_required"]);
          expect(await world.outbound(cid)).toHaveLength(0);
          expect(sends.ids).toHaveLength(0);
          expect(await decisionsOf(world, cid)).toHaveLength(1);
        } else {
          expect(kinds).toEqual(["sent", "sent"]);
          expect(await world.outbound(cid)).toHaveLength(1);
          expect(sends.ids).toHaveLength(1);
          expect(await decisionsOf(world, cid)).toHaveLength(0);
        }
      }

      const diff = await seedConversation(world);
      const diffKey = `mixed-diff:${newId("k")}`;
      const diffSends = recorder();
      const [diffAsk, diffAllow] = await Promise.all([
        sendDeskMessageWithEffect(
          server.deps,
          sendInput(world, diff.cid, {
            effectKey: diffKey,
            body: "Private payload",
            sources: [{ kind: "internal_note" }],
          }),
          diffSends.opts,
        ),
        sendDeskMessageWithEffect(
          server.deps,
          sendInput(world, diff.cid, {
            effectKey: diffKey,
            body: "Clean payload",
            sources: PUBLISHED,
          }),
          diffSends.opts,
        ),
      ]);
      expect([diffAsk.kind, diffAllow.kind].sort()).not.toEqual(["approval_required", "sent"]);
      expect(await world.outbound(diff.cid)).toHaveLength(diffAllow.kind === "sent" ? 1 : 0);

      const crash = await seedConversation(world);
      const crashKey = `crash-reserve:${newId("k")}`;
      const crashStorageKey = deskEffectStorageKey(world.workspaceId, crash.cid, crashKey);
      const crashInput = sendInput(world, crash.cid, {
        effectKey: crashKey,
        body: "Reserved before crash",
        sources: [{ kind: "internal_note" }],
      });
      const [crashConv] = await server.deps.db
        .select()
        .from(externalConversations)
        .where(eq(externalConversations.id, crash.cid));
      if (!crashConv) throw new Error("missing crash conversation");
      const crashTarget = await resolveDeskConversationTarget(server.deps.db, crashConv);
      const crashRisk = new DeskRiskSession({ origin: "customer", conversationId: crash.cid });
      crashRisk.raisePrivate("internal_note");
      const gate = evaluateDeskSendGate({
        risk: crashRisk,
        destination: {
          kind: "external",
          allowed: true,
          target: `desk:${crash.bridge.id}:e${crashConv.destinationEpoch}:${crashConv.externalKey}`,
        },
        payload: {
          workspaceId: world.workspaceId,
          conversationId: crash.cid,
          bridgeId: crash.bridge.id,
          destinationEpoch: crashConv.destinationEpoch,
          bindingRevision: crash.bridge.version,
          externalKey: crashConv.externalKey,
          target: crashTarget.target,
          origin: "customer",
          effectKey: crashKey,
          body: crashInput.body,
          attachments: [],
        },
      });
      if (gate.decision.kind !== "ask") throw new Error("expected ask");
      await server.deps.db.insert(effectKeys).values({
        key: crashStorageKey,
        workspaceId: world.workspaceId,
        tool: DESK_SEND_MESSAGE_TOOL,
        runId: null,
        status: "pending",
        output: {
          content: JSON.stringify({
            state: "pending_approval",
            decisionId: null,
            payloadHash: gate.decision.payloadHash,
            flags: gate.decision.flags,
            reason: gate.decision.reason,
            preview: gate.decision.preview,
          }),
          isError: false,
        },
        createdAt: clock,
      });
      const recovered = expectApproval(
        await sendDeskMessageWithEffect(server.deps, { ...crashInput, sources: PUBLISHED }, recorder().opts),
      );
      expect(recovered.queued).toBe(true);
      expect(await world.outbound(crash.cid)).toHaveLength(0);
      const [backfilled] = await server.deps.db
        .select()
        .from(effectKeys)
        .where(eq(effectKeys.key, crashStorageKey));
      expect(backfilled?.status).toBe("pending");
      expect(JSON.parse(backfilled?.output?.content ?? "{}").decisionId).toBe(recovered.decisionId);
    },
    SERVER_TEST_MS,
  );

  test(
    "persists blocked_after_approval and notifies humans when a resolved approval fails at relay",
    async () => {
      for (const drift of ["enabled", "destinationEpoch"] as const) {
        const world = await deskWorld(server, model);
        const secret = `POST-APPROVE-DRIFT-${drift}-${newId("s")}`;
        const pending = await pendingApproval(world, { body: secret });
        await resolveDecision(server.deps, ports(), adminOf(world), pending.asked.decisionId, {
          outcome: "resolved",
          choice: "approve",
          note: null,
          payloadHash: pending.asked.payloadHash,
        });
        await patchBridge(
          world,
          drift === "enabled"
            ? { enabled: false }
            : { destinationEpoch: pending.bridge.destinationEpoch + 1 },
        );
        const [evt] = await server.deps.db
          .update(domainEvents)
          .set({ status: "delivered", deliveredAt: clock })
          .where(
            and(
              eq(domainEvents.workspaceId, world.workspaceId),
              eq(domainEvents.type, DESK_DECISION_RESOLVED),
              eq(domainEvents.subjectId, pending.asked.decisionId),
            ),
          )
          .returning();
        if (!evt) throw new Error("missing decision resolved event");
        const relay = deskDecisionRelay(server.deps, pending.sends.opts);
        await relay.handle(toBusEvent(evt));

        expect(await world.outbound(pending.cid)).toHaveLength(0);
        expect(pending.sends.ids).toHaveLength(0);
        const key = deskEffectStorageKey(world.workspaceId, pending.cid, pending.input.effectKey);
        const [ek] = await server.deps.db.select().from(effectKeys).where(eq(effectKeys.key, key));
        expect(ek?.status).toBe("failed");
        expect(ek?.output?.isError).toBe(true);
        const parsed = JSON.parse(ek?.output?.content ?? "{}") as { state?: string; reason?: string };
        expect(parsed.state).toBe("blocked_after_approval");
        expect(parsed.reason).toBe(drift === "enabled" ? "bridge_paused" : "destination_epoch_mismatch");

        const notices = await noticesOf(world, pending.cid);
        const blockedNotice = notices.find(
          (n) => n.userId === world.admin.user.id && n.latest.title === "Outbound message blocked",
        );
        expect(blockedNotice).toBeDefined();
        expect(blockedNotice?.latest.text).toContain(secret);

        const replay = await sendDeskMessageWithEffect(server.deps, pending.input, pending.sends.opts);
        expect(replay).toMatchObject({ kind: "denied", reason: parsed.reason });
        expect(await decisionsOf(world, pending.cid)).toHaveLength(1);
        expect(await world.outbound(pending.cid)).toHaveLength(0);
      }

      const worldRedacted = await deskWorld(server, model);
      const outsider = await deskWorld(server, model);
      await server.deps.db.insert(schema.members).values({
        workspaceId: worldRedacted.workspaceId,
        userId: outsider.member.user.id,
        role: "member",
        handle: `out-${newId("h").toLowerCase().slice(-8)}`,
      });
      const secret = `RELAY-REDACTED-${newId("s")}`;
      const pending = await pendingApproval(worldRedacted, { body: secret });
      await patchConversation(pending.cid, { assignedUserId: outsider.member.user.id });
      await resolveDecision(server.deps, ports(), adminOf(worldRedacted), pending.asked.decisionId, {
        outcome: "resolved",
        choice: "approve",
        note: null,
        payloadHash: pending.asked.payloadHash,
      });
      await patchBridge(worldRedacted, { enabled: false });
      const [evt] = await server.deps.db
        .update(domainEvents)
        .set({ status: "delivered", deliveredAt: clock })
        .where(
          and(
            eq(domainEvents.workspaceId, worldRedacted.workspaceId),
            eq(domainEvents.type, DESK_DECISION_RESOLVED),
            eq(domainEvents.subjectId, pending.asked.decisionId),
          ),
        )
        .returning();
      if (!evt) throw new Error("missing event");
      await deskDecisionRelay(server.deps, pending.sends.opts).handle(toBusEvent(evt));
      const notices = await noticesOf(worldRedacted, pending.cid);
      const outsiderBlocked = notices.find(
        (n) => n.userId === outsider.member.user.id && n.latest.title === "Outbound message blocked",
      );
      expect(outsiderBlocked).toBeDefined();
      expect(outsiderBlocked?.latest.text).not.toContain(secret);
    },
    SERVER_TEST_MS,
  );

  test(
    "redacts sector A private output for sector B lead after bridge rebinding on both block and delivery revocation",
    async () => {
      const secretA = `SECTOR-A-SECRET-${newId("s")}`;
      const secretRevoked = `SECTOR-A-REVOKED-${newId("s")}`;

      const runRebindCase = async (mode: "blocked" | "revoked", secret: string) => {
        const world = await intakeWorld();
        const sectorBId = newId("sec");
        await server.deps.db.insert(schema.sectors).values({
          id: sectorBId,
          workspaceId: world.workspaceId,
          name: "Sector B",
          slug: `sector-b-${sectorBId.slice(-6)}`,
          description: "",
          status: "active",
        });
        const leadB = await deskWorld(server, model);
        await server.deps.db.insert(schema.members).values({
          workspaceId: world.workspaceId,
          userId: leadB.member.user.id,
          role: "member",
          handle: `leadb-${newId("h").toLowerCase().slice(-8)}`,
        });
        await server.deps.db.insert(schema.sectorMembers).values({
          workspaceId: world.workspaceId,
          sectorId: sectorBId,
          userId: leadB.member.user.id,
          role: "lead",
        });
        const completed = await completedRun(world, { returnMessage: secret });
        if (mode === "revoked") {
          await deliverDeskIntentProcessReturn(
            server.deps,
            { intent: completed.intent, processRunId: completed.runId, output: completed.output },
            { dispatch: async () => true },
          );
          await patchBridge(world, {
            sectorId: sectorBId,
            intakeProcessId: null,
            version: completed.intent.bindingRevision + 1,
          });
          await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
        } else {
          await patchBridge(world, {
            sectorId: sectorBId,
            intakeProcessId: null,
            version: completed.intent.bindingRevision + 1,
          });
          await handleDeskProcessRunTerminal(server.deps, completed.event);
        }
        await settle(server);
        const notices = await noticesOf(world, completed.cid);
        const leadBNotice = notices.find(
          (n) => n.userId === leadB.member.user.id && n.latest.title === "Outbound message blocked",
        );
        expect(leadBNotice).toBeDefined();
        expect(leadBNotice?.latest.text).not.toContain(secret);
        expect(leadBNotice?.latest.text).toBe(
          "An automated outbound message could not be delivered for this conversation. Review the conversation to follow up.",
        );
      };

      await runRebindCase("blocked", secretA);
      await runRebindCase("revoked", secretRevoked);
    },
    SERVER_TEST_MS,
  );
});
