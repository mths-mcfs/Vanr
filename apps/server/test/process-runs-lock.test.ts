// VANR_TEST_DROP_LOCKS=1 removes locks; CI expects LOCK_OUTCOME_MISMATCH.
import { describe, expect, test } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import type { ProcessLaunchInput, SectorBudgetPort } from "@vanr/contract";
import { type Db, insertDomainEvent, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import type { AppDeps, WorkspaceMember } from "../src/context";
import { pgCode } from "../src/db-errors";
import { resolveDecision } from "../src/decisions/service";
import { durableVersion } from "../src/durable";
import { decisionWakeRelay, toBusEvent } from "../src/events/bus";
import { HttpError } from "../src/http";
import { createWorkspace } from "../src/members";
import {
  MAX_SECTOR_CONCURRENCY,
  PROCESS_QUEUE,
  type ProcessExecutors,
  ProcessMotor,
  type ProcessMotorOptions,
  stepExecute,
} from "../src/processes/motor";
import { deleteProcess, pauseProcess, processAccess, publishProcess } from "../src/processes/service";
import type { RunningServer } from "../src/server";
import { startTestServer } from "./harness";
import { forcedPair, instrumented, outcome } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { swapPrincipal } from "./principal";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);
const { processes, processRuns, processRunSteps, processVersions, decisionItems, domainEvents, effectKeys } =
  schema;

const budget: SectorBudgetPort = {
  status: async ({ sectorId }) => ({
    sectorId,
    limitUsd: null,
    paused: false,
    period: "2026-12",
    remainingUsd: null,
    reservedUsd: 0,
    spentUsd: 0,
  }),
  check: async (input) => ({ ok: true, status: await budget.status(input) }),
};

const code = (id: string, source: unknown) => ({
  id,
  title: id,
  kind: "deterministic_code" as const,
  config: { source: JSON.stringify(source) },
});

interface World {
  db: Db;
  me: WorkspaceMember;
  ws: string;
  sector: string;
}

async function seed(db: Db, tag: string): Promise<World> {
  const user = { id: `u_${tag}`, name: "Ana" };
  await db
    .insert(schema.users)
    .values({ ...user, email: `${tag}@example.com` })
    .onConflictDoNothing();
  const { workspaceId: ws } = await createWorkspace(db, { name: "Ops", context: "", user });
  const sector = newId("sec");
  await db.insert(schema.sectors).values({ id: sector, workspaceId: ws, name: "Finance", slug: "finance" });
  const conn = newId("conn");
  await db
    .insert(schema.connections)
    .values({ id: conn, workspaceId: ws, connector: "slack", label: "slack", authKind: "none" });
  await db.insert(schema.sectorGrants).values({
    id: newId("sgr"),
    workspaceId: ws,
    sectorId: sector,
    resourceKind: "connection",
    resourceId: conn,
  });
  return { db, ws, sector, me: { workspaceId: ws, userId: user.id, role: "owner", handle: "ana" } };
}

async function processWith(w: World, spec: Record<string, unknown>, publish = true) {
  const id = newId("prc");
  const full = { version: 1, name: "P", triggers: [{ kind: "manual" }], ...spec };
  await w.db
    .insert(processes)
    .values({ id, workspaceId: w.ws, sectorId: w.sector, name: "P", draftSpec: full });
  if (publish)
    await publishProcess(w.db, await processAccess(w.db, w.me, id), {
      by: w.me.userId,
      note: null,
      at: new Date(),
    });
  return id;
}

const settled = (side: string, p: Promise<unknown>) =>
  p.then(
    (v) => `${side}:${typeof v === "string" ? v : "ok"}`,
    (err: unknown) => `${side}:${err instanceof HttpError ? err.status : (pgCode(err) ?? "error")}`,
  );

const launchInput = (
  w: World,
  processId: string,
  extra: Partial<ProcessLaunchInput> = {},
): ProcessLaunchInput => ({
  workspaceId: w.ws,
  processId,
  input: {},
  trigger: "manual",
  startedBy: { type: "person", id: w.me.userId },
  ...extra,
});

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("process locks on Postgres"), () => {
  async function withDb(prefix: string, run: (w: World, admin: postgres.Sql) => Promise<void>) {
    const url = await testDatabaseUrl(prefix);
    const opened = await openDb({ kind: "postgres", url });
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    try {
      await run(await seed(opened.db, prefix), admin);
    } finally {
      await admin.end({ timeout: 5 });
      await opened.close();
    }
  }

  test("forced: a second publish waits on the process's row lock and finds the draft already published", async () => {
    await withDb("prl_pub", async (w, admin) => {
      const pid = await processWith(w, { entry: "a", steps: [code("a", { v: 1 })], edges: [] }, false);
      const run = await forcedPair(
        admin,
        "process-publish",
        "select",
        async (side, hooks) => {
          const db = instrumented(w.db, hooks);
          const access = await processAccess(w.db, w.me, pid);
          return settled(
            side,
            publishProcess(db, access, { by: w.me.userId, note: side, at: new Date() }).then((r) =>
              String(r.version.n),
            ),
          );
        },
        { match: '"processes"' },
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const versions = await w.db
        .select({ n: processVersions.n })
        .from(processVersions)
        .where(eq(processVersions.processId, pid));
      const got = { results: [run.a, run.b], versions: versions.map((v) => v.n) };
      const want = { results: ["A:1", "B:409"], versions: [1] };
      outcome("process-publish", got, want);
      expect(got).toEqual(want);
    });
  }, 60_000);

  test("forced: a launch waits on a pause that locked the process first and is refused", async () => {
    await withDb("prl_pause", async (w, admin) => {
      const pid = await processWith(w, { entry: "a", steps: [code("a", { v: 1 })], edges: [] });
      const run = await forcedPair(
        admin,
        "process-launch-pause",
        "select",
        async (side, hooks) => {
          const db = instrumented(w.db, hooks);
          if (side === "A") {
            const access = await processAccess(w.db, w.me, pid);
            return settled(
              side,
              pauseProcess(db, access, { reason: null, at: new Date() }).then(() => "paused"),
            );
          }
          const motor = new ProcessMotor(() => ({ db, now: () => new Date() }) as unknown as AppDeps, {
            budget,
          });
          return settled(
            side,
            motor.launch(launchInput(w, pid)).then((r) => (r.ok ? "launched" : r.reason)),
          );
        },
        { match: '"processes"' },
      );
      const runs = await w.db
        .select({ id: processRuns.id })
        .from(processRuns)
        .where(eq(processRuns.processId, pid));
      const got = { results: [run.a, run.b], runs: runs.length };
      const want = { results: ["A:paused", "B:process_paused"], runs: 0 };
      outcome("process-launch-pause", got, want);
      expect(got).toEqual(want);
    });
  }, 60_000);

  test("forced: a launch waits on a delete that locked the process first and finds no process", async () => {
    await withDb("prl_del", async (w, admin) => {
      const pid = await processWith(w, { entry: "a", steps: [code("a", { v: 1 })], edges: [] });
      const run = await forcedPair(
        admin,
        "process-delete-launch",
        "select",
        async (side, hooks) => {
          const db = instrumented(w.db, hooks);
          if (side === "A") {
            const access = await processAccess(w.db, w.me, pid);
            return settled(
              side,
              deleteProcess(db, access).then(() => "deleted"),
            );
          }
          const motor = new ProcessMotor(() => ({ db, now: () => new Date() }) as unknown as AppDeps, {
            budget,
          });
          return settled(
            side,
            motor.launch(launchInput(w, pid)).then((r) => (r.ok ? "launched" : r.reason)),
          );
        },
        { match: '"processes"' },
      );
      const left = await w.db.select({ id: processes.id }).from(processes).where(eq(processes.id, pid));
      const got = { results: [run.a, run.b], process: left.length };
      const want = { results: ["A:deleted", "B:not_found"], process: 0 };
      outcome("process-delete-launch", got, want);
      expect(got).toEqual(want);
    });
  }, 60_000);

  test("many launches with one dedupeKey at once: one run, one started event", async () => {
    await withDb("prl_dedupe", async (w) => {
      const pid = await processWith(w, { entry: "a", steps: [code("a", { v: 1 })], edges: [] });
      const motor = new ProcessMotor(() => ({ db: w.db, now: () => new Date() }) as unknown as AppDeps, {
        budget,
      });
      const results = await Promise.all(
        Array.from({ length: 8 }, () => motor.launch(launchInput(w, pid, { dedupeKey: "slot:2026-12-07" }))),
      );
      const ids = new Set(results.map((r) => (r.ok ? r.run.id : r.reason)));
      expect(ids.size).toBe(1);
      expect(results.filter((r) => r.ok && !r.duplicate)).toHaveLength(1);
      const [count] = await w.db
        .select({ n: sql<number>`count(*)::int` })
        .from(domainEvents)
        .where(and(eq(domainEvents.workspaceId, w.ws), eq(domainEvents.type, "process.run_started")));
      expect(count?.n).toBe(1);
    });
  }, 60_000);
});

interface Durable {
  server: RunningServer;
  motor: ProcessMotor;
  w: World;
}

const POLL_MS = 60_000;

async function until(check: () => Promise<boolean>, ms = POLL_MS) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting for the process");
    await Bun.sleep(50);
  }
}

async function durableServer(
  url: string,
  opts: Omit<ProcessMotorOptions, "budget">,
): Promise<Omit<Durable, "w">> {
  const server = await startTestServer({
    env: { DATABASE_URL: url },
    engine: "dbos",
    processes: { budget, sweepEveryMs: 0, ...opts },
  });
  const motor = server.deps.processes;
  if (!motor) throw new Error("the server has no process motor");
  expect(motor.kind).toBe("dbos");
  return { server, motor };
}

async function stopDurable(d: Pick<Durable, "server" | "motor">) {
  await d.motor.stop();
  await d.server.stop();
}

const runOf = async (db: Db, id: string) => {
  const [row] = await db.select().from(processRuns).where(eq(processRuns.id, id));
  if (!row) throw new Error("no run");
  return row;
};

const okId = (r: Awaited<ReturnType<ProcessMotor["launch"]>>) => {
  if (!r.ok) throw new Error(`launch refused: ${r.reason}`);
  return r.run.id;
};

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("the DBOS process motor on Postgres"), () => {
  test("P6: at DURABLE_POOL = 4 and one active slot per sector, a new run executes while six runs of its sector wait", async () => {
    const url = await testDatabaseUrl("prl_p6");
    const d = await durableServer(url, { stepsPerSector: 1 });
    try {
      expect(d.server.deps.config.durable.poolSize).toBe(4);
      const queue = await DBOS.retrieveQueue(PROCESS_QUEUE);
      expect(await queue?.getPartitionConcurrency()).toBe(1);
      const w = await seed(d.server.deps.db, "p6");
      const waiter = await processWith(w, {
        entry: "w",
        steps: [
          {
            id: "w",
            title: "W",
            kind: "wait_event",
            config: { event: "issue.created", timeoutMs: 3_600_000 },
          },
        ],
        edges: [],
      });
      const waiting = await Promise.all(
        Array.from({ length: 6 }, () => d.motor.launch(launchInput(w, waiter)).then(okId)),
      );
      await until(async () =>
        (await Promise.all(waiting.map((id) => runOf(w.db, id)))).every((r) => r.status === "waiting"),
      );
      const quick = await processWith(w, {
        entry: "a",
        steps: [code("a", { n: 1 }), code("b", { n: 2 }), code("c", { n: 3 })],
        edges: [
          { from: "a", to: "b" },
          { from: "b", to: "c" },
        ],
      });
      const id = okId(await d.motor.launch(launchInput(w, quick)));
      await until(async () => (await runOf(w.db, id)).status === "succeeded");
      expect((await runOf(w.db, id)).output).toEqual({ steps: { a: { n: 1 }, b: { n: 2 }, c: { n: 3 } } });
      const statuses = await Promise.all(waiting.map((r) => DBOS.getWorkflowStatus(`proc:${r}`)));
      expect(statuses.map((s) => s?.status)).toEqual(Array(6).fill("PENDING"));
      await d.motor.wake(waiting[0] as string, "event", { eventType: "issue.created", payload: {} });
      await until(async () => (await runOf(w.db, waiting[0] as string)).status === "succeeded");
      for (const r of waiting.slice(1)) await d.motor.cancel({ id: r, workspaceId: w.ws }, null);
    } finally {
      await stopDurable(d);
    }
  }, 120_000);

  test("a run survives a restart on its pinned version while a new one is published; a committed write is not redone", async () => {
    const url = await testDatabaseUrl("prl_crash");
    const mutate: ProcessExecutors["mutate"] = {
      async apply(tx, ctx) {
        await insertDomainEvent(tx, {
          workspaceId: ctx.workspaceId,
          type: "test.mutated",
          payload: { key: ctx.idempotencyKey },
        });
        return { output: { ok: true } };
      },
    };
    let d = await durableServer(url, { executors: { mutate } });
    let w = await seed(d.server.deps.db, "crash");
    let id = "";
    let pid = "";
    try {
      pid = await processWith(w, {
        entry: "write",
        steps: [
          {
            id: "write",
            title: "Write",
            kind: "mutate_workspace",
            config: { target: "memory", operation: "create" },
          },
          {
            id: "wait",
            title: "Wait",
            kind: "wait_event",
            config: { event: "issue.created", timeoutMs: 3_600_000 },
          },
          code("v1", { pinned: 1 }),
        ],
        edges: [
          { from: "write", to: "wait" },
          { from: "wait", to: "v1" },
        ],
      });
      id = okId(await d.motor.launch(launchInput(w, pid)));
      await until(async () => (await runOf(w.db, id)).status === "waiting");
      await w.db
        .update(processes)
        .set({
          draftSpec: {
            version: 1,
            name: "P",
            triggers: [{ kind: "manual" }],
            entry: "v2",
            steps: [code("v2", { pinned: 2 })],
            edges: [],
          },
        })
        .where(eq(processes.id, pid));
      await publishProcess(w.db, await processAccess(w.db, w.me, pid), {
        by: w.me.userId,
        note: null,
        at: new Date(),
      });
    } finally {
      await stopDurable(d);
    }
    d = await durableServer(url, { executors: { mutate } });
    w = { ...w, db: d.server.deps.db };
    try {
      expect(["PENDING", "ENQUEUED"]).toContain(String((await DBOS.getWorkflowStatus(`proc:${id}`))?.status));
      await d.motor.wake(id, "event", { eventType: "issue.created", payload: { n: 1 } });
      await until(async () => (await runOf(w.db, id)).status === "succeeded");
      const run = await runOf(w.db, id);
      expect(run.version).toBe(1);
      expect(Object.keys((run.output as { steps: object }).steps).sort()).toEqual(["v1", "wait", "write"]);
      const [mutated] = await w.db
        .select({ n: sql<number>`count(*)::int` })
        .from(domainEvents)
        .where(and(eq(domainEvents.workspaceId, w.ws), eq(domainEvents.type, "test.mutated")));
      expect(mutated?.n).toBe(1);
      const next = okId(await d.motor.launch(launchInput(w, pid)));
      await until(async () => (await runOf(w.db, next)).status === "succeeded");
      expect((await runOf(w.db, next)).version).toBe(2);
    } finally {
      await stopDurable(d);
    }
  }, 180_000);

  test("an outside call cut by a crash is not sent again when DBOS replays the step", async () => {
    const url = await testDatabaseUrl("prl_effect");
    let sent = 0;
    const dying: ProcessExecutors["connector"] = {
      async execute() {
        sent++;
        return new Promise(() => {});
      },
    };
    let d = await durableServer(url, { executors: { connector: dying } });
    let w = await seed(d.server.deps.db, "effect");
    let id = "";
    try {
      const pid = await processWith(w, {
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
      id = okId(await d.motor.launch(launchInput(w, pid)));
      await until(async () => sent === 1);
    } finally {
      await stopDurable(d);
    }
    const replayed: ProcessExecutors["connector"] = {
      async execute() {
        sent++;
        return { output: { sent: true } };
      },
    };
    d = await durableServer(url, { executors: { connector: replayed } });
    w = { ...w, db: d.server.deps.db };
    try {
      await d.motor.sweep();
      await until(async () => (await runOf(w.db, id)).status === "failed");
      expect((await runOf(w.db, id)).errorCode).toBe("process.effect_unknown");
      expect(sent).toBe(1);
      const [key] = await w.db
        .select()
        .from(effectKeys)
        .where(eq(effectKeys.key, `process:${id}:mail`));
      expect(key?.status).toBe("pending");
    } finally {
      await stopDurable(d);
    }
  }, 180_000);

  test("agent runs and decisions link only to their own run; a resolved decision moves the run through the relay or a fork", async () => {
    const url = await testDatabaseUrl("prl_links");
    let other = "";
    const agentTask: ProcessExecutors["agentTask"] = {
      async run(ctx) {
        const id = `run_${ctx.idempotencyKey.replaceAll(":", "_")}`;
        const processRunId = ctx.stepId === "unlinked" ? other : ctx.runId;
        await d.server.deps.db
          .insert(schema.runs)
          .values({
            id,
            workspaceId: ctx.workspaceId,
            agentId,
            model: "m",
            sectorId: ctx.sectorId,
            processRunId,
            status: "done",
          })
          .onConflictDoNothing();
        return { output: { ok: true }, agentRunId: id };
      },
    };
    const d = await durableServer(url, { executors: { agentTask } });
    let agentId = "";
    try {
      const w = await seed(d.server.deps.db, "links");
      agentId = newId("agt");
      await swapPrincipal(w.db, {
        id: agentId,
        workspaceId: w.ws,
        name: "Lia",
        handle: "lia",
        model: "m",
        ownerUserId: w.me.userId,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      });
      const pid = await processWith(w, {
        entry: "think",
        steps: [
          { id: "think", title: "Think", kind: "agent_task", config: { instructions: "Look" } },
          {
            id: "ask",
            title: "Ask",
            kind: "wait_decision",
            config: { question: "Go?", timeoutMs: 3_600_000 },
          },
          code("done", { ok: true }),
        ],
        edges: [
          { from: "think", to: "ask" },
          { from: "ask", to: "done", when: "yes" },
        ],
      });
      const id = okId(await d.motor.launch(launchInput(w, pid)));
      await until(async () => (await runOf(w.db, id)).wait?.kind === "decision");
      const steps = await w.db.select().from(processRunSteps).where(eq(processRunSteps.runId, id));
      const think = steps.find((s) => s.stepId === "think");
      const ask = steps.find((s) => s.stepId === "ask");
      expect(think?.agentRunId).toBe(`run_process_${id}_think_1`);
      const [item] = await w.db
        .select()
        .from(decisionItems)
        .where(eq(decisionItems.id, ask?.decisionItemId ?? ""));
      expect(item).toMatchObject({ processRunId: id, sectorId: w.sector });
      other = okId(await d.motor.launch(launchInput(w, pid)));
      await until(async () => (await runOf(w.db, other)).wait?.kind === "decision");
      const err = await w.db
        .insert(processRunSteps)
        .values({
          id: newId("pstep"),
          workspaceId: w.ws,
          runId: other,
          stepId: "x",
          kind: "agent_task",
          agentRunId: think?.agentRunId ?? "",
        })
        .then(
          () => null,
          (e: unknown) => pgCode(e),
        );
      expect(err).toBe("23503");
      const err2 = await w.db
        .insert(processRunSteps)
        .values({
          id: newId("pstep"),
          workspaceId: w.ws,
          runId: other,
          stepId: "y",
          kind: "wait_decision",
          decisionItemId: item?.id ?? "",
        })
        .then(
          () => null,
          (e: unknown) => pgCode(e),
        );
      expect(err2).toBe("23503");
      const ports = {
        wiki: {
          writePage: async () => ({ value: { pageId: "p", version: 1 }, afterCommit: async () => {} }),
        },
        memory: { writePrecedent: async () => ({ value: { memoryId: "m" }, afterCommit: async () => {} }) },
      };
      await resolveDecision(d.server.deps, ports, w.me, item?.id ?? "", {
        outcome: "resolved",
        choice: "yes",
        note: null,
      });
      const [wake] = await w.db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.workspaceId, w.ws), eq(domainEvents.type, "process.decision_resolved")));
      if (!wake) throw new Error("no wake intent");
      await decisionWakeRelay(d.motor.wakeTarget()).handle(toBusEvent(wake));
      await until(async () => (await runOf(w.db, id)).status === "succeeded");

      const [otherAsk] = await w.db
        .select()
        .from(processRunSteps)
        .where(and(eq(processRunSteps.runId, other), eq(processRunSteps.stepId, "ask")));
      await w.db
        .update(decisionItems)
        .set({ status: "resolved", resolution: { choice: "yes", note: null } })
        .where(eq(decisionItems.id, otherAsk?.decisionItemId ?? ""));
      await DBOS.cancelWorkflow(`proc:${other}`);
      await d.motor.sweep();
      await until(async () => (await runOf(w.db, other)).status === "succeeded");
      expect((await runOf(w.db, other)).workflowId).toBe(`proc:${other}:f1`);

      const bad = await processWith(w, {
        entry: "unlinked",
        steps: [{ id: "unlinked", title: "U", kind: "agent_task", config: { instructions: "x" } }],
        edges: [],
      });
      const badId = okId(await d.motor.launch(launchInput(w, bad)));
      await until(async () => (await runOf(w.db, badId)).status === "failed");
      expect((await runOf(w.db, badId)).errorCode).toBe("process.agent_run_unlinked");
    } finally {
      await stopDurable(d);
    }
  }, 180_000);

  test("canceling a run that waits on a decision ends its workflow at once (G2)", async () => {
    const url = await testDatabaseUrl("prl_cancel");
    const d = await durableServer(url, {});
    try {
      const w = await seed(d.server.deps.db, "cancel");
      const pid = await processWith(w, {
        entry: "ask",
        steps: [
          {
            id: "ask",
            title: "Ask",
            kind: "wait_decision",
            config: { question: "Go?", timeoutMs: 3_600_000 },
          },
          code("done", { ok: true }),
        ],
        edges: [{ from: "ask", to: "done" }],
      });
      const id = okId(await d.motor.launch(launchInput(w, pid)));
      await until(async () => (await runOf(w.db, id)).wait?.kind === "decision");
      await until(async () => (await DBOS.getWorkflowStatus(`proc:${id}`))?.status === "PENDING");
      await d.motor.cancel({ id, workspaceId: w.ws }, null);
      expect((await runOf(w.db, id)).status).toBe("canceled");
      await until(async () => (await DBOS.getWorkflowStatus(`proc:${id}`))?.status === "SUCCESS", 10_000);
    } finally {
      await stopDurable(d);
    }
  }, 120_000);

  test("a fork the run's row never learned of is adopted by the sweep, not forked again (G4)", async () => {
    const url = await testDatabaseUrl("prl_fork");
    const d = await durableServer(url, {});
    try {
      const w = await seed(d.server.deps.db, "fork");
      const pid = await processWith(w, {
        entry: "w",
        steps: [
          {
            id: "w",
            title: "W",
            kind: "wait_event",
            config: { event: "issue.created", timeoutMs: 3_600_000 },
          },
        ],
        edges: [],
      });
      const id = okId(await d.motor.launch(launchInput(w, pid)));
      await until(async () => (await runOf(w.db, id)).status === "waiting");
      await DBOS.cancelWorkflow(`proc:${id}`);
      const version = durableVersion();
      await DBOS.forkWorkflow(`proc:${id}`, 0, {
        newWorkflowID: `proc:${id}:f1`,
        ...(version ? { applicationVersion: version } : {}),
      });
      expect((await runOf(w.db, id)).workflowId).toBe(`proc:${id}`);
      await d.motor.sweep();
      expect((await runOf(w.db, id)).workflowId).toBe(`proc:${id}:f1`);
      expect(await DBOS.getWorkflowStatus(`proc:${id}:f2`)).toBeNull();
      await d.motor.sweep();
      expect((await runOf(w.db, id)).workflowId).toBe(`proc:${id}:f1`);
      await d.motor.wake(id, "event", { eventType: "issue.created", payload: {} });
      await until(async () => (await runOf(w.db, id)).status === "succeeded");
      await d.motor.sweep();
      expect(await DBOS.getWorkflowStatus(`proc:${id}:f2`)).toBeNull();
    } finally {
      await stopDurable(d);
    }
  }, 120_000);

  test("per-sector maxConcurrency holds across DBOS dispatch and independent executors on the same Postgres database (S4)", async () => {
    const url = await testDatabaseUrl("prl_conc");
    let active = 0;
    let peak = 0;
    let secondExecutorCalls = 0;
    const secondBusyOutcomes: string[] = [];
    let run5Id = "";
    let checkedCrossExecutor = false;
    let secondOpened: Awaited<ReturnType<typeof openDb>> | null = null;

    const codeExecutor: ProcessExecutors["code"] = {
      async run() {
        active++;
        peak = Math.max(peak, active);
        if (!checkedCrossExecutor && secondOpened && run5Id) {
          checkedCrossExecutor = true;
          const secondDeps = { db: secondOpened.db, now: () => new Date() } as unknown as AppDeps;
          const secondCfg = {
            budget,
            stepsPerSector: MAX_SECTOR_CONCURRENCY,
            executors: {
              code: {
                async run() {
                  secondExecutorCalls++;
                  return { output: { executor: 2 } };
                },
              },
            },
          } as never;
          secondBusyOutcomes.push(await stepExecute(secondDeps, secondCfg, run5Id, "work", 1));
        }
        await Bun.sleep(100);
        active--;
        return { output: { ok: true } };
      },
    };

    const d = await durableServer(url, { executors: { code: codeExecutor } });
    try {
      const queue = await DBOS.retrieveQueue(PROCESS_QUEUE);
      expect(await queue?.getPartitionConcurrency()).toBe(MAX_SECTOR_CONCURRENCY);

      const w = await seed(d.server.deps.db, "conc");
      await w.db
        .update(schema.sectors)
        .set({ executionProfile: { maxConcurrency: 1 } })
        .where(eq(schema.sectors.id, w.sector));

      const pid = await processWith(w, {
        entry: "work",
        steps: [code("work", { ok: true })],
        edges: [],
      });

      secondOpened = await openDb({ kind: "postgres", url });
      run5Id = newId("prun");
      await secondOpened.db.insert(processRuns).values({
        id: run5Id,
        workspaceId: w.ws,
        sectorId: w.sector,
        processId: pid,
        version: 1,
        status: "running",
        mode: "live",
        trigger: "manual",
        input: {},
      });

      const ids = await Promise.all(
        Array.from({ length: 4 }, () => d.motor.launch(launchInput(w, pid)).then(okId)),
      );
      await until(
        async () =>
          (await Promise.all(ids.map((id) => runOf(w.db, id)))).every((r) => r.status === "succeeded"),
        90_000,
      );

      expect(peak).toBe(1);
      expect(checkedCrossExecutor).toBe(true);
      expect(secondBusyOutcomes).toEqual(["busy"]);
      expect(secondExecutorCalls).toBe(0);
      const [run5Pending] = await w.db
        .select()
        .from(processRunSteps)
        .where(eq(processRunSteps.runId, run5Id));
      expect(run5Pending?.status).toBe("pending");

      const secondDeps = { db: secondOpened.db, now: () => new Date() } as unknown as AppDeps;
      const secondCfg = {
        budget,
        stepsPerSector: MAX_SECTOR_CONCURRENCY,
        executors: {
          code: {
            async run() {
              secondExecutorCalls++;
              return { output: { executor: 2 } };
            },
          },
        },
      } as never;
      expect(await stepExecute(secondDeps, secondCfg, run5Id, "work", 1)).toBe("done");
      expect(secondExecutorCalls).toBe(1);
      const [run5Done] = await w.db.select().from(processRunSteps).where(eq(processRunSteps.runId, run5Id));
      expect(run5Done?.status).toBe("succeeded");
    } finally {
      await stopDurable(d);
      await secondOpened?.close();
    }
  }, 120_000);
});
