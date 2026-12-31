import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk } from "../../test/desk-kit";
import { deskWorld, rawConversation } from "../../test/desk-runtime-scenarios";
import { SERVER_TEST_MS, settle, startTestServer } from "../../test/harness";
import type { AppDeps } from "../context";
import { resolveDecision } from "../decisions/service";
import type { BusEvent } from "../events/bus";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import { listNotifications } from "../notify/notifications";
import type { RunningServer } from "../server";
import { wikiTxWriter } from "../wiki/official";
import {
  DESK_PROCESS_CUSTOMER_RETURN_EVENT,
  deskIntentCustomerReturnDedupeKey,
  deskIntentHandoffDedupeKey,
} from "./customer-return";
import {
  type DeskProcessCustomerReturnResult,
  deliverDeskIntentProcessReturn,
  deskIntentReturnEffectKey,
  executeDeskProcessCustomerReturn,
  parseProcessCustomerReturn,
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
  externalBridges,
  externalConversations,
  members,
  notifications,
  processes,
  processRuns,
  processRunSteps,
  processVersions,
  sectorMembers,
  sectors,
} = schema;

type Json = Record<string, unknown>;
type World = Awaited<ReturnType<typeof deskWorld>>;

const clock = new Date("2026-12-29T15:00:00Z");
const providerBodies: string[] = [];
let server: RunningServer;
let model: ScriptedDesk;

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

async function intakeWorld() {
  const world = await deskWorld(server, model, { intake: true });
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
  return world;
}

async function completedRun(
  world: World,
  output: Json | null,
  steps: { stepId: string; kind: string; status?: "succeeded" | "skipped"; output?: Json }[] = [],
) {
  const db = server.deps.db;
  const bridge = await world.bridgeRow();
  if (!bridge) throw new Error("missing bridge");
  const { cid } = await rawConversation(server, world, ["Hello"]);
  const runId = newId("prun");
  await db.insert(processRuns).values({
    id: runId,
    workspaceId: world.workspaceId,
    sectorId: world.sectorId,
    processId: world.intakeId,
    version: 1,
    status: "succeeded",
    mode: "live",
    trigger: "desk",
    workflowId: `proc:${runId}`,
    output,
    finishedAt: clock,
  });
  if (steps.length > 0) {
    await db.insert(processRunSteps).values(
      steps.map((step, i) => ({
        id: newId("prs"),
        workspaceId: world.workspaceId,
        runId,
        stepId: step.stepId,
        kind: step.kind,
        status: step.status ?? ("succeeded" as const),
        output: step.output ?? null,
        finishedAt: new Date(clock.getTime() + i * 1_000),
      })),
    );
  }
  const created = await db.transaction((tx) =>
    createDeskIntentInTx(tx as unknown as typeof db, {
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
  const [intent] = await db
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
  const dispatched: string[] = [];
  const opts = {
    dispatch: async (_deps: AppDeps, messageId: string) => {
      dispatched.push(messageId);
      return true;
    },
  };
  const input = { intent, processRunId: runId, output };
  return {
    cid,
    runId,
    intent,
    event,
    dispatched,
    execute: (eventPayload?: Json) =>
      executeDeskProcessCustomerReturn(server.deps, { ...input, eventPayload }, opts),
    deliver: () => deliverDeskIntentProcessReturn(server.deps, input, opts),
  };
}

const auditOf = (world: World) => world.events(DESK_PROCESS_CUSTOMER_RETURN_EVENT);

const decisionsOf = (world: World, cid: string) =>
  server.deps.db
    .select()
    .from(decisionItems)
    .where(and(eq(decisionItems.workspaceId, world.workspaceId), eq(decisionItems.subjectId, cid)));

async function noticesOf(world: World, cid: string) {
  const rows = await server.deps.db
    .select()
    .from(notifications)
    .where(eq(notifications.workspaceId, world.workspaceId));
  return rows.filter((n) => n.source.conversationId === cid);
}

function expectHandoff(result: DeskProcessCustomerReturnResult) {
  if (result.kind !== "handoff") throw new Error(`expected handoff: ${JSON.stringify(result)}`);
  return result;
}

function expectEffect(result: DeskProcessCustomerReturnResult) {
  if (result.kind !== "reply") throw new Error(`expected reply: ${JSON.stringify(result)}`);
  return result.effect;
}

describe("parseProcessCustomerReturn", () => {
  const binding = { fromStep: "draft", path: "text" };
  const inputBinding = { fromInput: "msg", default: "Hi" };
  const bad = (reason: string) => ({ explicit: true, kind: "invalid", reason });
  const none = (reason: string | null) => ({ explicit: true, kind: "none", reason });
  const cases: [string, unknown, unknown][] = [
    ["none", { kind: "none" }, none(null)],
    ["none with reason", { kind: "none", reason: " silent " }, none("silent")],
    ["none with a bound reason", { kind: "none", reason: binding }, none(null)],
    ["none with a NUL reason", { kind: "none", reason: "a\0b" }, none(null)],
    ["reply", { kind: "reply", text: " Ready " }, { explicit: true, kind: "reply", text: "Ready" }],
    ["string shorthand", " Ready ", { explicit: true, kind: "reply", text: "Ready" }],
    ["empty shorthand", "  ", bad("invalid_reply_text")],
    ["NUL shorthand", "a\0b", bad("invalid_reply_text")],
    ["step-bound reply", { kind: "reply", text: binding }, bad("unresolved_value_binding")],
    ["input-bound reply", { kind: "reply", text: inputBinding }, bad("unresolved_value_binding")],
    ["empty reply", { kind: "reply", text: " " }, bad("invalid_reply_text")],
    ["missing reply text", { kind: "reply" }, bad("invalid_reply_text")],
    ["object reply text", { kind: "reply", text: { value: "x" } }, bad("invalid_reply_text")],
    ["NUL reply", { kind: "reply", text: "a\0b" }, bad("invalid_reply_text")],
    [
      "handoff",
      { kind: "handoff", reason: " vip ", summary: " Call back " },
      { explicit: true, kind: "handoff", reason: "vip", summary: "Call back" },
    ],
    [
      "handoff with a blank summary",
      { kind: "handoff", reason: "vip", summary: " " },
      { explicit: true, kind: "handoff", reason: "vip", summary: null },
    ],
    [
      "handoff with a null summary",
      { kind: "handoff", reason: "vip", summary: null },
      { explicit: true, kind: "handoff", reason: "vip", summary: null },
    ],
    ["bound handoff reason", { kind: "handoff", reason: binding }, bad("unresolved_value_binding")],
    [
      "bound handoff summary",
      { kind: "handoff", reason: "vip", summary: inputBinding },
      bad("unresolved_value_binding"),
    ],
    ["empty handoff reason", { kind: "handoff", reason: "" }, bad("invalid_handoff_reason")],
    ["NUL handoff reason", { kind: "handoff", reason: "a\0" }, bad("invalid_handoff_reason")],
    [
      "NUL handoff summary",
      { kind: "handoff", reason: "vip", summary: "a\0" },
      bad("invalid_handoff_summary"),
    ],
    [
      "numeric handoff summary",
      { kind: "handoff", reason: "vip", summary: 7 },
      bad("invalid_handoff_summary"),
    ],
    ["unknown kind", { kind: "broadcast", text: "x" }, bad("invalid_customer_return")],
    ["missing kind", { text: "x" }, bad("invalid_customer_return")],
    ["top-level binding", binding, bad("invalid_customer_return")],
    ["array", [{ kind: "reply", text: "x" }], bad("invalid_customer_return")],
    ["number", 7, bad("invalid_customer_return")],
    ["false", false, bad("invalid_customer_return")],
  ];

  for (const [name, customerReturn, expected] of cases) {
    test(`${name} never falls back to the legacy keys`, () => {
      const parsed: unknown = parseProcessCustomerReturn({ customerReturn, returnMessage: "Legacy" });
      expect(parsed).toEqual(expected);
    });
  }

  test("prefers the event, then the output, then the legacy keys", () => {
    const output = { customerReturn: { kind: "reply", text: "Output" }, returnMessage: "Legacy" };
    const none = { customerReturn: { kind: "none" }, returnMessage: "Event legacy" };
    expect(parseProcessCustomerReturn(output, none)).toEqual({ explicit: true, kind: "none", reason: null });
    for (const customerReturn of [null, undefined]) {
      expect(parseProcessCustomerReturn(output, { customerReturn })).toMatchObject({ text: "Output" });
      expect(parseProcessCustomerReturn({ customerReturn, returnMessage: "Legacy" })).toEqual({
        explicit: false,
        kind: "reply",
        text: "Legacy",
      });
    }
  });

  test("ignores an inherited customerReturn and honors the legacy step order", () => {
    const inherited: Json = Object.create({ customerReturn: { kind: "reply", text: "Inherited" } });
    expect(parseProcessCustomerReturn(inherited)).toEqual({ explicit: false, kind: "none", reason: null });
    const steps = { a: { customerMessage: "A" }, b: { customerMessage: "B" } };
    expect(parseProcessCustomerReturn({ steps }, null, ["b", "a"])).toMatchObject({ text: "A" });
    expect(parseProcessCustomerReturn(null, null)).toMatchObject({ explicit: false, kind: "none" });
  });
});

describe("desk process customer return", () => {
  test(
    "none blocks legacy messages and leaves one audited event",
    async () => {
      const world = await intakeWorld();
      const run = await completedRun(world, {
        customerReturn: { kind: "none", reason: "silent_sync" },
        returnMessage: "Must not leave",
        steps: { reply: { customerMessage: "Must not leave either" } },
      });
      await handleDeskProcessRunTerminal(server.deps, run.event);
      await handleDeskProcessRunTerminal(server.deps, run.event);
      await settle(server);
      expect(await world.outbound(run.cid)).toHaveLength(0);
      expect(await decisionsOf(world, run.cid)).toHaveLength(0);
      expect(providerBodies.some((b) => b.includes("Must not leave"))).toBe(false);
      const events = await auditOf(world);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        subjectKind: "desk_conversation",
        subjectId: run.cid,
        sectorId: world.sectorId,
        source: "desk.customer_return",
        untrusted: true,
        status: "delivered",
        dedupeKey: deskIntentCustomerReturnDedupeKey(run.intent.id),
        payload: {
          intentId: run.intent.id,
          processRunId: run.runId,
          bridgeId: world.bridgeId,
          outcome: "no_reply",
          customerReturnKind: "none",
          reason: "silent_sync",
          trustProvenance: {
            trust: "untrusted",
            originKind: "process",
            originRef: run.runId,
            reason: `desk:intent:${run.intent.id}`,
            markedAt: clock.toISOString(),
          },
        },
      });
      expect(await run.execute()).toEqual({
        kind: "none",
        explicit: true,
        reason: "silent_sync",
        recordedEventId: events[0]?.id ?? "",
      });
      expect(await run.deliver()).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "reply sends once through the gate and never becomes trusted",
    async () => {
      const world = await intakeWorld();
      const run = await completedRun(world, {
        customerReturn: { kind: "reply", text: "Trial ready" },
        returnMessage: "Legacy text",
        trustProvenance: { trust: "trusted" },
        untrusted: false,
      });
      const first = await run.execute({ trustProvenance: { trust: "trusted" } });
      expect(first).toMatchObject({
        kind: "reply",
        provenance: { trust: "untrusted", originKind: "process", originRef: run.runId },
        effect: {
          kind: "sent",
          deduplicated: false,
          effect: "K2",
          effectKey: deskIntentReturnEffectKey(run.intent.id),
          flags: ["A", "C"],
        },
      });
      expect(await run.deliver()).toMatchObject({ kind: "sent", deduplicated: true });
      expect((await world.outbound(run.cid)).map((m) => m.body)).toEqual(["Trial ready"]);
      expect(run.dispatched).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  const customerReturn = { kind: "reply", text: "Your balance is 10" };
  const untrusted = { trustProvenance: { trust: "untrusted" }, untrusted: true };
  const risky = { _risk: { readPrivate: true } };
  const privateCases: {
    name: string;
    output?: Json;
    event?: Json;
    step?: { kind: string; output?: Json };
  }[] = [
    { name: "query_base step", step: { kind: "query_base" } },
    { name: "agent_task step", step: { kind: "agent_task" } },
    { name: "fan_out step", step: { kind: "fan_out" } },
    { name: "step risk metadata", step: { kind: "connector_action", output: risky } },
    { name: "output risk metadata", output: risky },
    { name: "event risk metadata", event: risky },
  ];
  test(
    "reply asks for approval whenever the process read private data",
    async () => {
      const world = await intakeWorld();
      for (const { name, output, event, step } of privateCases) {
        const run = await completedRun(
          world,
          { customerReturn, ...untrusted, ...output },
          step ? [{ stepId: "read", ...step }] : [],
        );
        const effect = expectEffect(await run.execute({ ...untrusted, ...event }));
        expect({ name, effect }).toMatchObject({
          name,
          effect: { kind: "approval_required", reason: "rule_of_two", flags: ["A", "B", "C"] },
        });
        expect(await world.outbound(run.cid)).toHaveLength(0);
        expect(run.dispatched).toEqual([]);
      }
      const skipped = await completedRun(world, { customerReturn, ...untrusted }, [
        { stepId: "read", kind: "query_base", status: "skipped", output: risky },
      ]);
      expect(expectEffect(await skipped.execute(untrusted))).toMatchObject({
        kind: "sent",
        flags: ["A", "C"],
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "handoff queues one untrusted decision and stays idempotent after it is resolved",
    async () => {
      const world = await intakeWorld();
      const run = await completedRun(world, {
        customerReturn: { kind: "handoff", reason: "contract_review", summary: "Needs a human" },
        returnMessage: "Must not leave",
      });
      const results = await Promise.all([run.execute(), run.execute()]);
      const first = expectHandoff(results[0]);
      expect(results.map((r) => expectHandoff(r).queued).sort()).toEqual([false, true]);
      expect(expectHandoff(results[1]).decisionId).toBe(first.decisionId);
      expect(first.notifiedUserIds).toEqual([world.admin.user.id]);
      await handleDeskProcessRunTerminal(server.deps, run.event);

      const provenance = { trust: "untrusted", originKind: "process", originRef: run.runId };
      const decisions = await decisionsOf(world, run.cid);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({
        id: first.decisionId ?? "",
        kind: "desk_handoff",
        status: "pending",
        sectorId: world.sectorId,
        processRunId: run.runId,
        summary: "Needs a human",
        dedupeKey: deskIntentHandoffDedupeKey(run.intent.id),
        payload: {
          intentId: run.intent.id,
          reason: "contract_review",
          summary: "Needs a human",
          untrusted: true,
          trustProvenance: provenance,
        },
      });
      const notices = await noticesOf(world, run.cid);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ userId: world.admin.user.id, kind: "desk_handoff", count: 1 });

      if (!first.decisionId) throw new Error("missing decision");
      await resolveDecision(
        server.deps,
        {
          wiki: wikiTxWriter(server.deps),
          memory: {
            async writePrecedent() {
              throw new Error("unexpected precedent write");
            },
          },
        },
        { workspaceId: world.workspaceId, userId: world.admin.user.id, role: "owner", handle: "ana" },
        first.decisionId,
        { outcome: "resolved", choice: "taken", note: null },
      );
      const before = await noticesOf(world, run.cid);
      expect(expectHandoff(await run.execute())).toMatchObject({
        decisionId: first.decisionId,
        queued: false,
        notifiedUserIds: [],
      });
      expect(await noticesOf(world, run.cid)).toEqual(before);
      const after = await decisionsOf(world, run.cid);
      expect(after.map((d) => d.status)).toEqual(["resolved"]);

      const events = await auditOf(world);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        untrusted: true,
        payload: {
          outcome: "handoff",
          customerReturnKind: "handoff",
          decisionId: first.decisionId,
          flags: ["A"],
          trustProvenance: provenance,
        },
      });
      await settle(server);
      expect(await world.outbound(run.cid)).toHaveLength(0);
      expect(run.dispatched).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "handoff keeps sector A text away from sector B after a rebind",
    async () => {
      const db = server.deps.db;
      const world = await intakeWorld();
      const secret = `SECTOR-A-${newId("s")}`;
      const run = await completedRun(world, {
        customerReturn: { kind: "handoff", reason: secret, summary: secret },
      });
      const sectorB = newId("sec");
      await db.insert(sectors).values({
        id: sectorB,
        workspaceId: world.workspaceId,
        name: "Sector B",
        slug: `sector-b-${sectorB.slice(-6).toLowerCase()}`,
        description: "",
        status: "active",
      });
      const outsider = await deskWorld(server, model);
      const leadB = outsider.member.user.id;
      await db.insert(members).values({
        workspaceId: world.workspaceId,
        userId: leadB,
        role: "member",
        handle: `leadb-${newId("h").toLowerCase().slice(-8)}`,
      });
      await db
        .insert(sectorMembers)
        .values({ workspaceId: world.workspaceId, sectorId: sectorB, userId: leadB, role: "lead" });
      await db
        .update(externalBridges)
        .set({ sectorId: sectorB, intakeProcessId: null, version: run.intent.bindingRevision + 1 })
        .where(eq(externalBridges.id, world.bridgeId));

      const result = expectHandoff(await run.execute());
      expect(result).toMatchObject({ queued: true, notifiedUserIds: [] });
      expect((await decisionsOf(world, run.cid)).map((d) => d.sectorId)).toEqual([world.sectorId]);
      expect((await auditOf(world)).map((e) => e.sectorId)).toEqual([world.sectorId]);
      expect(JSON.stringify(await noticesOf(world, run.cid))).not.toContain(secret);
      expect(await world.outbound(run.cid)).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "handoff is skipped and audited without its text when the destination drifted",
    async () => {
      const world = await intakeWorld();
      const secret = `DRIFT-${newId("s")}`;
      const output = { customerReturn: { kind: "handoff", reason: secret, summary: secret } };
      const drifted = await completedRun(world, output);
      const removed = await completedRun(world, output);
      await server.deps.db
        .update(externalBridges)
        .set({ destinationEpoch: drifted.intent.destinationEpoch + 1 })
        .where(eq(externalBridges.id, world.bridgeId));
      await server.deps.db.delete(externalConversations).where(eq(externalConversations.id, removed.cid));
      for (const run of [drifted, removed]) {
        expect(expectHandoff(await run.execute())).toMatchObject({ decisionId: null, queued: false });
        expect(await decisionsOf(world, run.cid)).toHaveLength(0);
        expect(await noticesOf(world, run.cid)).toHaveLength(0);
      }
      const events = await auditOf(world);
      const reasonOf = (cid: string) => events.find((e) => e.subjectId === cid)?.payload;
      expect(reasonOf(drifted.cid)).toMatchObject({
        outcome: "handoff_skipped",
        reason: "destination_epoch_mismatch",
      });
      expect(reasonOf(removed.cid)).toMatchObject({
        outcome: "handoff_skipped",
        reason: "conversation_not_found",
      });
      expect(JSON.stringify(events)).not.toContain(secret);
    },
    SERVER_TEST_MS,
  );

  test(
    "unresolved bindings fail closed with an audited event",
    async () => {
      const world = await intakeWorld();
      const binding = { fromStep: "draft", path: "text" };
      const returns = [
        { kind: "reply", text: binding },
        { kind: "reply", text: { fromInput: "msg", default: "Hi" } },
        { kind: "handoff", reason: binding },
        { kind: "handoff", reason: "vip", summary: binding },
      ];
      for (const customerReturn of returns) {
        const run = await completedRun(world, { customerReturn, returnMessage: "Must not leave" });
        expect(await run.execute()).toMatchObject({ kind: "invalid", reason: "unresolved_value_binding" });
        expect(await run.deliver()).toBeNull();
        expect(await world.outbound(run.cid)).toHaveLength(0);
        expect(await decisionsOf(world, run.cid)).toHaveLength(0);
        expect(run.dispatched).toEqual([]);
        const events = await server.deps.db
          .select()
          .from(domainEvents)
          .where(eq(domainEvents.dedupeKey, deskIntentCustomerReturnDedupeKey(run.intent.id)));
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          untrusted: true,
          payload: {
            outcome: "invalid",
            reason: "unresolved_value_binding",
            flags: ["A"],
            trustProvenance: { trust: "untrusted" },
          },
        });
        expect(JSON.stringify(events)).not.toContain("fromStep");
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "a legacy run still delivers through the gate and stays quiet without a message",
    async () => {
      const world = await intakeWorld();
      const legacy = await completedRun(world, { steps: { reply: { customerMessage: "Legacy ready" } } });
      expect(expectEffect(await legacy.execute())).toMatchObject({
        kind: "sent",
        effect: "K2",
        effectKey: deskIntentReturnEffectKey(legacy.intent.id),
        flags: ["A", "C"],
      });
      expect((await world.outbound(legacy.cid)).map((m) => m.body)).toEqual(["Legacy ready"]);
      const quiet = await completedRun(world, { summary: "Internal only" });
      expect(await quiet.execute()).toEqual({
        kind: "none",
        explicit: false,
        reason: null,
        recordedEventId: null,
      });
      expect(await world.outbound(quiet.cid)).toHaveLength(0);
      const events = await auditOf(world);
      expect(events.filter((e) => e.subjectId === quiet.cid)).toHaveLength(0);
      const legacyEvents = events.filter((e) => e.subjectId === legacy.cid);
      expect(legacyEvents).toHaveLength(1);
      expect(legacyEvents[0]?.payload).toMatchObject({
        outcome: "reply",
        customerReturnKind: "legacy_reply",
      });
      expect(JSON.stringify(legacyEvents)).not.toContain("Legacy ready");
    },
    SERVER_TEST_MS,
  );

  test(
    "handoff notification redacts private details and decisionId for outsider assignees while showing them to sector members",
    async () => {
      const db = server.deps.db;
      const world = await intakeWorld();
      const outsiderWorld = await deskWorld(server, model);
      const outsiderId = outsiderWorld.member.user.id;
      await db.insert(members).values({
        workspaceId: world.workspaceId,
        userId: outsiderId,
        role: "member",
        handle: `outsider-${newId("h").toLowerCase().slice(-8)}`,
      });
      const secretReason = `SECRET-REASON-${newId("r")}`;
      const secretSummary = `SECRET-SUMMARY-${newId("s")}`;
      const outsiderRun = await completedRun(
        world,
        { customerReturn: { kind: "handoff", reason: secretReason, summary: secretSummary } },
        [{ stepId: "read_private", kind: "query_base" }],
      );
      await db
        .update(externalConversations)
        .set({ assignedUserId: outsiderId })
        .where(eq(externalConversations.id, outsiderRun.cid));

      const outsiderRes = expectHandoff(await outsiderRun.execute());
      expect(outsiderRes.notifiedUserIds).toEqual([outsiderId]);
      const outsiderNotices = await noticesOf(world, outsiderRun.cid);
      expect(outsiderNotices).toHaveLength(1);
      expect(outsiderNotices[0]?.userId).toBe(outsiderId);
      expect(outsiderNotices[0]?.latest.text).toBe(
        "A linked workflow requested human handoff for this conversation. Review the conversation to follow up.",
      );
      expect(outsiderNotices[0]?.source.decisionId).toBeUndefined();
      expect(JSON.stringify(outsiderNotices[0])).not.toContain(secretReason);
      expect(JSON.stringify(outsiderNotices[0])).not.toContain(secretSummary);

      const adminRun = await completedRun(
        world,
        { customerReturn: { kind: "handoff", reason: secretReason, summary: secretSummary } },
        [{ stepId: "read_private", kind: "query_base" }],
      );
      const adminRes = expectHandoff(await adminRun.execute());
      expect(adminRes.notifiedUserIds).toEqual([world.admin.user.id]);
      const adminNotices = await noticesOf(world, adminRun.cid);
      expect(adminNotices).toHaveLength(1);
      expect(adminNotices[0]?.userId).toBe(world.admin.user.id);
      expect(adminNotices[0]?.latest.text).toBe(
        "A linked workflow requested human handoff for this conversation. Review the conversation to follow up.",
      );
      expect(adminNotices[0]?.source.decisionId).toBe(adminRes.decisionId ?? undefined);
      expect(JSON.stringify(adminNotices[0])).not.toContain(secretReason);
      expect(JSON.stringify(adminNotices[0])).not.toContain(secretSummary);
      const adminDecisions = await decisionsOf(world, adminRun.cid);
      expect(adminDecisions[0]?.summary).toBe(secretSummary);

      const memberWorld = await deskWorld(server, model);
      const revokedUserId = memberWorld.member.user.id;
      await db.insert(members).values({
        workspaceId: world.workspaceId,
        userId: revokedUserId,
        role: "member",
        handle: `revoked-${newId("h").toLowerCase().slice(-8)}`,
      });
      await db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: revokedUserId,
        role: "member",
      });
      const revokedRun = await completedRun(
        world,
        { customerReturn: { kind: "handoff", reason: secretReason, summary: secretSummary } },
        [{ stepId: "read_private", kind: "query_base" }],
      );
      await db
        .update(externalConversations)
        .set({ assignedUserId: revokedUserId })
        .where(eq(externalConversations.id, revokedRun.cid));
      const revokedRes = expectHandoff(await revokedRun.execute());
      expect(revokedRes.notifiedUserIds).toEqual([revokedUserId]);
      await db
        .delete(sectorMembers)
        .where(
          and(
            eq(sectorMembers.workspaceId, world.workspaceId),
            eq(sectorMembers.sectorId, world.sectorId),
            eq(sectorMembers.userId, revokedUserId),
          ),
        );
      const listed = await listNotifications(db, {
        workspaceId: world.workspaceId,
        userId: revokedUserId,
        filter: "all",
        limit: 20,
        now: server.deps.now(),
      });
      const match = listed.items.find((item) => item.source.conversationId === revokedRun.cid);
      expect(match).toBeDefined();
      expect(match?.source.decisionId).toBeUndefined();
      expect(match?.latest.text).toBe(
        "A linked workflow requested human handoff for this conversation. Review the conversation to follow up.",
      );
      expect(JSON.stringify(match)).not.toContain(secretReason);
      expect(JSON.stringify(match)).not.toContain(secretSummary);
    },
    SERVER_TEST_MS,
  );

  test(
    "pending handoff replay validates destination epoch and suppresses notification after drift",
    async () => {
      const db = server.deps.db;
      const world = await intakeWorld();
      const reassignedWorld = await deskWorld(server, model);
      const newAssigneeId = reassignedWorld.member.user.id;
      await db.insert(members).values({
        workspaceId: world.workspaceId,
        userId: newAssigneeId,
        role: "member",
        handle: `reassigned-${newId("h").toLowerCase().slice(-8)}`,
      });
      await db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: newAssigneeId,
        role: "member",
      });
      const run = await completedRun(world, {
        customerReturn: { kind: "handoff", reason: "vip_drift", summary: "Original epoch summary" },
      });
      const initial = expectHandoff(await run.execute());
      expect(initial.queued).toBe(true);
      expect(initial.decisionId).toBeTruthy();

      await db
        .update(externalBridges)
        .set({ destinationEpoch: run.intent.destinationEpoch + 1 })
        .where(eq(externalBridges.id, world.bridgeId));
      await db
        .update(externalConversations)
        .set({ assignedUserId: newAssigneeId })
        .where(eq(externalConversations.id, run.cid));

      const replayed = expectHandoff(await run.execute());
      expect(replayed).toMatchObject({
        decisionId: initial.decisionId,
        queued: false,
        notifiedUserIds: [],
      });
      expect(await decisionsOf(world, run.cid)).toHaveLength(1);
      const allNotices = await noticesOf(world, run.cid);
      expect(allNotices.some((n) => n.userId === newAssigneeId)).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "resolves authoritative process.run_completed payload and enforces a single durable disposition per intent",
    async () => {
      const db = server.deps.db;
      const world = await intakeWorld();
      const persistCompletedEvent = async (run: Awaited<ReturnType<typeof completedRun>>, payload: Json) => {
        await db.insert(domainEvents).values({
          id: run.event.id,
          workspaceId: world.workspaceId,
          sectorId: world.sectorId,
          type: "process.run_completed",
          subjectKind: "process_run",
          subjectId: run.runId,
          payload: { ...run.event.payload, ...payload },
          untrusted: false,
          source: "process",
          status: "delivered",
          deliveredAt: clock,
          occurredAt: clock,
        });
        return { ...run.event, payload: { ...run.event.payload, ...payload } };
      };
      const opts = (dispatched: string[]) => ({
        dispatch: async (_deps: AppDeps, messageId: string) => {
          dispatched.push(messageId);
          return true;
        },
      });

      const noneReconcileFirst = await completedRun(world, { returnMessage: "Legacy fallback" });
      const noneEvent = await persistCompletedEvent(noneReconcileFirst, {
        customerReturn: { kind: "none", reason: "event_wins" },
      });
      const d1: string[] = [];
      await reconcileDeskIntentRunTerminal(
        server.deps,
        {
          workspaceId: world.workspaceId,
          processRunId: noneReconcileFirst.runId,
          runStatus: "succeeded",
          output: { returnMessage: "Legacy fallback" },
        },
        opts(d1),
      );
      await handleDeskProcessRunTerminal(server.deps, noneEvent, opts(d1));
      expect(await world.outbound(noneReconcileFirst.cid)).toHaveLength(0);
      expect(d1).toHaveLength(0);
      const noneEvents1 = (await auditOf(world)).filter((e) => e.subjectId === noneReconcileFirst.cid);
      expect(noneEvents1).toHaveLength(1);
      expect(noneEvents1[0]?.payload).toMatchObject({ outcome: "no_reply", reason: "event_wins" });

      const handoffReconcileFirst = await completedRun(world, { returnMessage: "Legacy fallback" });
      const handoffEvent = await persistCompletedEvent(handoffReconcileFirst, {
        customerReturn: { kind: "handoff", reason: "vip_review", summary: "Review first" },
      });
      const d2: string[] = [];
      await reconcileDeskIntentRunTerminal(
        server.deps,
        {
          workspaceId: world.workspaceId,
          processRunId: handoffReconcileFirst.runId,
          runStatus: "succeeded",
          output: { returnMessage: "Legacy fallback" },
        },
        opts(d2),
      );
      await handleDeskProcessRunTerminal(server.deps, handoffEvent, opts(d2));
      expect(await world.outbound(handoffReconcileFirst.cid)).toHaveLength(0);
      expect(d2).toHaveLength(0);
      expect(await decisionsOf(world, handoffReconcileFirst.cid)).toHaveLength(1);
      const handoffEvents1 = (await auditOf(world)).filter((e) => e.subjectId === handoffReconcileFirst.cid);
      expect(handoffEvents1).toHaveLength(1);
      expect(handoffEvents1[0]?.payload).toMatchObject({ outcome: "handoff", reason: "vip_review" });

      const noneSubFirst = await completedRun(world, { returnMessage: "Legacy fallback" });
      const noneSubEvent = await persistCompletedEvent(noneSubFirst, {
        customerReturn: { kind: "none", reason: "subscriber_settled" },
      });
      await handleDeskProcessRunTerminal(server.deps, noneSubEvent, opts([]));
      expect(await noneSubFirst.deliver()).toBeNull();
      expect(await world.outbound(noneSubFirst.cid)).toHaveLength(0);
      expect(noneSubFirst.dispatched).toHaveLength(0);

      const handoffSubFirst = await completedRun(world, { returnMessage: "Legacy fallback" });
      const handoffSubEvent = await persistCompletedEvent(handoffSubFirst, {
        customerReturn: { kind: "handoff", reason: "escalation", summary: "Human handles" },
      });
      await handleDeskProcessRunTerminal(server.deps, handoffSubEvent, opts([]));
      expect(await handoffSubFirst.deliver()).toBeNull();
      expect(await world.outbound(handoffSubFirst.cid)).toHaveLength(0);
      expect(await decisionsOf(world, handoffSubFirst.cid)).toHaveLength(1);

      const concurrentPersisted = await completedRun(world, { returnMessage: "Legacy fallback" });
      const concurrentPersistedEvent = await persistCompletedEvent(concurrentPersisted, {
        customerReturn: { kind: "handoff", reason: "concurrent_handoff", summary: "Handoff wins" },
      });
      const d3: string[] = [];
      await Promise.all([
        reconcileDeskIntentRunTerminal(
          server.deps,
          {
            workspaceId: world.workspaceId,
            processRunId: concurrentPersisted.runId,
            runStatus: "succeeded",
            output: { returnMessage: "Legacy fallback" },
          },
          opts(d3),
        ),
        handleDeskProcessRunTerminal(server.deps, concurrentPersistedEvent, opts(d3)),
      ]);
      expect(await world.outbound(concurrentPersisted.cid)).toHaveLength(0);
      expect(await decisionsOf(world, concurrentPersisted.cid)).toHaveLength(1);
      expect((await auditOf(world)).filter((e) => e.subjectId === concurrentPersisted.cid)).toHaveLength(1);

      const concurrentConflict = await completedRun(world, { returnMessage: "Legacy fallback" });
      const d4: string[] = [];
      await Promise.all([
        reconcileDeskIntentRunTerminal(
          server.deps,
          {
            workspaceId: world.workspaceId,
            processRunId: concurrentConflict.runId,
            runStatus: "succeeded",
            output: { returnMessage: "Legacy fallback" },
          },
          opts(d4),
        ),
        handleDeskProcessRunTerminal(
          server.deps,
          {
            ...concurrentConflict.event,
            payload: {
              ...concurrentConflict.event.payload,
              customerReturn: { kind: "none", reason: "conflict_none" },
            },
          },
          opts(d4),
        ),
      ]);
      const conflictAudit = (await auditOf(world)).filter((e) => e.subjectId === concurrentConflict.cid);
      expect(conflictAudit).toHaveLength(1);
      const conflictOutbound = await world.outbound(concurrentConflict.cid);
      const outcome = conflictAudit[0]?.payload.outcome;
      expect(outcome === "reply" || outcome === "no_reply").toBe(true);
      if (outcome === "reply") {
        expect(conflictOutbound).toHaveLength(1);
      } else {
        expect(conflictOutbound).toHaveLength(0);
        expect(d4).toHaveLength(0);
      }
    },
    SERVER_TEST_MS,
  );
});
