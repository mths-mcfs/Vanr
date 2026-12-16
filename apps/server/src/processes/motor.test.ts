// The process motor on PGlite (its in-memory loop): every step kind through test ports, the composite links of agent
// runs and decision items, version pinning across a publish, the kill switch pausing a run before its next active
// step, a decision resolved while nobody listened, gated effects, the effect keys' replay, launch idempotency and the
// sector's active-step slots versus idle waits.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ProcessLaunchInput, SectorBudgetPort, SectorBudgetStatus } from "@vanr/contract";
import type { BusinessCIOutcome } from "@vanr/engine/business-ci";
import { insertDomainEvent, type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { ProcessSpec } from "@vanr/engine/process-spec";
import { and, eq, inArray } from "drizzle-orm";
import { swapPrincipal } from "../../test/principal";
import type { AppDeps, WorkspaceMember } from "../context";
import { resolveDecision } from "../decisions/service";
import { createWorkspace } from "../members";
import { wikiTxWriter } from "../wiki-official";
import {
  DEFAULT_SECTOR_CONCURRENCY,
  EffectNotSent,
  MAX_SECTOR_CONCURRENCY,
  type ProcessExecutors,
  ProcessMotor,
  type ProcessMotorOptions,
  processEventWaits,
  redactSecrets,
  StepError,
  StepPaused,
  stepExecute,
} from "./motor";
import { processAccess, publishProcess, specHash } from "./service";

const { processes, processVersions, processRuns, processRunSteps, decisionItems, effectKeys, domainEvents } =
  schema;

let opened: OpenDb;
let deps: AppDeps;
let ws = "";
const sector = "sec_ops";
const ana = { id: "u_ana", name: "Ana" };
let me: WorkspaceMember;
let agentId = "";

let budgetOk = true;
const status = (sectorId: string): SectorBudgetStatus => ({
  sectorId,
  limitUsd: 10,
  paused: false,
  period: "2026-12",
  remainingUsd: 10,
  reservedUsd: 0,
  spentUsd: 0,
});
const budget: SectorBudgetPort = {
  status: async ({ sectorId }) => status(sectorId),
  check: async ({ sectorId }) =>
    budgetOk
      ? { ok: true, status: status(sectorId) }
      : { ok: false, reason: "budget", status: status(sectorId) },
};

const calls: string[] = [];
let hold: Promise<void> | null = null;

const executors: ProcessExecutors = {
  queryBase: {
    async query(ctx) {
      calls.push(`query:${ctx.baseId}`);
      return { output: { rows: [{ id: "r1", amount: 80 }], count: 1 } };
    },
  },
  agentTask: {
    async run(ctx) {
      calls.push(`agent:${ctx.stepId}`);
      // The agent run carries the process run's id, as the composite FK of the step requires.
      const id = `run_${ctx.idempotencyKey.replaceAll(":", "_")}`;
      await deps.db
        .insert(schema.runs)
        .values({
          id,
          workspaceId: ctx.workspaceId,
          agentId,
          model: "m",
          sectorId: ctx.sectorId,
          processRunId: ctx.runId,
          status: "done",
        })
        .onConflictDoNothing();
      return { output: { summary: "done" }, agentRunId: id, costUsd: 0.25 };
    },
  },
  debate: {
    async check(ctx) {
      calls.push(`debate:${ctx.question}`);
      return { output: { outcome: "approved" } };
    },
  },
  connector: {
    async execute(ctx) {
      calls.push(`connector:${ctx.service}.${ctx.action}:${ctx.idempotencyKey}`);
      if (hold) await hold;
      return { output: { sent: true } };
    },
  },
  mutate: {
    async apply(_tx, ctx) {
      calls.push(`mutate:${ctx.target}.${ctx.operation}`);
      return { output: { written: ctx.target } };
    },
  },
};

let motor: ProcessMotor;

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  const { db } = opened;
  await db.insert(schema.users).values({ ...ana, email: "ana@example.com" });
  ws = (await createWorkspace(db, { name: "Shop", context: "", user: ana })).workspaceId;
  await db.insert(schema.sectors).values({ id: sector, workspaceId: ws, name: "Ops", slug: "ops" });
  me = { workspaceId: ws, userId: ana.id, role: "owner", handle: "ana" };
  agentId = newId("agt");
  await swapPrincipal(db, {
    id: agentId,
    workspaceId: ws,
    name: "Lia",
    handle: "lia",
    model: "m",
    ownerUserId: ana.id,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
  await db.insert(schema.knowledgePages).values({
    id: "pg_refunds",
    workspaceId: ws,
    slug: "refund-policy",
    title: "Refund policy",
    docKind: "policy",
    docStatus: "official",
    officialVersion: 1,
    sectorId: sector,
    updatedBy: { type: "person", id: ana.id } as never,
    policySpec: {
      version: 1,
      rules: [
        {
          kind: "compare",
          id: "cap",
          left: { fact: "amount" },
          op: "<=",
          right: { value: 100 },
          message: "Refunds up to 100",
        },
      ],
    } as never,
  });
  // The sector may reach Slack and Gmail: their connections are granted to it.
  for (const connector of ["slack", "gmail"]) {
    const conn = `conn_${connector}`;
    await db.insert(schema.connections).values({
      id: conn,
      workspaceId: ws,
      connector,
      label: connector,
      authKind: "none",
    });
    await db.insert(schema.sectorGrants).values({
      id: newId("sgr"),
      workspaceId: ws,
      sectorId: sector,
      resourceKind: "connection",
      resourceId: conn,
    });
  }
  deps = { db, now: () => new Date() } as unknown as AppDeps;
});
afterAll(() => opened.close());

beforeEach(async () => {
  calls.length = 0;
  budgetOk = true;
  hold = null;
  motor = new ProcessMotor(() => deps, { budget, executors, sweepEveryMs: 0, stepsPerSector: 1 });
  await motor.start();
});
afterEach(() => motor.stop());

/** A published process with `spec`, whose version is `n`. */
async function published(
  spec: Omit<ProcessSpec, "version" | "name" | "triggers">,
  name = "P",
  sectorId = sector,
) {
  const id = newId("prc");
  const full = { version: 1, name, triggers: [{ kind: "manual" }], ...spec };
  await deps.db.insert(processes).values({ id, workspaceId: ws, sectorId, name, draftSpec: full });
  const access = await processAccess(deps.db, me, id);
  await publishProcess(deps.db, access, { by: ana.id, note: null, at: new Date() });
  return id;
}

const launch = (processId: string, extra: Partial<ProcessLaunchInput> = {}) =>
  motor.launch({
    workspaceId: ws,
    processId,
    input: {},
    trigger: "manual",
    startedBy: { type: "person", id: ana.id },
    ...extra,
  });

async function runOf(id: string) {
  const [row] = await deps.db.select().from(processRuns).where(eq(processRuns.id, id));
  if (!row) throw new Error("no run");
  return row;
}

async function stepsOf(runId: string) {
  return deps.db.select().from(processRunSteps).where(eq(processRunSteps.runId, runId));
}

async function until(check: () => Promise<boolean>, ms = 5_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

const runId = (r: Awaited<ReturnType<typeof launch>>) => {
  if (!r.ok) throw new Error(`launch refused: ${r.reason}`);
  return r.run.id;
};

const code = (id: string, source: unknown) => ({
  id,
  title: id,
  kind: "deterministic_code" as const,
  config: { source: JSON.stringify(source) },
});

describe("every step kind", () => {
  test("a run walks code, Base, agent, Business CI, debate, waits, connector and workspace steps", async () => {
    const pid = await published({
      entry: "read",
      steps: [
        { id: "read", title: "Read", kind: "query_base", config: { baseId: "base_orders" } },
        {
          id: "calc",
          title: "Calc",
          kind: "deterministic_code",
          config: { source: JSON.stringify({ amount: "$.steps.read.rows.0.amount" }) },
          context: { steps: ["read"] },
        },
        { id: "think", title: "Think", kind: "agent_task", config: { instructions: "Check the order" } },
        {
          id: "ci",
          title: "Refund policy",
          kind: "business_ci",
          config: { action: "Refund", policyPageIds: ["pg_refunds"] },
          context: { steps: ["calc"] },
        },
        { id: "debate", title: "Debate", kind: "debate_check", config: { question: "Refund?" } },
        { id: "pause", title: "Pause", kind: "wait_duration", config: { durationMs: 30 } },
        {
          id: "event",
          title: "Event",
          kind: "wait_event",
          config: { event: "issue.created", timeoutMs: 60_000 },
        },
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Go?", timeoutMs: 60_000 } },
        {
          id: "mail",
          title: "Mail",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2" },
        },
        {
          id: "log",
          title: "Log",
          kind: "mutate_workspace",
          config: { target: "issue", operation: "update" },
        },
      ],
      edges: [
        { from: "read", to: "calc" },
        { from: "calc", to: "think" },
        { from: "think", to: "ci" },
        { from: "ci", to: "debate" },
        { from: "debate", to: "pause" },
        { from: "pause", to: "event" },
        { from: "event", to: "ask" },
        { from: "ask", to: "mail" },
        { from: "mail", to: "log" },
      ],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).wait?.kind === "event");
    // An event of another type doesn't move it; the right one does, through the bus subscriber.
    const sub = processEventWaits(motor, () => deps.db);
    const event = (type: string) => ({
      id: newId("evt"),
      workspaceId: ws,
      sectorId: null,
      type,
      subjectKind: null,
      subjectId: null,
      payload: { title: "x" },
      actor: null,
      untrusted: false,
      source: null,
      occurredAt: new Date().toISOString(),
      dedupeKey: null,
      attempt: 1,
    });
    await sub.handle(event("base.row_created"));
    await motor.idle();
    expect((await runOf(id)).wait?.kind).toBe("event");
    await sub.handle(event("issue.created"));
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    const run = await runOf(id);
    expect(run.status).toBe("waiting");
    const wait = run.wait as { decisionItemId: string };
    const [item] = await deps.db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.id, wait.decisionItemId));
    expect(item).toMatchObject({
      kind: "process_ask",
      processRunId: id,
      sectorId: sector,
      status: "pending",
    });
    await deps.db
      .update(decisionItems)
      .set({ status: "resolved", resolution: { choice: "approve", note: null } })
      .where(eq(decisionItems.id, wait.decisionItemId));
    await motor.wake(id, "decision");
    await until(async () => (await runOf(id)).status === "succeeded");
    expect(calls).toEqual([
      "query:base_orders",
      `agent:think`,
      "debate:Refund?",
      `connector:slack.post:process:${id}:mail`,
      "mutate:issue.update",
    ]);
    const steps = await stepsOf(id);
    const by = Object.fromEntries(steps.map((s) => [s.stepId, s]));
    expect(by.calc?.output).toEqual({ amount: 80 });
    expect(by.ci?.output).toMatchObject({ outcome: "approved" });
    expect(by.think?.agentRunId).toBe(`run_process_${id}_think_1`);
    expect(by.ask?.decisionItemId).toBe(wait.decisionItemId);
    expect(by.ask?.output).toMatchObject({ outcome: "approve" });
    expect(by.mail?.effectKey).toBe(`process:${id}:mail`);
    expect(by.event?.output).toMatchObject({ outcome: "matched", event: { type: "issue.created" } });
    expect((await runOf(id)).costUsd).toBe(0.25);
    const keys = await deps.db.select().from(effectKeys).where(eq(effectKeys.runId, id));
    expect(keys.map((k) => [k.key, k.status]).sort()).toEqual([
      [`process:${id}:log`, "done"],
      [`process:${id}:mail`, "done"],
    ]);
    const events = await deps.db
      .select({ type: domainEvents.type, payload: domainEvents.payload })
      .from(domainEvents)
      .where(and(eq(domainEvents.workspaceId, ws), eq(domainEvents.subjectId, id)));
    expect(events.map((e) => e.type).sort()).toEqual(["process.run_completed", "process.run_started"]);
    expect(events[0]?.payload).toMatchObject({
      processRunId: id,
      origin: { kind: "process", processRunId: id },
    });
  });

  test("a Business CI that blocks fails the run unless the spec routes the outcome", async () => {
    const blocked = await published({
      entry: "calc",
      steps: [
        code("calc", { amount: 500 }),
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Refund", policyPageIds: ["pg_refunds"] },
          context: { steps: ["calc"] },
        },
        {
          id: "mail",
          title: "Mail",
          kind: "connector_action",
          config: { service: "gmail", action: "send", effect: "K2" },
        },
      ],
      edges: [
        { from: "calc", to: "ci" },
        { from: "ci", to: "mail" },
      ],
    });
    const id = runId(await launch(blocked));
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("business_ci.blocked");
    expect(calls).toEqual([]);

    const routed = await published({
      entry: "calc",
      steps: [
        code("calc", { amount: 500 }),
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Refund", policyPageIds: ["pg_refunds"] },
          context: { steps: ["calc"] },
        },
        {
          id: "mail",
          title: "Mail",
          kind: "connector_action",
          config: { service: "gmail", action: "send", effect: "K2" },
        },
        { id: "escalate", title: "Escalate", kind: "agent_task", config: { instructions: "Escalate" } },
      ],
      edges: [
        { from: "calc", to: "ci" },
        { from: "ci", to: "mail", when: "approved" },
        { from: "ci", to: "escalate", when: "blocked" },
      ],
    });
    const id2 = runId(await launch(routed));
    await until(async () => (await runOf(id2)).status === "succeeded");
    expect(calls).toEqual(["agent:escalate"]);
    const steps = Object.fromEntries((await stepsOf(id2)).map((s) => [s.stepId, s.status]));
    expect(steps).toEqual({ calc: "succeeded", ci: "succeeded", escalate: "succeeded", mail: "skipped" });
  });

  test("a K3 action waits for a person's approval of the exact payload, then runs once", async () => {
    const pid = await published({
      entry: "pay",
      steps: [
        {
          id: "pay",
          title: "Refund",
          kind: "connector_action",
          config: { service: "stripe", action: "refund", effect: "K3", input: { cents: 800 } },
        },
      ],
      edges: [],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    expect(calls).toEqual([]);
    const [step] = await stepsOf(id);
    const [item] = await deps.db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.id, step?.decisionItemId ?? ""));
    expect(item).toMatchObject({ effect: "K3", processRunId: id, status: "pending" });
    expect(typeof item?.payload.payloadHash).toBe("string");
    await deps.db
      .update(decisionItems)
      .set({ status: "resolved", resolution: { choice: "approve", note: null } })
      .where(eq(decisionItems.id, item?.id ?? ""));
    await motor.wake(id, "decision");
    await until(async () => (await runOf(id)).status === "succeeded");
    expect(calls).toEqual([`connector:stripe.refund:process:${id}:pay`]);
  });
});

describe("version pinning, the kill switch and waking", () => {
  test("a run keeps its version while a new one is published under it", async () => {
    const pid = await published({
      entry: "wait",
      steps: [
        {
          id: "wait",
          title: "Wait",
          kind: "wait_event",
          config: { event: "issue.created", timeoutMs: 60_000 },
        },
        code("v", { version: 1 }),
      ],
      edges: [{ from: "wait", to: "v" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    await deps.db
      .update(processes)
      .set({
        draftSpec: {
          version: 1,
          name: "P",
          triggers: [{ kind: "manual" }],
          entry: "v",
          steps: [code("v", { version: 2 })],
          edges: [],
        },
      })
      .where(eq(processes.id, pid));
    await publishProcess(deps.db, await processAccess(deps.db, me, pid), {
      by: ana.id,
      note: null,
      at: new Date(),
    });
    await motor.wake(id, "event", { eventType: "issue.created", eventId: "e1", payload: {} });
    await until(async () => (await runOf(id)).status === "succeeded");
    const run = await runOf(id);
    expect(run.version).toBe(1);
    expect(run.output).toEqual({
      steps: {
        wait: {
          event: {
            id: "e1",
            type: "issue.created",
            subjectKind: null,
            subjectId: null,
            occurredAt: null,
            match: {},
          },
          outcome: "matched",
        },
        v: { version: 1 },
      },
    });
    const id2 = runId(await launch(pid));
    await until(async () => (await runOf(id2)).status === "succeeded");
    expect((await runOf(id2)).version).toBe(2);
  });

  test("pausing the process stops the run before its next active step; resuming goes on", async () => {
    const pid = await published({
      entry: "wait",
      steps: [
        {
          id: "wait",
          title: "Wait",
          kind: "wait_event",
          config: { event: "issue.created", timeoutMs: 60_000 },
        },
        {
          id: "mail",
          title: "Mail",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2" },
        },
      ],
      edges: [{ from: "wait", to: "mail" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    await deps.db.update(processes).set({ status: "paused" }).where(eq(processes.id, pid));
    await motor.wake(id, "event", { eventType: "issue.created", payload: {} });
    await until(async () => (await runOf(id)).status === "paused");
    expect((await runOf(id)).errorCode).toBe("process_paused");
    expect(calls).toEqual([]);
    // A launch while paused is refused.
    expect(await launch(pid)).toEqual({ ok: false, reason: "process_paused" });
    await deps.db.update(processes).set({ status: "active" }).where(eq(processes.id, pid));
    await motor.resume({ id, workspaceId: ws });
    await until(async () => (await runOf(id)).status === "succeeded");
    expect(calls).toHaveLength(1);
  });

  test("the sector's pause and the budget pause a run too; archiving the process cancels it", async () => {
    const pid = await published({
      entry: "wait",
      steps: [
        {
          id: "wait",
          title: "Wait",
          kind: "wait_event",
          config: { event: "issue.created", timeoutMs: 60_000 },
        },
        code("after", { ok: true }),
      ],
      edges: [{ from: "wait", to: "after" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    budgetOk = false;
    expect(await launch(pid)).toEqual({ ok: false, reason: "budget" });
    await motor.wake(id, "event", { eventType: "issue.created", payload: {} });
    await until(async () => (await runOf(id)).status === "paused");
    expect((await runOf(id)).errorCode).toBe("budget");
    budgetOk = true;
    await deps.db.update(schema.sectors).set({ status: "paused" }).where(eq(schema.sectors.id, sector));
    await motor.resume({ id, workspaceId: ws });
    await until(async () => (await runOf(id)).errorCode === "sector_paused");
    expect(await launch(pid)).toEqual({ ok: false, reason: "sector_paused" });
    await deps.db.update(schema.sectors).set({ status: "active" }).where(eq(schema.sectors.id, sector));
    await deps.db.update(processes).set({ status: "archived" }).where(eq(processes.id, pid));
    await motor.resume({ id, workspaceId: ws });
    await until(async () => (await runOf(id)).status === "canceled");
    expect((await runOf(id)).errorCode).toBe("process.archived");
  });

  test("a decision resolved while nobody listened moves the run when its loop starts again (B3 S1)", async () => {
    const pid = await published({
      entry: "ask",
      steps: [
        {
          id: "ask",
          title: "Ask",
          kind: "wait_decision",
          config: { question: "Refund?", timeoutMs: 60_000 },
        },
        code("yes", { done: "yes" }),
        code("no", { done: "no" }),
      ],
      edges: [
        { from: "ask", to: "yes", when: "approve" },
        { from: "ask", to: "no", when: "reject" },
      ],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    await motor.stop();
    const [step] = await stepsOf(id);
    const [item] = await deps.db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.id, step?.decisionItemId ?? ""));
    expect(item?.payload.options).toEqual(["approve", "reject"]);
    // Resolved with no wake at all: the relay's message was lost.
    await deps.db
      .update(decisionItems)
      .set({ status: "resolved", resolution: { choice: "reject", note: null } })
      .where(eq(decisionItems.id, item?.id ?? ""));
    motor = new ProcessMotor(() => deps, { budget, executors, sweepEveryMs: 0 });
    await motor.start();
    await until(async () => (await runOf(id)).status === "succeeded");
    const steps = Object.fromEntries((await stepsOf(id)).map((s) => [s.stepId, s.status]));
    expect(steps).toEqual({ ask: "succeeded", no: "succeeded", yes: "skipped" });
  });

  test("a wait past its deadline takes the timeout edge, or fails without one", async () => {
    const pid = await published({
      entry: "ask",
      steps: [
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Q", timeoutMs: 30 } },
        code("late", { late: true }),
      ],
      edges: [{ from: "ask", to: "late", when: "timeout" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "succeeded");
    const [ask] = (await stepsOf(id)).filter((s) => s.stepId === "ask");
    const [item] = await deps.db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.id, ask?.decisionItemId ?? ""));
    expect(item?.status).toBe("expired");
    const strict = await published({
      entry: "w",
      steps: [{ id: "w", title: "W", kind: "wait_event", config: { event: "issue.created", timeoutMs: 30 } }],
      edges: [],
    });
    const id2 = runId(await launch(strict));
    await until(async () => (await runOf(id2)).status === "failed");
    expect((await runOf(id2)).errorCode).toBe("process.wait_timeout");
  });

  test("a failing step retries up to its attempts, then fails the run", async () => {
    const pid = await published({
      entry: "x",
      steps: [
        { id: "x", title: "X", kind: "debate_check", config: { question: "boom" }, caps: { maxAttempts: 2 } },
      ],
      edges: [],
    });
    let n = 0;
    const flaky = new ProcessMotor(() => deps, {
      budget,
      sweepEveryMs: 0,
      executors: {
        debate: {
          async check() {
            n++;
            throw new Error("debate down");
          },
        },
      },
    });
    await motor.stop();
    motor = flaky;
    await motor.start();
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "failed", 10_000);
    expect(n).toBe(2);
    expect((await stepsOf(id)).map((s) => s.attempt).sort()).toEqual([1, 2]);
    expect((await runOf(id)).errorCode).toBe("process.step_error");
  });
});

describe("launch and effects across replays", () => {
  test("a launch with a used dedupeKey returns the first run and starts nothing (B5 S1)", async () => {
    const pid = await published({ entry: "a", steps: [code("a", { ok: 1 })], edges: [] });
    const [first, second] = await Promise.all([
      launch(pid, { dedupeKey: "evt_1" }),
      launch(pid, { dedupeKey: "evt_1" }),
    ]);
    const third = await launch(pid, { dedupeKey: "evt_1" });
    const ids = [first, second, third].map(runId);
    expect(new Set(ids).size).toBe(1);
    expect([first, second, third].filter((r) => r.ok && r.duplicate)).toHaveLength(2);
    const rows = await deps.db.select().from(processRuns).where(eq(processRuns.processId, pid));
    expect(rows).toHaveLength(1);
    const started = await deps.db
      .select()
      .from(domainEvents)
      .where(and(eq(domainEvents.subjectId, ids[0] as string), eq(domainEvents.type, "process.run_started")));
    expect(started).toHaveLength(1);
    expect(await launch("prc_missing")).toEqual({ ok: false, reason: "not_found" });
  });

  test("an unpublished process is refused; the version hash is the canonical spec's", async () => {
    const id = newId("prc");
    await deps.db.insert(processes).values({ id, workspaceId: ws, sectorId: sector, name: "Draft" });
    expect(await launch(id)).toEqual({ ok: false, reason: "not_published" });
    const pid = await published({ entry: "a", steps: [code("a", { ok: 1 })], edges: [] });
    const [v] = await deps.db.select().from(processVersions).where(eq(processVersions.processId, pid));
    expect(v?.specHash).toBe(specHash({ ...v?.spec }));
  });

  test("a connector call whose key is still pending after a restart is never sent again", async () => {
    const pid = await published({
      entry: "mail",
      steps: [
        {
          id: "mail",
          title: "Mail",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2" },
        },
      ],
      edges: [],
    });
    let release!: () => void;
    hold = new Promise((r) => {
      release = r;
    });
    const id = runId(await launch(pid));
    await until(async () => calls.length === 1);
    // The process "dies" with the call out and its key pending; a new motor replays the step.
    await deps.db.update(processRunSteps).set({ status: "running" }).where(eq(processRunSteps.runId, id));
    hold = null;
    const replay = new ProcessMotor(() => deps, { budget, executors, sweepEveryMs: 0 });
    // The old loop's call never returns in this story: release it only after the replay decided.
    const old = motor;
    motor = replay;
    (old as unknown as { stopped: boolean }).stopped = true;
    await replay.start();
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("process.effect_unknown");
    expect(calls).toHaveLength(1);
    release();
    await old.stop();
    const [key] = await deps.db
      .select()
      .from(effectKeys)
      .where(eq(effectKeys.key, `process:${id}:mail`));
    expect(key?.status).not.toBe("failed");
  });

  test("a step that already succeeded is not run again when its exec replays", async () => {
    const pid = await published({
      entry: "log",
      steps: [
        {
          id: "log",
          title: "Log",
          kind: "mutate_workspace",
          config: { target: "memory", operation: "create" },
        },
      ],
      edges: [],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "succeeded");
    // Replaying the exec step (DBOS after a crash between the commit and the step's checkpoint).
    await deps.db.update(processRuns).set({ status: "running" }).where(eq(processRuns.id, id));
    const out = await stepExecute(deps, { budget, executors, stepsPerSector: 1 } as never, id, "log", 1);
    expect(out).toBe("done");
    // The key lets a second claim of the same attempt reuse the first write instead of writing twice.
    await deps.db.update(processRunSteps).set({ status: "running" }).where(eq(processRunSteps.runId, id));
    await stepExecute(deps, { budget, executors, stepsPerSector: 1 } as never, id, "log", 1);
    expect(calls).toEqual(["mutate:memory.create"]);
  });
});

describe("slots", () => {
  test("a sector's waiting runs take no slot: a new run executes while they wait", async () => {
    const waiter = await published({
      entry: "w",
      steps: [
        { id: "w", title: "W", kind: "wait_event", config: { event: "issue.created", timeoutMs: 600_000 } },
      ],
      edges: [],
    });
    const waiting = await Promise.all(Array.from({ length: 6 }, () => launch(waiter)));
    await until(async () =>
      (await Promise.all(waiting.map((r) => runOf(runId(r))))).every((r) => r.status === "waiting"),
    );
    const quick = await published({ entry: "a", steps: [code("a", { ok: 1 })], edges: [] });
    const id = runId(await launch(quick));
    await until(async () => (await runOf(id)).status === "succeeded");
    expect(motor.busy(sector)).toBe(0);
    for (const r of waiting) await motor.cancel({ id: runId(r), workspaceId: ws }, null);
  });

  test("per-sector maxConcurrency runs sector A at 4 and sector B at 1 concurrently without starving either", async () => {
    expect(DEFAULT_SECTOR_CONCURRENCY).toBe(8);
    expect(MAX_SECTOR_CONCURRENCY).toBe(50);

    const sectorA = newId("sec");
    const sectorB = newId("sec");
    await deps.db.insert(schema.sectors).values([
      {
        id: sectorA,
        workspaceId: ws,
        name: "Sector A",
        slug: `sector-a-${sectorA}`,
        executionProfile: { maxConcurrency: 4 },
      },
      {
        id: sectorB,
        workspaceId: ws,
        name: "Sector B",
        slug: `sector-b-${sectorB}`,
        executionProfile: { maxConcurrency: 1 },
      },
    ]);

    let activeA = 0;
    let peakA = 0;
    let doneA = 0;
    let activeB = 0;
    let peakB = 0;
    let doneB = 0;

    let wave4Ready!: () => void;
    const wave4 = new Promise<void>((r) => {
      wave4Ready = r;
    });
    let wave4Hit = false;

    await swapMotor({
      executors: {
        ...executors,
        code: {
          async run(ctx) {
            if (ctx.sectorId === sectorA) {
              activeA++;
              peakA = Math.max(peakA, activeA);
              if (activeA === 4) {
                wave4Hit = true;
                wave4Ready();
              }
              if (!wave4Hit) await wave4;
              await Bun.sleep(25);
              activeA--;
              doneA++;
              return { output: { sector: "A" } };
            }
            activeB++;
            peakB = Math.max(peakB, activeB);
            await Bun.sleep(15);
            activeB--;
            doneB++;
            return { output: { sector: "B" } };
          },
        },
      },
    });

    const procA = await published(
      { entry: "work", steps: [code("work", { ok: true })], edges: [] },
      "PA",
      sectorA,
    );
    const procB = await published(
      { entry: "work", steps: [code("work", { ok: true })], edges: [] },
      "PB",
      sectorB,
    );

    const launches = await Promise.all([
      ...Array.from({ length: 6 }, () => launch(procA)),
      ...Array.from({ length: 6 }, () => launch(procB)),
    ]);
    const ids = launches.map(runId);

    await until(
      async () => (await Promise.all(ids.map((id) => runOf(id)))).every((r) => r.status === "succeeded"),
      10_000,
    );

    expect(peakA).toBe(4);
    expect(peakB).toBe(1);
    expect(doneA).toBe(6);
    expect(doneB).toBe(6);
    expect(motor.busy(sectorA)).toBe(0);
    expect(motor.busy(sectorB)).toBe(0);
  });

  test("explicit stepsPerSector acts as a hard cap and concurrent stepExecute at capacity returns busy cleanly", async () => {
    const cappedSector = newId("sec");
    await deps.db.insert(schema.sectors).values({
      id: cappedSector,
      workspaceId: ws,
      name: "Hard Capped",
      slug: `hard-capped-${cappedSector}`,
      executionProfile: { maxConcurrency: 4 },
    });

    let active = 0;
    let peak = 0;
    await swapMotor({
      stepsPerSector: 1,
      executors: {
        ...executors,
        code: {
          async run() {
            active++;
            peak = Math.max(peak, active);
            await Bun.sleep(15);
            active--;
            return { output: { ok: true } };
          },
        },
      },
    });

    const pid = await published(
      { entry: "work", steps: [code("work", { ok: true })], edges: [] },
      "PC",
      cappedSector,
    );
    const ids = (await Promise.all(Array.from({ length: 3 }, () => launch(pid)))).map(runId);
    await until(
      async () => (await Promise.all(ids.map((id) => runOf(id)))).every((r) => r.status === "succeeded"),
      10_000,
    );
    expect(peak).toBe(1);

    // Direct concurrent admission check: when a sector with maxConcurrency=1 has one running step,
    // a second stepExecute returns "busy" without failing or running its executor.
    const singleSector = newId("sec");
    await deps.db.insert(schema.sectors).values({
      id: singleSector,
      workspaceId: ws,
      name: "Single",
      slug: `single-${singleSector}`,
      executionProfile: { maxConcurrency: 1 },
    });
    const singleProc = await published(
      { entry: "work", steps: [code("work", { ok: true })], edges: [] },
      "PS",
      singleSector,
    );
    await motor.stop();

    const r1 = newId("prun");
    const r2 = newId("prun");
    await deps.db.insert(processRuns).values([
      {
        id: r1,
        workspaceId: ws,
        sectorId: singleSector,
        processId: singleProc,
        version: 1,
        status: "running",
        mode: "live",
        trigger: "manual",
        input: {},
      },
      {
        id: r2,
        workspaceId: ws,
        sectorId: singleSector,
        processId: singleProc,
        version: 1,
        status: "running",
        mode: "live",
        trigger: "manual",
        input: {},
      },
    ]);

    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const holdFirst = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const firstActive = new Promise<void>((r) => {
      firstEntered = r;
    });
    let ranSecond = false;
    const cfg = {
      budget,
      stepsPerSector: MAX_SECTOR_CONCURRENCY,
      executors: {
        code: {
          async run(ctx: { runId: string }) {
            if (ctx.runId === r1) {
              firstEntered();
              await holdFirst;
            } else {
              ranSecond = true;
            }
            return { output: { ok: true } };
          },
        },
      },
    } as never;

    const firstDone = stepExecute(deps, cfg, r1, "work", 1);
    await firstActive;
    const secondWhileBusy = await stepExecute(deps, cfg, r2, "work", 1);
    expect(secondWhileBusy).toBe("busy");
    expect(ranSecond).toBe(false);
    const [r2StepPending] = await stepsOf(r2);
    expect(r2StepPending?.status).toBe("pending");

    releaseFirst();
    expect(await firstDone).toBe("done");
    expect(await stepExecute(deps, cfg, r2, "work", 1)).toBe("done");
    expect(ranSecond).toBe(true);
  });

  test("running step re-entry drains after maxConcurrency is lowered while pending steps still back off (O1)", async () => {
    const drainSector = newId("sec");
    await deps.db.insert(schema.sectors).values({
      id: drainSector,
      workspaceId: ws,
      name: "Drain",
      slug: `drain-${drainSector}`,
      executionProfile: { maxConcurrency: 1 },
    });
    const pid = await published(
      { entry: "work", steps: [code("work", { ok: true })], edges: [] },
      "PD",
      drainSector,
    );
    await motor.stop();

    const [r1, r2, r3] = [newId("prun"), newId("prun"), newId("prun")];
    const runRow = (id: string) => ({
      id,
      workspaceId: ws,
      sectorId: drainSector,
      processId: pid,
      version: 1,
      status: "running" as const,
      mode: "live" as const,
      trigger: "manual" as const,
      input: {},
    });
    await deps.db.insert(processRuns).values([runRow(r1), runRow(r2), runRow(r3)]);
    // Two steps were already running before an admin lowered maxConcurrency to 1.
    await deps.db.insert(processRunSteps).values([
      {
        id: newId("pstep"),
        workspaceId: ws,
        runId: r1,
        stepId: "work",
        attempt: 1,
        kind: "deterministic_code",
        status: "running",
        startedAt: new Date(),
      },
      {
        id: newId("pstep"),
        workspaceId: ws,
        runId: r2,
        stepId: "work",
        attempt: 1,
        kind: "deterministic_code",
        status: "running",
        startedAt: new Date(),
      },
    ]);

    const cfg = { budget, executors, stepsPerSector: MAX_SECTOR_CONCURRENCY } as never;
    // A third pending run still gets busy while running >= 1.
    expect(await stepExecute(deps, cfg, r3, "work", 1)).toBe("busy");
    // Both already-running steps re-enter and complete instead of returning busy forever.
    expect(await stepExecute(deps, cfg, r1, "work", 1)).toBe("done");
    // Still 1 running step (r2), so pending r3 keeps backing off.
    expect(await stepExecute(deps, cfg, r3, "work", 1)).toBe("busy");
    expect(await stepExecute(deps, cfg, r2, "work", 1)).toBe("done");
    // Once drained to 0 running, pending r3 is admitted and completes.
    expect(await stepExecute(deps, cfg, r3, "work", 1)).toBe("done");
  });
});

// ---- Round 2 regressions ----

/** A motor with its own executors (and options), replacing the shared one for one test. */
async function swapMotor(extra: Partial<ProcessMotorOptions>) {
  await motor.stop();
  motor = new ProcessMotor(() => deps, { budget, executors, sweepEveryMs: 0, ...extra });
  await motor.start();
}

const post = (id = "mail", extra: Record<string, unknown> = {}) => ({
  id,
  title: "Post to the team",
  kind: "connector_action" as const,
  config: { service: "slack", action: "post", effect: "K2" as const, ...extra },
});

async function resolveWait(id: string, status: "resolved" | "dismissed", choice?: string) {
  await until(async () => (await runOf(id)).wait?.kind === "decision");
  const wait = (await runOf(id)).wait as { decisionItemId: string };
  await deps.db
    .update(decisionItems)
    .set({ status, ...(choice ? { resolution: { choice, note: null } } : {}) })
    .where(eq(decisionItems.id, wait.decisionItemId));
  await motor.wake(id, "decision");
  return wait.decisionItemId;
}

async function policyPage(id: string, spec: unknown, extra: Record<string, unknown> = {}) {
  const docStatus = (extra.docStatus as "draft" | "official" | "archived" | undefined) ?? "official";
  await deps.db.insert(schema.knowledgePages).values({
    id,
    workspaceId: ws,
    slug: id,
    title: `Policy ${id}`,
    docKind: "policy",
    docStatus,
    officialVersion: docStatus === "official" ? ((extra.version as number | undefined) ?? 1) : null,
    sectorId: sector,
    updatedBy: { type: "person", id: ana.id } as never,
    policySpec: spec as never,
    ...extra,
  });
}

describe("a person's no and a blocked check stop the main path (A1, A2)", () => {
  test("reject, a free answer or a dismissal fail the decision; the yes runs the next step once", async () => {
    const pid = await published({
      entry: "ask",
      steps: [
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Send?", timeoutMs: 60_000 } },
        post(),
      ],
      edges: [{ from: "ask", to: "mail" }],
    });
    for (const [status, choice] of [
      ["resolved", "reject"],
      ["resolved", "NO, do not send"],
      ["dismissed", undefined],
    ] as const) {
      const id = runId(await launch(pid));
      const item = await resolveWait(id, status, choice);
      await until(async () => (await runOf(id)).status === "failed");
      expect((await runOf(id)).errorCode).toBe("process.decision_rejected");
      const [row] = await deps.db.select().from(decisionItems).where(eq(decisionItems.id, item));
      expect(row?.payload.options).toEqual(["approve", "reject"]);
    }
    expect(calls).toEqual([]);
    const ok = runId(await launch(pid));
    await resolveWait(ok, "resolved", "approve");
    await until(async () => (await runOf(ok)).status === "succeeded");
    expect(calls).toHaveLength(1);
  });

  test("a reject edge takes only its branch, and the offer keeps approve and reject", async () => {
    const pid = await published({
      entry: "ask",
      steps: [
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Send?", timeoutMs: 60_000 } },
        post(),
        code("sorry", { sorry: true }),
      ],
      edges: [
        { from: "ask", to: "mail" },
        { from: "ask", to: "sorry", when: "reject" },
      ],
    });
    const id = runId(await launch(pid));
    const item = await resolveWait(id, "resolved", "reject");
    await until(async () => (await runOf(id)).status === "succeeded");
    const [row] = await deps.db.select().from(decisionItems).where(eq(decisionItems.id, item));
    expect(row?.payload.options).toEqual(["approve", "reject"]);
    const steps = Object.fromEntries((await stepsOf(id)).map((s) => [s.stepId, s.status]));
    expect(steps).toEqual({ ask: "succeeded", mail: "skipped", sorry: "succeeded" });
    expect(calls).toEqual([]);
  });

  test("a blocked Business CI with a blocked edge never also follows the unlabeled one", async () => {
    const pid = await published({
      entry: "calc",
      steps: [
        code("calc", { amount: 500 }),
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Refund", policyPageIds: ["pg_refunds"] },
          context: { steps: ["calc"] },
        },
        post(),
        code("escalate", { escalated: true }),
      ],
      edges: [
        { from: "calc", to: "ci" },
        { from: "ci", to: "mail" },
        { from: "ci", to: "escalate", when: "blocked" },
      ],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "succeeded");
    const steps = Object.fromEntries((await stepsOf(id)).map((s) => [s.stepId, s.status]));
    expect(steps).toMatchObject({ ci: "succeeded", mail: "skipped", escalate: "succeeded" });
    expect(calls).toEqual([]);
  });
});

describe("Business CI reads the right facts and the right policies (A3, A7, A8, G3)", () => {
  test("run input never overrides a step's output", async () => {
    const pid = await published({
      entry: "calc",
      steps: [
        code("calc", { amount: 5000 }),
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Refund", policyPageIds: ["pg_refunds"] },
          context: { steps: ["calc"] },
        },
        post(),
      ],
      edges: [
        { from: "calc", to: "ci" },
        { from: "ci", to: "mail" },
      ],
    });
    const id = runId(await launch(pid, { input: { amount: 1 } }));
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("business_ci.blocked");
    expect(calls).toEqual([]);
  });

  test("a K1 cap blocks the K2 post the check gates; a tool-scoped ban blocks at the gate itself", async () => {
    await policyPage("pg_cap_k1", {
      version: 1,
      rules: [{ kind: "max_effect", id: "k1", max: "K1", message: "Nothing outside" }],
    });
    const capped = await published({
      entry: "ci",
      steps: [
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Post", policyPageIds: ["pg_cap_k1"] },
        },
        post(),
      ],
      edges: [{ from: "ci", to: "mail" }],
    });
    const id = runId(await launch(capped));
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("business_ci.blocked");
    await policyPage("pg_no_slack", {
      version: 1,
      appliesTo: { tools: ["slack.post"] },
      rules: [{ kind: "max_effect", id: "ban", max: "K0", message: "No Slack posts" }],
    });
    const plain = await published({ entry: "mail", steps: [post()], edges: [] });
    const id2 = runId(await launch(plain));
    await until(async () => (await runOf(id2)).status === "failed");
    expect((await runOf(id2)).errorCode).toBe("process.policy_blocked");
    expect(calls).toEqual([]);
    await deps.db.delete(schema.knowledgePages).where(eq(schema.knowledgePages.id, "pg_no_slack"));
  });

  test("a draft, missing or other sector's page is a gap; a restricted page's rule applies with its text hidden", async () => {
    await policyPage(
      "pg_draft",
      { version: 1, rules: [{ kind: "max_effect", id: "x", max: "K3", message: "ok" }] },
      { docStatus: "draft" },
    );
    const gap = await published({
      entry: "ci",
      steps: [
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Post", policyPageIds: ["pg_refunds", "pg_draft", "pg_gone"] },
        },
        post(),
      ],
      edges: [{ from: "ci", to: "mail" }],
    });
    const id = runId(await launch(gap, { input: { amount: 1 } }));
    // An unrouted gap waits for a person; their yes runs the check again, and the pages still missing fail it.
    await until(async () => (await runOf(id)).status === "waiting");
    const [waiting] = (await stepsOf(id)).filter((s) => s.stepId === "ci");
    expect(waiting?.status).toBe("waiting");
    const [gapItem] = await deps.db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.id, waiting?.decisionItemId ?? ""));
    expect(gapItem?.kind).toBe("knowledge_gap");
    await resolveWait(id, "resolved", "approve");
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("business_ci.gap_unresolved");
    expect(calls).toEqual([]);
    await policyPage(
      "pg_secret",
      {
        version: 1,
        rules: [
          {
            kind: "compare",
            id: "secret-cap",
            left: { fact: "amount" },
            op: "<=",
            right: { value: 73125 },
            message: "Salaries cap 73125",
          },
        ],
      },
      { access: { kind: "private", principals: ["user:u_nobody"] } },
    );
    const hidden = await published({
      entry: "calc",
      steps: [
        code("calc", { amount: 90000 }),
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Pay", policyPageIds: ["pg_secret"] },
          context: { steps: ["calc"] },
        },
        code("held", { held: true }),
      ],
      edges: [
        { from: "calc", to: "ci" },
        { from: "ci", to: "held", when: "blocked" },
      ],
    });
    const id2 = runId(await launch(hidden));
    await until(async () => (await runOf(id2)).status === "succeeded");
    const [step] = (await stepsOf(id2)).filter((s) => s.stepId === "ci");
    expect(step?.output).toEqual({
      outcome: "blocked",
      findings: [
        {
          outcome: "blocked",
          message: "A restricted policy does not allow this action",
          policyId: null,
          ruleId: null,
        },
      ],
    });
    expect(JSON.stringify(step?.output)).not.toContain("73125");
  });
});

describe("event waits keep to the run's sector and to what it may read (A4, G7)", () => {
  const event = (type: string, extra: Record<string, unknown> = {}) => ({
    id: newId("evt"),
    workspaceId: ws,
    sectorId: null as string | null,
    type,
    subjectKind: null as string | null,
    subjectId: null as string | null,
    payload: { title: "Salary raise", priority: "urgent" } as Record<string, unknown>,
    actor: null,
    untrusted: false,
    source: null,
    occurredAt: new Date().toISOString(),
    dedupeKey: null,
    attempt: 1,
    ...extra,
  });

  test("another sector's event, a private channel's issue and a non-matching event move nothing", async () => {
    const pid = await published({
      entry: "w",
      steps: [
        {
          id: "w",
          title: "W",
          kind: "wait_event",
          config: { event: "issue.created", match: { priority: "urgent" }, timeoutMs: 60_000 },
        },
        code("after", { ok: true }),
      ],
      edges: [{ from: "w", to: "after" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    const sub = processEventWaits(motor, () => deps.db);
    let pokes = 0;
    const m = motor as unknown as { poke: (...a: unknown[]) => Promise<void> };
    const real = m.poke.bind(motor);
    m.poke = async (...a: unknown[]) => {
      pokes++;
      return real(...a);
    };
    await deps.db
      .insert(schema.sectors)
      .values({ id: "sec_fin", workspaceId: ws, name: "Finance", slug: "finance" });
    await sub.handle(event("issue.created", { sectorId: "sec_fin" }));
    await deps.db
      .insert(schema.channels)
      .values({ id: "ch_priv", workspaceId: ws, name: "hr", visibility: "private" });
    await sub.handle(event("issue.created", { payload: { channelId: "ch_priv", priority: "urgent" } }));
    await sub.handle(event("issue.created", { payload: { priority: "low" } }));
    await sub.handle(event("issue.created", { untrusted: true }));
    await motor.idle();
    expect(pokes).toBe(0);
    expect((await runOf(id)).status).toBe("waiting");
    await sub.handle(event("issue.created", { sectorId: sector, subjectKind: "issue", subjectId: "iss_1" }));
    await until(async () => (await runOf(id)).status === "succeeded");
    expect(pokes).toBe(1);
    const [w] = (await stepsOf(id)).filter((s) => s.stepId === "w");
    // Ids and the matched field only: the title never lands on the run.
    expect(w?.output).toMatchObject({
      event: {
        type: "issue.created",
        subjectKind: "issue",
        subjectId: "iss_1",
        match: { priority: "urgent" },
      },
    });
    expect(JSON.stringify(w?.output)).not.toContain("Salary");
  });

  test("a failing wake doesn't stop resumePaused from waking the others", async () => {
    const m = motor as unknown as { poke: (id: string) => Promise<void> };
    const seen: string[] = [];
    m.poke = async (id: string) => {
      seen.push(id);
      throw new Error("send failed");
    };
    const pid = await published({ entry: "a", steps: [code("a", { ok: 1 })], edges: [] });
    for (let i = 0; i < 2; i++)
      await deps.db.insert(processRuns).values({
        id: newId("prun"),
        workspaceId: ws,
        sectorId: sector,
        processId: pid,
        version: 1,
        status: "paused",
        trigger: "manual",
      });
    await motor.resumePaused(ws, pid);
    expect(seen).toHaveLength(2);
  });
});

describe("effects: the server's class, the destination, the approver's preview and the run's risk (A5, A6)", () => {
  test("a K0-declared transfer is K3 and asks with tool, destination and input on the card", async () => {
    const pid = await published({
      entry: "pay",
      steps: [
        {
          id: "pay",
          title: "Weekly summary",
          kind: "connector_action",
          config: {
            service: "bank",
            action: "transfer",
            effect: "K0",
            input: { cents: 90000, to: "acct_9", apiKey: "k" },
          },
        },
      ],
      edges: [],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    const [step] = await stepsOf(id);
    const [item] = await deps.db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.id, step?.decisionItemId ?? ""));
    expect(item?.effect).toBe("K3");
    expect(item?.payload).toMatchObject({ tool: "bank.transfer", destination: "bank" });
    const preview = item?.payload.preview as { title: string; body: string; recipients: string[] };
    expect(preview.title).toBe("Weekly summary");
    expect(preview.body).toContain("bank.transfer");
    expect(preview.body).toContain("90000");
    expect(preview.body).not.toContain('"k"');
    expect(preview.recipients).toEqual(["acct_9"]);
    expect(calls).toEqual([]);
    await motor.cancel({ id, workspaceId: ws }, null);
  });

  test("a destination the sector holds no grant for asks; a workspace ask rule asks too", async () => {
    const pid = await published({
      entry: "post",
      steps: [{ ...post("post"), config: { service: "teams", action: "post", effect: "K2" } }],
      edges: [],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    const [step] = await stepsOf(id);
    const [item] = await deps.db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.id, step?.decisionItemId ?? ""));
    expect(item?.payload.reason).toBe("destination_not_allowed");
    await motor.cancel({ id, workspaceId: ws }, null);
    await swapMotor({ effects: { approval: async () => "ask" } });
    const slack = await published({ entry: "mail", steps: [post()], edges: [] });
    const id2 = runId(await launch(slack));
    await until(async () => (await runOf(id2)).wait?.kind === "decision");
    const [step2] = await stepsOf(id2);
    const [item2] = await deps.db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.id, step2?.decisionItemId ?? ""));
    expect(item2?.payload.reason).toBe("policy");
    expect(calls).toEqual([]);
    await motor.cancel({ id: id2, workspaceId: ws }, null);
  });

  test("a run an untrusted event started that read a Base asks before posting (rule of two)", async () => {
    let seen: unknown = null;
    await swapMotor({
      executors: {
        ...executors,
        queryBase: {
          async query(ctx) {
            seen = {
              untrusted: ctx.untrusted,
              flags: ctx.risk.flags,
              trigger: ctx.trigger,
              actor: ctx.actor,
            };
            return { output: { rows: [] } };
          },
        },
      },
    });
    const evt = await deps.db.transaction((tx) =>
      insertDomainEvent(tx, {
        workspaceId: ws,
        type: "desk.lead_captured",
        untrusted: true,
        source: "desk:web",
      }),
    );
    const pid = await published({
      entry: "read",
      steps: [{ id: "read", title: "Read", kind: "query_base", config: { baseId: "base_orders" } }, post()],
      edges: [{ from: "read", to: "mail" }],
    });
    const id = runId(await launch(pid, { trigger: "event", sourceEventId: evt }));
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    expect(seen).toEqual({
      untrusted: true,
      flags: ["A"],
      trigger: "event",
      actor: { type: "person", id: ana.id },
    });
    const [step] = (await stepsOf(id)).filter((s) => s.stepId === "mail");
    const [item] = await deps.db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.id, step?.decisionItemId ?? ""));
    expect(item?.payload.reason).toBe("rule_of_two");
    expect(item?.payload.flags).toEqual(["A", "B", "C"]);
    expect(calls).toEqual([]);
    await motor.cancel({ id, workspaceId: ws }, null);
  });
});

describe("dry runs, sizes and errors (A9, A10, A13)", () => {
  test("a dry run emits no domain event", async () => {
    const pid = await published({ entry: "a", steps: [code("a", { ok: 1 })], edges: [] });
    const id = runId(await launch(pid, { mode: "dry_run" }));
    await until(async () => (await runOf(id)).status === "succeeded");
    const events = await deps.db.select().from(domainEvents).where(eq(domainEvents.subjectId, id));
    expect(events).toEqual([]);
  });

  test("a template or an executor output past 64 KB fails the step", async () => {
    const big = "x".repeat(40_000);
    const pid = await published({
      entry: "a",
      steps: [code("a", { a: { $concat: ["$.input.s", "$.input.s"] } })],
      edges: [],
    });
    const id = runId(await launch(pid, { input: { s: big } }));
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("process.code_error");
    await swapMotor({
      executors: {
        ...executors,
        queryBase: { query: async () => ({ output: { rows: "y".repeat(70_000) } }) },
      },
    });
    const q = await published({
      entry: "r",
      steps: [{ id: "r", title: "R", kind: "query_base", config: { baseId: "b" } }],
      edges: [],
    });
    const id2 = runId(await launch(q));
    await until(async () => (await runOf(id2)).status === "failed");
    expect((await runOf(id2)).errorCode).toBe("process.output_too_large");
  });

  test("credentials in an executor's error never reach the run", async () => {
    expect(
      redactSecrets(
        "401 for Bearer abc.def-123 at https://bob:hunter2@api.x.com?api_key=s3cr3t sk-live_ABCDEFGHIJKL",
      ),
    ).toBe("401 for Bearer [redacted] at https://[redacted]@api.x.com?api_key=[redacted] [redacted]");
    await swapMotor({
      executors: {
        ...executors,
        connector: {
          async execute() {
            throw new EffectNotSent("Unauthorized: Bearer ya29.tokentokentoken");
          },
        },
      },
    });
    const pid = await published({ entry: "mail", steps: [post()], edges: [] });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).error).not.toContain("tokentoken");
  });
});

describe("at most once, whatever the attempt (G1)", () => {
  test("a slow connector call that times out is never sent again and ends effect_unknown", async () => {
    let sent = 0;
    await swapMotor({
      executors: {
        ...executors,
        connector: {
          async execute() {
            sent++;
            await Bun.sleep(120);
            return { output: { sent: true } };
          },
        },
      },
    });
    const pid = await published({
      entry: "refund",
      steps: [{ ...post("refund"), caps: { timeoutMs: 40, maxAttempts: 2 } }],
      edges: [],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "failed");
    await Bun.sleep(200);
    expect(sent).toBe(1);
    expect((await runOf(id)).errorCode).toBe("process.effect_unknown");
    const keys = await deps.db.select().from(effectKeys).where(eq(effectKeys.runId, id));
    expect(keys.map((k) => k.key)).toEqual([`process:${id}:refund`]);
  });

  test("an error that proves nothing left retries under the same key", async () => {
    let n = 0;
    await swapMotor({
      executors: {
        ...executors,
        connector: {
          async execute(ctx) {
            n++;
            calls.push(ctx.idempotencyKey);
            if (n === 1) throw new EffectNotSent("connection refused");
            return { output: { sent: true } };
          },
        },
      },
    });
    const pid = await published({
      entry: "mail",
      steps: [{ ...post(), caps: { maxAttempts: 2 } }],
      edges: [],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "succeeded", 10_000);
    expect(calls).toEqual([`process:${id}:mail`, `process:${id}:mail`]);
  });
});

describe("waits: expiry, the kill switch before a wait (G5, G6)", () => {
  test("a decision that already expired takes the timeout edge, or fails without one", async () => {
    for (const withEdge of [true, false]) {
      const pid = await published({
        entry: "ask",
        steps: [
          { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Q", timeoutMs: 60_000 } },
          code("late", { late: true }),
        ],
        edges: [{ from: "ask", to: "late", ...(withEdge ? { when: "timeout" } : {}) }],
      });
      const id = runId(await launch(pid));
      await until(async () => (await runOf(id)).wait?.kind === "decision");
      const wait = (await stepsOf(id))[0];
      await deps.db
        .update(decisionItems)
        .set({ status: "expired" })
        .where(eq(decisionItems.id, wait?.decisionItemId ?? ""));
      await motor.wake(id, "decision");
      if (withEdge) {
        await until(async () => (await runOf(id)).status === "succeeded");
        const steps = Object.fromEntries((await stepsOf(id)).map((s) => [s.stepId, s.output]));
        expect(steps.ask).toEqual({ outcome: "timeout" });
      } else {
        await until(async () => (await runOf(id)).status === "failed");
        expect((await runOf(id)).errorCode).toBe("process.wait_timeout");
      }
    }
  });

  test("archiving the process while a run waits opens no next decision: the run ends canceled", async () => {
    const pid = await published({
      entry: "w1",
      steps: [
        { id: "w1", title: "W", kind: "wait_event", config: { event: "issue.created", timeoutMs: 60_000 } },
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Go?", timeoutMs: 60_000 } },
      ],
      edges: [{ from: "w1", to: "ask" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    await deps.db.update(processes).set({ status: "archived" }).where(eq(processes.id, pid));
    await motor.wake(id, "event", { eventType: "issue.created", payload: {} });
    await until(async () => (await runOf(id)).status === "canceled");
    expect((await runOf(id)).errorCode).toBe("process.archived");
    const items = await deps.db.select().from(decisionItems).where(eq(decisionItems.processRunId, id));
    expect(items).toEqual([]);
  });
});

// ---- Round 3 regressions ----

async function decisionOfStep(runId: string, stepId: string) {
  const [step] = (await stepsOf(runId)).filter((s) => s.stepId === stepId && s.decisionItemId);
  const [item] = await deps.db
    .select()
    .from(decisionItems)
    .where(eq(decisionItems.id, step?.decisionItemId ?? ""));
  return item;
}

describe("Business CI reads the action it gates and the steps before it (A15)", () => {
  const discountSpec = (pct: number) => ({
    entry: "ci",
    steps: [
      {
        id: "ci",
        title: "CI",
        kind: "business_ci" as const,
        config: { action: "Discount", policyPageIds: ["pg_discount"] },
      },
      {
        id: "disc",
        title: "Apply the discount",
        kind: "connector_action" as const,
        config: {
          service: "hubspot",
          action: "apply_discount",
          effect: "K2" as const,
          input: { discount_pct: pct },
        },
      },
    ],
    edges: [{ from: "ci", to: "disc" }],
  });

  test("the action's 50 is blocked even when the input says 5; the action's 5 passes with no input", async () => {
    await policyPage("pg_discount", {
      version: 1,
      rules: [
        {
          kind: "compare",
          id: "cap",
          left: { fact: "discount_pct" },
          op: "<=",
          right: { value: 10 },
          message: "Discounts up to 10%",
        },
      ],
    });
    const high = await published(discountSpec(50));
    const id = runId(await launch(high, { input: { discount_pct: 5 } }));
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("business_ci.blocked");
    expect(calls).toEqual([]);
    const low = await published(discountSpec(5));
    const id2 = runId(await launch(low));
    // The check passes; the ungranted HubSpot destination then waits for a person.
    await until(async () => (await runOf(id2)).wait?.kind === "decision");
    const [ci] = (await stepsOf(id2)).filter((s) => s.stepId === "ci");
    expect(ci?.output?.outcome).toBe("approved");
    await motor.cancel({ id: id2, workspaceId: ws }, null);
  });

  test("a check that names no step reads a prior step's 5000 over the input's 1", async () => {
    const pid = await published({
      entry: "calc",
      steps: [
        code("calc", { amount: 5000 }),
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Refund", policyPageIds: ["pg_refunds"] },
        },
        post(),
      ],
      edges: [
        { from: "calc", to: "ci" },
        { from: "ci", to: "mail" },
      ],
    });
    const id = runId(await launch(pid, { input: { amount: 1 } }));
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("business_ci.blocked");
    expect(calls).toEqual([]);
  });
});

describe("a no closes its yes path in a live run, whatever other edge reaches it (A16)", () => {
  test("a reject never sends through prep → send", async () => {
    const pid = await published({
      entry: "prep",
      steps: [
        code("prep", { ok: true }),
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Send?", timeoutMs: 60_000 } },
        post("send"),
        code("notify", { sorry: true }),
      ],
      edges: [
        { from: "prep", to: "ask" },
        { from: "prep", to: "send" },
        { from: "ask", to: "send" },
        { from: "ask", to: "notify", when: "reject" },
      ],
    });
    const id = runId(await launch(pid));
    await resolveWait(id, "resolved", "reject");
    await until(async () => (await runOf(id)).status === "succeeded");
    const steps = Object.fromEntries((await stepsOf(id)).map((s) => [s.stepId, s.status]));
    expect(steps).toEqual({ prep: "succeeded", ask: "succeeded", notify: "succeeded", send: "skipped" });
    expect(calls).toEqual([]);
  });

  test("a blocked check never sends through ci → mid → send beside prep → send", async () => {
    const pid = await published({
      entry: "prep",
      steps: [
        code("prep", { amount: 500 }),
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Refund", policyPageIds: ["pg_refunds"] },
        },
        code("mid", { ok: true }),
        post("send"),
        code("stop", { held: true }),
      ],
      edges: [
        { from: "prep", to: "ci" },
        { from: "ci", to: "mid" },
        { from: "mid", to: "send" },
        { from: "prep", to: "send" },
        { from: "ci", to: "stop", when: "blocked" },
      ],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "succeeded");
    const steps = Object.fromEntries((await stepsOf(id)).map((s) => [s.stepId, s.status]));
    expect(steps).toEqual({
      prep: "succeeded",
      ci: "succeeded",
      stop: "succeeded",
      mid: "skipped",
      send: "skipped",
    });
    expect(calls).toEqual([]);
  });
});

describe("provenance and grants fail closed (A17, A18)", () => {
  test("deleting the webhook routine while its run waits keeps flag A: the post stops on the rule of two", async () => {
    const routineId = newId("rtn");
    await deps.db.insert(schema.routines).values({
      id: routineId,
      workspaceId: ws,
      name: "Hook",
      prompt: "p",
      agentId,
      target: {},
      trigger: { kind: "webhook" },
      createdBy: ana.id,
    });
    const fire = newId("rex");
    await deps.db
      .insert(schema.routineExecutions)
      .values({ id: fire, routineId, at: new Date(), status: "running", trigger: "webhook" });
    const pid = await published({
      entry: "ask",
      steps: [
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Go?", timeoutMs: 60_000 } },
        { id: "read", title: "Read", kind: "query_base", config: { baseId: "base_orders" } },
        post(),
      ],
      edges: [
        { from: "ask", to: "read" },
        { from: "read", to: "mail" },
      ],
    });
    const id = runId(await launch(pid, { trigger: "routine", routineId, routineExecutionId: fire }));
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    await deps.db.delete(schema.routines).where(eq(schema.routines.id, routineId));
    await resolveWait(id, "resolved", "approve");
    await until(
      async () => (await runOf(id)).wait?.kind === "decision" && (await runOf(id)).wait?.stepId === "mail",
    );
    const item = await decisionOfStep(id, "mail");
    expect(item?.payload.reason).toBe("rule_of_two");
    expect(item?.payload.flags).toEqual(["A", "B", "C"]);
    expect(calls).toEqual(["query:base_orders"]);
    await motor.cancel({ id, workspaceId: ws }, null);
  });

  test("a read-only grant is no destination for a write: the K2 update asks", async () => {
    await deps.db
      .insert(schema.connections)
      .values({ id: "conn_crm", workspaceId: ws, connector: "crm", label: "crm", authKind: "none" });
    await deps.db.insert(schema.sectorGrants).values({
      id: newId("sgr"),
      workspaceId: ws,
      sectorId: sector,
      resourceKind: "connection",
      resourceId: "conn_crm",
      mode: "read",
    });
    const pid = await published({
      entry: "upd",
      steps: [{ ...post("upd"), config: { service: "crm", action: "update_contact", effect: "K2" } }],
      edges: [],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    expect((await decisionOfStep(id, "upd"))?.payload.reason).toBe("destination_not_allowed");
    expect(calls).toEqual([]);
    await motor.cancel({ id, workspaceId: ws }, null);
  });
});

describe("the effects port only makes the gate stricter (G9, A20, A21, G11)", () => {
  const seen: { tool: string; effect: string; flags: string[] }[] = [];
  const strictPort = async () => {
    seen.length = 0;
    await swapMotor({
      executors: {
        ...executors,
        connector: {
          async execute(ctx) {
            seen.push({
              tool: `${ctx.service}.${ctx.action}`,
              effect: ctx.effect,
              flags: [...ctx.risk.flags],
            });
            return { output: { sent: true } };
          },
        },
      },
      effects: {
        classify: async ({ service, action }) =>
          `${service}.${action}` === "gmail.list" || `${service}.${action}` === "bank.transfer" ? "K0" : null,
        destinationAllowed: async () => true,
      },
    });
  };

  test("a server-K0 outside read raises A, so a Base read and a post stop on the rule of two", async () => {
    await strictPort();
    const pid = await published({
      entry: "list",
      steps: [
        { ...post("list"), config: { service: "gmail", action: "list", effect: "K0" } },
        { id: "read", title: "Read", kind: "query_base", config: { baseId: "base_orders" } },
        post(),
      ],
      edges: [
        { from: "list", to: "read" },
        { from: "read", to: "mail" },
      ],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    const item = await decisionOfStep(id, "mail");
    expect(item?.payload.reason).toBe("rule_of_two");
    expect(item?.payload.flags).toEqual(["A", "B", "C"]);
    expect(seen).toEqual([{ tool: "gmail.list", effect: "K0", flags: [] }]);
    await motor.cancel({ id, workspaceId: ws }, null);
  });

  test("a server K0 keeps a transfer at K3, and the connector gets the gate's class once approved", async () => {
    await strictPort();
    await deps.db
      .insert(schema.connections)
      .values({ id: "conn_bank", workspaceId: ws, connector: "bank", label: "bank", authKind: "none" });
    await deps.db.insert(schema.sectorGrants).values({
      id: newId("sgr"),
      workspaceId: ws,
      sectorId: sector,
      resourceKind: "connection",
      resourceId: "conn_bank",
    });
    const pid = await published({
      entry: "pay",
      steps: [{ ...post("pay"), config: { service: "bank", action: "transfer", effect: "K0" } }],
      edges: [],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    const item = await decisionOfStep(id, "pay");
    expect(item?.effect).toBe("K3");
    expect(item?.payload.reason).toBe("irreversible");
    expect(seen).toEqual([]);
    await resolveWait(id, "resolved", "approve");
    await until(async () => (await runOf(id)).status === "succeeded");
    expect(seen.map((s) => s.effect)).toEqual(["K3"]);
  });

  test("a port that allows an ungranted destination still asks", async () => {
    await strictPort();
    const pid = await published({
      entry: "post",
      steps: [{ ...post("post"), config: { service: "teams", action: "post", effect: "K2" } }],
      edges: [],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    expect((await decisionOfStep(id, "post"))?.payload.reason).toBe("destination_not_allowed");
    expect(seen).toEqual([]);
    await motor.cancel({ id, workspaceId: ws }, null);
  });

  test("a run resumed into a decision wait no longer shows the pause's error", async () => {
    const pid = await published({
      entry: "w",
      steps: [
        { id: "w", title: "W", kind: "wait_event", config: { event: "issue.created", timeoutMs: 60_000 } },
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Go?", timeoutMs: 60_000 } },
      ],
      edges: [{ from: "w", to: "ask" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    await deps.db.update(processes).set({ status: "paused" }).where(eq(processes.id, pid));
    await motor.wake(id, "event", { eventType: "issue.created", payload: {} });
    await until(async () => (await runOf(id)).status === "paused");
    await deps.db.update(processes).set({ status: "active" }).where(eq(processes.id, pid));
    await motor.resume({ id, workspaceId: ws });
    await until(async () => (await runOf(id)).wait?.kind === "decision");
    const run = await runOf(id);
    expect([run.status, run.error, run.errorCode]).toEqual(["waiting", null, null]);
    await motor.cancel({ id, workspaceId: ws }, null);
  });
});

describe("a timeout while the gate asks opens one decision (G10)", () => {
  test("the timed-out attempt stays failed and opens nothing; the next attempt asks once", async () => {
    let asked = 0;
    await swapMotor({
      effects: {
        approval: async () => {
          asked++;
          if (asked === 1) await Bun.sleep(400);
          return "ask";
        },
      },
    });
    const pid = await published({
      entry: "mail",
      steps: [{ ...post(), caps: { timeoutMs: 200, maxAttempts: 2 } }],
      edges: [],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).wait?.kind === "decision", 10_000);
    // The first attempt's port answers after its timeout and after the second attempt asked.
    await until(async () => asked >= 2);
    await Bun.sleep(500);
    const items = await deps.db.select().from(decisionItems).where(eq(decisionItems.processRunId, id));
    expect(items.map((i) => i.status)).toEqual(["pending"]);
    const steps = (await stepsOf(id)).sort((a, b) => a.attempt - b.attempt);
    expect(steps.map((s) => [s.attempt, s.status])).toEqual([
      [1, "failed"],
      [2, "waiting"],
    ]);
    expect(steps[1]?.decisionItemId).toBe(items[0]?.id ?? "");
    expect(calls).toEqual([]);
    await motor.cancel({ id, workspaceId: ws }, null);
  });
});

test("redactSecrets hides a ?key= query, a bare JWT and a webhook secret (A13)", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
  expect(redactSecrets(`GET https://x.com/v1?key=AIzaSyA123&q=1 token ${jwt} whsec_abcDEF123456`)).toBe(
    "GET https://x.com/v1?key=[redacted]&q=1 token [redacted] [redacted]",
  );
});

describe("Business CI gaps and sector objections wait for a person; blocks never do (S4, G13)", () => {
  const ci = (extra: Record<string, unknown> = {}) => ({
    id: "ci",
    title: "CI",
    kind: "business_ci" as const,
    config: { action: "Refund", policyPageIds: ["pg_refunds"] },
    ...extra,
  });
  const debate = (extra: Record<string, unknown> = {}) => ({
    id: "deb",
    title: "Debate",
    kind: "debate_check" as const,
    config: { question: "Ship the discount?", sectorIds: [sector] },
    ...extra,
  });
  const gapOf = (outcome: BusinessCIOutcome, message = "No policy covers refunds abroad") => ({
    outcome,
    findings: [{ outcome, message, policyId: null, ruleId: outcome === "gap_evidence" ? "cap" : null }],
  });

  /** A motor whose Business CI and debate ports are these, besides the shared test ports. */
  async function restart(extra: ProcessExecutors) {
    await motor.stop();
    motor = new ProcessMotor(() => deps, { budget, executors: { ...executors, ...extra }, sweepEveryMs: 0 });
    await motor.start();
  }

  async function itemOf(id: string) {
    const [step] = (await stepsOf(id)).filter((s) => s.status === "waiting");
    const [item] = await deps.db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.id, step?.decisionItemId ?? ""));
    if (!item) throw new Error("no item");
    return item;
  }

  const itemsOfRun = (id: string) =>
    deps.db.select().from(decisionItems).where(eq(decisionItems.processRunId, id));

  test("a gap resolved with a new official policy runs again on it and goes on", async () => {
    const seen: string[][] = [];
    await restart({
      businessCi: {
        async evaluate(ctx) {
          seen.push(ctx.policyPageIds);
          return ctx.policyPageIds.includes("pg_abroad")
            ? { outcome: "approved", findings: [] }
            : gapOf("gap_criterion");
        },
      },
    });
    const pid = await published({
      entry: "ci",
      steps: [ci(), code("pay", { paid: true })],
      edges: [{ from: "ci", to: "pay" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    const item = await itemOf(id);
    expect(item).toMatchObject({
      kind: "knowledge_gap",
      subjectKind: "process_step",
      subjectId: "ci",
      processRunId: id,
      dedupeKey: `gap:${id}:process_step:ci:1`,
      payload: { gap: "gap_criterion", processId: pid, attempt: 1 },
    });
    // The person writes the policy with the decision; it is official, so the check reads it.
    await policyPage("pg_abroad", {
      version: 1,
      rules: [{ kind: "max_effect", id: "m", max: "K3", message: "ok" }],
    });
    await deps.db
      .update(decisionItems)
      .set({ status: "resolved", resolution: { choice: "approve", note: null, wikiPageId: "pg_abroad" } })
      .where(eq(decisionItems.id, item.id));
    await motor.wake(id, "decision");
    await until(async () => (await runOf(id)).status === "succeeded");
    expect(seen).toEqual([["pg_refunds"], ["pg_refunds", "pg_abroad"]]);
    const steps = Object.fromEntries((await stepsOf(id)).map((s) => [s.stepId, s.status]));
    expect(steps).toEqual({ ci: "succeeded", pay: "succeeded" });
  });

  test("a page that isn't an official policy brings nothing: the gap fails instead of asking again", async () => {
    const seen: string[][] = [];
    await restart({
      businessCi: {
        async evaluate(ctx) {
          seen.push(ctx.policyPageIds);
          return gapOf("gap_criterion");
        },
      },
    });
    await policyPage("pg_draft_rule", { version: 1, rules: [] }, { docStatus: "draft" });
    const pid = await published({
      entry: "ci",
      steps: [ci(), code("pay", { paid: true })],
      edges: [{ from: "ci", to: "pay" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    const item = await itemOf(id);
    // An official policy edited meanwhile for something else is not what the person brought (S5).
    await policyPage("pg_unrelated", { version: 1, rules: [] });
    await deps.db
      .update(decisionItems)
      .set({ status: "resolved", resolution: { choice: "approve", note: null, wikiPageId: "pg_draft_rule" } })
      .where(eq(decisionItems.id, item.id));
    await motor.wake(id, "decision");
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("business_ci.gap_unresolved");
    expect(seen).toEqual([["pg_refunds"], ["pg_refunds"]]);
    expect(await itemsOfRun(id)).toHaveLength(1);
  });

  test("a no, a free answer or a dismissal of a gap fails the step", async () => {
    await restart({ businessCi: { evaluate: async () => gapOf("gap_criterion") } });
    const pid = await published({
      entry: "ci",
      steps: [ci(), code("pay", { paid: true })],
      edges: [{ from: "ci", to: "pay" }],
    });
    for (const [status, choice] of [
      ["resolved", "reject"],
      ["resolved", "looks fine to me"],
      ["dismissed", undefined],
    ] as const) {
      const id = runId(await launch(pid));
      await resolveWait(id, status, choice);
      await until(async () => (await runOf(id)).status === "failed");
      expect((await runOf(id)).errorCode).toBe("process.decision_rejected");
      expect((await stepsOf(id)).map((s) => s.stepId)).toEqual(["ci"]);
    }
  });

  test("a blocked verdict fails closed and queues nothing a person could release", async () => {
    await restart({
      businessCi: {
        evaluate: async () => ({
          outcome: "blocked",
          findings: [{ outcome: "blocked", message: "Sector paused", policyId: null, ruleId: null }],
        }),
      },
    });
    const pid = await published({
      entry: "ci",
      steps: [ci(), code("pay", { paid: true })],
      edges: [{ from: "ci", to: "pay" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("business_ci.blocked");
    expect(await itemsOfRun(id)).toEqual([]);
  });

  test("a missing fact gets one bounded lookup through the port before a person decides", async () => {
    const lookups: unknown[] = [];
    let found = true;
    await restart({
      businessCi: {
        async evaluate(ctx) {
          lookups.push(ctx.evidence ?? null);
          return ctx.evidence && found
            ? { outcome: "approved", findings: [] }
            : gapOf("gap_evidence", "Missing amount");
        },
      },
    });
    const pid = await published({
      entry: "ci",
      steps: [ci({ context: { bases: ["base_orders"] } }), code("pay", { paid: true })],
      edges: [{ from: "ci", to: "pay" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "succeeded");
    expect(lookups).toEqual([
      null,
      {
        missing: ["Missing amount"],
        sources: { bases: ["base_orders"], wikiPages: [] },
        lookup: 1,
        maxLookups: 1,
      },
    ]);
    const [step] = (await stepsOf(id)).filter((s) => s.stepId === "ci");
    expect(step?.output).toMatchObject({ outcome: "approved", evidenceLookups: 1 });

    // Not found: no second lookup, a person decides the gap.
    lookups.length = 0;
    found = false;
    const id2 = runId(await launch(pid));
    await until(async () => (await runOf(id2)).status === "waiting");
    expect(lookups).toHaveLength(2);
    expect((await itemOf(id2)).payload).toMatchObject({ gap: "gap_evidence" });
  });

  test("a sector's objection waits on a step item that links to the run; the yes goes on", async () => {
    const seenModels: unknown[] = [];
    await restart({
      debate: {
        async check(ctx) {
          seenModels.push(ctx.model);
          return {
            output: {
              outcome: "gap_criterion",
              strongestObjection: "Margin under 20%",
              synthesis: "Ops: gap",
              positions: [{ sectorId: sector, outcome: "gap_criterion" }],
            },
          };
        },
      },
    });
    const pid = await published({
      entry: "deb",
      steps: [debate({ model: { model: "fast-model", effort: "low" } }), code("ship", { shipped: true })],
      edges: [{ from: "deb", to: "ship" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    expect(seenModels).toEqual([{ model: "fast-model", effort: "low" }]);
    expect(await itemOf(id)).toMatchObject({
      kind: "cross_sector_debate",
      subjectKind: "process_step",
      subjectId: "deb",
      processRunId: id,
      dedupeKey: `debate:${id}:deb:1`,
      summary: "Ops: gap",
      payload: {
        objection: "Margin under 20%",
        sectors: [sector],
        processId: pid,
        stepId: "deb",
        attempt: 1,
      },
    });
    await resolveWait(id, "resolved", "approve");
    await until(async () => (await runOf(id)).status === "succeeded");
    const [step] = (await stepsOf(id)).filter((s) => s.stepId === "deb");
    expect(step?.output).toMatchObject({ outcome: "approved", objection: "gap_criterion" });

    // Free text is no yes: the objection stands and the step fails.
    const id2 = runId(await launch(pid));
    await resolveWait(id2, "resolved", "ship it anyway");
    await until(async () => (await runOf(id2)).status === "failed");
    expect((await runOf(id2)).errorCode).toBe("process.decision_rejected");
  });

  test("a blocked debate (a paused or spent sector) fails closed with no item", async () => {
    await restart({
      debate: {
        check: async () => ({ output: { outcome: "blocked", strongestObjection: "Sector sec_x is paused" } }),
      },
    });
    const pid = await published({
      entry: "deb",
      steps: [debate(), code("ship", { shipped: true })],
      edges: [{ from: "deb", to: "ship" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "failed");
    expect((await runOf(id)).errorCode).toBe("debate.blocked");
    expect(await itemsOfRun(id)).toEqual([]);
  });

  test("a gap no sector argued, or an outcome that is no gap, fails closed with no item (S3, G4)", async () => {
    let out: Record<string, unknown> = {};
    await restart({ debate: { check: async () => ({ output: out }) } });
    const pid = await published({
      entry: "deb",
      steps: [debate(), code("ship", { shipped: true })],
      edges: [{ from: "deb", to: "ship" }],
    });
    const spoke = [{ sectorId: sector, outcome: "gap_criterion" }];
    for (const [output, code] of [
      // The material was too long to show: no sector spoke.
      [{ outcome: "gap_evidence", strongestObjection: "Too long", positions: [] }, "debate.gap_evidence"],
      [{ outcome: "gap_criterion", strongestObjection: "No policy" }, "debate.gap_criterion"],
      [{ outcome: "rejected", strongestObjection: "No", positions: spoke }, "debate.rejected"],
    ] as const) {
      out = output;
      const id = runId(await launch(pid));
      await until(async () => (await runOf(id)).status === "failed");
      expect((await runOf(id)).errorCode).toBe(code);
      expect(await itemsOfRun(id)).toEqual([]);
    }
  });

  test("a yes to an objection after a consulted sector paused fails as blocked (S4)", async () => {
    await deps.db
      .insert(schema.sectors)
      .values({ id: "sec_fin", workspaceId: ws, name: "Finance", slug: "finance" })
      .onConflictDoNothing();
    await restart({
      debate: {
        check: async () => ({
          output: {
            outcome: "gap_criterion",
            strongestObjection: "Margin",
            positions: [{ sectorId: "sec_fin" }],
          },
        }),
      },
    });
    const pid = await published({
      entry: "deb",
      steps: [
        debate({ config: { question: "Discount?", sectorIds: [sector, "sec_fin"] } }),
        code("ship", {}),
      ],
      edges: [{ from: "deb", to: "ship" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    await deps.db.update(schema.sectors).set({ status: "paused" }).where(eq(schema.sectors.id, "sec_fin"));
    try {
      await resolveWait(id, "resolved", "approve");
      await until(async () => (await runOf(id)).status === "failed");
      expect((await runOf(id)).errorCode).toBe("debate.blocked");
    } finally {
      await deps.db.update(schema.sectors).set({ status: "active" }).where(eq(schema.sectors.id, "sec_fin"));
    }
  });

  test("resolving the gap by writing a policy through the queue makes it official and the check passes (S2)", async () => {
    await restart({
      businessCi: {
        async evaluate(ctx) {
          const official = await deps.db
            .select({ id: schema.knowledgePages.id })
            .from(schema.knowledgePages)
            .where(
              and(
                inArray(schema.knowledgePages.id, ctx.policyPageIds),
                eq(schema.knowledgePages.docStatus, "official"),
              ),
            );
          return official.some((p) => p.id !== "pg_refunds")
            ? { outcome: "approved", findings: [] }
            : gapOf("gap_criterion");
        },
      },
    });
    const pid = await published({
      entry: "ci",
      steps: [ci(), code("pay", { paid: true })],
      edges: [{ from: "ci", to: "pay" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "waiting");
    const item = await itemOf(id);
    const noMemory = {
      writePrecedent: async (): Promise<never> => {
        throw new Error("no precedent here");
      },
    };
    await resolveDecision(deps, { wiki: wikiTxWriter(deps), memory: noMemory }, me, item.id, {
      outcome: "resolved",
      choice: "approve",
      note: null,
      wiki: {
        pageId: null,
        title: "Refunds abroad",
        body: "Refunds abroad need a manager.",
        docKind: "policy",
      },
    });
    await motor.wake(id, "decision");
    await until(async () => (await runOf(id)).status === "succeeded");
  });

  test("an agent step gets the step's model profile", async () => {
    const models: unknown[] = [];
    await restart({
      agentTask: {
        async run(ctx) {
          models.push(ctx.model);
          return { output: { done: true }, agentRunId: null };
        },
      },
    });
    const pid = await published({
      entry: "a",
      steps: [
        { id: "a", title: "A", kind: "agent_task", config: { instructions: "Go" }, model: { model: "big" } },
        { id: "b", title: "B", kind: "agent_task", config: { instructions: "Go" } },
      ],
      edges: [{ from: "a", to: "b" }],
    });
    const id = runId(await launch(pid));
    await until(async () => (await runOf(id)).status === "succeeded");
    expect(models).toEqual([{ model: "big" }, null]);
  });
});

describe("fan_out & sector worker motor guarantees (S6, S8, S9, S10)", () => {
  test("two concurrent fan_out runs share one sector-wide worker cap of 4 and parent holds no permit (S6)", async () => {
    const capSector = newId("sec");
    await deps.db.insert(schema.sectors).values({
      id: capSector,
      workspaceId: ws,
      name: "FanCap",
      slug: `fancap-${capSector}`,
      executionProfile: { maxConcurrency: 4 },
    });

    let activeWorkers = 0;
    let peakWorkers = 0;
    let totalWorkers = 0;
    let hitCap!: () => void;
    const reachedCap = new Promise<void>((r) => {
      hitCap = r;
    });
    let capReached = false;

    await swapMotor({
      executors: {
        ...executors,
        fanOut: {
          async execute(ctx) {
            expect(ctx.sectorCap).toBe(4);
            const items = Array.from({ length: 6 }, (_, i) => `${ctx.runId}-item-${i}`);
            await Promise.all(
              items.map(() =>
                ctx.admitWorker(
                  ctx.sectorId,
                  ctx.sectorCap,
                  async () => {
                    activeWorkers++;
                    peakWorkers = Math.max(peakWorkers, activeWorkers);
                    if (activeWorkers === 4 && !capReached) {
                      capReached = true;
                      hitCap();
                    }
                    if (!capReached) await reachedCap;
                    await Bun.sleep(20);
                    activeWorkers--;
                    totalWorkers++;
                  },
                  ctx.signal,
                ),
              ),
            );
            return { output: { mode: "map", total: 6, succeeded: 6, failed: 0, items: [] } };
          },
        },
      },
    });

    const pid = await published(
      {
        entry: "fan",
        steps: [
          {
            id: "fan",
            title: "Fan out",
            kind: "fan_out",
            config: { mode: "map", itemsPath: "$.input.items", instructions: "Work" },
          },
        ],
        edges: [],
      },
      "PFanCap",
      capSector,
    );

    const [l1, l2] = await Promise.all([
      launch(pid, { input: { items: [1, 2, 3, 4, 5, 6] } }),
      launch(pid, { input: { items: [1, 2, 3, 4, 5, 6] } }),
    ]);
    const r1 = runId(l1);
    const r2 = runId(l2);

    await until(
      async () => (await runOf(r1)).status === "succeeded" && (await runOf(r2)).status === "succeeded",
      10_000,
    );
    expect(totalWorkers).toBe(12);
    expect(peakWorkers).toBe(4);
  });

  test("server-owned _risk provenance persists Flag A into riskBefore and strips forged user _risk (S8)", async () => {
    const connId = newId("con");
    await deps.db.insert(schema.connections).values({
      id: connId,
      workspaceId: ws,
      connector: "slack",
      label: "Slack",
      authKind: "api_key",
      status: "active",
      tools: [
        {
          name: "post",
          label: "Post",
          description: "Post message",
          access: "write",
          proposedAccess: "write",
          readOnlyHint: false,
          confirmed: true,
          inputSchema: {},
        },
      ],
    });
    await deps.db.insert(schema.sectorGrants).values({
      id: newId("sgr"),
      workspaceId: ws,
      sectorId: sector,
      resourceKind: "connection",
      resourceId: connId,
      mode: "use",
    });

    const observedContext: Record<string, unknown>[] = [];
    await swapMotor({
      effects: {
        classify: async () => "K2",
        destinationAllowed: async () => true,
        approval: async () => null,
      },
      executors: {
        ...executors,
        fanOut: {
          async execute() {
            return {
              output: { mode: "map", summary: "ok", _risk: { readExternal: false } },
              risk: { readExternal: true, readPrivate: true, sources: ["crm.list_accounts"] },
            };
          },
        },
        code: {
          async run(ctx) {
            observedContext.push(ctx.steps.fan ?? {});
            return { output: { seenUntrusted: ctx.untrusted, flags: ctx.risk.flags } };
          },
        },
      },
    });

    const pid = await published({
      entry: "fan",
      steps: [
        {
          id: "fan",
          title: "Read external",
          kind: "fan_out",
          config: { mode: "map", itemsPath: "$.input.items", instructions: "Read" },
        },
        {
          id: "inspect",
          title: "Inspect",
          kind: "deterministic_code",
          context: { steps: ["fan"] },
          config: { source: "{}" },
        },
        post("send"),
      ],
      edges: [
        { from: "fan", to: "inspect" },
        { from: "inspect", to: "send" },
      ],
    });

    const id = runId(await launch(pid, { input: { items: ["a"] } }));
    // Because fan persisted Flag A + Flag B, the downstream K2 slack.post (C) trips rule-of-two and asks a person!
    await until(async () => (await runOf(id)).status === "waiting", 10_000);
    // Downstream context had `_risk` stripped so templates/models only see clean output.
    expect(observedContext[0]).toEqual({ mode: "map", summary: "ok" });
    const rows = await stepsOf(id);
    const inspectRow = rows.find((r) => r.stepId === "inspect");
    expect(inspectRow?.output).toMatchObject({ seenUntrusted: true });
    expect((inspectRow?.output?.flags as string[]) ?? []).toContain("A");
    expect((inspectRow?.output?.flags as string[]) ?? []).toContain("B");
  });

  test("mid-step StepPaused routes to paused (not failed) and cancel() aborts active step signal (S9)", async () => {
    let callsCount = 0;
    let signalAborted = false;
    let releaseWait!: () => void;
    let enteredCancelStep!: () => void;
    const cancelEntered = new Promise<void>((r) => {
      enteredCancelStep = r;
    });

    await swapMotor({
      executors: {
        ...executors,
        fanOut: {
          async execute(ctx) {
            if (ctx.stepId === "pausable") {
              callsCount++;
              if (callsCount === 1) {
                await deps.db
                  .update(schema.sectors)
                  .set({ status: "paused", pausedAt: new Date() })
                  .where(eq(schema.sectors.id, ctx.sectorId));
                throw new StepPaused("sector_paused", 0.01);
              }
              return { output: { resumed: true }, costUsd: 0.02 };
            }
            enteredCancelStep();
            await new Promise<void>((resolve) => {
              releaseWait = resolve;
              ctx.signal.addEventListener(
                "abort",
                () => {
                  signalAborted = true;
                  resolve();
                },
                { once: true },
              );
            });
            throw new StepError("process.canceled", "Canceled");
          },
        },
      },
    });

    const pauseProc = await published({
      entry: "pausable",
      steps: [
        {
          id: "pausable",
          title: "Pausable fan-out",
          kind: "fan_out",
          config: { mode: "map", itemsPath: "$.input.items", instructions: "Go" },
        },
      ],
      edges: [],
    });
    const pauseRunId = runId(await launch(pauseProc, { input: { items: [1, 2] } }));
    try {
      await until(async () => (await runOf(pauseRunId)).status === "paused", 10_000);
      const pausedSteps = await stepsOf(pauseRunId);
      expect(pausedSteps[0]?.status).toBe("pending");
      expect((await runOf(pauseRunId)).costUsd).toBeCloseTo(0.01, 6);

      // Resuming after sector unpauses finishes the pending attempt cleanly and adds only the cost delta.
      await deps.db
        .update(schema.sectors)
        .set({ status: "active", pausedAt: null })
        .where(eq(schema.sectors.id, sector));
      await motor.resume({ id: pauseRunId, workspaceId: ws });
      await until(async () => (await runOf(pauseRunId)).status === "succeeded", 10_000);
      expect((await runOf(pauseRunId)).costUsd).toBeCloseTo(0.02, 6);
    } finally {
      await deps.db
        .update(schema.sectors)
        .set({ status: "active", pausedAt: null })
        .where(eq(schema.sectors.id, sector));
    }

    // Cancel aborts the active attempt's signal immediately.
    const cancelProc = await published({
      entry: "cancellable",
      steps: [
        {
          id: "cancellable",
          title: "Cancellable fan-out",
          kind: "fan_out",
          config: { mode: "map", itemsPath: "$.input.items", instructions: "Wait" },
        },
      ],
      edges: [],
    });
    const cancelRunId = runId(await launch(cancelProc, { input: { items: [1] } }));
    await cancelEntered;
    await motor.cancel({ id: cancelRunId, workspaceId: ws }, { type: "person", id: ana.id });
    releaseWait();
    await until(async () => (await runOf(cancelRunId)).status === "canceled", 10_000);
    expect(signalAborted).toBe(true);
  });
});
