// Issues and memory consolidations at the same time on a real Postgres. The server's pool runs transactions on
// several connections, so what keeps the workspace's issue numbers one after another is the workspace's lock
// (pg_advisory_xact_lock), what keeps each change of an issue compared with the one before is the issue's row
// lock, and what keeps a consolidation applied once is its row lock.
//
// The "forced" tests don't count on the scheduler: the database double of lock-double.ts holds the first
// transaction at the point where the lock matters until the second one is seen waiting on a lock or done. With
// VANR_TEST_DROP_LOCKS=1 the same double leaves the locks out: the CI postgres job runs that mode too and expects
// these tests to fail on their outcome (LOCK_OUTCOME_MISMATCH), which proves they catch a missing lock.
// These run only in the CI postgres job.
import { describe, expect, spyOn, test } from "bun:test";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { contentSha256 } from "@vanr/engine/memory";
import { and, asc, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { changeMemory, createMemory, memoryVersionsOf, restoreMemory } from "../src/agent-memory";
import type { AppDeps } from "../src/context";
import { isUniqueViolation } from "../src/db-errors";
import { HttpError } from "../src/http";
import { addColumn, columnsOf, createIssue, deleteColumn, setCriterion, updateIssue } from "../src/issues";
import { log } from "../src/logger";
import { applyConsolidation, normalizeItems } from "../src/memory-consolidation";
import { approveReview, queueMemoryReview } from "../src/memory-reviews";
import { createProject, createProjectStatus, deleteProjectStatus, updateProject } from "../src/projects";
import { saveSkill } from "../src/routes/skills";
import { reindex, reindexMany } from "../src/search-index";
import type { RunningServer } from "../src/server";
import { bulkUpdateIssues } from "../src/work-queries";
import { signedIn, startTestServer } from "./harness";
import { forcedPair, gate, instrumented, outcome, sqlText, WAIT_MS } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { swapPrincipal } from "./principal";
import { seedWorkspace } from "./seed";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);
const N = 20;

async function withServer(
  prefix: string,
  run: (
    server: RunningServer,
    admin: postgres.Sql,
    ctx: { workspaceId: string; userId: string },
  ) => Promise<void>,
) {
  const url = await testDatabaseUrl(prefix);
  const server = await startTestServer({ env: { DATABASE_URL: url } });
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const ana = await signedIn(server, "Ana", `ana@${prefix.replaceAll("_", "-")}.test`);
    const { workspaceId } = await seedWorkspace(server, ana, "Board");
    // The board's columns exist before the race: only the transaction under test runs inside it.
    await columnsOf(server.deps.db, workspaceId);
    await run(server, admin, { workspaceId, userId: ana.user.id });
  } finally {
    await server.stop();
    await admin.end({ timeout: 5 });
  }
}

const withDb = (deps: AppDeps, hooks: Parameters<typeof instrumented>[1]): AppDeps => ({
  ...deps,
  db: instrumented(deps.db, hooks),
});

async function waitForLockOrDone(
  admin: postgres.Sql,
  pids: Set<number>,
  isDone: () => boolean,
  label: string,
): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!isDone()) {
    for (const pid of pids) {
      const rows = await admin<{ wait_event_type: string | null }[]>`
        select wait_event_type from pg_stat_activity where pid = ${pid}`;
      if (rows.some((r) => r.wait_event_type === "Lock")) return;
    }
    if (Date.now() > deadline) throw new Error(`${label} neither finished nor waited on a lock`);
    await Bun.sleep(25);
  }
}

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("issues and consolidations at once on Postgres"), () => {
  test("a merge and a create review replacing its source finish without deadlock", async () => {
    await withServer("mcn_replace", async (server, admin, { workspaceId, userId }) => {
      const { db } = server.deps;
      const agent = await swapPrincipal(db, {
        id: newId("agt"),
        workspaceId,
        name: "Lia",
        handle: "lia",
        model: "claude-haiku-5-5",
        ownerUserId: userId,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      });
      if (!agent) throw new Error("no agent");
      const author = { type: "person" as const, id: userId };
      const origin = { by: author, name: null, channel: null, at: server.deps.now().toISOString() };
      const remember = (text: string) =>
        createMemory(
          db,
          server.deps.now(),
          { workspaceId, agentId: agent.id, scope: "agent", text, origin },
          {
            author,
          },
        );
      const a = await remember("Opens at 9");
      const b = await remember("opens at 9");
      const [row] = await db
        .insert(schema.memoryConsolidations)
        .values({
          id: newId("mcn"),
          workspaceId,
          agentId: agent.id,
          status: "ready",
          items: normalizeItems([{ action: "merge", sources: [a.id, b.id], text: "Opens at 9." }], [a, b]),
          bases: { [a.id]: contentSha256(a.text), [b.id]: contentSha256(b.text) },
          covered: 2,
          total: 2,
        })
        .returning();
      if (!row) throw new Error("no consolidation");
      const review = await queueMemoryReview(server.deps, {
        workspaceId,
        agentId: agent.id,
        scope: "agent",
        op: "create",
        text: "Now opens at 10",
        replaces: a.id,
        origin,
        tool: "memory",
        reasons: [{ flag: "A", source: "mail_read inbox/1" }],
      });
      const me = { workspaceId, userId, role: "owner" as const, handle: "ana" };
      const held = gate();
      const release = gate();
      let paused = false;
      // Pause before the first store lock, including one requested inside createMemory's savepoint.
      // With the old order the merge already holds its sources, so the approval waits on a source while
      // holding the store lock. Releasing the merge then produces the deadlock.
      const pauseAtStore = (source: Db): Db =>
        new Proxy(source, {
          get(target, prop) {
            if (prop === "transaction")
              return (fn: (tx: Db) => Promise<unknown>) => target.transaction((tx) => fn(pauseAtStore(tx)));
            if (prop === "execute")
              return async (query: Parameters<Db["execute"]>[0]) => {
                if (!paused && sqlText(query).includes("pg_advisory_xact_lock")) {
                  paused = true;
                  await target.execute(sql`set local deadlock_timeout = '50ms'`);
                  held.open();
                  await release.opened;
                }
                return target.execute(query);
              };
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      const pending: Promise<unknown>[] = [];
      try {
        const applying = applyConsolidation({ ...server.deps, db: pauseAtStore(db) }, me, agent, row.id).then(
          (r) => r.status,
          (err: unknown) => {
            if (err instanceof HttpError) return err.code;
            throw err;
          },
        );
        pending.push(applying);
        expect(
          await Promise.race([
            held.opened.then(() => true),
            applying.then(
              () => false,
              () => false,
            ),
          ]),
        ).toBe(true);
        const pids = new Set<number>();
        let finished = false;
        const approving = approveReview(withDb(server.deps, { pids }), me, review.id).finally(() => {
          finished = true;
        });
        pending.push(approving);
        approving.catch(() => undefined);
        const deadline = Date.now() + WAIT_MS;
        while (!finished) {
          const [pid] = pids;
          const [activity] =
            await admin`select wait_event_type from pg_stat_activity where pid = ${pid ?? 0}`;
          if (activity?.wait_event_type === "Lock") break;
          if (Date.now() > deadline)
            throw new Error("Replacement approval neither finished nor waited on a lock");
          await Bun.sleep(25);
        }
        release.open();
        const [applied, approved] = await Promise.all([applying, approving]);
        expect(approved.status).toBe("approved");
        expect(applied).toBe("memory_consolidation.changed");
        const [after] = await db
          .select()
          .from(schema.memoryConsolidations)
          .where(eq(schema.memoryConsolidations.id, row.id));
        expect(after).toMatchObject({ status: "failed", error: "changed" });
      } finally {
        release.open();
        await Promise.allSettled(pending);
      }
    });
  }, 60_000);

  test("a merge and restoration of an archived source finish without deadlock", async () => {
    await withServer("mcn_restore", async (server, admin, { workspaceId, userId }) => {
      const { db } = server.deps;
      const agent = await swapPrincipal(db, {
        id: newId("agt"),
        workspaceId,
        name: "Lia",
        handle: "lia",
        model: "claude-haiku-5-5",
        ownerUserId: userId,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      });
      if (!agent) throw new Error("no agent");
      const author = { type: "person" as const, id: userId };
      const origin = { by: author, name: null, channel: null, at: server.deps.now().toISOString() };
      const remember = (text: string) =>
        createMemory(
          db,
          server.deps.now(),
          { workspaceId, agentId: agent.id, scope: "agent", text, origin },
          { author },
        );
      const a = await remember("Opens at 9");
      const b = await remember("opens at 9");
      const [row] = await db
        .insert(schema.memoryConsolidations)
        .values({
          id: newId("mcn"),
          workspaceId,
          agentId: agent.id,
          status: "ready",
          items: normalizeItems([{ action: "merge", sources: [a.id, b.id], text: "Opens at 9." }], [a, b]),
          bases: { [a.id]: contentSha256(a.text), [b.id]: contentSha256(b.text) },
          covered: 2,
          total: 2,
        })
        .returning();
      if (!row) throw new Error("no consolidation");
      const [initial] = await memoryVersionsOf(db, a.id);
      if (!initial) throw new Error("no memory version");
      await changeMemory(db, server.deps.now(), a.id, { archived: true }, { author, op: "archive" });
      const me = { workspaceId, userId, role: "owner" as const, handle: "ana" };
      const held = gate();
      const release = gate();
      const pending: Promise<unknown>[] = [];
      try {
        // Restore holds the archived source before requesting the store. Applying must skip that source,
        // which already invalidates the proposal, rather than wait for it while holding the store.
        const restoring = restoreMemory(
          instrumented(db, {
            pids: new Set(),
            after: {
              kind: "select",
              run: async () => {
                held.open();
                await release.opened;
              },
            },
          }),
          server.deps.now(),
          a.id,
          initial.id,
          author,
          "restore",
        );
        pending.push(restoring);
        expect(
          await Promise.race([
            held.opened.then(() => true),
            restoring.then(
              () => false,
              () => false,
            ),
          ]),
        ).toBe(true);
        const pids = new Set<number>();
        let finished = false;
        const applying = applyConsolidation(withDb(server.deps, { pids }), me, agent, row.id)
          .catch((err: unknown) => {
            if (err instanceof HttpError) return err.code;
            throw err;
          })
          .finally(() => {
            finished = true;
          });
        pending.push(applying);
        applying.catch(() => undefined);
        const deadline = Date.now() + WAIT_MS;
        while (!finished) {
          const [pid] = pids;
          const [activity] =
            await admin`select wait_event_type from pg_stat_activity where pid = ${pid ?? 0}`;
          if (activity?.wait_event_type === "Lock") break;
          if (Date.now() > deadline) throw new Error("Consolidation neither finished nor waited on a lock");
          await Bun.sleep(25);
        }
        release.open();
        const [restored, applied] = await Promise.all([restoring, applying]);
        expect(restored).toMatchObject({ id: a.id, archived: false, text: a.text });
        expect(applied).toBe("memory_consolidation.changed");
        const [after] = await db
          .select()
          .from(schema.memoryConsolidations)
          .where(eq(schema.memoryConsolidations.id, row.id));
        expect(after).toMatchObject({ status: "failed", error: "changed" });
      } finally {
        release.open();
        await Promise.allSettled(pending);
      }
    });
  }, 60_000);

  test("N issues created at once get the numbers 1 to N", async () => {
    await withServer("iss_n", async (server, _admin, { workspaceId, userId }) => {
      const rows = await Promise.all(
        Array.from({ length: N }, (_, i) =>
          createIssue(server.deps, {
            workspaceId,
            title: `Issue ${i}`,
            author: { type: "person", id: userId },
          }),
        ),
      );
      expect(rows.map((r) => r.number).sort((a, b) => a - b)).toEqual(
        Array.from({ length: N }, (_, i) => i + 1),
      );
      expect(new Set(rows.map((r) => r.boardPosition)).size).toBe(N);
    });
  }, 60_000);

  test("forced: the second creation waits on the workspace's number lock, so the numbers follow each other", async () => {
    await withServer("iss_num", async (server, admin, { workspaceId, userId }) => {
      // A holds right after reading the highest number. With the lock B waits for A; without it, B reads the
      // same number, inserts first, and A's insert hits the unique index.
      const run = await forcedPair(admin, "issue-number", "select", (side, hooks) =>
        createIssue(withDb(server.deps, hooks), {
          workspaceId,
          title: side,
          author: { type: "person", id: userId },
        }).then(
          (row) => `${side}:${row.number}`,
          (err: unknown) => {
            if (isUniqueViolation(err)) return `${side}:duplicate`;
            throw err;
          },
        ),
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      outcome("issue-number", [run.a, run.b], ["A:1", "B:2"]);
      expect([run.a, run.b]).toEqual(["A:1", "B:2"]);
    });
  }, 60_000);

  test("forced: the second change of one issue waits on its row lock, so each move starts where the other ended", async () => {
    await withServer("iss_move", async (server, admin, { workspaceId, userId }) => {
      const cols = await columnsOf(server.deps.db, workspaceId);
      const stage = (s: string) => cols.find((c) => c.stage === s)?.id ?? "";
      const by = { type: "person" as const, id: userId };
      const row = await createIssue(server.deps, { workspaceId, title: "Moved twice", author: by });
      // A holds right after reading the issue under its lock. With the lock B reads it after A's move; without
      // it, B reads it still in "todo" and logs a move from there.
      const run = await forcedPair(admin, "issue-move", "select", (side, hooks) =>
        updateIssue(
          withDb(server.deps, hooks),
          row,
          { columnId: stage(side === "A" ? "in_progress" : "done") },
          by,
        ),
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const moves = await server.deps.db
        .select()
        .from(schema.issueTimeline)
        .where(and(eq(schema.issueTimeline.issueId, row.id), eq(schema.issueTimeline.event, "status")))
        .orderBy(asc(schema.issueTimeline.seq));
      // Postgres keeps jsonb keys in its own order: the moves are compared as text.
      const got = moves.map((m) => `${m.textVars?.from}->${m.textVars?.to}`);
      const want = ["todo->in_progress", "in_progress->done"];
      outcome("issue-move", got, want);
      expect(got).toEqual(want);
    });
  }, 60_000);

  test("forced: two issues moved to the top of one column at once wait on the board's lock and get different positions", async () => {
    await withServer("iss_place", async (server, admin, { workspaceId, userId }) => {
      const cols = await columnsOf(server.deps.db, workspaceId);
      const done = cols.find((c) => c.stage === "done")?.id ?? "";
      const by = { type: "person" as const, id: userId };
      await createIssue(server.deps, { workspaceId, title: "Already there", columnId: done, author: by });
      const p = await createIssue(server.deps, { workspaceId, title: "P", author: by });
      const q = await createIssue(server.deps, { workspaceId, title: "Q", author: by });
      // A holds right after writing its issue's new position. With the lock B waits for A and goes above it;
      // without it, B reads the column without A's card and takes the same position.
      const run = await forcedPair(admin, "issue-place", "update", (side, hooks) =>
        updateIssue(withDb(server.deps, hooks), side === "A" ? p : q, { columnId: done }, by),
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const rows = await server.deps.db
        .select({ title: schema.issues.title, position: schema.issues.boardPosition })
        .from(schema.issues)
        .where(eq(schema.issues.columnId, done))
        .orderBy(asc(schema.issues.boardPosition));
      const got = { distinct: new Set(rows.map((r) => r.position)).size, order: rows.map((r) => r.title) };
      const want = { distinct: 3, order: ["Q", "P", "Already there"] };
      outcome("issue-place", got, want);
      expect(got).toEqual(want);
    });
  }, 60_000);

  test("forced: the second criterion change of one issue waits on its row lock, so both criteria stay checked", async () => {
    await withServer("iss_crit", async (server, admin, { workspaceId, userId }) => {
      const by = { type: "person" as const, id: userId };
      const row = await createIssue(server.deps, {
        workspaceId,
        title: "Two checks",
        criteria: ["a", "b"],
        author: by,
      });
      const [a, b] = row.criteria;
      // A holds right after reading the issue under its lock. With the lock B reads the list after A's check;
      // without it, B writes the list it read before A's change and A's check is lost.
      const run = await forcedPair(admin, "issue-criterion", "select", (side, hooks) =>
        setCriterion(withDb(server.deps, hooks), row, (side === "A" ? a : b)?.id ?? "", true, by),
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const [now] = await server.deps.db.select().from(schema.issues).where(eq(schema.issues.id, row.id));
      const got = now?.criteria.map((c) => c.done);
      outcome("issue-criterion", got, [true, true]);
      expect(got).toEqual([true, true]);
    });
  }, 60_000);

  test("forced: the second column added waits on the columns' lock, so positions don't repeat", async () => {
    await withServer("iss_cols", async (server, admin, { workspaceId }) => {
      // A holds right after reading the column list under the lock. With it B reads the list with A's column;
      // without it, both lay out the same five columns and their new ones take the same position.
      const run = await forcedPair(admin, "issue-column-add", "select", (side, hooks) =>
        addColumn(instrumented(server.deps.db, hooks), workspaceId, { name: side, stage: "in_progress" }),
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const cols = await columnsOf(server.deps.db, workspaceId);
      const got = { count: cols.length, distinct: new Set(cols.map((c) => c.position)).size };
      outcome("issue-column-add", got, { count: 7, distinct: 7 });
      expect(got).toEqual({ count: 7, distinct: 7 });
    });
  }, 60_000);

  test("forced: the same run's draft saved twice waits on the run's lock and makes one skill", async () => {
    await withServer("skl_run", async (server, admin, { workspaceId, userId }) => {
      const runId = "run_forced";
      // A holds right after looking for a skill of the run. With the lock B looks after A's insert and gets it
      // back; without it, B finds none either and a second skill is made.
      const run = await forcedPair(admin, "skill-from-run", "select", (side, hooks) =>
        saveSkill(instrumented(server.deps.db, hooks), {
          workspaceId,
          name: `Report ${side}`,
          description: "Weekly",
          body: "1. Gather.",
          sourceRunId: runId,
          createdBy: userId,
        }),
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const rows = await server.deps.db
        .select()
        .from(schema.skills)
        .where(eq(schema.skills.sourceRunId, runId));
      const got = { skills: rows.length, created: [run.a.created, run.b.created] };
      outcome("skill-from-run", got, { skills: 1, created: [true, false] });
      expect(got).toEqual({ skills: 1, created: [true, false] });
    });
  }, 60_000);

  test("forced: the second apply of one consolidation waits on its lock and finds it applied", async () => {
    await withServer("mcn_apply", async (server, admin, { workspaceId, userId }) => {
      const { db } = server.deps;
      const agent = await swapPrincipal(db, {
        id: newId("agt"),
        workspaceId,
        name: "Lia",
        handle: "lia",
        role: "support",
        instructions: "",
        model: "claude-haiku-5-5",
        ownerUserId: userId,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      });
      if (!agent) throw new Error("no agent");
      const author = { type: "person" as const, id: userId };
      const remember = (text: string) =>
        createMemory(
          db,
          server.deps.now(),
          {
            workspaceId,
            agentId: agent.id,
            scope: "agent",
            text,
            kind: "fact",
            source: "manual",
            origin: { by: author, name: null, channel: null, at: server.deps.now().toISOString() },
          },
          { author },
        );
      const a = await remember("Opens at 9");
      const b = await remember("opens at 9");
      const [row] = await db
        .insert(schema.memoryConsolidations)
        .values({
          id: newId("mcn"),
          workspaceId,
          agentId: agent.id,
          status: "ready",
          items: [
            {
              action: "merge",
              sources: [a.id, b.id],
              path: null,
              text: "Opens at 9.",
              reason: "",
              untrustedSource: false,
            },
          ],
          bases: { [a.id]: contentSha256(a.text), [b.id]: contentSha256(b.text) },
          covered: 2,
          total: 2,
        })
        .returning();
      if (!row) throw new Error("no consolidation");
      const me = { workspaceId, userId, role: "owner" as const, handle: "ana" };
      // A holds right after its first update (the items it read are archived and the merged one is written).
      // With the lock B waits for the consolidation and finds it applied; without it, B reads it still ready,
      // waits only on the items' row locks and merges them a second time.
      const run = await forcedPair(admin, "consolidation-apply", "update", (_side, hooks) =>
        applyConsolidation(withDb(server.deps, hooks), me, agent, row.id).then(
          (r) => r.status,
          (err: unknown) => {
            if (err instanceof HttpError) return err.code;
            throw err;
          },
        ),
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const merged = await db
        .select()
        .from(schema.memories)
        .where(and(eq(schema.memories.agentId, agent.id), eq(schema.memories.source, "consolidation")));
      const got = { a: run.a, b: run.b, merged: merged.length };
      const want = { a: "applied", b: "memory_consolidation.closed", merged: 1 };
      outcome("consolidation-apply", got, want);
      expect(got).toEqual(want);
    });
  }, 60_000);

  test("restricting a project and reindexing its issue concurrently finish without deadlock", async () => {
    await withServer("prj_reindex", async (server, admin, { workspaceId, userId }) => {
      const { db } = server.deps;
      const me = { workspaceId, userId, role: "owner" as const, handle: "ana" };
      const by = { type: "person" as const, id: userId };

      const trackReindex = (baseDeps: AppDeps, hooks: Parameters<typeof instrumented>[1]) => {
        const txErrors: unknown[] = [];
        let txCommitted = 0;
        const wrappedDb = instrumented(baseDeps.db, hooks);
        const dbProxy = new Proxy(wrappedDb, {
          get(target, prop) {
            if (prop !== "transaction") {
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            }
            return (...args: Parameters<Db["transaction"]>) =>
              target.transaction(...args).then(
                (out) => {
                  txCommitted += 1;
                  return out;
                },
                (err) => {
                  txErrors.push(err);
                  throw err;
                },
              );
          },
        });
        return {
          deps: { ...baseDeps, db: dbProxy },
          get txCommitted() {
            return txCommitted;
          },
          txErrors,
        };
      };

      const chunksOfIssue = (issueId: string) =>
        db
          .select()
          .from(schema.searchChunks)
          .where(and(eq(schema.searchChunks.sourceKind, "issue"), eq(schema.searchChunks.sourceId, issueId)));

      const { project: pubProj } = await createProject(server.deps, me, {
        name: "Public batch sibling",
        visibility: "workspace",
      });

      const errSpy = spyOn(log, "error");
      const warnSpy = spyOn(log, "warn");
      try {
        // Interleaving 1a: updateProject holds projects FOR NO KEY UPDATE; concurrent single reindex waits on projects FOR SHARE.
        const { project: p1 } = await createProject(server.deps, me, {
          name: "Reindex race 1",
          visibility: "workspace",
        });
        const iss1 = await createIssue(server.deps, {
          workspaceId,
          projectId: p1.id,
          title: "Secret alpha",
          author: by,
          viewer: me,
        });
        await reindex(server.deps, { kind: "issue", id: iss1.id });
        const held1 = gate();
        const release1 = gate();
        const pending1: Promise<unknown>[] = [];
        try {
          const restricting = updateProject(
            withDb(server.deps, {
              pids: new Set(),
              after: {
                kind: "select",
                match: 'from "projects"',
                run: async () => {
                  held1.open();
                  await release1.opened;
                },
              },
            }),
            me,
            p1.id,
            { visibility: "private" },
          );
          pending1.push(restricting);
          await held1.opened;
          const pids = new Set<number>();
          let done = false;
          const tracked1 = trackReindex(server.deps, { pids });
          const reindexing = reindex(tracked1.deps, { kind: "issue", id: iss1.id }).finally(() => {
            done = true;
          });
          pending1.push(reindexing);
          await waitForLockOrDone(admin, pids, () => done, "reindex");
          release1.open();
          await Promise.all([restricting, reindexing]);
          expect(tracked1.txErrors).toEqual([]);
          expect(tracked1.txCommitted).toBe(1);
          expect(await chunksOfIssue(iss1.id)).toHaveLength(0);
        } finally {
          release1.open();
          await Promise.allSettled(pending1);
        }

        // Interleaving 1b: updateProject holds projects FOR NO KEY UPDATE; concurrent reindexMany with a public
        // sibling waits on projects FOR SHARE and commits both cleanup (restricted) and indexing (public) without abort.
        const { project: p1b } = await createProject(server.deps, me, {
          name: "Reindex race 1b",
          visibility: "workspace",
        });
        const iss1b = await createIssue(server.deps, {
          workspaceId,
          projectId: p1b.id,
          title: "Secret alpha batch",
          author: by,
          viewer: me,
        });
        const pub1 = await createIssue(server.deps, {
          workspaceId,
          projectId: pubProj.id,
          title: "Public batch sibling 1",
          author: by,
          viewer: me,
        });
        await db
          .delete(schema.searchChunks)
          .where(and(eq(schema.searchChunks.sourceKind, "issue"), eq(schema.searchChunks.sourceId, pub1.id)));
        expect(await chunksOfIssue(pub1.id)).toHaveLength(0);
        const held1b = gate();
        const release1b = gate();
        const pending1b: Promise<unknown>[] = [];
        try {
          const restricting = updateProject(
            withDb(server.deps, {
              pids: new Set(),
              after: {
                kind: "select",
                match: 'from "projects"',
                run: async () => {
                  held1b.open();
                  await release1b.opened;
                },
              },
            }),
            me,
            p1b.id,
            { visibility: "private" },
          );
          pending1b.push(restricting);
          await held1b.opened;
          const pids = new Set<number>();
          let done = false;
          const tracked1b = trackReindex(server.deps, { pids });
          const reindexing = reindexMany(tracked1b.deps, "issue", [iss1b.id, pub1.id]).finally(() => {
            done = true;
          });
          pending1b.push(reindexing);
          await waitForLockOrDone(admin, pids, () => done, "reindexMany");
          release1b.open();
          await Promise.all([restricting, reindexing]);
          expect(tracked1b.txErrors).toEqual([]);
          expect(tracked1b.txCommitted).toBe(1);
          expect(await chunksOfIssue(iss1b.id)).toHaveLength(0);
          expect((await chunksOfIssue(pub1.id)).length).toBeGreaterThan(0);
        } finally {
          release1b.open();
          await Promise.allSettled(pending1b);
        }

        // Interleaving 2: reindexMany holds projects FOR SHARE then issues FOR SHARE; concurrent updateProject waits
        // on projects FOR NO KEY UPDATE, then cleans up the restricted issue while the public sibling stays indexed.
        const { project: p2 } = await createProject(server.deps, me, {
          name: "Reindex race 2",
          visibility: "workspace",
        });
        const iss2 = await createIssue(server.deps, {
          workspaceId,
          projectId: p2.id,
          title: "Secret beta",
          author: by,
          viewer: me,
        });
        const pub2 = await createIssue(server.deps, {
          workspaceId,
          projectId: pubProj.id,
          title: "Public batch sibling 2",
          author: by,
          viewer: me,
        });
        await db
          .delete(schema.searchChunks)
          .where(and(eq(schema.searchChunks.sourceKind, "issue"), eq(schema.searchChunks.sourceId, pub2.id)));
        expect(await chunksOfIssue(pub2.id)).toHaveLength(0);
        const held2 = gate();
        const release2 = gate();
        const pending2: Promise<unknown>[] = [];
        try {
          const tracked2 = trackReindex(server.deps, {
            pids: new Set(),
            after: {
              kind: "select",
              match: 'from "issues"',
              run: async () => {
                held2.open();
                await release2.opened;
              },
            },
          });
          const reindexing = reindexMany(tracked2.deps, "issue", [iss2.id, pub2.id]);
          pending2.push(reindexing);
          await held2.opened;
          const pids = new Set<number>();
          let done = false;
          const restricting = updateProject(withDb(server.deps, { pids }), me, p2.id, {
            visibility: "private",
          }).finally(() => {
            done = true;
          });
          pending2.push(restricting);
          await waitForLockOrDone(admin, pids, () => done, "updateProject");
          release2.open();
          await Promise.all([reindexing, restricting]);
          expect(tracked2.txErrors).toEqual([]);
          expect(tracked2.txCommitted).toBe(1);
          expect(await chunksOfIssue(iss2.id)).toHaveLength(0);
          expect((await chunksOfIssue(pub2.id)).length).toBeGreaterThan(0);
        } finally {
          release2.open();
          await Promise.allSettled(pending2);
        }

        expect(errSpy).toHaveBeenCalledTimes(0);
        expect(warnSpy).toHaveBeenCalledTimes(0);
      } finally {
        errSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });
  }, 60_000);

  test("restricting a project to private serializes with concurrent delegated task creation and transfer", async () => {
    await withServer("prj_priv_d4", async (server, admin, { workspaceId, userId }) => {
      const { db } = server.deps;
      const me = { workspaceId, userId, role: "owner" as const, handle: "ana" };
      const by = { type: "person" as const, id: userId };
      const agent = await swapPrincipal(db, {
        id: newId("agt"),
        workspaceId,
        name: "Lia",
        handle: "lia",
        model: "claude-haiku-5-5",
        ownerUserId: userId,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      });
      if (!agent) throw new Error("no agent");

      const { project: srcProj } = await createProject(server.deps, me, {
        name: "Source workspace",
        visibility: "workspace",
      });

      // Order 1: updateProject commits private first while delegated transfer + delegated create wait on projects lock.
      const { project: dst1 } = await createProject(server.deps, me, {
        name: "Dest order 1",
        visibility: "workspace",
      });
      const task1 = await createIssue(server.deps, {
        workspaceId,
        projectId: srcProj.id,
        title: "Delegated transfer 1",
        delegate: { type: "agent", id: agent.id },
        author: by,
        viewer: me,
      });
      const at = server.deps.now();
      await db.insert(schema.issueSessions).values({
        id: newId("ises"),
        workspaceId,
        issueId: task1.id,
        agentId: agent.id,
        state: "active",
        trigger: "assign",
        requestedBy: userId,
        createdAt: at,
        updatedAt: at,
      });
      const held1 = gate();
      const release1 = gate();
      const pending1: Promise<unknown>[] = [];
      try {
        const restricting = updateProject(
          withDb(server.deps, {
            pids: new Set(),
            after: {
              kind: "select",
              match: 'from "projects"',
              run: async () => {
                held1.open();
                await release1.opened;
              },
            },
          }),
          me,
          dst1.id,
          { visibility: "private" },
        );
        pending1.push(restricting);
        await held1.opened;

        const movePids = new Set<number>();
        let moveDone = false;
        const moving = updateIssue(
          withDb(server.deps, { pids: movePids }),
          task1,
          { projectId: dst1.id },
          by,
          undefined,
          { viewer: me },
        ).finally(() => {
          moveDone = true;
        });
        const createPids = new Set<number>();
        let createDone = false;
        const creating = createIssue(withDb(server.deps, { pids: createPids }), {
          workspaceId,
          projectId: dst1.id,
          title: "Explicit delegate race",
          delegate: { type: "agent", id: agent.id },
          author: by,
          viewer: me,
        })
          .then(
            () => "ok",
            (err: unknown) => {
              if (err instanceof HttpError) return err.status;
              throw err;
            },
          )
          .finally(() => {
            createDone = true;
          });
        pending1.push(moving, creating);
        await waitForLockOrDone(admin, movePids, () => moveDone, "updateIssue");
        await waitForLockOrDone(admin, createPids, () => createDone, "createIssue");
        release1.open();
        const [, moved, createdStatus] = await Promise.all([restricting, moving, creating]);
        expect(createdStatus).toBe(403);
        expect(moved.projectId).toBe(dst1.id);
        expect(moved.delegate).toBeNull();
        const sess1 = await db
          .select()
          .from(schema.issueSessions)
          .where(eq(schema.issueSessions.issueId, task1.id));
        expect(sess1.map((s) => s.state)).toEqual(["canceled"]);
      } finally {
        release1.open();
        await Promise.allSettled(pending1);
      }

      // Order 2a: delegated transfer acquires projects FOR SHARE first, updateProject waits then cleans up the moved task.
      const { project: dst2 } = await createProject(server.deps, me, {
        name: "Dest order 2a",
        visibility: "workspace",
      });
      const task2 = await createIssue(server.deps, {
        workspaceId,
        projectId: srcProj.id,
        title: "Delegated transfer 2",
        delegate: { type: "agent", id: agent.id },
        author: by,
        viewer: me,
      });
      await db.insert(schema.issueSessions).values({
        id: newId("ises"),
        workspaceId,
        issueId: task2.id,
        agentId: agent.id,
        state: "active",
        trigger: "assign",
        requestedBy: userId,
        createdAt: at,
        updatedAt: at,
      });
      const held2 = gate();
      const release2 = gate();
      const pending2: Promise<unknown>[] = [];
      try {
        const moving = updateIssue(
          withDb(server.deps, {
            pids: new Set(),
            after: {
              kind: "select",
              match: 'from "projects"',
              run: async () => {
                held2.open();
                await release2.opened;
              },
            },
          }),
          task2,
          { projectId: dst2.id },
          by,
          undefined,
          { viewer: me },
        );
        pending2.push(moving);
        await held2.opened;

        const restrictPids = new Set<number>();
        let restrictDone = false;
        const restricting = updateProject(withDb(server.deps, { pids: restrictPids }), me, dst2.id, {
          visibility: "private",
        }).finally(() => {
          restrictDone = true;
        });
        pending2.push(restricting);
        await waitForLockOrDone(admin, restrictPids, () => restrictDone, "updateProject after transfer");
        release2.open();
        await Promise.all([moving, restricting]);
        const [finalTask2] = await db.select().from(schema.issues).where(eq(schema.issues.id, task2.id));
        expect(finalTask2?.projectId).toBe(dst2.id);
        expect(finalTask2?.delegate).toBeNull();
        const sess2 = await db
          .select()
          .from(schema.issueSessions)
          .where(eq(schema.issueSessions.issueId, task2.id));
        expect(sess2.map((s) => s.state)).toEqual(["canceled"]);
      } finally {
        release2.open();
        await Promise.allSettled(pending2);
      }

      // Order 2b: delegated create acquires projects FOR SHARE first, updateProject waits then cleans up the created task.
      const { project: dst3 } = await createProject(server.deps, me, {
        name: "Dest order 2b",
        visibility: "workspace",
      });
      const held3 = gate();
      const release3 = gate();
      const pending3: Promise<unknown>[] = [];
      try {
        const creating = createIssue(
          withDb(server.deps, {
            pids: new Set(),
            after: {
              kind: "select",
              match: 'from "projects"',
              run: async () => {
                held3.open();
                await release3.opened;
              },
            },
          }),
          {
            workspaceId,
            projectId: dst3.id,
            title: "Delegated create 3",
            delegate: { type: "agent", id: agent.id },
            author: by,
            viewer: me,
          },
        );
        pending3.push(creating);
        await held3.opened;

        const restrictPids = new Set<number>();
        let restrictDone = false;
        const restricting = updateProject(withDb(server.deps, { pids: restrictPids }), me, dst3.id, {
          visibility: "private",
        }).finally(() => {
          restrictDone = true;
        });
        pending3.push(restricting);
        await waitForLockOrDone(admin, restrictPids, () => restrictDone, "updateProject after create");
        release3.open();
        const [created3] = await Promise.all([creating, restricting]);
        const [finalTask3] = await db.select().from(schema.issues).where(eq(schema.issues.id, created3.id));
        expect(finalTask3?.projectId).toBe(dst3.id);
        expect(finalTask3?.delegate).toBeNull();
      } finally {
        release3.open();
        await Promise.allSettled(pending3);
      }
    });
  }, 60_000);

  test("bulk issue moves and project status deletion serialize cleanly without deadlocks or orphaned columns", async () => {
    await withServer("bulk_del_st", async (server, admin, { workspaceId, userId }) => {
      const { db } = server.deps;
      const me = { workspaceId, userId, role: "owner" as const, handle: "ana" };
      const by = { type: "person" as const, id: userId };

      // Interleaving 1: deleteProjectStatus holds projects FOR SHARE -> lockBoard -> lockColumns and deletes
      // `extra1` (remapping t1a to defaultTodo) while bulkUpdateIssues tries to move [t1a, t1b] into `extra1`.
      const { project: p1, statuses: st1 } = await createProject(server.deps, me, {
        name: "Bulk status race 1",
        visibility: "workspace",
      });
      const defaultTodo1 = st1.find((s) => s.stage === "todo");
      const inProg1 = st1.find((s) => s.stage === "in_progress");
      if (!defaultTodo1 || !inProg1) throw new Error("missing default statuses");
      const { status: extra1 } = await createProjectStatus(server.deps, me, p1.id, {
        name: "Backlog",
        stage: "todo",
      });
      const t1a = await createIssue(server.deps, {
        workspaceId,
        projectId: p1.id,
        columnId: extra1.id,
        title: "Task 1a",
        author: by,
        viewer: me,
      });
      const t1b = await createIssue(server.deps, {
        workspaceId,
        projectId: p1.id,
        columnId: inProg1.id,
        title: "Task 1b",
        author: by,
        viewer: me,
      });

      const held1 = gate();
      const release1 = gate();
      const pending1: Promise<unknown>[] = [];
      try {
        const deleting = deleteProjectStatus(
          withDb(server.deps, {
            pids: new Set(),
            after: {
              kind: "select",
              match: 'from "board_columns"',
              run: async () => {
                held1.open();
                await release1.opened;
              },
            },
          }),
          me,
          p1.id,
          extra1.id,
          defaultTodo1.id,
        );
        pending1.push(deleting);
        await held1.opened;

        const bulkPids = new Set<number>();
        let bulkDone = false;
        const bulking = bulkUpdateIssues(withDb(server.deps, { pids: bulkPids }), me, {
          issueIds: [t1a.id, t1b.id],
          columnId: extra1.id,
        })
          .then(
            () => 200,
            (err: unknown) => {
              if (err instanceof HttpError) return err.status;
              throw err;
            },
          )
          .finally(() => {
            bulkDone = true;
          });
        pending1.push(bulking);
        await waitForLockOrDone(admin, bulkPids, () => bulkDone, "bulkUpdateIssues");
        release1.open();

        const [remainingStatuses, bulkStatus] = await Promise.all([deleting, bulking]);
        expect(bulkStatus).toBe(404);
        expect(remainingStatuses.some((s) => s.id === extra1.id)).toBe(false);
        const liveColIds1 = new Set(remainingStatuses.map((s) => s.id));
        const finalRows1 = await db
          .select()
          .from(schema.issues)
          .where(and(eq(schema.issues.workspaceId, workspaceId), eq(schema.issues.projectId, p1.id)));
        const byId1 = new Map(finalRows1.map((r) => [r.id, r]));
        expect(byId1.get(t1a.id)?.columnId).toBe(defaultTodo1.id);
        expect(byId1.get(t1b.id)?.columnId).toBe(inProg1.id);
        for (const r of finalRows1) expect(liveColIds1.has(r.columnId)).toBe(true);
      } finally {
        release1.open();
        await Promise.allSettled(pending1);
      }

      // Interleaving 2: bulkUpdateIssues acquires projects FOR SHARE -> lockBoard -> lockColumns -> issues
      // FOR NO KEY UPDATE first and moves [t2a, t2b] into `extra2`; concurrent deleteProjectStatus waits,
      // then remaps BOTH moved tasks into `defaultTodo2` and deletes `extra2`.
      const { project: p2, statuses: st2 } = await createProject(server.deps, me, {
        name: "Bulk status race 2",
        visibility: "workspace",
      });
      const defaultTodo2 = st2.find((s) => s.stage === "todo");
      const inProg2 = st2.find((s) => s.stage === "in_progress");
      if (!defaultTodo2 || !inProg2) throw new Error("missing default statuses");
      const { status: extra2 } = await createProjectStatus(server.deps, me, p2.id, {
        name: "Triage",
        stage: "todo",
      });
      const t2a = await createIssue(server.deps, {
        workspaceId,
        projectId: p2.id,
        columnId: inProg2.id,
        title: "Task 2a",
        author: by,
        viewer: me,
      });
      const t2b = await createIssue(server.deps, {
        workspaceId,
        projectId: p2.id,
        columnId: inProg2.id,
        title: "Task 2b",
        author: by,
        viewer: me,
      });

      const held2 = gate();
      const release2 = gate();
      const pending2: Promise<unknown>[] = [];
      try {
        const bulking = bulkUpdateIssues(
          withDb(server.deps, {
            pids: new Set(),
            after: {
              kind: "select",
              match: 'from "issues"',
              run: async () => {
                held2.open();
                await release2.opened;
              },
            },
          }),
          me,
          { issueIds: [t2a.id, t2b.id], columnId: extra2.id },
        );
        pending2.push(bulking);
        await held2.opened;

        const delPids = new Set<number>();
        let delDone = false;
        const deleting = deleteProjectStatus(
          withDb(server.deps, { pids: delPids }),
          me,
          p2.id,
          extra2.id,
          defaultTodo2.id,
        ).finally(() => {
          delDone = true;
        });
        pending2.push(deleting);
        await waitForLockOrDone(admin, delPids, () => delDone, "deleteProjectStatus");
        release2.open();

        const [bulkRes, remainingStatuses2] = await Promise.all([bulking, deleting]);
        expect(bulkRes.updatedIds.sort()).toEqual([t2a.id, t2b.id].sort());
        expect(remainingStatuses2.some((s) => s.id === extra2.id)).toBe(false);
        const liveColIds2 = new Set(remainingStatuses2.map((s) => s.id));
        const finalRows2 = await db
          .select()
          .from(schema.issues)
          .where(and(eq(schema.issues.workspaceId, workspaceId), eq(schema.issues.projectId, p2.id)));
        expect(finalRows2).toHaveLength(2);
        for (const r of finalRows2) {
          expect(r.columnId).toBe(defaultTodo2.id);
          expect(liveColIds2.has(r.columnId)).toBe(true);
        }
        expect(new Set(finalRows2.map((r) => r.boardPosition)).size).toBe(2);
      } finally {
        release2.open();
        await Promise.allSettled(pending2);
      }

      // Interleaving 3 (S3): non-column bulk edits (priority/dueDate, which skip `lockBoard`) running
      // concurrently with `deleteProjectStatus(..., moveTo)` when `board_position` order is the reverse of
      // ascending `id` order. Both transactions pre-lock `issues` in ascending `id` order so neither deadlocks.
      const { project: p3, statuses: st3 } = await createProject(server.deps, me, {
        name: "Bulk non-column status race 3",
        visibility: "workspace",
      });
      const defaultTodo3 = st3.find((s) => s.stage === "todo");
      if (!defaultTodo3) throw new Error("missing default todo status");
      const { status: extra3a } = await createProjectStatus(server.deps, me, p3.id, {
        name: "Queue A",
        stage: "todo",
      });
      const t3a = await createIssue(server.deps, {
        workspaceId,
        projectId: p3.id,
        columnId: extra3a.id,
        title: "Task 3a",
        author: by,
        viewer: me,
      });
      const t3b = await createIssue(server.deps, {
        workspaceId,
        projectId: p3.id,
        columnId: extra3a.id,
        title: "Task 3b",
        author: by,
        viewer: me,
      });
      // Force board_position order to be strictly opposite to ascending id order.
      const [idLow3a, idHigh3a] = [t3a.id, t3b.id].sort();
      if (!idLow3a || !idHigh3a) throw new Error("missing issue ids");
      await db.update(schema.issues).set({ boardPosition: 200 }).where(eq(schema.issues.id, idLow3a));
      await db.update(schema.issues).set({ boardPosition: 100 }).where(eq(schema.issues.id, idHigh3a));

      const held3a = gate();
      const release3a = gate();
      const pending3a: Promise<unknown>[] = [];
      try {
        const deleting3a = deleteProjectStatus(
          withDb(server.deps, {
            pids: new Set(),
            after: {
              kind: "select",
              match: 'from "issues"',
              run: async () => {
                held3a.open();
                await release3a.opened;
              },
            },
          }),
          me,
          p3.id,
          extra3a.id,
          defaultTodo3.id,
        );
        pending3a.push(deleting3a);
        await held3a.opened;

        const bulk3aPids = new Set<number>();
        let bulk3aDone = false;
        const bulking3a = bulkUpdateIssues(withDb(server.deps, { pids: bulk3aPids }), me, {
          issueIds: [t3a.id, t3b.id],
          priority: "urgent",
          dueDate: "2026-12-01",
        }).finally(() => {
          bulk3aDone = true;
        });
        pending3a.push(bulking3a);
        await waitForLockOrDone(admin, bulk3aPids, () => bulk3aDone, "non-column bulkUpdateIssues");
        release3a.open();

        const [remaining3a, bulkRes3a] = await Promise.all([deleting3a, bulking3a]);
        expect(bulkRes3a.updatedIds.sort()).toEqual([t3a.id, t3b.id].sort());
        expect(remaining3a.some((s) => s.id === extra3a.id)).toBe(false);
        const finalRows3a = await db
          .select()
          .from(schema.issues)
          .where(and(eq(schema.issues.workspaceId, workspaceId), eq(schema.issues.projectId, p3.id)));
        expect(finalRows3a).toHaveLength(2);
        for (const r of finalRows3a) {
          expect(r.columnId).toBe(defaultTodo3.id);
          expect(r.priority).toBe("urgent");
          expect(r.dueDate).toBe("2026-12-01");
        }
      } finally {
        release3a.open();
        await Promise.allSettled(pending3a);
      }

      // Reverse order (3b): non-column bulk holds `issues asc id FOR NO KEY UPDATE` first,
      // `deleteProjectStatus` waits on the same ordered issue lock and remaps cleanly afterward.
      const { status: extra3b } = await createProjectStatus(server.deps, me, p3.id, {
        name: "Queue B",
        stage: "todo",
      });
      await bulkUpdateIssues(server.deps, me, { issueIds: [t3a.id, t3b.id], columnId: extra3b.id });
      await db.update(schema.issues).set({ boardPosition: 200 }).where(eq(schema.issues.id, idLow3a));
      await db.update(schema.issues).set({ boardPosition: 100 }).where(eq(schema.issues.id, idHigh3a));

      const held3b = gate();
      const release3b = gate();
      const pending3b: Promise<unknown>[] = [];
      try {
        const bulking3b = bulkUpdateIssues(
          withDb(server.deps, {
            pids: new Set(),
            after: {
              kind: "select",
              match: 'from "issues"',
              run: async () => {
                held3b.open();
                await release3b.opened;
              },
            },
          }),
          me,
          { issueIds: [t3a.id, t3b.id], priority: "low" },
        );
        pending3b.push(bulking3b);
        await held3b.opened;

        const del3bPids = new Set<number>();
        let del3bDone = false;
        const deleting3b = deleteProjectStatus(
          withDb(server.deps, { pids: del3bPids }),
          me,
          p3.id,
          extra3b.id,
          defaultTodo3.id,
        ).finally(() => {
          del3bDone = true;
        });
        pending3b.push(deleting3b);
        await waitForLockOrDone(admin, del3bPids, () => del3bDone, "deleteProjectStatus vs non-column bulk");
        release3b.open();

        const [bulkRes3b, remaining3b] = await Promise.all([bulking3b, deleting3b]);
        expect(bulkRes3b.updatedIds.sort()).toEqual([t3a.id, t3b.id].sort());
        expect(remaining3b.some((s) => s.id === extra3b.id)).toBe(false);
        const liveColIds3b = new Set(remaining3b.map((s) => s.id));
        const finalRows3b = await db
          .select()
          .from(schema.issues)
          .where(and(eq(schema.issues.workspaceId, workspaceId), eq(schema.issues.projectId, p3.id)));
        expect(finalRows3b).toHaveLength(2);
        for (const r of finalRows3b) {
          expect(r.columnId).toBe(defaultTodo3.id);
          expect(r.priority).toBe("low");
          expect(liveColIds3b.has(r.columnId)).toBe(true);
        }
      } finally {
        release3b.open();
        await Promise.allSettled(pending3b);
      }
    });
  }, 60_000);

  test("non-column bulk edits and global board column deletion serialize cleanly without deadlocks or orphaned columns", async () => {
    await withServer("bulk_del_glob", async (server, admin, { workspaceId, userId }) => {
      const { db } = server.deps;
      const me = { workspaceId, userId, role: "owner" as const, handle: "ana" };
      const by = { type: "person" as const, id: userId };

      const baseCols = await columnsOf(db, workspaceId);
      const defaultTodo = baseCols.find((c) => c.stage === "todo");
      if (!defaultTodo) throw new Error("missing global todo column");

      const afterAddA = await addColumn(db, workspaceId, { name: "Global Queue A", stage: "todo" });
      const extraA = afterAddA.find((c) => c.name === "Global Queue A");
      if (!extraA) throw new Error("missing extra global column A");

      const g1 = await createIssue(server.deps, {
        workspaceId,
        columnId: extraA.id,
        title: "Global task 1",
        author: by,
        viewer: me,
      });
      const g2 = await createIssue(server.deps, {
        workspaceId,
        columnId: extraA.id,
        title: "Global task 2",
        author: by,
        viewer: me,
      });
      const [idLow, idHigh] = [g1.id, g2.id].sort();
      if (!idLow || !idHigh) throw new Error("missing global issue ids");

      // Force board_position order to be strictly opposite to ascending id order.
      await db.update(schema.issues).set({ boardPosition: 200 }).where(eq(schema.issues.id, idLow));
      await db.update(schema.issues).set({ boardPosition: 100 }).where(eq(schema.issues.id, idHigh));

      // Direction A (S11): deleteColumn pre-locks global issues asc id FOR NO KEY UPDATE first;
      // concurrent non-column bulk edit (which skips lockBoard) waits on the same ordered issue lock.
      const heldA = gate();
      const releaseA = gate();
      const pendingA: Promise<unknown>[] = [];
      try {
        const deletingA = deleteColumn(
          instrumented(db, {
            pids: new Set(),
            after: {
              kind: "select",
              match: 'from "issues"',
              run: async () => {
                heldA.open();
                await releaseA.opened;
              },
            },
          }),
          workspaceId,
          extraA.id,
          defaultTodo.id,
        );
        pendingA.push(deletingA);
        await heldA.opened;

        const bulkAPids = new Set<number>();
        let bulkADone = false;
        const bulkingA = bulkUpdateIssues(withDb(server.deps, { pids: bulkAPids }), me, {
          issueIds: [g1.id, g2.id],
          priority: "urgent",
          dueDate: "2026-12-05",
        }).finally(() => {
          bulkADone = true;
        });
        pendingA.push(bulkingA);
        await waitForLockOrDone(admin, bulkAPids, () => bulkADone, "non-column global bulkUpdateIssues");
        releaseA.open();

        const [remainingA, bulkResA] = await Promise.all([deletingA, bulkingA]);
        expect(bulkResA.updatedIds.sort()).toEqual([g1.id, g2.id].sort());
        expect(remainingA.some((c) => c.id === extraA.id)).toBe(false);
        const finalRowsA = await db
          .select()
          .from(schema.issues)
          .where(and(eq(schema.issues.workspaceId, workspaceId), eq(schema.issues.columnId, defaultTodo.id)));
        const byIdA = new Map(finalRowsA.map((r) => [r.id, r]));
        expect(byIdA.get(g1.id)).toMatchObject({
          columnId: defaultTodo.id,
          priority: "urgent",
          dueDate: "2026-12-05",
        });
        expect(byIdA.get(g2.id)).toMatchObject({
          columnId: defaultTodo.id,
          priority: "urgent",
          dueDate: "2026-12-05",
        });
      } finally {
        releaseA.open();
        await Promise.allSettled(pendingA);
      }

      // Direction B (S11): non-column bulk holds global issues asc id FOR NO KEY UPDATE first;
      // concurrent deleteColumn waits on the same ordered issue lock and remaps cleanly afterward.
      const afterAddB = await addColumn(db, workspaceId, { name: "Global Queue B", stage: "todo" });
      const extraB = afterAddB.find((c) => c.name === "Global Queue B");
      if (!extraB) throw new Error("missing extra global column B");
      await bulkUpdateIssues(server.deps, me, { issueIds: [g1.id, g2.id], columnId: extraB.id });
      await db.update(schema.issues).set({ boardPosition: 200 }).where(eq(schema.issues.id, idLow));
      await db.update(schema.issues).set({ boardPosition: 100 }).where(eq(schema.issues.id, idHigh));

      const heldB = gate();
      const releaseB = gate();
      const pendingB: Promise<unknown>[] = [];
      try {
        const bulkingB = bulkUpdateIssues(
          withDb(server.deps, {
            pids: new Set(),
            after: {
              kind: "select",
              match: 'from "issues"',
              run: async () => {
                heldB.open();
                await releaseB.opened;
              },
            },
          }),
          me,
          { issueIds: [g1.id, g2.id], priority: "low" },
        );
        pendingB.push(bulkingB);
        await heldB.opened;

        const delBPids = new Set<number>();
        let delBDone = false;
        const deletingB = deleteColumn(
          instrumented(db, { pids: delBPids }),
          workspaceId,
          extraB.id,
          defaultTodo.id,
        ).finally(() => {
          delBDone = true;
        });
        pendingB.push(deletingB);
        await waitForLockOrDone(admin, delBPids, () => delBDone, "deleteColumn vs non-column global bulk");
        releaseB.open();

        const [bulkResB, remainingB] = await Promise.all([bulkingB, deletingB]);
        expect(bulkResB.updatedIds.sort()).toEqual([g1.id, g2.id].sort());
        expect(remainingB.some((c) => c.id === extraB.id)).toBe(false);
        const liveColsB = new Set(remainingB.map((c) => c.id));
        const finalRowsB = await db
          .select()
          .from(schema.issues)
          .where(and(eq(schema.issues.workspaceId, workspaceId), eq(schema.issues.columnId, defaultTodo.id)));
        const byIdB = new Map(finalRowsB.map((r) => [r.id, r]));
        expect(byIdB.get(g1.id)).toMatchObject({ columnId: defaultTodo.id, priority: "low" });
        expect(byIdB.get(g2.id)).toMatchObject({ columnId: defaultTodo.id, priority: "low" });
        for (const r of [byIdB.get(g1.id), byIdB.get(g2.id)]) {
          expect(r && liveColsB.has(r.columnId)).toBe(true);
        }
      } finally {
        releaseB.open();
        await Promise.allSettled(pendingB);
      }
    });
  }, 60_000);
});
