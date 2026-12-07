// Resolving decision items at the same time on a real Postgres. The server's pool runs transactions on several
// connections, so what keeps one item resolved once (its wiki page, its precedent and its wake intent written
// once, the second caller answered 409) is the item's row lock (`select ... for update`), taken before any
// write.
//
// The "forced" test doesn't count on the scheduler: the database double of lock-double.ts holds the first
// transaction right after it locked the item, until the second one is seen waiting on that lock or done. With
// VANR_TEST_DROP_LOCKS=1 the same double leaves the lock out: the CI postgres job runs that mode too and expects
// the test to fail on its outcome (LOCK_OUTCOME_MISMATCH(decision-resolve)), which proves it catches a missing
// lock. These run only in the CI postgres job.
import { describe, expect, test } from "bun:test";
import type { ActorRef } from "@vanr/contract";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, like } from "drizzle-orm";
import postgres from "postgres";
import type { AppDeps, WorkspaceMember } from "../src/context";
import { fromProcessAsk } from "../src/decisions/projectors";
import {
  DECISION_RESOLVED,
  type DecisionPorts,
  enqueueDecision,
  type ResolveInput,
  resolveDecision,
} from "../src/decisions/service";
import { HttpError } from "../src/http";
import type { RunningServer } from "../src/server";
import { signedIn, startTestServer } from "./harness";
import { forcedPair, instrumented, outcome } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { seedWorkspace } from "./seed";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

interface Ctx {
  me: WorkspaceMember;
  sectorId: string;
  itemId: string;
  runId: string;
}

/** A server on its own database, with a process run whose ask step waits on a queued item. */
async function withServer(
  prefix: string,
  run: (server: RunningServer, admin: postgres.Sql, ctx: Ctx) => Promise<void>,
) {
  const url = await testDatabaseUrl(prefix);
  const server = await startTestServer({ env: { DATABASE_URL: url } });
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const ana = await signedIn(server, "Ana", `ana@${prefix.replaceAll("_", "-")}.test`);
    const { workspaceId } = await seedWorkspace(server, ana, "Ops");
    const { db } = server.deps;
    const sectorId = newId("sec");
    const processId = newId("prc");
    const runId = newId("prun");
    const author: ActorRef = { type: "person", id: ana.user.id };
    await db.insert(schema.sectors).values({ id: sectorId, workspaceId, name: "Finance", slug: "finance" });
    await db
      .insert(schema.processes)
      .values({ id: processId, workspaceId, sectorId, name: "Refund", status: "active", version: 1 });
    await db
      .insert(schema.processVersions)
      .values({ id: newId("prv"), workspaceId, processId, n: 1, spec: {}, specHash: "h", author });
    await db.insert(schema.processRuns).values({
      id: runId,
      workspaceId,
      sectorId,
      processId,
      version: 1,
      status: "waiting",
      trigger: "manual",
      workflowId: `proc:${runId}`,
    });
    const { row } = await enqueueDecision(
      db,
      fromProcessAsk({
        workspaceId,
        sectorId,
        processRunId: runId,
        stepId: "ask",
        attempt: 1,
        question: "Refund?",
      }),
    );
    await db.insert(schema.processRunSteps).values({
      id: newId("pstep"),
      workspaceId,
      runId,
      stepId: "ask",
      kind: "ask",
      status: "waiting",
      decisionItemId: row.id,
    });
    const me: WorkspaceMember = { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" };
    await run(server, admin, { me, sectorId, itemId: row.id, runId });
  } finally {
    await server.stop();
    await admin.end({ timeout: 5 });
  }
}

/** Writers that write a test event through the transaction they get, and count what ran after the commit. */
function recordingPorts(opts: { failAfterCommit?: boolean } = {}) {
  const afterCommits: string[] = [];
  const ports: DecisionPorts = {
    wiki: {
      async writePage(tx, input) {
        await insertDomainEvent(tx, { workspaceId: input.workspaceId, type: "test.wiki_written" });
        return {
          value: { pageId: "page_rule", version: 1 },
          afterCommit: async () => {
            afterCommits.push("wiki");
            if (opts.failAfterCommit) throw new Error("the process died before the relay");
          },
        };
      },
    },
    memory: {
      async writePrecedent(tx, input) {
        await insertDomainEvent(tx, { workspaceId: input.workspaceId, type: "test.precedent_written" });
        return { value: { memoryId: "mem_1" }, afterCommit: async () => void afterCommits.push("memory") };
      },
    },
  };
  return { ports, afterCommits };
}

const resolution: ResolveInput = {
  outcome: "resolved",
  choice: "refund",
  note: null,
  wiki: { pageId: null, title: "Refund rule", body: "Under 100 goes through.", docKind: "policy" },
  precedent: { text: "Refunded 80", kind: "decision", scope: "process" },
};

/** How many events of each kind the workspace has: the test writers' and the wake intents. */
async function written(server: RunningServer, workspaceId: string) {
  const rows = await server.deps.db
    .select({ type: schema.domainEvents.type })
    .from(schema.domainEvents)
    .where(eq(schema.domainEvents.workspaceId, workspaceId));
  const count = (type: string) => rows.filter((r) => r.type === type).length;
  return {
    wiki: count("test.wiki_written"),
    precedents: count("test.precedent_written"),
    wakes: count(DECISION_RESOLVED),
  };
}

const settled = (side: string, p: Promise<unknown>) =>
  p.then(
    () => `${side}:resolved`,
    (err: unknown) => {
      if (err instanceof HttpError && err.status === 409) return `${side}:409`;
      throw err;
    },
  );

const withDb = (deps: AppDeps, hooks: Parameters<typeof instrumented>[1]): AppDeps => ({
  ...deps,
  db: instrumented(deps.db, hooks),
});

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("decision items resolved at once on Postgres"), () => {
  test("forced: the second resolution of one item waits on its row lock, so its writes happen once and it gets 409", async () => {
    await withServer("dec_lock", async (server, admin, { me, itemId }) => {
      const { ports, afterCommits } = recordingPorts();
      // A holds right after locking the item. With the lock B waits for A, then reads it resolved and answers
      // 409 before writing anything; without it, B reads it pending too and both write the page and precedent.
      const run = await forcedPair(
        admin,
        "decision-resolve",
        "select",
        (side, hooks) =>
          settled(side, resolveDecision(withDb(server.deps, hooks), ports, me, itemId, resolution)),
        { match: "decision_items" },
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const got = {
        results: [run.a, run.b],
        ...(await written(server, me.workspaceId)),
        afterCommits: afterCommits.length,
      };
      const want = { results: ["A:resolved", "B:409"], wiki: 1, precedents: 1, wakes: 1, afterCommits: 2 };
      outcome("decision-resolve", got, want);
      expect(got).toEqual(want);
    });
  }, 60_000);

  test("many resolutions of one item at once: one wins, the rest get 409, the writes happen once", async () => {
    await withServer("dec_many", async (server, _admin, { me, itemId }) => {
      const { ports, afterCommits } = recordingPorts();
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          settled(String(i), resolveDecision(server.deps, ports, me, itemId, resolution)),
        ),
      );
      expect(results.filter((r) => r.endsWith(":resolved"))).toHaveLength(1);
      expect(results.filter((r) => r.endsWith(":409"))).toHaveLength(7);
      expect(await written(server, me.workspaceId)).toEqual({ wiki: 1, precedents: 1, wakes: 1 });
      expect(afterCommits).toEqual(["wiki", "memory"]);
    });
  }, 60_000);

  test("a crash after the commit, before the relay: the wake intent is durable and claimable for redelivery", async () => {
    await withServer("dec_crash", async (server, admin, { me, itemId, runId, sectorId }) => {
      const dying = recordingPorts({ failAfterCommit: true });
      await resolveDecision(server.deps, dying.ports, me, itemId, resolution);
      // From another connection, as a relay that starts after the crash sees it.
      const pending = await admin<{ id: string; payload_json: Record<string, unknown>; sector_id: string }[]>`
        select id, payload_json, sector_id from domain_events
        where workspace_id = ${me.workspaceId} and type = ${DECISION_RESOLVED} and status = 'pending'
        for update skip locked`;
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        sector_id: sectorId,
        payload_json: {
          decisionItemId: itemId,
          processRunId: runId,
          workflowId: `proc:${runId}`,
          stepId: "ask",
        },
      });
      // The retried resolution answers 409 and records no second intent.
      const retry = recordingPorts();
      expect(await settled("retry", resolveDecision(server.deps, retry.ports, me, itemId, resolution))).toBe(
        "retry:409",
      );
      expect(retry.afterCommits).toEqual([]);
      const wakes = await server.deps.db
        .select({ id: schema.domainEvents.id })
        .from(schema.domainEvents)
        .where(
          and(
            eq(schema.domainEvents.workspaceId, me.workspaceId),
            like(schema.domainEvents.dedupeKey, "decision_resolved:%"),
          ),
        );
      expect(wakes.map((w) => w.id)).toEqual([pending[0]?.id ?? ""]);
    });
  }, 60_000);
});
