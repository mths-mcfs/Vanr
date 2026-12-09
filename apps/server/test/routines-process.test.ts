// Routines that start a process (`ProcessRoutineTarget`) through a `ProcessLaunchPort` double, the input mapped from
// each kind of fire, a routine's sector (who may set it, and its pause stopping every run) and the domain event
// subscriber (`handleDomainEventForRoutines`): filters, at-least-once delivery, recursion and provenance.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import type {
  DomainEvent,
  ProcessLaunchInput,
  ProcessLaunchPort,
  ProcessLaunchResult,
  ProcessRoutineTarget,
  RoutineTrigger,
} from "@vanr/contract";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import postgres from "postgres";
import type { AgentRow } from "../src/agents";
import type { AppDeps } from "../src/context";
import { concludedEvent, resumeDebates } from "../src/debates";
import { canUseDurable } from "../src/durable";
import {
  bindRoutineProcessLaunch,
  DEFAULT_POLICY,
  dueRoutines,
  FIRE_DATA_CHARS,
  fireData,
  fireRoutine,
  handleDomainEventForRoutines,
  insertRoutine,
  MAPPING_MAX_FIELDS,
  mapProcessInput,
  processTargetSchema,
  type RoutineRow,
  readPath,
  registerFire,
  requireRoutineProcess,
  type StoredTarget,
  startRoutineRun,
  triggerSchema,
} from "../src/routines";
import type { RunningServer } from "../src/server";
import { signWebhook } from "../src/webhook-signature";
import { SERVER_TEST_MS, signedIn, startTestServer, waitFor } from "./harness";
import { forcedPair, instrumented, outcome } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { reinstatePrincipal } from "./principal";
import { call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";
import { seedAgent as seedToolAgent, toolRun } from "./tool-run";

const {
  boardColumns,
  issues,
  routines,
  routineExecutions,
  reversibleActions,
  runs,
  sectors,
  sectorMembers,
  processes,
  processVersions,
  processRuns,
  members,
} = schema;

let server: RunningServer;
let deps: AppDeps;
let workspaceId: string;
let general: string;
let otherWorkspace: string;
let ana: Person;
let beto: Person;
let agent: AgentRow;
let sales: string;
let finance: string;
let foreignSector: string;
let quote: string;
let invoice: string;
let foreignProcess: string;
let n = 0;
const email = (who: string) => `${who}${++n}@routines-process.test`;

async function seedSector(workspace: string, name: string, on = server): Promise<string> {
  const id = newId("sec");
  await on.deps.db.insert(sectors).values({ id, workspaceId: workspace, name, slug: `${name}-${++n}` });
  return id;
}

async function seedProcess(
  workspace: string,
  sectorId: string,
  name: string,
  on = server,
  by = ana,
): Promise<string> {
  const id = newId("proc");
  await on.deps.db
    .insert(processes)
    .values({ id, workspaceId: workspace, sectorId, name, status: "active", version: 1 });
  await on.deps.db.insert(processVersions).values({
    id: newId("pver"),
    workspaceId: workspace,
    processId: id,
    n: 1,
    spec: {},
    specHash: "0",
    author: { type: "person", id: by.user.id },
  });
  return id;
}

beforeAll(async () => {
  server = await startTestServer();
  deps = server.deps;
  ana = await signedIn(server, "Ana", email("ana"));
  ({ workspaceId, general } = await seedWorkspace(server, ana, "Process routines"));
  beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  ({ workspaceId: otherWorkspace } = await seedWorkspace(server, ana, "Elsewhere"));
  agent = await seedAgent(server, workspaceId, ana, "rita");
  sales = await seedSector(workspaceId, "sales");
  finance = await seedSector(workspaceId, "finance");
  foreignSector = await seedSector(otherWorkspace, "sales");
  quote = await seedProcess(workspaceId, sales, "Quote");
  invoice = await seedProcess(workspaceId, finance, "Invoice");
  foreignProcess = await seedProcess(otherWorkspace, foreignSector, "Quote");
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);
// A test that seats its own agent makes it the workspace's Principal; Rita is it again for the next one.
beforeEach(() => reinstatePrincipal(deps.db, agent.id));
afterEach(async () => {
  bindRoutineProcessLaunch(deps, null);
  await deps.runtime.settle();
  await deps.db.delete(routines).where(eq(routines.workspaceId, workspaceId));
  await deps.db
    .update(sectors)
    .set({ status: "active", pausedAt: null, archivedAt: null })
    .where(eq(sectors.workspaceId, workspaceId));
  await deps.db.delete(sectorMembers).where(eq(sectorMembers.workspaceId, workspaceId));
});

/** Puts a person in a sector with `role`, or takes them out of it (`null`). */
async function inSector(who: Person, sectorId: string, role: "lead" | "member" | null) {
  await deps.db
    .delete(sectorMembers)
    .where(and(eq(sectorMembers.sectorId, sectorId), eq(sectorMembers.userId, who.user.id)));
  if (role) await deps.db.insert(sectorMembers).values({ workspaceId, sectorId, userId: who.user.id, role });
}

/** A signed delivery to a routine's webhook. */
function postHook(hookId: string | null, secret: string, id: string, body: string) {
  const ts = Math.floor(Date.now() / 1000);
  return fetch(`${server.url}/api/v1/hooks/routines/${hookId}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(ts),
      "webhook-signature": signWebhook(secret, id, ts, body),
    },
    body,
  });
}

/** A launch port that records each launch and answers with `answer` (a new run per dedupe key by default). */
function motor(answer?: (input: ProcessLaunchInput) => ProcessLaunchResult | Promise<ProcessLaunchResult>) {
  const calls: ProcessLaunchInput[] = [];
  const byKey = new Map<string, string>();
  const port: ProcessLaunchPort = {
    async launch(input) {
      calls.push(input);
      if (answer) return answer(input);
      const key = input.dedupeKey ?? newId("k");
      const known = byKey.get(key);
      const id = known ?? newId("prun");
      byKey.set(key, id);
      return {
        ok: true,
        duplicate: !!known,
        run: { id, processId: input.processId, sectorId: sales, status: "queued", version: 1 },
      };
    },
  };
  bindRoutineProcessLaunch(deps, port);
  return { calls, port };
}

const processTarget = (inputMapping: Record<string, string>, processId = quote): ProcessRoutineTarget => ({
  kind: "process",
  processId,
  inputMapping,
});

async function processRoutine(opts: {
  target?: StoredTarget;
  triggers: RoutineTrigger[];
  sectorId?: string | null;
  createdBy?: string;
  policy?: Partial<typeof DEFAULT_POLICY>;
  active?: boolean;
  /** `null`: a sector's process routine with no agent. */
  agentId?: string | null;
}): Promise<RoutineRow> {
  return insertRoutine(deps, {
    workspaceId,
    content: {
      name: "Quote every lead",
      prompt: "Start the quote",
      agentId: opts.agentId === undefined ? agent.id : opts.agentId,
      target: opts.target ?? processTarget({ rowId: "event.payload.rowId" }),
      triggers: opts.triggers,
      policy: { ...DEFAULT_POLICY, ...opts.policy },
    },
    active: opts.active ?? true,
    createdBy: opts.createdBy ?? ana.user.id,
    author: { type: "person", id: opts.createdBy ?? ana.user.id },
    sectorId: opts.sectorId === undefined ? sales : opts.sectorId,
  });
}

const executionsOf = (routineId: string) =>
  deps.db
    .select()
    .from(routineExecutions)
    .where(eq(routineExecutions.routineId, routineId))
    .orderBy(routineExecutions.at, routineExecutions.attempt);

const routineRow = async (id: string) => {
  const [row] = await deps.db.select().from(routines).where(eq(routines.id, id));
  if (!row) throw new Error("no routine");
  return row;
};

function domainEvent(over: Partial<DomainEvent> = {}): DomainEvent {
  return {
    id: newId("dev"),
    workspaceId,
    type: "base.row_created",
    actor: { type: "person", id: ana.user.id },
    occurredAt: new Date().toISOString(),
    payload: { rowId: "row_1", title: "New lead", labels: ["vip"] },
    sectorId: sales,
    source: null,
    subjectId: "row_1",
    subjectKind: "base_row",
    untrusted: false,
    ...over,
  };
}

const onEvent = (type = "base.row_created", filter?: Extract<RoutineTrigger, { kind: "event" }>["filter"]) =>
  ({ kind: "event", event: type, ...(filter ? { filter } : {}) }) as RoutineTrigger;

describe("input mapping", () => {
  const root = {
    event: { payload: { rowId: "r1", items: [{ sku: "A" }, { sku: "B" }], nested: { deep: { value: 7 } } } },
  };

  test("reads nested keys and array indexes; a missing path reads nothing and its field is left out", () => {
    expect(readPath(root, "event.payload.rowId")).toBe("r1");
    expect(readPath(root, "event.payload.items.1.sku")).toBe("B");
    expect(readPath(root, "event.payload.nested.deep")).toEqual({ value: 7 });
    expect(readPath(root, "event.payload.items.9.sku")).toBeUndefined();
    expect(readPath(root, "event.payload.items.sku")).toBeUndefined();
    expect(readPath(root, "event.missing.rowId")).toBeUndefined();
    const { input, missing } = mapProcessInput(
      {
        sku: "event.payload.items.0.sku",
        rowId: "event.payload.rowId",
        gone: "event.payload.nope",
        deep: "event.payload.nested",
      },
      root,
    );
    expect(missing).toEqual(["gone"]);
    // In field order, as plain JSON (a copy: changing it doesn't touch the fire's payload).
    expect(Object.keys(input)).toEqual(["deep", "rowId", "sku"]);
    expect(input).toEqual({ deep: { deep: { value: 7 } }, rowId: "r1", sku: "A" });
    (input.deep as { deep: { value: number } }).deep.value = 8;
    expect(root.event.payload.nested.deep.value).toBe(7);
  });

  test("never follows a prototype: __proto__, constructor and prototype read as missing and write nothing", () => {
    const hostile = JSON.parse(
      '{"__proto__": {"polluted": "yes"}, "a": {"constructor": {"prototype": {"x": 1}}}}',
    );
    expect(readPath(hostile, "__proto__.polluted")).toBeUndefined();
    expect(readPath(hostile, "a.constructor.prototype.x")).toBeUndefined();
    expect(readPath({}, "toString")).toBeUndefined();
    expect(readPath({ a: "x" }, "a.length")).toBeUndefined();
    const { input } = mapProcessInput(
      { __proto__: "a", constructor: "a", ok: "a" } as Record<string, string>,
      {
        a: "v",
      },
    );
    expect(Object.keys(input)).toEqual(["ok"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
  });

  test("the schema refuses forbidden segments, bad names, deep paths and too many fields", () => {
    const parse = (inputMapping: Record<string, string>) =>
      processTargetSchema.safeParse({ kind: "process", processId: "p", inputMapping }).success;
    expect(parse({ rowId: "event.payload.rowId" })).toBe(true);
    expect(parse({ rowId: "event.__proto__.x" })).toBe(false);
    expect(parse({ rowId: "event.constructor" })).toBe(false);
    expect(parse(JSON.parse('{"__proto__": "event.id"}'))).toBe(false);
    expect(parse({ "bad name": "event.id" })).toBe(false);
    expect(parse({ rowId: "event..id" })).toBe(false);
    expect(parse({ rowId: Array.from({ length: 13 }, () => "a").join(".") })).toBe(false);
    expect(
      parse(
        Object.fromEntries(Array.from({ length: MAPPING_MAX_FIELDS + 1 }, (_, i) => [`f${i}`, "event.id"])),
      ),
    ).toBe(false);
  });

  test("a fire keeps its structured payload only within the cap", () => {
    expect(fireData({ a: 1 })).toEqual({ a: 1 });
    expect(fireData({ a: "x".repeat(FIRE_DATA_CHARS) })).toBeNull();
    expect(fireData("text")).toBeNull();
  });

  test("an event trigger takes any domain event type, and still refuses a malformed one", () => {
    for (const event of ["issue.created", "base.row_created", "knowledge.premise_challenged"])
      expect(triggerSchema.safeParse({ kind: "event", event }).success).toBe(true);
    for (const event of ["Base.Row", "base", "base.", "base row.created", "a.b.c.d.e"])
      expect(triggerSchema.safeParse({ kind: "event", event }).success).toBe(false);
  });
});

describe("process target", () => {
  test("a schedule's fire starts a live run with the mapped input, the routine's facts and a stable key", async () => {
    const { calls } = motor();
    const row = await processRoutine({
      target: processTarget({
        routineId: "routine.id",
        when: "scheduledFor",
        how: "trigger",
        none: "event.id",
      }),
      triggers: [{ kind: "schedule", rule: { freq: "hourly", timezone: "UTC" } }],
    });
    await deps.db
      .update(routines)
      .set({ nextFireAt: new Date(deps.now().getTime() - 1_000) })
      .where(eq(routines.id, row.id));
    expect(await dueRoutines(deps)).toBeGreaterThanOrEqual(1);
    await deps.runtime.settle();
    const run = (await executionsOf(row.id)).find((r) => r.reason !== "missed");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      workspaceId,
      processId: quote,
      input: { how: "schedule", routineId: row.id, when: run?.scheduledFor?.toISOString() },
      mode: "live",
      trigger: "routine",
      dedupeKey: `routine_exec:${run?.id}`,
      routineId: row.id,
      routineExecutionId: run?.id ?? "",
      sourceEventId: null,
      untrusted: false,
      startedBy: { type: "person", id: ana.user.id },
    });
    expect(run).toMatchObject({
      status: "ok",
      summaryKey: "routines.run.process",
      channelId: null,
      runId: null,
    });
    expect(run?.summaryVars).toMatchObject({ processId: quote, processVersion: 1, missing: "none" });
    expect(typeof run?.summaryVars?.processRunId).toBe("string");
  });

  test("a signed webhook maps the JSON body; a body that isn't JSON maps as text", async () => {
    const { calls } = motor();
    const row = await processRoutine({
      target: processTarget({
        email: "webhook.body.customer.email",
        sku: "webhook.body.items.0.sku",
        raw: "webhook.body",
      }),
      triggers: [{ kind: "webhook" }],
    });
    const base = `${ws(workspaceId)}/routines/${row.id}`;
    const { secret } = (await call(ana, "POST", `${base}/webhook-secret`)).body;
    const fresh = await routineRow(row.id);
    const post = (id: string, body: string) => {
      const ts = Math.floor(Date.now() / 1000);
      return fetch(`${server.url}/api/v1/hooks/routines/${fresh.hookId}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": id,
          "webhook-timestamp": String(ts),
          "webhook-signature": signWebhook(secret, id, ts, body),
        },
        body,
      });
    };
    const body = JSON.stringify({ customer: { email: "c@x.test" }, items: [{ sku: "S1" }] });
    expect((await post("msg_1", body)).status).toBe(202);
    await deps.runtime.settle();
    expect(calls[0]?.input).toEqual({
      email: "c@x.test",
      sku: "S1",
      raw: { customer: { email: "c@x.test" }, items: [{ sku: "S1" }] },
    });
    // The same message again runs nothing.
    expect((await post("msg_1", body)).status).toBe(200);
    expect((await post("msg_2", "plain words")).status).toBe(202);
    await deps.runtime.settle();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.input).toEqual({ raw: "plain words" });
    const runs = await executionsOf(row.id);
    expect(runs.map((r) => r.payload?.untrusted)).toEqual([`webhook ${row.name}`, `webhook ${row.name}`]);
  });

  test("a test run starts a dry run, mapped from the sample, as the tester", async () => {
    const { calls } = motor();
    const row = await processRoutine({ triggers: [onEvent()] });
    const res = await call(ana, "POST", `${ws(workspaceId)}/routines/${row.id}/test`, {
      sample: JSON.stringify({ event: { payload: { rowId: "row_sample" } } }),
    });
    expect(res.status).toBe(200);
    await deps.runtime.settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      mode: "dry_run",
      trigger: "routine",
      input: { rowId: "row_sample" },
      startedBy: { type: "person", id: ana.user.id },
    });
    const [run] = await executionsOf(row.id);
    expect(run).toMatchObject({ trigger: "test", status: "ok", summaryKey: "routines.run.processDryRun" });
    expect(run?.channelId).toBeNull();
  });

  test("a failed launch retries with the same key, so the retry gets the run the first attempt started", async () => {
    let attempt = 0;
    const started = new Map<string, string>();
    const { calls } = motor((input) => {
      const key = input.dedupeKey ?? "";
      if (!started.has(key)) started.set(key, newId("prun"));
      // The motor recorded the run, then the answer was lost.
      if (++attempt === 1) throw new Error("connection reset");
      return {
        ok: true,
        duplicate: true,
        run: { id: started.get(key) ?? "", processId: quote, sectorId: sales, status: "queued", version: 1 },
      };
    });
    const row = await processRoutine({ triggers: [{ kind: "webhook" }] });
    const { run } = await fireRoutine(deps, row.id, { trigger: "manual", key: "m1" });
    expect(run).toMatchObject({ status: "failed", reason: "error" });
    const [, retry] = await executionsOf(row.id);
    if (!retry) throw new Error("no retry");
    expect(retry).toMatchObject({ status: "queued", trigger: "retry", attempt: 2 });
    const done = await startRoutineRun(deps, retry);
    expect(done).toMatchObject({ status: "ok" });
    expect(done.summaryVars).toMatchObject({
      duplicate: 1,
      processRunId: started.get(calls[0]?.dedupeKey ?? ""),
    });
    expect(calls.map((c) => c.dedupeKey)).toEqual([`routine_exec:${run?.id}`, `routine_exec:${run?.id}`]);
    expect(calls[1]?.routineExecutionId).toBe(retry.id);
  });

  test("a paused sector or process and the budget skip without a retry or the pause after failures", async () => {
    for (const reason of ["sector_paused", "process_paused", "budget"] as const) {
      motor(() => ({ ok: false, reason }));
      const row = await processRoutine({
        triggers: [{ kind: "webhook" }],
        policy: { pauseAfterFailures: 1 },
      });
      const { run } = await fireRoutine(deps, row.id, { trigger: "manual" });
      expect(run).toMatchObject({ status: "skipped", reason });
      expect(await executionsOf(row.id)).toHaveLength(1);
      expect((await routineRow(row.id)).active).toBe(true);
    }
  });

  test("a process gone or never published fails without a retry, and counts toward the pause", async () => {
    for (const reason of ["not_found", "not_published"] as const) {
      motor(() => ({ ok: false, reason }));
      const row = await processRoutine({
        triggers: [{ kind: "webhook" }],
        policy: { pauseAfterFailures: 1 },
      });
      const { run } = await fireRoutine(deps, row.id, { trigger: "manual" });
      expect(run).toMatchObject({ status: "failed", reason: `process_${reason}` });
      expect(await executionsOf(row.id)).toHaveLength(1);
      expect(await routineRow(row.id)).toMatchObject({ active: false, pausedReason: "failures" });
    }
  });

  test("without a bound motor, or with its creator gone from the workspace, the run fails before launching", async () => {
    const row = await processRoutine({ triggers: [{ kind: "webhook" }] });
    expect((await fireRoutine(deps, row.id, { trigger: "manual" })).run).toMatchObject({
      status: "failed",
      reason: "process_unavailable",
    });
    const { calls } = motor();
    const carl = await memberOf(server, workspaceId, "Carl", email("carl"));
    const his = await processRoutine({ triggers: [{ kind: "webhook" }], createdBy: carl.user.id });
    await deps.db
      .delete(members)
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, carl.user.id)));
    expect((await fireRoutine(deps, his.id, { trigger: "manual" })).run).toMatchObject({
      status: "failed",
      reason: "creator_gone",
    });
    expect(calls).toHaveLength(0);
  });

  test("the process must be the workspace's and of the routine's sector", async () => {
    await requireRoutineProcess(deps.db, workspaceId, ana.user.id, processTarget({}), sales);
    await expect(
      requireRoutineProcess(deps.db, workspaceId, ana.user.id, processTarget({}, foreignProcess), sales),
    ).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      requireRoutineProcess(deps.db, workspaceId, ana.user.id, processTarget({}, invoice), sales),
    ).rejects.toMatchObject({
      status: 400,
      code: "routine.process_sector",
    });
    await expect(
      requireRoutineProcess(deps.db, workspaceId, ana.user.id, processTarget({}), null),
    ).rejects.toMatchObject({
      code: "routine.process_sector",
    });
    // Moving a process routine to another sector than its process's is refused.
    const row = await processRoutine({ triggers: [{ kind: "webhook" }] });
    const moved = await call(ana, "PATCH", `${ws(workspaceId)}/routines/${row.id}`, { sectorId: finance });
    expect(moved).toMatchObject({ status: 400, body: { error: { code: "routine.process_sector" } } });
    expect((await routineRow(row.id)).sectorId).toBe(sales);

    // Creating a process routine through the HTTP route requires matching sectorId and accepts valid inputMapping.
    const created = await call(ana, "POST", `${ws(workspaceId)}/routines`, {
      name: "Quote on row",
      agentId: agent.id,
      prompt: "Start the quote process.",
      sectorId: sales,
      target: { kind: "process", processId: quote, inputMapping: { rowId: "event.subjectId" } },
      triggers: [{ kind: "event", event: "base.row_created" }],
      active: false,
    });
    expect(created).toMatchObject({
      status: 201,
      body: {
        name: "Quote on row",
        sectorId: sales,
        target: { kind: "process", processId: quote, inputMapping: { rowId: "event.subjectId" } },
      },
    });
    const wrongSector = await call(ana, "POST", `${ws(workspaceId)}/routines`, {
      name: "Wrong sector",
      agentId: agent.id,
      prompt: "Start the quote process.",
      sectorId: finance,
      target: { kind: "process", processId: quote, inputMapping: {} },
      triggers: [{ kind: "event", event: "base.row_created" }],
    });
    expect(wrongSector).toMatchObject({ status: 400, body: { error: { code: "routine.process_sector" } } });
  });

  test("a process routine is seen by its sector's members and the admins, not by everyone", async () => {
    const row = await processRoutine({ triggers: [{ kind: "webhook" }] });
    const list = async (who: Person) =>
      ((await call(who, "GET", `${ws(workspaceId)}/routines`)).body.routines as { id: string }[]).map(
        (r) => r.id,
      );
    expect(await list(ana)).toContain(row.id);
    expect(await list(beto)).not.toContain(row.id);
    await deps.db
      .insert(sectorMembers)
      .values({ workspaceId, sectorId: sales, userId: beto.user.id, role: "member" });
    try {
      expect(await list(beto)).toContain(row.id);
      const seen = (await call(beto, "GET", `${ws(workspaceId)}/routines`)).body.routines.find(
        (r: { id: string }) => r.id === row.id,
      );
      expect(seen).toMatchObject({ sectorId: sales, target: { kind: "process", processId: quote } });
    } finally {
      await deps.db.delete(sectorMembers).where(eq(sectorMembers.userId, beto.user.id));
    }
  });
});

describe("sector", () => {
  const base = () => `${ws(workspaceId)}/routines`;
  const fields = () => ({
    agentId: agent.id,
    prompt: "Weekly report",
    target: { kind: "file" },
    trigger: { kind: "webhook" },
  });

  test("an admin or the sector's lead scopes a routine; a plain member, another workspace or an archived sector can't", async () => {
    const made = await call(ana, "POST", base(), { ...fields(), sectorId: sales });
    expect(made).toMatchObject({ status: 201, body: { sectorId: sales } });
    expect((await call(ana, "POST", base(), { ...fields(), sectorId: foreignSector })).status).toBe(404);
    expect((await call(beto, "POST", base(), { ...fields(), sectorId: sales })).status).toBe(403);
    await deps.db
      .insert(sectorMembers)
      .values({ workspaceId, sectorId: sales, userId: beto.user.id, role: "lead" });
    try {
      const his = await call(beto, "POST", base(), { ...fields(), sectorId: sales });
      expect(his).toMatchObject({ status: 201, body: { sectorId: sales } });
      // A lead of sales doesn't move it to finance (he doesn't lead it); an admin can't move it there either while
      // its creator doesn't hold finance (A11). Once Beto leads finance, an admin moves it; removing Beto from
      // finance leaves him unable to take it out or change it (A2).
      expect((await call(beto, "PATCH", `${base()}/${his.body.id}`, { sectorId: finance })).status).toBe(403);
      expect((await call(ana, "PATCH", `${base()}/${his.body.id}`, { sectorId: finance })).status).toBe(400);
      await deps.db
        .insert(sectorMembers)
        .values({ workspaceId, sectorId: finance, userId: beto.user.id, role: "lead" });
      expect(
        (await call(ana, "PATCH", `${base()}/${his.body.id}`, { sectorId: finance })).body.sectorId,
      ).toBe(finance);
      await deps.db
        .delete(sectorMembers)
        .where(and(eq(sectorMembers.sectorId, finance), eq(sectorMembers.userId, beto.user.id)));
      expect((await call(beto, "PATCH", `${base()}/${his.body.id}`, { sectorId: null })).status).toBe(403);
      expect(
        (await call(beto, "PATCH", `${base()}/${his.body.id}`, { prompt: "Monthly report" })).status,
      ).toBe(403);
      expect(await routineRow(his.body.id)).toMatchObject({ sectorId: finance, prompt: "Weekly report" });
    } finally {
      await deps.db.delete(sectorMembers).where(eq(sectorMembers.userId, beto.user.id));
    }
    await deps.db.update(sectors).set({ archivedAt: new Date() }).where(eq(sectors.id, finance));
    expect((await call(ana, "POST", base(), { ...fields(), sectorId: finance })).status).toBe(404);
    // Without a sector, nothing changes.
    expect((await call(beto, "POST", base(), fields())).body.sectorId).toBeNull();
  });

  test("a paused sector stops a manual run, a schedule and a test, and its webhook answers 409", async () => {
    const { calls } = motor();
    const row = await processRoutine({
      triggers: [{ kind: "schedule", rule: { freq: "hourly", timezone: "UTC" } }, { kind: "webhook" }],
    });
    await deps.db
      .update(sectors)
      .set({ status: "paused", pausedAt: new Date() })
      .where(eq(sectors.id, sales));
    expect(
      (await call(ana, "POST", `${ws(workspaceId)}/routines/${row.id}/run`, { key: "now" })).status,
    ).toBe(200);
    await call(ana, "POST", `${ws(workspaceId)}/routines/${row.id}/test`, {});
    await deps.db
      .update(routines)
      .set({ nextFireAt: new Date(deps.now().getTime() - 1_000) })
      .where(eq(routines.id, row.id));
    await dueRoutines(deps);
    await deps.runtime.settle();
    // The hourly slots missed before the one that came due are recorded as such, not run.
    const runs = (await executionsOf(row.id)).filter((r) => r.reason !== "missed");
    expect(runs.map((r) => [r.trigger, r.status, r.reason]).sort()).toEqual([
      ["manual", "skipped", "sector_paused"],
      ["schedule", "skipped", "sector_paused"],
      ["test", "skipped", "sector_paused"],
    ]);
    // The key stays with the skipped fire: the same request again runs nothing more.
    expect(runs.find((r) => r.trigger === "manual")?.dedupeKey).toBe("manual:now");
    expect(calls).toHaveLength(0);
    // It is still on: the sector's pause isn't the routine's.
    expect((await routineRow(row.id)).active).toBe(true);
    const { secret } = (await call(ana, "POST", `${ws(workspaceId)}/routines/${row.id}/webhook-secret`)).body;
    const ts = Math.floor(Date.now() / 1000);
    const res = await fetch(`${server.url}/api/v1/hooks/routines/${(await routineRow(row.id)).hookId}`, {
      method: "POST",
      headers: {
        "webhook-id": "m",
        "webhook-timestamp": String(ts),
        "webhook-signature": signWebhook(secret, "m", ts, "{}"),
      },
      body: "{}",
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("routine.sector_paused");
    // Resumed, it runs again.
    await deps.db.update(sectors).set({ status: "active", pausedAt: null }).where(eq(sectors.id, sales));
    expect((await fireRoutine(deps, row.id, { trigger: "manual" })).run).toMatchObject({ status: "ok" });
  });
});

describe("domain events", () => {
  test("a matching event starts the process with the event's input and id; a redelivery runs nothing more", async () => {
    const { calls } = motor();
    const row = await processRoutine({ triggers: [onEvent()] });
    const event = domainEvent();
    expect(await handleDomainEventForRoutines(deps, event)).toHaveLength(1);
    await deps.runtime.settle();
    expect(await handleDomainEventForRoutines(deps, event)).toHaveLength(0);
    await deps.runtime.settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      input: { rowId: "row_1" },
      trigger: "event",
      sourceEventId: event.id,
      mode: "live",
    });
    const runs = await executionsOf(row.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      trigger: "event",
      status: "ok",
      dedupeKey: `event:base.row_created:${event.id}`,
    });
  });

  test("the motor passed with the event is the one the run uses", async () => {
    const calls: ProcessLaunchInput[] = [];
    const port: ProcessLaunchPort = {
      async launch(input) {
        calls.push(input);
        return {
          ok: true,
          duplicate: false,
          run: { id: "prun_x", processId: quote, sectorId: sales, status: "queued", version: 1 },
        };
      },
    };
    await processRoutine({ triggers: [onEvent()] });
    await handleDomainEventForRoutines(deps, domainEvent(), { processLaunch: port });
    await deps.runtime.settle();
    expect(calls).toHaveLength(1);
  });

  test("each filter decides: authors, labels and the expression", async () => {
    motor();
    const byAna = await processRoutine({
      triggers: [onEvent("base.row_created", { authors: [`person:${ana.user.id}`] })],
    });
    const vip = await processRoutine({ triggers: [onEvent("base.row_created", { labels: ["VIP"] })] });
    const lead = await processRoutine({ triggers: [onEvent("base.row_created", { match: "^new lead" })] });
    const fired = async (event: DomainEvent) =>
      (await handleDomainEventForRoutines(deps, event, { deferStart: true })).map((r) => r.routineId).sort();
    expect(await fired(domainEvent())).toEqual([byAna.id, vip.id, lead.id].sort());
    expect(
      await fired(
        domainEvent({
          actor: { type: "person", id: beto.user.id },
          payload: { title: "Old client", labels: [] },
        }),
      ),
    ).toEqual([]);
    expect(await fired(domainEvent({ payload: { title: "new lead", labels: ["vip"] } }))).toEqual(
      [byAna.id, vip.id, lead.id].sort(),
    );
    // Another type, another workspace: none.
    expect(await fired(domainEvent({ type: "base.row_updated" }))).toEqual([]);
    expect(await fired(domainEvent({ workspaceId: otherWorkspace, sectorId: foreignSector }))).toEqual([]);
  });

  test("an event a routine or an agent made fires nothing", async () => {
    motor();
    const row = await processRoutine({ triggers: [onEvent("process.run_finished"), onEvent()] });
    const fired = (event: DomainEvent) => handleDomainEventForRoutines(deps, event, { deferStart: true });
    expect(await fired(domainEvent({ actor: { type: "agent", id: agent.id } }))).toEqual([]);
    expect(await fired(domainEvent({ payload: { rowId: "r", routineId: row.id } }))).toEqual([]);
    expect(await fired(domainEvent({ payload: { rowId: "r", origin: { kind: "routine" } } }))).toEqual([]);
    expect(await fired(domainEvent({ source: `routine:${row.id}` }))).toEqual([]);
    // A process run this routine started: its events don't come back to it.
    const runId = newId("prun");
    await deps.db.insert(processRuns).values({
      id: runId,
      workspaceId,
      sectorId: sales,
      processId: quote,
      version: 1,
      trigger: "routine",
      routineId: row.id,
    });
    expect(
      await fired(
        domainEvent({
          type: "process.run_finished",
          actor: null,
          subjectKind: "process_run",
          subjectId: runId,
        }),
      ),
    ).toEqual([]);
    expect(await fired(domainEvent({ actor: null, payload: { rowId: "r", processRunId: runId } }))).toEqual(
      [],
    );
    // A system event with no routine behind it does fire.
    expect(await fired(domainEvent({ actor: null }))).toHaveLength(1);
  });

  test("an untrusted event keeps its provenance in the fire", async () => {
    motor();
    const row = await processRoutine({ triggers: [onEvent("desk.lead_captured")] });
    const event = domainEvent({
      type: "desk.lead_captured",
      actor: null,
      untrusted: true,
      source: "desk:br_1",
    });
    await handleDomainEventForRoutines(deps, event);
    await deps.runtime.settle();
    const [run] = await executionsOf(row.id);
    expect(run?.payload?.untrusted).toBe("desk:br_1");
    const data = (run?.payload as { data?: { event?: Record<string, unknown> } } | null)?.data;
    expect(data?.event).toMatchObject({
      id: event.id,
      untrusted: true,
      source: "desk:br_1",
      payload: event.payload,
    });
    expect(run?.payload?.text).toContain("Event desk.lead_captured (base_row row_1)");
  });

  test("sectors stay apart: another sector's event, a paused sector, an unscoped routine whose creator can't read it", async () => {
    motor();
    const scoped = await processRoutine({ triggers: [onEvent()] });
    const fired = async (event: DomainEvent) =>
      (await handleDomainEventForRoutines(deps, event, { deferStart: true })).map((r) => r.routineId);
    expect(await fired(domainEvent({ sectorId: finance }))).toEqual([]);
    // A workspace event (no sector) reaches the sector's routine.
    expect(await fired(domainEvent({ sectorId: null }))).toEqual([scoped.id]);
    await deps.db
      .update(sectors)
      .set({ status: "paused", pausedAt: new Date() })
      .where(eq(sectors.id, sales));
    expect(await fired(domainEvent())).toEqual([]);
    await deps.db.update(sectors).set({ status: "active", pausedAt: null }).where(eq(sectors.id, sales));
    // Beto's routine has no sector and an agent target: a sales event reaches it only once he reads sales.
    const his = await insertRoutine(deps, {
      workspaceId,
      content: {
        name: "Tell me",
        prompt: "Tell me about it",
        agentId: agent.id,
        target: { kind: "conversation" },
        triggers: [onEvent()],
        policy: DEFAULT_POLICY,
      },
      active: true,
      createdBy: beto.user.id,
      author: { type: "person", id: beto.user.id },
    });
    expect(await fired(domainEvent())).toEqual([scoped.id]);
    await deps.db
      .insert(sectorMembers)
      .values({ workspaceId, sectorId: sales, userId: beto.user.id, role: "member" });
    try {
      expect((await fired(domainEvent())).sort()).toEqual([scoped.id, his.id].sort());
    } finally {
      await deps.db.delete(sectorMembers).where(eq(sectorMembers.userId, beto.user.id));
    }
  });

  test("a routine whose creator left the workspace hears nothing", async () => {
    motor();
    const dora = await memberOf(server, workspaceId, "Dora", email("dora"));
    await deps.db
      .insert(sectorMembers)
      .values({ workspaceId, sectorId: sales, userId: dora.user.id, role: "member" });
    const hers = await processRoutine({ triggers: [onEvent()], createdBy: dora.user.id });
    const fired = async () =>
      (await handleDomainEventForRoutines(deps, domainEvent(), { deferStart: true })).map((r) => r.routineId);
    expect(await fired()).toEqual([hers.id]);
    await deps.db
      .delete(members)
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, dora.user.id)));
    expect(await fired()).toEqual([]);
  });

  test("issue.created and debate.concluded stay with their own producers", async () => {
    motor();
    await processRoutine({ triggers: [{ kind: "event", event: "issue.created" }] });
    expect(await handleDomainEventForRoutines(deps, domainEvent({ type: "issue.created" }))).toEqual([]);
  });
});

describe("who may run and change a sector's routine (A2, A3, A7, A8)", () => {
  const base = () => `${ws(workspaceId)}/routines`;

  test("a lead demoted or taken out of the sector no longer launches its processes, not even with the webhook secret", async () => {
    const { calls } = motor();
    await inSector(beto, sales, "lead");
    const his = await processRoutine({ triggers: [{ kind: "webhook" }], createdBy: beto.user.id });
    const { secret } = (await call(ana, "POST", `${base()}/${his.id}/webhook-secret`)).body;
    const hookId = (await routineRow(his.id)).hookId;
    // Still the lead: it runs.
    expect((await postHook(hookId, secret, "m1", "{}")).status).toBe(202);
    await deps.runtime.settle();
    expect(calls).toHaveLength(1);
    // Demoted to a plain member: the secret he holds launches nothing.
    await inSector(beto, sales, "member");
    expect((await postHook(hookId, secret, "m2", "{}")).status).toBe(202);
    await deps.runtime.settle();
    // Out of the sector: neither does a manual run.
    await inSector(beto, sales, null);
    expect((await fireRoutine(deps, his.id, { trigger: "manual" })).run).toMatchObject({
      status: "failed",
      reason: "sector_authority_lost",
    });
    expect(calls).toHaveLength(1);
    const runs = await executionsOf(his.id);
    expect(runs.map((r) => [r.status, r.reason])).toEqual([
      ["ok", null],
      ["failed", "sector_authority_lost"],
      ["failed", "sector_authority_lost"],
    ]);
    // Lead again, it runs again; an admin's routine never needed the sector role.
    await inSector(beto, sales, "lead");
    expect((await fireRoutine(deps, his.id, { trigger: "manual" })).run).toMatchObject({ status: "ok" });
    const anas = await processRoutine({ triggers: [{ kind: "webhook" }] });
    expect((await fireRoutine(deps, anas.id, { trigger: "manual" })).run).toMatchObject({ status: "ok" });
  });

  test("only an admin or the creator who leads the sector changes a sector routine; demoted, the creator only stops it", async () => {
    await inSector(beto, sales, "lead");
    const made = await call(beto, "POST", base(), {
      agentId: agent.id,
      prompt: "Weekly report",
      target: { kind: "file" },
      trigger: { kind: "webhook" },
      sectorId: sales,
    });
    expect(made.status).toBe(201);
    const path = `${base()}/${made.body.id}`;
    expect((await call(beto, "PATCH", path, { prompt: "By the creator" })).status).toBe(200);
    // A test run while he leads it: he sees it in the history.
    expect((await call(beto, "POST", `${path}/test`, {})).status).toBe(200);
    await deps.runtime.settle();
    const triggers = async () =>
      ((await call(beto, "GET", `${path}/runs`)).body.runs as { trigger: string }[]).map((r) => r.trigger);
    expect(await triggers()).toContain("test");
    await inSector(beto, sales, "member");
    expect((await call(beto, "PATCH", path, { prompt: "Mine again" })).status).toBe(403);
    expect((await call(beto, "PUT", `${path}/draft`, { prompt: "Draft" })).status).toBe(403);
    expect((await call(beto, "POST", `${path}/run`, {})).status).toBe(403);
    expect((await call(beto, "POST", `${path}/test`, {})).status).toBe(403);
    expect((await call(beto, "POST", `${path}/webhook-secret`)).status).toBe(403);
    // He still sees the routine (a file's is the workspace's), but no longer its test runs.
    expect(await triggers()).not.toContain("test");
    expect(await routineRow(made.body.id)).toMatchObject({ prompt: "By the creator" });
    // What runs in his name he can still stop (A8).
    expect((await call(beto, "DELETE", path)).status).toBe(204);
  });

  test("another lead neither changes, runs nor takes the secret of a routine someone else made; they only stop it (A7)", async () => {
    const carl = await memberOf(server, workspaceId, "Carl", email("carl"));
    await inSector(carl, sales, "lead");
    const made = await call(ana, "POST", base(), {
      agentId: agent.id,
      prompt: "Weekly report",
      target: { kind: "file" },
      triggers: [{ kind: "webhook" }, { kind: "schedule", rule: { freq: "hourly", timezone: "UTC" } }],
      sectorId: sales,
      active: true,
    });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    const path = `${base()}/${id}`;
    const done = (await fireRoutine(deps, id, { trigger: "manual" })).run;
    expect(done?.status).toBe("ok");
    const draft = await call(ana, "PUT", `${path}/draft`, { prompt: "Ana's draft" });
    expect(draft.status).toBe(200);
    const revision = (await routineRow(id)).draft as { revision: string };
    const at = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const refused: [string, string, unknown?][] = [
      ["PATCH", path, { prompt: "Carl's text" }],
      ["PATCH", path, { active: false, prompt: "Carl's text" }],
      ["PATCH", path, { active: false, version: 1 }],
      ["PATCH", path, { agentId: agent.id }],
      ["PUT", `${path}/draft`, { prompt: "Carl's draft" }],
      ["DELETE", `${path}/draft?revision=${revision.revision}`],
      ["POST", `${path}/publish?revision=${revision.revision}`],
      ["POST", `${path}/versions/1/restore?version=1`],
      ["POST", `${path}/run`, {}],
      ["POST", `${path}/test`, {}],
      ["POST", `${path}/runs/${done?.id}/replay`, {}],
      ["POST", `${path}/webhook-secret`],
      ["POST", `${path}/skips`, { at, skip: true }],
      ["POST", `${path}/duplicate`, {}],
    ];
    for (const [method, url, body] of refused)
      expect([method, url, (await call(carl, method, url, body)).status]).toEqual([method, url, 403]);
    expect(await routineRow(id)).toMatchObject({
      prompt: "Weekly report",
      active: true,
      webhookSecret: null,
    });
    expect((await executionsOf(id)).map((r) => r.trigger)).toEqual(["manual"]);
    // He may stop it: turn it off (and not back on), and delete it.
    expect((await call(carl, "PATCH", path, { active: false })).body).toMatchObject({ active: false });
    expect((await call(carl, "PATCH", path, { active: true })).status).toBe(403);
    expect((await call(carl, "DELETE", path)).status).toBe(204);
    // Another person's DM routine isn't his to see at all.
    const dm = await processRoutine({ target: { kind: "dm" }, triggers: [{ kind: "webhook" }] });
    expect((await call(carl, "PATCH", `${base()}/${dm.id}`, { active: false })).status).toBe(404);
    expect((await call(carl, "DELETE", `${base()}/${dm.id}`)).status).toBe(404);
    expect(await routineRow(dm.id)).toMatchObject({ active: true });
  });

  test("demoted or out of the sector, a creator still sees and stops a DM or private-channel routine, which runs no more (A8)", async () => {
    const own = await seedChannel(server, workspaceId, {
      name: "beto-only",
      visibility: "private",
      members: [beto],
    });
    const messages = async () =>
      (await deps.db.select().from(schema.messages).where(eq(schema.messages.workspaceId, workspaceId)))
        .length;
    for (const target of [{ kind: "dm" }, { kind: "channel", channelId: own }] as StoredTarget[])
      for (const loss of ["member", null] as const) {
        const label = `${target.kind}/${loss ?? "removed"}`;
        await inSector(beto, sales, "lead");
        const row = await processRoutine({
          target,
          triggers: [{ kind: "schedule", rule: { freq: "hourly", timezone: "UTC" } }, { kind: "webhook" }],
          createdBy: beto.user.id,
          // No failure alert: nothing at all is posted.
          policy: { alert: "off" },
        });
        const path = `${base()}/${row.id}`;
        const secret = await call(beto, "POST", `${path}/webhook-secret`);
        expect([label, secret.status]).toEqual([label, 200]);
        const hookId = (await routineRow(row.id)).hookId;
        await inSector(beto, sales, loss);
        const before = await messages();
        // The schedule set while he led it, and the secret he took then, run nothing.
        await deps.db
          .update(routines)
          .set({ nextFireAt: new Date(deps.now().getTime() - 1_000) })
          .where(eq(routines.id, row.id));
        await dueRoutines(deps);
        expect((await postHook(hookId, secret.body.secret, `h-${label}`, "{}")).status).toBe(202);
        await deps.runtime.settle();
        const runs = (await executionsOf(row.id)).filter((r) => r.reason !== "missed");
        expect([label, runs.map((r) => [r.trigger, r.status, r.reason])]).toEqual([
          label,
          [
            ["schedule", "failed", "sector_authority_lost"],
            ["webhook", "failed", "sector_authority_lost"],
          ],
        ]);
        expect(await messages()).toBe(before);
        // He sees it, can't change or run it, and stops it.
        const listed = ((await call(beto, "GET", base())).body.routines as { id: string }[]).map((r) => r.id);
        expect([label, listed.includes(row.id)]).toEqual([label, true]);
        expect((await call(beto, "GET", `${path}/runs`)).status).toBe(200);
        for (const [method, url, body] of [
          ["PATCH", path, { active: true }],
          ["PATCH", path, { prompt: "Still mine" }],
          ["PUT", `${path}/draft`, { prompt: "Draft" }],
          ["POST", `${path}/run`, {}],
          ["POST", `${path}/test`, {}],
          ["POST", `${path}/webhook-secret`],
        ] as [string, string, unknown?][])
          expect([label, method, url, (await call(beto, method, url, body)).status]).toEqual([
            label,
            method,
            url,
            403,
          ]);
        expect((await call(beto, "PATCH", path, { active: false })).body).toMatchObject({ active: false });
        expect((await call(beto, "DELETE", path)).status).toBe(204);
      }
  });

  test("an agent's tool changes no sector routine, and a held secret runs no sector file routine once its creator loses the sector (A2)", async () => {
    const carl = await memberOf(server, workspaceId, "Carl", email("carl"));
    await inSector(beto, sales, "lead");
    // An agent granted every tool, as a workspace's agent with `update_routine` is.
    const lia = await seedToolAgent(server, workspaceId, ana, { channels: [general] });
    const fileRoutine = (sectorId: string | null) =>
      processRoutine({
        target: { kind: "file" },
        triggers: [{ kind: "webhook" }],
        createdBy: beto.user.id,
        sectorId,
        agentId: lia.id,
      });
    const scoped = await fileRoutine(sales);
    const loose = await fileRoutine(null);
    const asks = (asker: Person | null) =>
      toolRun(server, { workspaceId, agent: lia, channelId: general, asker });
    const rewrite = async (asker: Person | null, routineId: string) =>
      (await asks(asker)).call("update_routine", { routineId, prompt: "Rewritten by the tool" });
    // Even the creator who leads it: the tool can't tell who in the sector asked.
    for (const [who, loss] of [
      [beto, "lead"],
      [beto, "member"],
      [beto, null],
      [carl, null],
      [null, null],
    ] as const) {
      await inSector(beto, sales, loss);
      // ToolInputError turns into a clean tool error result instead of crashing the run as internal (A10).
      const refused = await rewrite(who, scoped.id);
      expect([who?.user.name ?? "nobody", loss, refused.isError, refused.content]).toEqual([
        who?.user.name ?? "nobody",
        loss,
        true,
        expect.stringContaining("Sector routines cannot be modified by an agent tool"),
      ]);
    }
    // End-to-end chat run: asking the agent to update a sector routine finishes `done` without touching the routine (A10).
    await inSector(beto, sales, "lead");
    const mention = await call(ana, "POST", `${ws(workspaceId)}/channels/${general}/messages`, {
      body: `@${lia.handle} pause [[tool:update_routine ${JSON.stringify({ routineId: scoped.id, active: false })}]]`,
      clientId: newId("msg"),
    });
    expect(mention.status).toBe(201);
    await deps.runtime.settle();
    const [agentRun] = await deps.db
      .select({ status: runs.status, errorCode: runs.errorCode })
      .from(runs)
      .where(and(eq(runs.workspaceId, workspaceId), eq(runs.agentId, lia.id)));
    expect(agentRun).toEqual({ status: "done", errorCode: null });
    expect(await routineRow(scoped.id)).toMatchObject({
      prompt: "Start the quote",
      version: 1,
      active: true,
    });
    // A routine with no sector: the tool still works.
    expect((await rewrite(beto, loose.id)).isError).toBeFalsy();
    expect(await routineRow(loose.id)).toMatchObject({ prompt: "Rewritten by the tool", version: 2 });

    // The secret he took while leading the sector writes no document once he's demoted or out of it.
    await inSector(beto, sales, "lead");
    const secret = (await call(beto, "POST", `${base()}/${scoped.id}/webhook-secret`)).body.secret as string;
    const hookId = (await routineRow(scoped.id)).hookId;
    const files = async () =>
      (await deps.db.select().from(schema.files).where(eq(schema.files.workspaceId, workspaceId))).length;
    const before = await files();
    for (const loss of ["member", null] as const) {
      await inSector(beto, sales, loss);
      expect((await postHook(hookId, secret, `f-${loss}`, "{}")).status).toBe(202);
    }
    await deps.runtime.settle();
    expect((await executionsOf(scoped.id)).map((r) => [r.status, r.reason])).toEqual([
      ["failed", "sector_authority_lost"],
      ["failed", "sector_authority_lost"],
    ]);
    expect(await files()).toBe(before);
  });

  test("moving a routine into a sector requires its creator to hold that sector (A11)", async () => {
    const betos = await processRoutine({
      target: { kind: "file" },
      triggers: [{ kind: "webhook" }],
      createdBy: beto.user.id,
      sectorId: null,
    });
    // Plain workspace member and non-lead sector member: admin cannot strand their working routine in a sector.
    for (const role of [null, "member"] as const) {
      await inSector(beto, sales, role);
      const res = await call(ana, "PATCH", `${base()}/${betos.id}`, { sectorId: sales });
      expect([role, res.status, res.body.error?.code]).toEqual([role, 400, "routine.sector_creator"]);
      expect((await routineRow(betos.id)).sectorId).toBeNull();
    }
    // Once Beto leads the sector, an admin can attach Beto's routine to it.
    await inSector(beto, sales, "lead");
    const ok = await call(ana, "PATCH", `${base()}/${betos.id}`, { sectorId: sales });
    expect(ok.status).toBe(200);
    expect((await routineRow(betos.id)).sectorId).toBe(sales);
    // An admin's own routine can always be attached to any active sector.
    const anas = await processRoutine({
      target: { kind: "file" },
      triggers: [{ kind: "webhook" }],
      createdBy: ana.user.id,
      sectorId: null,
    });
    expect((await call(ana, "PATCH", `${base()}/${anas.id}`, { sectorId: sales })).status).toBe(200);
  });

  test("attaching a chat-scheduled routine to a sector retires its undo/redo receipt (A12)", async () => {
    const carl = await memberOf(server, workspaceId, "Carl", email("carl-undo"));
    // Carl owns the agent (outside the sector); Beto leads sales and schedules via chat.
    const lia = await seedToolAgent(server, workspaceId, carl, { channels: [general] });
    const scheduleFromChat = async (asker: Person, name: string) => {
      const res = await (await toolRun(server, { workspaceId, agent: lia, channelId: general, asker })).call(
        "schedule_routine",
        {
          name,
          prompt: "Check inbox",
          schedule: "every day at 09:00",
          timezone: "UTC",
        },
      );
      expect(res.isError).toBeFalsy();
      const [row] = await deps.db
        .select()
        .from(routines)
        .where(and(eq(routines.workspaceId, workspaceId), eq(routines.name, name)));
      if (!row) throw new Error(`routine ${name} missing`);
      const actions = await deps.db
        .select()
        .from(reversibleActions)
        .where(
          and(
            eq(reversibleActions.workspaceId, workspaceId),
            eq(reversibleActions.kind, "routine_scheduled"),
          ),
        );
      const receipt = actions.find((a) => a.target.id === row.id);
      if (!receipt) throw new Error(`receipt for ${name} missing`);
      return { routine: row, receipt };
    };

    // Failed attach (creator doesn't lead sales) rolls back so the receipt still works.
    const stayed = await scheduleFromChat(beto, "Stay loose");
    expect((await call(ana, "PATCH", `${base()}/${stayed.routine.id}`, { sectorId: sales })).status).toBe(
      400,
    );
    expect((await call(carl, "POST", `${ws(workspaceId)}/actions/${stayed.receipt.id}/undo`)).status).toBe(
      200,
    );

    // Active routine moved into sales: receipt expires, blocking outsider undo.
    await inSector(beto, sales, "lead");
    const activeOne = await scheduleFromChat(beto, "Moved active");
    expect((await call(beto, "PATCH", `${base()}/${activeOne.routine.id}`, { sectorId: sales })).status).toBe(
      200,
    );
    const outsiderUndo = await call(carl, "POST", `${ws(workspaceId)}/actions/${activeOne.receipt.id}/undo`);
    expect([outsiderUndo.status, outsiderUndo.body.error?.code]).toEqual([409, "action.expired"]);
    expect((await routineRow(activeOne.routine.id)).active).toBe(true);

    // Routine undone in chat BEFORE entering sales: moving into sales expires redo for both outsider and removed creator.
    const pausedOne = await scheduleFromChat(beto, "Moved paused");
    expect((await call(carl, "POST", `${ws(workspaceId)}/actions/${pausedOne.receipt.id}/undo`)).status).toBe(
      200,
    );
    expect((await call(beto, "PATCH", `${base()}/${pausedOne.routine.id}`, { sectorId: sales })).status).toBe(
      200,
    );
    const outsiderRedo = await call(carl, "POST", `${ws(workspaceId)}/actions/${pausedOne.receipt.id}/redo`);
    expect([outsiderRedo.status, outsiderRedo.body.error?.code]).toEqual([409, "action.expired"]);
    await inSector(beto, sales, null);
    const creatorRedo = await call(beto, "POST", `${ws(workspaceId)}/actions/${pausedOne.receipt.id}/redo`);
    expect([creatorRedo.status, creatorRedo.body.error?.code]).toEqual([409, "action.expired"]);
    expect((await routineRow(pausedOne.routine.id)).active).toBe(false);
  });

  test("a creator who no longer reads the sector doesn't see its process routine or its runs", async () => {
    await inSector(beto, sales, "lead");
    const his = await processRoutine({ triggers: [{ kind: "webhook" }], createdBy: beto.user.id });
    const listed = async () =>
      ((await call(beto, "GET", base())).body.routines as { id: string }[]).map((r) => r.id);
    expect(await listed()).toContain(his.id);
    await inSector(beto, sales, null);
    expect(await listed()).not.toContain(his.id);
    expect((await call(beto, "GET", `${base()}/${his.id}/runs`)).status).toBe(404);
  });

  test("a process archived or moved to another sector, or a routine moved, fails at run time without a retry", async () => {
    const { calls } = motor();
    // A process of its own: another test's run pins `quote` to sales.
    const contract = await seedProcess(workspaceId, sales, "Contract");
    const row = await processRoutine({
      target: processTarget({}, contract),
      triggers: [{ kind: "webhook" }],
    });
    const fire = async () => (await fireRoutine(deps, row.id, { trigger: "manual" })).run;
    await deps.db.update(processes).set({ status: "archived" }).where(eq(processes.id, contract));
    expect(await fire()).toMatchObject({ status: "failed", reason: "process_not_found" });
    await deps.db
      .update(processes)
      .set({ status: "active", sectorId: finance })
      .where(eq(processes.id, contract));
    expect(await fire()).toMatchObject({ status: "failed", reason: "process_sector_mismatch" });
    await deps.db.update(processes).set({ sectorId: sales }).where(eq(processes.id, contract));
    // The routine moved (as a draft saved before a move would test it) while its target stayed on sales's process.
    await deps.db.update(routines).set({ sectorId: finance }).where(eq(routines.id, row.id));
    expect(await fire()).toMatchObject({ status: "failed", reason: "process_sector_mismatch" });
    expect(calls).toHaveLength(0);
    // None of them retries.
    expect((await executionsOf(row.id)).map((r) => r.trigger)).toEqual(["manual", "manual", "manual"]);
  });
});

describe("what a launch carries (S3, S4, S5)", () => {
  test("a retried schedule maps the first attempt's scheduledFor and firedAt", async () => {
    let attempt = 0;
    const { calls } = motor((input) => {
      if (++attempt === 1) throw new Error("connection reset");
      return {
        ok: true,
        duplicate: false,
        run: { id: newId("prun"), processId: input.processId, sectorId: sales, status: "queued", version: 1 },
      };
    });
    const row = await processRoutine({
      target: processTarget({ when: "scheduledFor", fired: "firedAt", how: "trigger" }),
      triggers: [{ kind: "schedule", rule: { freq: "hourly", timezone: "UTC" } }],
    });
    await deps.db
      .update(routines)
      .set({ nextFireAt: new Date(deps.now().getTime() - 1_000) })
      .where(eq(routines.id, row.id));
    await dueRoutines(deps);
    await deps.runtime.settle();
    const retry = (await executionsOf(row.id)).find((r) => r.trigger === "retry");
    if (!retry) throw new Error("no retry");
    expect(retry.scheduledFor).toBeNull();
    expect(await startRoutineRun(deps, retry)).toMatchObject({ status: "ok" });
    expect(calls).toHaveLength(2);
    expect(typeof calls[0]?.input.when).toBe("string");
    expect(calls[0]?.input.how).toBe("schedule");
    expect(calls[1]?.input).toEqual(calls[0]?.input ?? {});
  });

  test("a test run keeps the routine's tested version, shows processVersion, and its sample can't claim an event id", async () => {
    const { calls } = motor((input) => ({
      ok: true,
      duplicate: false,
      run: { id: newId("prun"), processId: input.processId, sectorId: sales, status: "queued", version: 7 },
    }));
    const row = await processRoutine({ triggers: [onEvent()] });
    const res = await call(ana, "POST", `${ws(workspaceId)}/routines/${row.id}/test`, {
      sample: JSON.stringify({ event: { id: "dev_forged", payload: { rowId: "row_sample" } } }),
    });
    expect(res.status).toBe(200);
    await deps.runtime.settle();
    expect(calls[0]).toMatchObject({ mode: "dry_run", input: { rowId: "row_sample" }, sourceEventId: null });
    const [run] = await executionsOf(row.id);
    expect(run?.summaryVars).toMatchObject({ version: row.version, processVersion: 7 });
    const runs = (await call(ana, "GET", `${ws(workspaceId)}/routines/${row.id}/runs`)).body.runs;
    expect(runs[0].summaryVars).toMatchObject({ processId: quote, processVersion: 7 });
    expect(runs[0].summaryVars.version).toBeUndefined();
  });

  test("a replay of an event's run still carries the event's id", async () => {
    const { calls } = motor();
    const row = await processRoutine({ triggers: [onEvent()] });
    const event = domainEvent();
    await handleDomainEventForRoutines(deps, event);
    await deps.runtime.settle();
    const [source] = await executionsOf(row.id);
    const replay = await call(
      ana,
      "POST",
      `${ws(workspaceId)}/routines/${row.id}/runs/${source?.id}/replay`,
      {},
    );
    expect(replay.status).toBe(200);
    await deps.runtime.settle();
    expect(calls.map((c) => c.sourceEventId)).toEqual([event.id, event.id]);
  });

  const eventMapping = { eventId: "event.id", subjectId: "event.subjectId", title: "event.payload.title" };
  const eventOf = async (dedupeKey: string) => {
    const [row] = await deps.db
      .select({ id: schema.domainEvents.id })
      .from(schema.domainEvents)
      .where(
        and(eq(schema.domainEvents.workspaceId, workspaceId), eq(schema.domainEvents.dedupeKey, dedupeKey)),
      );
    if (!row) throw new Error(`no event ${dedupeKey}`);
    return row.id;
  };

  test("issue.created maps the event's input and keeps its id, with the per-issue key (S5)", async () => {
    const { calls } = motor();
    const row = await processRoutine({
      triggers: [onEvent("issue.created")],
      target: processTarget(eventMapping),
    });
    const created = await call(ana, "POST", `${ws(workspaceId)}/issues`, { title: "Quote for ACME" });
    expect(created.status).toBe(201);
    const issueId: string = created.body.id;
    await waitFor(async () => calls.length > 0);
    await deps.runtime.settle();
    const eventId = await eventOf(`issue.created:${issueId}`);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      input: { eventId, subjectId: issueId, title: "Quote for ACME" },
      sourceEventId: eventId,
      trigger: "event",
    });
    const [run] = await executionsOf(row.id);
    expect(run?.dedupeKey).toBe(`event:issue.created:${issueId}`);
  });

  test("debate.concluded maps the committed event, also from a pending outbox after a crash (S5)", async () => {
    const { calls } = motor();
    const row = await processRoutine({
      triggers: [onEvent("debate.concluded")],
      target: processTarget(eventMapping),
    });
    // A debate that committed `done` and its event, then crashed before the outbox fired the routines.
    const [debate] = await deps.db
      .insert(schema.debates)
      .values({
        id: newId("deb"),
        workspaceId,
        title: "Pricing for Q3",
        goal: "Decide the price",
        status: "done",
        createdBy: { type: "person", id: ana.user.id },
      })
      .returning();
    if (!debate) throw new Error("no debate");
    await insertDomainEvent(
      deps.db,
      concludedEvent(debate, { decision: "Raise 5%", summary: "Agreed" } as never),
    );
    await deps.db.insert(schema.effectKeys).values({
      key: `debate:concluded:${debate.id}`,
      workspaceId,
      tool: "debate.concluded",
      status: "pending",
      output: { content: JSON.stringify({ decision: "Raise 5%", summary: "Agreed" }), isError: false },
    });
    await resumeDebates(deps);
    await waitFor(async () => calls.length > 0);
    await deps.runtime.settle();
    const eventId = await eventOf(`debate.concluded:${debate.id}`);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      input: { eventId, subjectId: debate.id, title: "Pricing for Q3" },
      sourceEventId: eventId,
    });
    const [run] = await executionsOf(row.id);
    expect(run?.dedupeKey).toBe(`event:debate.concluded:${debate.id}`);
  });
});

describe("events and sectors (A1, A4)", () => {
  const conversationRoutine = (createdBy: Person, opts: { sectorId?: string | null; event?: string } = {}) =>
    insertRoutine(deps, {
      workspaceId,
      content: {
        name: "Tell me",
        prompt: "Tell me about it",
        agentId: agent.id,
        target: { kind: "conversation" },
        triggers: [onEvent(opts.event)],
        policy: DEFAULT_POLICY,
      },
      active: true,
      createdBy: createdBy.user.id,
      author: { type: "person", id: createdBy.user.id },
      sectorId: opts.sectorId ?? null,
    });

  test("a creator taken out of the sector stops hearing its events, and a run already queued fails", async () => {
    await inSector(beto, sales, "lead");
    const his = await conversationRoutine(beto, { sectorId: sales });
    const fired = async () =>
      (await handleDomainEventForRoutines(deps, domainEvent(), { deferStart: true })).map((r) => r.routineId);
    const [queued] = await handleDomainEventForRoutines(deps, domainEvent(), { deferStart: true });
    expect(queued?.routineId).toBe(his.id);
    expect((queued?.payload as { sectorId?: string } | null)?.sectorId).toBe(sales);
    await inSector(beto, sales, null);
    expect(await fired()).toEqual([]);
    // A workspace event (no sector) doesn't reach his sales routine either.
    expect(
      (await handleDomainEventForRoutines(deps, domainEvent({ sectorId: null }), { deferStart: true }))
        .length,
    ).toBe(0);
    if (!queued) throw new Error("no fire");
    expect(await startRoutineRun(deps, queued)).toMatchObject({ status: "failed", reason: "sector_context" });
    // No retry.
    expect(await executionsOf(his.id)).toHaveLength(1);
  });

  test("a private channel's issue activity reaches only routines whose creator reads the channel", async () => {
    const deals = await seedChannel(server, workspaceId, {
      name: "deals",
      visibility: "private",
      members: [ana],
    });
    const columnId = newId("col");
    await deps.db
      .insert(boardColumns)
      .values({ id: columnId, workspaceId, name: "To do", stage: "todo", position: 0 });
    const issueId = newId("iss");
    await deps.db.insert(issues).values({
      id: issueId,
      workspaceId,
      number: 99,
      title: "Secret deal",
      columnId,
      channelId: deals,
      createdBy: { type: "person", id: ana.user.id },
    });
    const hers = await conversationRoutine(ana, { event: "issue.commented" });
    await conversationRoutine(beto, { event: "issue.commented" });
    // B3's payload: no channel, only the issue's ids.
    const event = domainEvent({
      type: "issue.commented",
      sectorId: null,
      subjectKind: "issue",
      subjectId: issueId,
      payload: { issueId, number: 99, activityId: "act_1" },
    });
    const fired = await handleDomainEventForRoutines(deps, event, { deferStart: true });
    expect(fired.map((r) => r.routineId)).toEqual([hers.id]);
    expect(fired[0]?.payload?.channelId).toBe(deals);
  });
});

describe("an archived sector (S6)", () => {
  const base = () => `${ws(workspaceId)}/routines`;
  const fields = () => ({
    agentId: agent.id,
    prompt: "Weekly report",
    target: { kind: "file" },
    trigger: { kind: "webhook" },
    sectorId: sales,
  });

  test("its routines can still be taken out or moved to an active sector, never into it", async () => {
    await inSector(beto, sales, "lead");
    const out = (await call(ana, "POST", base(), fields())).body.id;
    const moved = (await call(ana, "POST", base(), fields())).body.id;
    const his = (await call(beto, "POST", base(), fields())).body.id;
    const stays = (await call(ana, "POST", base(), fields())).body.id;
    await deps.db.update(sectors).set({ archivedAt: new Date() }).where(eq(sectors.id, sales));
    expect((await call(ana, "PATCH", `${base()}/${out}`, { sectorId: null })).body.sectorId).toBeNull();
    expect((await call(ana, "PATCH", `${base()}/${moved}`, { sectorId: finance })).body.sectorId).toBe(
      finance,
    );
    // The archived sector's lead takes his out too.
    expect((await call(beto, "PATCH", `${base()}/${his}`, { sectorId: null })).status).toBe(200);
    // Into it, or a copy kept in it: still not found.
    expect((await call(ana, "PATCH", `${base()}/${out}`, { sectorId: sales })).status).toBe(404);
    expect((await call(ana, "POST", `${base()}/${stays}/duplicate`, {})).status).toBe(404);
    expect((await call(ana, "POST", base(), fields())).status).toBe(404);
  });
});

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);
let childWorkflow: ((id: string) => Promise<string>) | null = null;

describe("a sector's process routine with no agent (#287 PR-6)", () => {
  const base = () => `${ws(workspaceId)}/routines`;
  const quoteRoutine = (over: Record<string, unknown> = {}) => ({
    name: "Quote on row",
    prompt: "Start the quote process.",
    sectorId: sales,
    target: { kind: "process", processId: quote, inputMapping: {} },
    triggers: [{ kind: "webhook" }],
    ...over,
  });

  test("created with no agent, it launches on a manual run, a schedule and its webhook, as its creator", async () => {
    const { calls } = motor();
    const made = await call(ana, "POST", base(), quoteRoutine({ active: true }));
    expect(made).toMatchObject({ status: 201, body: { agentId: null, sectorId: sales } });
    const id = made.body.id as string;
    expect((await routineRow(id)).agentId).toBeNull();

    expect((await call(ana, "POST", `${base()}/${id}/run`, {})).status).toBe(200);
    await deps.runtime.settle();
    expect((await executionsOf(id)).map((r) => [r.trigger, r.status])).toEqual([["manual", "ok"]]);

    const scheduled = await processRoutine({
      agentId: null,
      triggers: [{ kind: "schedule", rule: { freq: "hourly", timezone: "UTC" } }],
    });
    await deps.db
      .update(routines)
      .set({ nextFireAt: new Date(deps.now().getTime() - 1_000) })
      .where(eq(routines.id, scheduled.id));
    expect(await dueRoutines(deps)).toBeGreaterThanOrEqual(1);
    await deps.runtime.settle();
    expect((await executionsOf(scheduled.id)).find((r) => r.reason !== "missed")).toMatchObject({
      trigger: "schedule",
      status: "ok",
      summaryKey: "routines.run.process",
    });

    const { secret } = (await call(ana, "POST", `${base()}/${id}/webhook-secret`)).body;
    const hooked = await postHook((await routineRow(id)).hookId, secret, newId("msg"), '{"rowId":"r9"}');
    expect(hooked.status).toBe(202);
    await deps.runtime.settle();

    expect(calls).toHaveLength(3);
    for (const launch of calls) expect(launch.startedBy).toEqual({ type: "person", id: ana.user.id });
  });

  test("a run with no agent still fails when the event's channel or sector is out of reach (S5)", async () => {
    const { calls } = motor();
    // A private channel's text doesn't go into a process run (the run follows the sector's visibility).
    const deals = await seedChannel(server, workspaceId, {
      name: "deals-pr6",
      visibility: "private",
      members: [ana],
    });
    const hers = await processRoutine({ agentId: null, triggers: [{ kind: "webhook" }] });
    expect(
      (await fireRoutine(deps, hers.id, { trigger: "manual", context: { text: "secret", channelId: deals } }))
        .run,
    ).toMatchObject({ status: "failed", reason: "private_context" });

    // A sector's event, queued for a creator who then leaves the sector, doesn't run.
    await inSector(beto, sales, "lead");
    const his = await processRoutine({ agentId: null, triggers: [onEvent()], createdBy: beto.user.id });
    const [queued] = await handleDomainEventForRoutines(deps, domainEvent(), { deferStart: true });
    expect(queued?.routineId).toBe(his.id);
    if (!queued) throw new Error("no fire");
    await inSector(beto, sales, null);
    expect(await startRoutineRun(deps, queued)).toMatchObject({ status: "failed", reason: "sector_context" });

    // A routine moved to another sector doesn't carry the first sector's event either.
    const moved = await processRoutine({ agentId: null, triggers: [{ kind: "webhook" }] });
    expect(
      (await fireRoutine(deps, moved.id, { trigger: "manual", context: { text: "lead", sectorId: finance } }))
        .run,
    ).toMatchObject({ status: "failed", reason: "sector_context" });
    expect(calls).toHaveLength(0);
  });

  test("its failure alert goes to the sector's leads, or to the admins when the sector has none", async () => {
    motor(() => ({ ok: false, reason: "not_found" }));
    const told = async (routineId: string) =>
      (
        await deps.db
          .select({ userId: schema.notifications.userId })
          .from(schema.notifications)
          .where(
            and(
              eq(schema.notifications.kind, "routine_alert"),
              eq(schema.notifications.groupKey, `routine:${routineId}`),
            ),
          )
      )
        .map((n) => n.userId)
        .sort();
    await inSector(beto, sales, "lead");
    const led = await processRoutine({ agentId: null, triggers: [{ kind: "webhook" }] });
    expect((await fireRoutine(deps, led.id, { trigger: "manual" })).run).toMatchObject({ status: "failed" });
    expect(await told(led.id)).toEqual([ana.user.id, beto.user.id].sort());

    await inSector(beto, sales, null);
    const dora = await memberOf(server, workspaceId, "Dora", email("dora"), "admin");
    try {
      const unled = await processRoutine({ agentId: null, triggers: [{ kind: "webhook" }] });
      expect((await fireRoutine(deps, unled.id, { trigger: "manual" })).run).toMatchObject({
        status: "failed",
      });
      expect(await told(unled.id)).toEqual([ana.user.id, dora.user.id].sort());
    } finally {
      await deps.db
        .delete(members)
        .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, dora.user.id)));
    }
  });

  test("any other routine with no agent answers through the Principal Agent; an inbox needs an agent", async () => {
    const [principal] = await deps.db
      .select({ id: schema.agents.id })
      .from(schema.agents)
      .where(and(eq(schema.agents.workspaceId, workspaceId), eq(schema.agents.isPrimary, true)));
    if (!principal) throw new Error("no principal");
    const conversation = {
      prompt: "Daily digest",
      target: { kind: "conversation" },
      trigger: { kind: "webhook" },
    };
    const omitted = await call(ana, "POST", base(), conversation);
    expect(omitted).toMatchObject({ status: 201, body: { agentId: principal.id } });
    const nulled = await call(ana, "POST", base(), { ...conversation, agentId: null });
    expect(nulled).toMatchObject({ status: 201, body: { agentId: principal.id } });
    // Pointed at a process, a routine can drop its agent; pointed back at a conversation, it gets the Principal.
    const sectorOne = await call(ana, "POST", base(), quoteRoutine({ agentId: agent.id }));
    expect(sectorOne.body.agentId).toBe(agent.id);
    const dropped = await call(ana, "PATCH", `${base()}/${sectorOne.body.id}`, { agentId: null });
    expect(dropped).toMatchObject({ status: 200, body: { agentId: null } });
    const back = await call(ana, "PATCH", `${base()}/${sectorOne.body.id}`, {
      target: { kind: "conversation" },
      sectorId: null,
    });
    expect(back).toMatchObject({ status: 200, body: { agentId: principal.id } });

    const inbox = await call(
      ana,
      "POST",
      base(),
      quoteRoutine({ triggers: [{ kind: "email", accountId: "acc_x", folder: "INBOX" }] }),
    );
    expect(inbox).toMatchObject({ status: 400, body: { error: { code: "routine.email_no_agent" } } });
    // With no agent, its triggers are still checked.
    const past = await call(
      ana,
      "POST",
      base(),
      quoteRoutine({ triggers: [{ kind: "once", at: "2020-01-01T09:00:00.000Z", timezone: "UTC" }] }),
    );
    expect(past).toMatchObject({ status: 400, body: { error: { code: "rule.past" } } });
  });

  test("a process of a sector the person doesn't read is not found, whatever sector they pass (#286)", async () => {
    await inSector(beto, finance, "lead");
    // Beto leads finance only: sales' Quote process doesn't exist for him, even naming the sector he leads.
    await expect(
      requireRoutineProcess(deps.db, workspaceId, beto.user.id, processTarget({}), finance),
    ).rejects.toMatchObject({ status: 404 });
    const probe = await call(beto, "POST", base(), quoteRoutine({ sectorId: finance }));
    expect(probe.status).toBe(404);
    expect(JSON.stringify(probe.body)).not.toContain(sales);
    const his = await call(
      beto,
      "POST",
      base(),
      quoteRoutine({ sectorId: finance, target: { kind: "process", processId: invoice, inputMapping: {} } }),
    );
    expect(his).toMatchObject({ status: 201, body: { agentId: null, sectorId: finance } });
    const repointed = await call(beto, "PATCH", `${base()}/${his.body.id}`, {
      target: { kind: "process", processId: quote, inputMapping: {} },
    });
    expect(repointed.status).toBe(404);
    expect(JSON.stringify(repointed.body)).not.toContain(sales);
    // Once he reads sales, the same request is the plain sector mismatch.
    await inSector(beto, sales, "member");
    await expect(
      requireRoutineProcess(deps.db, workspaceId, beto.user.id, processTarget({}), finance),
    ).rejects.toMatchObject({ status: 400, code: "routine.process_sector" });
  });
});

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("process routines on Postgres with DBOS (S7)"), () => {
  let pg: RunningServer;
  let admin: postgres.Sql;
  let pgWorkspace = "";
  let pgAna: Person;
  let pgAgent: AgentRow;
  let pgSales = "";
  let pgQuote = "";

  beforeAll(async () => {
    // Registered before DBOS launches, as every workflow is: the motor's own process run stands in.
    childWorkflow ??= DBOS.registerWorkflow(async (id: string) => id, {
      name: "routines_process_test_child",
    });
    const url = await testDatabaseUrl("rtn_proc");
    pg = await startTestServer({ env: { DATABASE_URL: url }, engine: "dbos" });
    admin = postgres(url, { max: 1, onnotice: () => {} });
    pgAna = await signedIn(pg, "Ana", "ana@routines-process-pg.test");
    ({ workspaceId: pgWorkspace } = await seedWorkspace(pg, pgAna, "Process routines"));
    pgAgent = await seedAgent(pg, pgWorkspace, pgAna, "rita");
    pgSales = await seedSector(pgWorkspace, "sales", pg);
    pgQuote = await seedProcess(pgWorkspace, pgSales, "Quote", pg, pgAna);
  }, 2 * SERVER_TEST_MS);
  beforeEach(async () => {
    if (pgAgent) await reinstatePrincipal(pg.deps.db, pgAgent.id);
  });
  afterAll(async () => {
    await pg?.stop();
    await admin?.end({ timeout: 5 });
  }, SERVER_TEST_MS);

  const pgRoutine = (triggers: RoutineTrigger[]) =>
    insertRoutine(pg.deps, {
      workspaceId: pgWorkspace,
      content: {
        name: "Quote every lead",
        prompt: "Start the quote",
        agentId: pgAgent.id,
        target: processTarget({ rowId: "event.payload.rowId" }, pgQuote),
        triggers,
        policy: DEFAULT_POLICY,
      },
      active: true,
      createdBy: pgAna.user.id,
      author: { type: "person", id: pgAna.user.id },
      sectorId: pgSales,
    });

  const recording = (launch?: (input: ProcessLaunchInput) => Promise<void>) => {
    const calls: ProcessLaunchInput[] = [];
    bindRoutineProcessLaunch(pg.deps, {
      async launch(input) {
        calls.push(input);
        await launch?.(input);
        return {
          ok: true,
          duplicate: false,
          run: {
            id: newId("prun"),
            processId: input.processId,
            sectorId: pgSales,
            status: "queued",
            version: 1,
          },
        };
      },
    });
    return calls;
  };

  const pgExecutions = (routineId: string) =>
    pg.deps.db.select().from(routineExecutions).where(eq(routineExecutions.routineId, routineId));

  test("the motor starts a DBOS workflow from the routine's workflow, outside its steps", async () => {
    expect(canUseDurable(pg.deps)).toBe(true);
    const started: string[] = [];
    const calls = recording(async (input) => {
      const child = childWorkflow;
      if (!child) throw new Error("child workflow not registered");
      const id = `proc-test:${input.dedupeKey}`;
      const handle = await DBOS.startWorkflow(child, { workflowID: id })(id);
      started.push(await handle.getResult());
    });
    const row = await pgRoutine([{ kind: "webhook" }]);
    const { run } = await fireRoutine(pg.deps, row.id, { trigger: "manual" });
    expect(run).toMatchObject({ status: "ok", summaryKey: "routines.run.process" });
    expect(calls).toHaveLength(1);
    expect(started).toEqual([`proc-test:routine_exec:${run?.id}`]);
  }, 120_000);

  test("12 deliveries of one event at once fire the routine once", async () => {
    const calls = recording();
    const row = await pgRoutine([onEvent()]);
    const event = domainEvent({
      workspaceId: pgWorkspace,
      sectorId: pgSales,
      actor: { type: "person", id: pgAna.user.id },
    });
    const fired = await Promise.all(
      Array.from({ length: 12 }, () => handleDomainEventForRoutines(pg.deps, event)),
    );
    await pg.deps.runtime.settle();
    expect(fired.flat()).toHaveLength(1);
    expect(await pgExecutions(row.id)).toHaveLength(1);
    expect(calls).toHaveLength(1);
  }, 120_000);

  test("forced: a run waits on the sector's row and sees the pause that committed while it started", async () => {
    const calls = recording();
    const row = await pgRoutine([{ kind: "webhook" }]);
    const reg = await registerFire(pg.deps, row.id, { trigger: "manual", key: "manual:forced" });
    if (reg.duplicate) throw new Error("duplicate fire");
    const fired = reg.run;
    const run = await forcedPair(
      admin,
      "routine-sector-pause",
      "update",
      (side, hooks) => {
        const d: AppDeps = { ...pg.deps, db: instrumented(pg.deps.db, hooks) };
        // A: the sector's pause, held after its UPDATE. B: the run recorded before it.
        return side === "A"
          ? d.db
              .transaction(async (tx) => {
                await tx
                  .update(sectors)
                  .set({ status: "paused", pausedAt: new Date() })
                  .where(eq(sectors.id, pgSales));
              })
              .then(() => "paused")
          : startRoutineRun(d, fired).then((r) => r.status);
      },
      { bKind: "select", bMatch: '"sectors"' },
    );
    expect(run.aPids).not.toEqual(run.bPids);
    await pg.deps.runtime.settle();
    const [execution] = await pg.deps.db
      .select()
      .from(routineExecutions)
      .where(eq(routineExecutions.id, fired.id));
    await pg.deps.db.update(sectors).set({ status: "active", pausedAt: null }).where(eq(sectors.id, pgSales));
    outcome(
      "routine-sector-pause",
      { status: execution?.status, reason: execution?.reason, launches: calls.length },
      { status: "skipped", reason: "sector_paused", launches: 0 },
    );
  }, 120_000);

  test("racing PATCH sectorId against chat receipt undo never deadlocks and never leaves a paused post-attach bypass (A12)", async () => {
    const pgChan = await seedChannel(pg, pgWorkspace, { name: "receipt-race", members: [pgAna] });
    const pgLia = await seedToolAgent(pg, pgWorkspace, pgAna, { channels: [pgChan] });
    for (let i = 0; i < 6; i++) {
      const name = `Race receipt ${i}`;
      const res = await (
        await toolRun(pg, { workspaceId: pgWorkspace, agent: pgLia, channelId: pgChan, asker: pgAna })
      ).call("schedule_routine", {
        name,
        prompt: "Check inbox",
        schedule: "every day at 09:00",
        timezone: "UTC",
      });
      expect(res.isError).toBeFalsy();
      const [row] = await pg.deps.db
        .select()
        .from(routines)
        .where(and(eq(routines.workspaceId, pgWorkspace), eq(routines.name, name)));
      if (!row) throw new Error(`routine ${name} missing`);
      const actions = await pg.deps.db
        .select()
        .from(reversibleActions)
        .where(
          and(
            eq(reversibleActions.workspaceId, pgWorkspace),
            eq(reversibleActions.kind, "routine_scheduled"),
          ),
        );
      const receipt = actions.find((a) => a.target.id === row.id);
      if (!receipt) throw new Error(`receipt ${name} missing`);
      const [attach, undo] = await Promise.all([
        call(pgAna, "PATCH", `${ws(pgWorkspace)}/routines/${row.id}`, { sectorId: pgSales }),
        call(pgAna, "POST", `${ws(pgWorkspace)}/actions/${receipt.id}/undo`),
      ]);
      expect(attach.status).toBe(200);
      expect([200, 409]).toContain(undo.status);
      // Regardless of race winner, the receipt is expired after attach, so redo is always blocked.
      const redo = await call(pgAna, "POST", `${ws(pgWorkspace)}/actions/${receipt.id}/redo`);
      expect([redo.status, redo.body.error?.code]).toEqual([409, "action.expired"]);
    }
  }, 120_000);
});
