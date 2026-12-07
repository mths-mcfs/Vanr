// Routines that start a process (`ProcessRoutineTarget`) through a `ProcessLaunchPort` double, the input mapped from
// each kind of fire, a routine's sector (who may set it, and its pause stopping every run) and the domain event
// subscriber (`handleDomainEventForRoutines`): filters, at-least-once delivery, recursion and provenance.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type {
  DomainEvent,
  ProcessLaunchInput,
  ProcessLaunchPort,
  ProcessLaunchResult,
  ProcessRoutineTarget,
  RoutineTrigger,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import type { AgentRow } from "../src/agents";
import type { AppDeps } from "../src/context";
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
  requireRoutineProcess,
  type StoredTarget,
  startRoutineRun,
  triggerSchema,
} from "../src/routines";
import type { RunningServer } from "../src/server";
import { signWebhook } from "../src/webhook-signature";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";

const {
  routines,
  routineExecutions,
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

async function seedSector(workspace: string, name: string): Promise<string> {
  const id = newId("sec");
  await server.deps.db.insert(sectors).values({ id, workspaceId: workspace, name, slug: `${name}-${++n}` });
  return id;
}

async function seedProcess(workspace: string, sectorId: string, name: string): Promise<string> {
  const id = newId("proc");
  await server.deps.db
    .insert(processes)
    .values({ id, workspaceId: workspace, sectorId, name, status: "active", version: 1 });
  await server.deps.db.insert(processVersions).values({
    id: newId("pver"),
    workspaceId: workspace,
    processId: id,
    n: 1,
    spec: {},
    specHash: "0",
    author: { type: "person", id: ana.user.id },
  });
  return id;
}

beforeAll(async () => {
  server = await startTestServer();
  deps = server.deps;
  ana = await signedIn(server, "Ana", email("ana"));
  ({ workspaceId } = await seedWorkspace(server, ana, "Process routines"));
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
afterEach(async () => {
  bindRoutineProcessLaunch(deps, null);
  await deps.runtime.settle();
  await deps.db.delete(routines).where(eq(routines.workspaceId, workspaceId));
  await deps.db
    .update(sectors)
    .set({ status: "active", pausedAt: null, archivedAt: null })
    .where(eq(sectors.workspaceId, workspaceId));
});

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
}): Promise<RoutineRow> {
  return insertRoutine(deps, {
    workspaceId,
    content: {
      name: "Quote every lead",
      prompt: "Start the quote",
      agentId: agent.id,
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
      startedBy: { type: "person", id: ana.user.id },
    });
    expect(run).toMatchObject({
      status: "ok",
      summaryKey: "routines.run.process",
      channelId: null,
      runId: null,
    });
    expect(run?.summaryVars).toMatchObject({ processId: quote, version: 1, missing: "none" });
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
    await requireRoutineProcess(deps.db, workspaceId, processTarget({}), sales);
    await expect(
      requireRoutineProcess(deps.db, workspaceId, processTarget({}, foreignProcess), sales),
    ).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      requireRoutineProcess(deps.db, workspaceId, processTarget({}, invoice), sales),
    ).rejects.toMatchObject({
      status: 400,
      code: "routine.process_sector",
    });
    await expect(requireRoutineProcess(deps.db, workspaceId, processTarget({}), null)).rejects.toMatchObject({
      code: "routine.process_sector",
    });
    // Moving a process routine to another sector than its process's is refused.
    const row = await processRoutine({ triggers: [{ kind: "webhook" }] });
    const moved = await call(ana, "PATCH", `${ws(workspaceId)}/routines/${row.id}`, { sectorId: finance });
    expect(moved).toMatchObject({ status: 400, body: { error: { code: "routine.process_sector" } } });
    expect((await routineRow(row.id)).sectorId).toBe(sales);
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
      // A lead of sales doesn't move it to finance (he doesn't lead it); an admin does, and then he can't take it
      // out of finance either.
      expect((await call(beto, "PATCH", `${base()}/${his.body.id}`, { sectorId: finance })).status).toBe(403);
      expect(
        (await call(ana, "PATCH", `${base()}/${his.body.id}`, { sectorId: finance })).body.sectorId,
      ).toBe(finance);
      expect((await call(beto, "PATCH", `${base()}/${his.body.id}`, { sectorId: null })).status).toBe(403);
      // An edit that doesn't touch the sector needs no say over it.
      expect(
        (await call(beto, "PATCH", `${base()}/${his.body.id}`, { prompt: "Monthly report" })).status,
      ).toBe(200);
      expect((await routineRow(his.body.id)).sectorId).toBe(finance);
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
