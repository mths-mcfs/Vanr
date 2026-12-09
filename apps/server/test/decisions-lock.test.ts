// Resolving decision items at the same time on a real Postgres. The server's pool runs transactions on several
// connections, so what keeps one item resolved once (its wiki page, its precedent and its wake intent written
// once, the second caller answered 409) is the item's row lock (`select ... for update`), taken before any
// write.
//
// The "forced" tests don't count on the scheduler: the database double of lock-double.ts holds the first
// transaction at the point where the lock matters, until the second one is seen waiting on that lock or done.
// With VANR_TEST_DROP_LOCKS=1 the same double leaves the locks out: the CI postgres job runs that mode too and
// expects each to fail on its outcome, which proves it catches a missing lock: the item's row lock
// (LOCK_OUTCOME_MISMATCH(decision-resolve)), the agent's under an approval's decision (decision-owner) and the
// workspace's against a role change (decision-role) and against the owner rejoining (decision-rejoin). These run
// only in the CI postgres job.
import { describe, expect, test } from "bun:test";
import type { ActorRef } from "@vanr/contract";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, like } from "drizzle-orm";
import postgres from "postgres";
import { lockActiveAgent } from "../src/agent-memory";
import type { AppDeps, WorkspaceMember } from "../src/context";
import { recordDecision } from "../src/control";
import { fromApproval, fromProcessAsk } from "../src/decisions/projectors";
import {
  DECISION_RESOLVED,
  type DecisionPorts,
  enqueueDecision,
  type ResolveInput,
  resolveDecision,
  settleApprovalItem,
} from "../src/decisions/service";
import { conflict, HttpError } from "../src/http";
import { changeRole, joinWorkspace } from "../src/members";
import type { RunningServer } from "../src/server";
import { signedIn, startTestServer } from "./harness";
import { forcedPair, instrumented, outcome } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { swapPrincipal } from "./principal";
import { memberOf, seedWorkspace } from "./seed";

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
  // Every approval has a run waiting on it.
  const server = await startTestServer({
    env: { DATABASE_URL: url },
    runtime: (port) => ({ ...port, awaitsApproval: () => true, resolveApproval: () => true }),
  });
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
      if (err instanceof HttpError) return `${side}:${err.status}`;
      throw err;
    },
  );

/** A pending approval of an agent `me` owns, with its queue item. */
async function approvalOf(server: RunningServer, me: WorkspaceMember) {
  const { db } = server.deps;
  const agentId = newId("agt");
  await swapPrincipal(db, {
    id: agentId,
    workspaceId: me.workspaceId,
    name: "Lia",
    handle: "lia",
    model: "claude-haiku-5-5",
    ownerUserId: me.userId,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
  const [approval] = await db
    .insert(schema.approvals)
    .values({
      id: newId("apr"),
      workspaceId: me.workspaceId,
      agentId,
      tool: "mail_send",
      scope: "mail",
      title: "Send",
      effect: "K3",
      payloadHash: "h",
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    .returning();
  if (!approval) throw new Error("no approval");
  const { row } = await enqueueDecision(db, fromApproval(approval));
  return { approval, item: row };
}

const approve = { outcome: "resolved", choice: "approve", note: null, payloadHash: "h" } as const;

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

  test("forced: an approval's decision waits on the agent's row lock, so an owner change committed first refuses the old owner", async () => {
    await withServer("dec_owner", async (server, admin, { me }) => {
      const bia = await memberOf(server, me.workspaceId, "Bia", "bia@dec-owner.test");
      const { approval, item } = await approvalOf(server, me);
      const { ports } = recordingPorts();
      // A holds right after giving the agent to Bia. With the lock B waits for A, then reads Bia as the owner
      // and refuses Ana; without it, B reads Ana from before A and approves.
      const run = await forcedPair(
        admin,
        "decision-owner",
        "update",
        (side, hooks) => {
          const db = instrumented(server.deps.db, hooks);
          if (side === "B")
            return settled(side, resolveDecision({ ...server.deps, db }, ports, me, item.id, approve));
          const move = db.transaction(async (tx) => {
            await tx
              .update(schema.agents)
              .set({ ownerUserId: bia.user.id })
              .where(eq(schema.agents.id, approval.agentId));
          });
          return move.then(() => "A:moved");
        },
        { match: '"agents"', bKind: "select", bMatch: '"agents"' },
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const [row] = await server.deps.db
        .select()
        .from(schema.approvals)
        .where(eq(schema.approvals.id, approval.id));
      const got = { results: [run.a, run.b], approval: String(row?.status) };
      const want = { results: ["A:moved", "B:403"], approval: "pending" };
      outcome("decision-owner", got, want);
      expect(got).toEqual(want);
    });
  }, 60_000);

  test("forced: an approval's decision waits on the workspace's row lock, so a demotion committed first refuses the old admin", async () => {
    await withServer("dec_role", async (server, admin, { me }) => {
      // The agent's owner left: only a member with manage_agents decides for it.
      const gone = await signedIn(server, "Zed", "zed@dec-role.test");
      const dani = await memberOf(server, me.workspaceId, "Dani", "dani@dec-role.test", "admin");
      const daniMember: WorkspaceMember = {
        workspaceId: me.workspaceId,
        userId: dani.user.id,
        role: "admin",
        handle: "dani",
      };
      const { approval, item } = await approvalOf(server, { ...me, userId: gone.user.id });
      const { ports } = recordingPorts();
      // A holds right after locking the workspace to demote Dani. With the lock B waits for A, then reads Dani as
      // a member and refuses her; without it, B reads her admin role from before A and approves.
      const run = await forcedPair(
        admin,
        "decision-role",
        "select",
        (side, hooks) => {
          const db = instrumented(server.deps.db, hooks);
          if (side === "B")
            return settled(
              side,
              resolveDecision({ ...server.deps, db }, ports, daniMember, item.id, approve),
            );
          const input = {
            workspaceId: me.workspaceId,
            actorId: me.userId,
            target: dani.user.id,
            role: "member" as const,
          };
          return changeRole(db, input).then(() => "A:demoted");
        },
        { match: '"workspaces"' },
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const [row] = await server.deps.db
        .select()
        .from(schema.approvals)
        .where(eq(schema.approvals.id, approval.id));
      const got = { results: [run.a, run.b], approval: String(row?.status) };
      const want = { results: ["A:demoted", "B:403"], approval: "pending" };
      outcome("decision-role", got, want);
      expect(got).toEqual(want);
    });
  }, 60_000);

  test("forced: an approval's decision waits on the workspace's row lock, so the owner rejoining first refuses the fallback admin", async () => {
    await withServer("dec_rejoin", async (server, admin, { me }) => {
      // The agent's owner left, so the admin Dani decides for it until Zed comes back.
      const zed = await signedIn(server, "Zed", "zed@dec-rejoin.test");
      const dani = await memberOf(server, me.workspaceId, "Dani", "dani@dec-rejoin.test", "admin");
      const daniMember: WorkspaceMember = {
        workspaceId: me.workspaceId,
        userId: dani.user.id,
        role: "admin",
        handle: "dani",
      };
      const { approval, item } = await approvalOf(server, { ...me, userId: zed.user.id });
      const { ports } = recordingPorts();
      // A holds right after locking the workspace to admit Zed. With the lock B waits for A, then reads Zed as a
      // member and refuses Dani; without it, B reads the members from before A and approves.
      const run = await forcedPair(
        admin,
        "decision-rejoin",
        "select",
        (side, hooks) => {
          const db = instrumented(server.deps.db, hooks);
          if (side === "B")
            return settled(
              side,
              resolveDecision({ ...server.deps, db }, ports, daniMember, item.id, approve),
            );
          const input = {
            workspaceId: me.workspaceId,
            userId: zed.user.id,
            name: "Zed",
            role: "member" as const,
          };
          return joinWorkspace(db, input).then(() => "A:joined");
        },
        { match: '"workspaces"' },
      );
      expect(run.aPids[0]).not.toBe(run.bPids[0]);
      const [row] = await server.deps.db
        .select()
        .from(schema.approvals)
        .where(eq(schema.approvals.id, approval.id));
      const got = { results: [run.a, run.b], approval: String(row?.status) };
      const want = { results: ["A:joined", "B:403"], approval: "pending" };
      outcome("decision-rejoin", got, want);
      expect(got).toEqual(want);
    });
  }, 60_000);

  test("the queue and the approval's own route at once take the same lock order: one wins, the other gets 409, no deadlock", async () => {
    await withServer("dec_order", async (server, admin, { me }) => {
      const { approval, item } = await approvalOf(server, me);
      const { ports } = recordingPorts();
      // The approval's own route as the server binds it: the agent, the conditional decision, then the item.
      const onCard = (db: Db) =>
        db.transaction(async (tx) => {
          await lockActiveAgent(tx, approval.agentId);
          const at = new Date();
          const decided = {
            status: "approved" as const,
            deciderUserId: me.userId,
            at,
            reason: null,
            entries: [],
          };
          const next = await recordDecision(tx, approval, decided);
          if (!next) throw conflict("approval.already_resolved", "Already decided");
          await settleApprovalItem(tx, next, at);
        });
      // A (the card) holds right after deciding the approval, before it writes the item; B (the queue) runs until
      // it decides the approval too. In the same order B waits on A's approval and then reads it decided; if the
      // queue took the item before the approval, A would wait on B's item while B waits on A's approval: a
      // deadlock.
      const run = await forcedPair(
        admin,
        "approval-order",
        "update",
        (side, hooks) => {
          const db = instrumented(server.deps.db, hooks);
          return side === "A"
            ? settled(side, onCard(db))
            : settled(side, resolveDecision({ ...server.deps, db }, ports, me, item.id, approve));
        },
        { match: '"approvals"' },
      );
      expect([run.a, run.b]).toEqual(["A:resolved", "B:409"]);
      const [row] = await server.deps.db
        .select()
        .from(schema.decisionItems)
        .where(eq(schema.decisionItems.id, item.id));
      expect(row?.status).toBe("resolved");
    });
  }, 60_000);
});
