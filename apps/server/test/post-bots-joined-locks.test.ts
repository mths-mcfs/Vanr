// The post-bots modules joined on a real Postgres: decisions, the wiki and memory writers, the domain event bus,
// the process motor, sectors (members, the kill switch) and the sector budget ledger, each locking its own rows, all
// on the server's pool at once. Each module's own lock tests (decisions-lock, process-runs-lock, sector-budget-lock,
// domain-events-lock, routines-process) cover one lock at a time; these cover what only holds when they run together:
//
// - A waiting run's decision resolved by two people at once writes one wiki page, one precedent and one wake intent,
//   and the bus wakes the run once, on the local motor and on the DBOS-backed one.
// - Role changes, sector member changes, decisions writing pages and precedents, and reservations at the sector's
//   monthly cap, all at once: no deadlock, the cap is never overspent and the counter matches the ledger.
// - A sector's pause racing launches that domain events trigger: a run committed before the pause, or none at all.
//
// The "forced" tests don't count on the scheduler: the database double of lock-double.ts holds the first transaction
// at the point where the lock matters, until the second one is seen waiting on that lock or past its read. With
// VANR_TEST_DROP_LOCKS=1 the double leaves the locks out, and the CI postgres job expects each to fail on its outcome:
// the decision item's lock under the real wiki and memory writers (LOCK_OUTCOME_MISMATCH(joined-decision-wake)), the
// sector's row against a reservation (joined-pause-reserve) and against an event's launch (joined-pause-launch).
// These run only where VANR_TEST_POSTGRES_URL points to a throwaway Postgres.
import { describe, expect, test } from "bun:test";
import type { ProcessLaunchInput, SectorBudgetPort } from "@vanr/contract";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { BudgetScope } from "@vanr/engine/usage";
import { CONTRACT_PRICES } from "@vanr/engine/usage-contract";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import postgres from "postgres";
import { memoryTxWriter } from "../src/agent-memory";
import type { AppDeps, WorkspaceMember } from "../src/context";
import { pgCode } from "../src/db-errors";
import { fromKnowledgeGap } from "../src/decisions/projectors";
import {
  type DecisionPorts,
  enqueueDecision,
  type ResolveInput,
  resolveDecision,
} from "../src/decisions/service";
import { DECISION_RESOLVED } from "../src/events/bus";
import { HttpError } from "../src/http";
import { changeRole } from "../src/members";
import { ProcessMotor } from "../src/processes/motor";
import { processAccess, publishProcess } from "../src/processes/service";
import { DEFAULT_POLICY, insertRoutine } from "../src/routines";
import { pauseSector, sectorAccess, setSectorMember } from "../src/sectors";
import type { RunningServer } from "../src/server";
import { postgresLedger, reservedMicros } from "../src/usage-ledger";
import { wikiTxWriter } from "../src/wiki-official";
import { signedIn, startTestServer } from "./harness";
import { forcedPair, instrumented, outcome } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { seedAgent } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);
const {
  budgetCounters,
  decisionItems,
  domainEvents,
  knowledgePages,
  memories,
  processes,
  processRunSteps,
  processRuns,
  routineExecutions,
  sectors,
  usageLines,
} = schema;
const TEST_MS = 120_000;
/** The sector's monthly cap, in dollars. */
const CAP_USD = 10;
const at = new Date("2026-12-07T12:00:00Z");

interface World {
  server: RunningServer;
  admin: postgres.Sql;
  ana: Person;
  me: WorkspaceMember;
  sectorId: string;
}

/**
 * A server on its own database (the motor, local unless `engine` says `dbos`, and the bus running), a workspace and
 * a sector capped at $10.
 */
async function withWorld(
  prefix: string,
  run: (w: World) => Promise<void>,
  opts: { engine?: "dbos" | "local" } = {},
) {
  const url = await testDatabaseUrl(prefix);
  const server = await startTestServer({ env: { DATABASE_URL: url }, engine: opts.engine ?? "local" });
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const ana = await signedIn(server, "Ana", `ana@${prefix.replaceAll("_", "-")}.test`);
    const { workspaceId } = await seedWorkspace(server, ana, "Ops");
    const sectorId = newId("sec");
    await server.deps.db
      .insert(sectors)
      .values({ id: sectorId, workspaceId, name: "Finance", slug: "finance", budgetPerMonthUsd: CAP_USD });
    const me: WorkspaceMember = { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" };
    await run({ server, admin, ana, me, sectorId });
  } finally {
    try {
      await server.stop();
    } finally {
      await admin.end({ timeout: 5 });
    }
  }
}

const code = (id: string, source: unknown) => ({
  id,
  title: id,
  kind: "deterministic_code" as const,
  config: { source: JSON.stringify(source) },
});

/** A process of the sector with `spec` published. */
async function published(w: World, spec: Record<string, unknown>): Promise<string> {
  const { db } = w.server.deps;
  const id = newId("prc");
  const draftSpec = { version: 1, name: "Refund", triggers: [{ kind: "manual" }], ...spec };
  await db
    .insert(processes)
    .values({ id, workspaceId: w.me.workspaceId, sectorId: w.sectorId, name: "Refund", draftSpec });
  await publishProcess(db, await processAccess(db, w.me, id), {
    by: w.me.userId,
    note: null,
    at: new Date(),
  });
  return id;
}

/** Ask, then refund on approve: the run waits on a decision item. */
const ASK = {
  entry: "ask",
  steps: [
    { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Refund?", timeoutMs: 3_600_000 } },
    code("done", { refunded: true }),
  ],
  edges: [{ from: "ask", to: "done", when: "approve" }],
};

const runOf = async (db: Db, id: string) => {
  const [row] = await db.select().from(processRuns).where(eq(processRuns.id, id));
  if (!row) throw new Error("no run");
  return row;
};

/** Polls `check` up to `ms`; past it fails with what was being waited for. */
async function until(what: string, check: () => Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`gave up waiting for ${what}`);
    await Bun.sleep(50);
  }
}

/** Every outcome as a string: an HTTP refusal by its status, a database error by its code. */
const settled = (side: string, p: Promise<unknown>) =>
  p.then(
    (v) => `${side}:${typeof v === "string" ? v : "resolved"}`,
    (err: unknown) => `${side}:${err instanceof HttpError ? err.status : (pgCode(err) ?? String(err))}`,
  );

const withDb = (deps: AppDeps, db: Db): AppDeps => ({ ...deps, db });

/** The server's own writers, as `app.ts` binds them for the decision routes. */
const realPorts = (deps: AppDeps): DecisionPorts => ({
  wiki: wikiTxWriter(deps),
  memory: memoryTxWriter(deps),
});

/** A budget port that always lets the launch through: only the sector's row decides the forced launch. */
const openBudget: SectorBudgetPort = {
  status: async ({ sectorId }) => ({
    sectorId,
    limitUsd: null,
    paused: false,
    period: "2026-12",
    remainingUsd: null,
    reservedUsd: 0,
    spentUsd: 0,
  }),
  check: async (input) => ({ ok: true, status: await openBudget.status(input) }),
};

const sectorScope = (w: World): BudgetScope => ({
  kind: "sector",
  id: w.sectorId,
  limitUsd: CAP_USD,
  period: "month",
});

describe.skipIf(!TEST_POSTGRES_URL)(
  onPostgres("decisions, wiki, memory, the bus and the motor on Postgres"),
  () => {
    /** The run's open decision, once the motor parked it there. */
    async function waitingRun(w: World, processId: string) {
      const motor = w.server.deps.processes;
      if (!motor) throw new Error("the server has no process motor");
      const launched = await motor.launch({
        workspaceId: w.me.workspaceId,
        processId,
        input: {},
        trigger: "manual",
        startedBy: { type: "person", id: w.me.userId },
      });
      if (!launched.ok) throw new Error(`launch refused: ${launched.reason}`);
      const runId = launched.run.id;
      let itemId = "";
      await until("the run to wait on its decision", async () => {
        const run = await runOf(w.server.deps.db, runId);
        if (run.wait?.kind !== "decision") return false;
        itemId = run.wait.decisionItemId;
        return true;
      });
      return { runId, itemId };
    }

    /** What the decision wrote: the sector's rule pages, the process's precedents and the wake intents. */
    async function written(w: World, processId: string) {
      const { db } = w.server.deps;
      const pages = await db
        .select({ title: knowledgePages.title })
        .from(knowledgePages)
        .where(
          and(eq(knowledgePages.workspaceId, w.me.workspaceId), like(knowledgePages.title, "Refund rule%")),
        );
      const precedents = await db
        .select({ text: memories.text })
        .from(memories)
        .where(and(eq(memories.processId, processId), eq(memories.source, "precedent")));
      const wakes = await db
        .select({ id: domainEvents.id })
        .from(domainEvents)
        .where(and(eq(domainEvents.workspaceId, w.me.workspaceId), eq(domainEvents.type, DECISION_RESOLVED)));
      return {
        pages: pages.map((p) => p.title).sort(),
        precedents: precedents.map((p) => p.text).sort(),
        wakes: wakes.length,
      };
    }

    /** Each side answers with its own page and precedent: two winners would leave two of each. */
    const answer = (side: string): ResolveInput => ({
      outcome: "resolved",
      choice: "approve",
      note: side,
      wiki: { pageId: null, title: `Refund rule ${side}`, body: `Refunds under 100 go through (${side}).` },
      precedent: {
        text: `Refunded 80 (${side})`,
        kind: "decision",
        scope: "process",
        path: `refunds/rule-${side.toLowerCase()}.md`,
      },
    });

    /** The run ended and ran each of its steps once: the wake moved it once. */
    async function resumedOnce(w: World, runId: string) {
      const { db } = w.server.deps;
      await until(
        "the run to resume and succeed",
        async () => (await runOf(db, runId)).status === "succeeded",
      );
      const steps = await db
        .select({ stepId: processRunSteps.stepId, status: processRunSteps.status })
        .from(processRunSteps)
        .where(eq(processRunSteps.runId, runId));
      return {
        status: (await runOf(db, runId)).status,
        steps: steps.map((s) => `${s.stepId}:${s.status}`).sort(),
      };
    }

    test(
      "forced: two people resolve a waiting run's decision at once with the real writers: one page, one precedent, one wake, the run resumes once",
      async () => {
        await withWorld("jl_wake", async (w) => {
          const processId = await published(w, ASK);
          const { runId, itemId } = await waitingRun(w, processId);
          const ports = realPorts(w.server.deps);
          // A holds right after locking the item (with the workspace's row locked before it, as the writers need).
          // With the locks B waits for A, then reads the item resolved and answers 409 before writing anything;
          // without them B reads it pending too, and both write a page and a precedent.
          const run = await forcedPair(
            w.admin,
            "joined-decision-wake",
            "select",
            (side, hooks) =>
              settled(
                side,
                resolveDecision(
                  withDb(w.server.deps, instrumented(w.server.deps.db, hooks)),
                  ports,
                  w.me,
                  itemId,
                  answer(side),
                ),
              ),
            { match: "decision_items" },
          );
          expect(run.aPids[0]).not.toBe(run.bPids[0]);
          const got = { results: [run.a, run.b], ...(await written(w, processId)) };
          const want = {
            results: ["A:resolved", "B:409"],
            pages: ["Refund rule A"],
            precedents: ["Refunded 80 (A)"],
            wakes: 1,
          };
          outcome("joined-decision-wake", got, want);
          expect(got).toEqual(want);
          // The bus delivers the one wake intent and the motor resumes the run on the committed answer.
          const resumed = await resumedOnce(w, runId);
          outcome("joined-decision-wake", resumed, {
            status: "succeeded",
            steps: ["ask:succeeded", "done:succeeded"],
          });
          const [item] = await w.server.deps.db
            .select()
            .from(decisionItems)
            .where(eq(decisionItems.id, itemId));
          expect(item?.resolution).toMatchObject({ choice: "approve", note: "A" });
          await until("the wake intent to be delivered", async () => {
            const rows = await w.server.deps.db
              .select({ status: domainEvents.status })
              .from(domainEvents)
              .where(
                and(eq(domainEvents.workspaceId, w.me.workspaceId), eq(domainEvents.type, DECISION_RESOLVED)),
              );
            return rows.length === 1 && rows[0]?.status === "delivered";
          });
        });
      },
      TEST_MS,
    );

    test(
      "two people resolve a waiting run's decision at once on the DBOS motor: one wins, the DBOS workflow resumes the run once and it finishes",
      async () => {
        await withWorld(
          "jl_dbos",
          async (w) => {
            expect(w.server.deps.processes?.kind).toBe("dbos");
            expect(w.server.deps.processes?.live).toBe(true);
            const processId = await published(w, ASK);
            const { runId, itemId } = await waitingRun(w, processId);
            const ports = realPorts(w.server.deps);
            const results = await Promise.all(
              ["A", "B"].map((side) =>
                settled(side, resolveDecision(w.server.deps, ports, w.me, itemId, answer(side))),
              ),
            );
            expect(results.map((r) => r.split(":")[1]).sort()).toEqual(["409", "resolved"]);
            const winner = results.find((r) => r.endsWith(":resolved"))?.split(":")[0] ?? "";
            expect(await written(w, processId)).toEqual({
              pages: [`Refund rule ${winner}`],
              precedents: [`Refunded 80 (${winner})`],
              wakes: 1,
            });
            expect(await resumedOnce(w, runId)).toEqual({
              status: "succeeded",
              steps: ["ask:succeeded", "done:succeeded"],
            });
            const run = await runOf(w.server.deps.db, runId);
            expect({ wait: run.wait, errorCode: run.errorCode }).toEqual({ wait: null, errorCode: null });
          },
          { engine: "dbos" },
        );
      },
      TEST_MS,
    );

    test(
      "eight people resolve a waiting run's decision at once: one wins, seven get 409, the run resumes once",
      async () => {
        await withWorld("jl_many", async (w) => {
          const processId = await published(w, ASK);
          const { runId, itemId } = await waitingRun(w, processId);
          const ports = realPorts(w.server.deps);
          const sides = ["A", "B", "C", "D", "E", "F", "G", "H"];
          const results = await Promise.all(
            sides.map((side) =>
              settled(side, resolveDecision(w.server.deps, ports, w.me, itemId, answer(side))),
            ),
          );
          const winners = results.filter((r) => r.endsWith(":resolved"));
          expect(winners).toHaveLength(1);
          expect(results.filter((r) => r.endsWith(":409"))).toHaveLength(7);
          const winner = winners[0]?.split(":")[0] ?? "";
          expect(await written(w, processId)).toEqual({
            pages: [`Refund rule ${winner}`],
            precedents: [`Refunded 80 (${winner})`],
            wakes: 1,
          });
          expect(await resumedOnce(w, runId)).toEqual({
            status: "succeeded",
            steps: ["ask:succeeded", "done:succeeded"],
          });
        });
      },
      TEST_MS,
    );
  },
);

describe.skipIf(!TEST_POSTGRES_URL)(
  onPostgres("members, sectors, decisions and the sector budget on Postgres"),
  () => {
    test(
      "role changes, sector member changes, decisions writing pages and precedents and reservations at the cap, all at once: no deadlock, the cap holds and the counter matches the ledger",
      async () => {
        await withWorld("jl_order", async (w) => {
          const { db } = w.server.deps;
          const bia = await memberOf(w.server, w.me.workspaceId, "Bia", "bia@jl-order.test");
          const access = await sectorAccess(db, w.me, w.sectorId);
          const ports = realPorts(w.server.deps);
          const ledger = postgresLedger(db, CONTRACT_PRICES);
          const scope = sectorScope(w);
          const ITEMS = 6;
          const items = await Promise.all(
            Array.from({ length: ITEMS }, async (_, i) => {
              const { row } = await enqueueDecision(
                db,
                fromKnowledgeGap({
                  workspaceId: w.me.workspaceId,
                  sectorId: w.sectorId,
                  gap: "gap_criterion",
                  question: `Rule ${i}?`,
                  subjectKind: "test",
                  subjectId: `joined:${i}`,
                }),
              );
              return row.id;
            }),
          );
          const resolveAs = (i: number, side: string) =>
            settled(
              side,
              resolveDecision(w.server.deps, ports, w.me, items[i] ?? "", {
                outcome: "resolved",
                choice: "approve",
                note: null,
                wiki: { pageId: null, title: `Rule ${i} ${side}`, body: `Rule ${i}, as ${side} wrote it.` },
                precedent: {
                  text: `Rule ${i} (${side})`,
                  kind: "decision",
                  scope: "sector",
                  path: `rules/${i}-${side}.md`,
                },
              }),
            ).then((r) => ({ kind: "decision" as const, item: i, r }));
          const ops: Promise<{ kind: string; item?: number; r: string }>[] = [];
          // Interleaved so every kind of write runs alongside the others from the start.
          for (let i = 0; i < 20; i++) {
            if (i < ITEMS) ops.push(resolveAs(i, "a"), resolveAs(i, "b"));
            if (i < 8)
              ops.push(
                settled(
                  "role",
                  changeRole(db, {
                    workspaceId: w.me.workspaceId,
                    actorId: w.me.userId,
                    target: bia.user.id,
                    role: i % 2 ? "member" : "admin",
                  }).then(() => "ok"),
                ).then((r) => ({ kind: "role", r })),
                settled(
                  "sector",
                  setSectorMember(db, access, {
                    userId: bia.user.id,
                    role: i % 2 ? "member" : "lead",
                    at,
                  }).then(() => "ok"),
                ).then((r) => ({ kind: "sector", r })),
              );
            ops.push(
              ledger.reserve({ workspaceId: w.me.workspaceId, scopes: [scope], estimateUsd: 1, at }).then(
                (r) => ({ kind: "reserve", r: r.ok ? `ok:${r.reservation.id}` : "refused" }),
                (err: unknown) => ({ kind: "reserve", r: `error:${pgCode(err) ?? String(err)}` }),
              ),
            );
          }
          const done = await Promise.all(ops);
          // 40P01 is a deadlock; nothing else may fail either.
          const results = done.map((d) => d.r);
          expect(results.filter((r) => r.includes("40P01"))).toEqual([]);
          expect(done.filter((d) => d.kind === "role" || d.kind === "sector").map((d) => d.r)).toEqual(
            Array(16).fill(expect.stringMatching(/:ok$/)),
          );
          for (let i = 0; i < ITEMS; i++) {
            const mine = done
              .filter((d) => d.kind === "decision" && d.item === i)
              .map((d) => d.r.split(":")[1]);
            expect(mine.sort()).toEqual(["409", "resolved"]);
          }
          const pages = await db
            .select({ title: knowledgePages.title })
            .from(knowledgePages)
            .where(
              and(eq(knowledgePages.workspaceId, w.me.workspaceId), like(knowledgePages.title, "Rule %")),
            );
          const precedents = await db
            .select({ text: memories.text })
            .from(memories)
            .where(and(eq(memories.sectorId, w.sectorId), eq(memories.source, "precedent")));
          expect(pages).toHaveLength(ITEMS);
          expect(precedents).toHaveLength(ITEMS);
          const resolved = await db
            .select({ status: decisionItems.status })
            .from(decisionItems)
            .where(inArray(decisionItems.id, items));
          expect(resolved.map((r) => r.status)).toEqual(Array(ITEMS).fill("resolved"));

          // $1 each under a $10 cap: ten pass, and what they reserved is what the ledger settles.
          const passed = done.filter((d) => d.kind === "reserve" && d.r.startsWith("ok:"));
          expect(done.filter((d) => d.kind === "reserve" && d.r.startsWith("error:"))).toEqual([]);
          expect(passed).toHaveLength(CAP_USD);
          expect(await reservedMicros(db, scope, at)).toBe(CAP_USD * 1_000_000);
          const more = await ledger.reserve({
            workspaceId: w.me.workspaceId,
            scopes: [scope],
            estimateUsd: 0.01,
            at,
          });
          expect(more.ok).toBe(false);
          const reservations = await db
            .select()
            .from(schema.usageReservations)
            .where(eq(schema.usageReservations.workspaceId, w.me.workspaceId));
          await Promise.all(
            reservations.map((r) =>
              ledger.settle(
                {
                  id: r.id,
                  workspaceId: r.workspaceId,
                  scopes: [scope],
                  estimateUsd: r.estimateMicros / 1_000_000,
                  at: r.at,
                  expiresAt: r.expiresAt,
                  sectorId: w.sectorId,
                },
                {
                  workspaceId: w.me.workspaceId,
                  agentId: null,
                  userId: null,
                  runId: null,
                  sectorId: w.sectorId,
                  source: "chat",
                  model: "m",
                  usage: { inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
                  at,
                },
              ),
            ),
          );
          const [lines] = await db
            .select({ sum: sql<string>`sum(${usageLines.costMicros})` })
            .from(usageLines)
            .where(eq(usageLines.sectorId, w.sectorId));
          const [counter] = await db
            .select({ spent: budgetCounters.spentMicros })
            .from(budgetCounters)
            .where(
              and(eq(budgetCounters.scope, `sector:${w.sectorId}`), eq(budgetCounters.period, "2026-12")),
            );
          expect(Number(lines?.sum)).toBe(CAP_USD * 1_000_000);
          expect(counter?.spent).toBe(CAP_USD * 1_000_000);
          expect(await reservedMicros(db, scope, at)).toBe(0);
        });
      },
      TEST_MS,
    );

    test(
      "forced: a reservation waits on the sector's pause that locked the row first, and reserves nothing",
      async () => {
        await withWorld("jl_reserve", async (w) => {
          const { db } = w.server.deps;
          const access = await sectorAccess(db, w.me, w.sectorId);
          // A holds right after its UPDATE of the sector. With the lock B's reservation waits on the row, then reads
          // the sector paused and refuses; without it B reads it active and reserves under the kill switch.
          const run = await forcedPair(
            w.admin,
            "joined-pause-reserve",
            "update",
            (side, hooks) => {
              const d = instrumented(db, hooks);
              if (side === "A")
                return settled(
                  side,
                  d
                    .transaction((tx) =>
                      pauseSector(tx as unknown as Db, access, { by: w.me.userId, reason: "audit", at }),
                    )
                    .then(() => "paused"),
                );
              return settled(
                side,
                postgresLedger(d, CONTRACT_PRICES)
                  .reserve({ workspaceId: w.me.workspaceId, scopes: [sectorScope(w)], estimateUsd: 1, at })
                  .then((r) => (r.ok ? "reserved" : "refused")),
              );
            },
            { match: '"sectors"', bKind: "select", bMatch: '"sectors"' },
          );
          expect(run.aPids[0]).not.toBe(run.bPids[0]);
          const got = { results: [run.a, run.b], reserved: await reservedMicros(db, sectorScope(w), at) };
          const want = { results: ["A:paused", "B:refused"], reserved: 0 };
          outcome("joined-pause-reserve", got, want);
          expect(got).toEqual(want);
        });
      },
      TEST_MS,
    );
  },
);

describe.skipIf(!TEST_POSTGRES_URL)(
  onPostgres("the sector's kill switch against event launches on Postgres"),
  () => {
    const ONE_STEP = { entry: "a", steps: [code("a", { ok: true })], edges: [] };

    test(
      "forced: a launch from a domain event waits on the sector's pause that locked the row first, and leaves no run",
      async () => {
        await withWorld("jl_launch", async (w) => {
          const { db } = w.server.deps;
          const processId = await published(w, ONE_STEP);
          const access = await sectorAccess(db, w.me, w.sectorId);
          const eventId = await insertDomainEvent(db, {
            workspaceId: w.me.workspaceId,
            sectorId: w.sectorId,
            type: "base.row_created",
            actor: { type: "person", id: w.me.userId },
            subjectKind: "base_row",
            subjectId: "row_1",
            payload: { rowId: "row_1" },
          });
          if (!eventId) throw new Error("the event was not recorded");
          const launch: ProcessLaunchInput = {
            workspaceId: w.me.workspaceId,
            processId,
            input: { rowId: "row_1" },
            trigger: "event",
            sourceEventId: eventId,
            dedupeKey: `event:${eventId}`,
            startedBy: null,
          };
          // A holds right after its UPDATE of the sector. With the lock the launch waits on the sector's row, then
          // reads it paused and refuses; without it the launch reads it active and commits a run under the pause.
          const run = await forcedPair(
            w.admin,
            "joined-pause-launch",
            "update",
            (side, hooks) => {
              const d = instrumented(db, hooks);
              if (side === "A")
                return settled(
                  side,
                  d
                    .transaction((tx) =>
                      pauseSector(tx as unknown as Db, access, { by: w.me.userId, reason: "audit", at }),
                    )
                    .then(() => "paused"),
                );
              // A motor of its own, never started: the launch writes the run's row and nothing runs it.
              const motor = new ProcessMotor(() => withDb(w.server.deps, d), { budget: openBudget });
              return settled(
                side,
                motor.launch(launch).then((r) => (r.ok ? "launched" : r.reason)),
              );
            },
            { match: '"sectors"', bKind: "select", bMatch: '"sectors"' },
          );
          expect(run.aPids[0]).not.toBe(run.bPids[0]);
          const runs = await db
            .select({ id: processRuns.id })
            .from(processRuns)
            .where(eq(processRuns.processId, processId));
          const started = await db
            .select({ id: domainEvents.id })
            .from(domainEvents)
            .where(
              and(
                eq(domainEvents.workspaceId, w.me.workspaceId),
                eq(domainEvents.type, "process.run_started"),
              ),
            );
          const got = { results: [run.a, run.b], runs: runs.length, started: started.length };
          const want = { results: ["A:paused", "B:sector_paused"], runs: 0, started: 0 };
          outcome("joined-pause-launch", got, want);
          expect(got).toEqual(want);
        });
      },
      TEST_MS,
    );

    test(
      "events the bus delivers to a process routine while the sector pauses: every run committed before the pause, none runs after it",
      async () => {
        await withWorld("jl_events", async (w) => {
          const { db } = w.server.deps;
          const processId = await published(w, ONE_STEP);
          const agent = await seedAgent(w.server, w.me.workspaceId, w.ana, "rita");
          const routine = await insertRoutine(w.server.deps, {
            workspaceId: w.me.workspaceId,
            content: {
              name: "Refund every row",
              prompt: "Start the refund",
              agentId: agent.id,
              target: { kind: "process", processId, inputMapping: { rowId: "event.payload.rowId" } },
              triggers: [{ kind: "event", event: "base.row_created" }],
              // Every event runs: one routine fire never skips another.
              policy: { ...DEFAULT_POLICY, overlap: "queue" },
            },
            active: true,
            createdBy: w.me.userId,
            author: { type: "person", id: w.me.userId },
            sectorId: w.sectorId,
          });
          const emit = (i: number) =>
            insertDomainEvent(db, {
              workspaceId: w.me.workspaceId,
              sectorId: w.sectorId,
              type: "base.row_created",
              actor: { type: "person", id: w.me.userId },
              subjectKind: "base_row",
              subjectId: `row_${i}`,
              payload: { rowId: `row_${i}` },
            });
          const runCount = async () =>
            (
              await db
                .select({ id: processRuns.id })
                .from(processRuns)
                .where(eq(processRuns.processId, processId))
            ).length;
          const EVENTS = 12;
          const executions = () =>
            db.select().from(routineExecutions).where(eq(routineExecutions.routineId, routine.id));
          // Half the events go out first; the pause comes as soon as the first of them has launched a run, with the
          // rest of their launches in flight. The other half goes out after the pause committed.
          const before = Promise.all(Array.from({ length: EVENTS / 2 }, (_, i) => emit(i)));
          await until("the first launch", async () => (await runCount()) > 0);
          const access = await sectorAccess(db, w.me, w.sectorId);
          await pauseSector(db, access, { by: w.me.userId, reason: "kill switch", at: new Date() });
          // A launch that read the sector before the pause committed held its row: the pause waited for it. So
          // every run that will ever exist is here now.
          const atPause = await runCount();
          expect(atPause).toBeGreaterThanOrEqual(1);
          await before;
          await Promise.all(Array.from({ length: EVENTS / 2 }, (_, i) => emit(EVENTS / 2 + i)));
          // A paused sector's routines take no event, so the events after the pause fire nothing at all.
          await until(
            "every event to be delivered and every routine fire to end",
            async () => {
              const events = await db
                .select({ status: domainEvents.status })
                .from(domainEvents)
                .where(
                  and(
                    eq(domainEvents.workspaceId, w.me.workspaceId),
                    eq(domainEvents.type, "base.row_created"),
                  ),
                );
              const rows = await executions();
              return (
                events.length === EVENTS &&
                events.every((e) => e.status === "delivered") &&
                rows.every((r) => !["pending", "queued", "running"].includes(r.status))
              );
            },
            60_000,
          );
          expect(await runCount()).toBe(atPause);
          const rows = await executions();
          // Each pre-pause fire either launched a run that committed before the pause, skipped on overlap (the
          // routine's queue holds one running + one queued fire), or read the sector paused once the kill switch
          // committed; no post-pause event ever launched a run.
          const launched = rows.filter((r) => r.status === "ok");
          expect(launched).toHaveLength(atPause);
          for (const r of rows.filter((r) => r.status !== "ok")) {
            expect(r.status).toBe("skipped");
            expect(["sector_paused", "overlap"]).toContain(r.reason ?? "");
          }
          const postPauseIds = new Set(Array.from({ length: EVENTS / 2 }, (_, i) => `row_${EVENTS / 2 + i}`));
          const allRuns = await db
            .select({ input: processRuns.input })
            .from(processRuns)
            .where(eq(processRuns.processId, processId));
          for (const run of allRuns) {
            const rowId = (run.input as { rowId?: unknown } | null)?.rowId;
            expect(postPauseIds.has(String(rowId))).toBe(false);
          }
          expect(EVENTS - launched.length).toBeGreaterThanOrEqual(EVENTS / 2);
          // A run that committed before the pause either ran its step first or was stopped by the kill switch
          // before running anything: none is left queued or running under the paused sector.
          await until("the runs to finish or stop", async () => {
            const runs = await db
              .select({ status: processRuns.status })
              .from(processRuns)
              .where(eq(processRuns.processId, processId));
            return runs.every((r) => r.status === "succeeded" || r.status === "paused");
          });
          const stopped = await db
            .select({ id: processRuns.id, errorCode: processRuns.errorCode })
            .from(processRuns)
            .where(and(eq(processRuns.processId, processId), eq(processRuns.status, "paused")));
          for (const r of stopped) {
            expect(r.errorCode).toBe("sector_paused");
            const ran = await db
              .select({ id: processRunSteps.id })
              .from(processRunSteps)
              .where(and(eq(processRunSteps.runId, r.id), eq(processRunSteps.status, "succeeded")));
            expect(ran).toEqual([]);
          }
        });
      },
      TEST_MS,
    );
  },
);
