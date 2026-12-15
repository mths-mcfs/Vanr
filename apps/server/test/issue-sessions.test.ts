// Regression tests for batched sessionsOfIssue activities and pre-indexed toIssues lookups.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { sessionsOfIssue } from "../src/issue-sessions";
import { columnsOf, toIssues } from "../src/issues";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { swapPrincipal } from "./principal";
import { memberOf, seedChannel, seedWorkspace } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@issue-sessions.test`;

async function countSql<T>(fn: () => Promise<T>): Promise<{ result: T; sqlCount: number }> {
  const client = (server.deps.db as unknown as { $client: { query: (...a: unknown[]) => unknown } }).$client;
  const orig = client.query.bind(client);
  let sqlCount = 0;
  client.query = (...args: unknown[]) => {
    sqlCount++;
    return orig(...args);
  };
  try {
    const result = await fn();
    return { result, sqlCount };
  } finally {
    client.query = orig;
  }
}

describe("issue-sessions and toIssues batching", () => {
  test(
    "sessionsOfIssue preserves activities [] vs null parity and runs in O(1) SQL",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "Sessions");
      const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
      const privateSecret = await seedChannel(server, workspaceId, {
        name: "secret",
        visibility: "private",
        members: [beto],
      });
      const db = server.deps.db;
      const now = new Date("2030-07-01T10:00:00.000Z");
      const agent = await swapPrincipal(db, {
        id: newId("agt"),
        workspaceId,
        name: "Worker",
        handle: "worker",
        ownerUserId: ana.user.id,
        model: "fake",
        appearance: { color: "#5e6ad2", eyes: "dots", adornment: "none" },
      });
      const cols = await columnsOf(db, workspaceId);
      const colId = cols[0]?.id;
      if (!colId) throw new Error("missing board column");
      const [issue] = await db
        .insert(schema.issues)
        .values({
          id: newId("iss"),
          workspaceId,
          number: 1,
          title: "Session visibility",
          columnId: colId,
          boardPosition: 0,
          createdBy: { type: "person", id: ana.user.id },
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!issue) throw new Error("issue insert returned nothing");

      // 1. Readable run with steps
      const readableRunId = newId("run");
      await db.insert(schema.runs).values({
        id: readableRunId,
        workspaceId,
        agentId: agent.id,
        channelId: general,
        model: "fake",
        status: "done",
        createdAt: now,
      });
      await db.insert(schema.runEvents).values([
        {
          runId: readableRunId,
          seq: 1,
          kind: "tool_call",
          data: { name: "search", args: {} },
          createdAt: now,
        },
        {
          runId: readableRunId,
          seq: 2,
          kind: "tool_result",
          data: { name: "search", ok: true },
          createdAt: now,
        },
      ]);

      // 2. Readable run with zero events
      const emptyRunId = newId("run");
      await db.insert(schema.runs).values({
        id: emptyRunId,
        workspaceId,
        agentId: agent.id,
        channelId: general,
        model: "fake",
        status: "done",
        createdAt: now,
      });

      // 3. Unreadable run (sourceChannelId is a private channel Ana cannot read)
      const unreadableRunId = newId("run");
      await db.insert(schema.runs).values({
        id: unreadableRunId,
        workspaceId,
        agentId: agent.id,
        channelId: general,
        sourceChannelId: privateSecret,
        model: "fake",
        status: "done",
        createdAt: now,
      });

      const sPendingReadable = newId("ises");
      const sPendingUnreadableChan = newId("ises");
      const sUnreadableRun = newId("ises");
      const sReadableEmptyRun = newId("ises");
      const sReadableWithSteps = newId("ises");
      const sOtherRequester = newId("ises");

      await db.insert(schema.issueSessions).values([
        {
          id: sPendingReadable,
          workspaceId,
          issueId: issue.id,
          agentId: agent.id,
          state: "pending",
          trigger: "assign",
          requestedBy: ana.user.id,
          channelId: general,
          runId: null,
          createdAt: new Date(now.getTime() + 1000),
          updatedAt: new Date(now.getTime() + 1000),
        },
        {
          id: sPendingUnreadableChan,
          workspaceId,
          issueId: issue.id,
          agentId: agent.id,
          state: "pending",
          trigger: "assign",
          requestedBy: ana.user.id,
          channelId: privateSecret,
          runId: null,
          createdAt: new Date(now.getTime() + 2000),
          updatedAt: new Date(now.getTime() + 2000),
        },
        {
          id: sUnreadableRun,
          workspaceId,
          issueId: issue.id,
          agentId: agent.id,
          state: "complete",
          trigger: "assign",
          requestedBy: ana.user.id,
          channelId: general,
          runId: unreadableRunId,
          createdAt: new Date(now.getTime() + 3000),
          updatedAt: new Date(now.getTime() + 3000),
        },
        {
          id: sReadableEmptyRun,
          workspaceId,
          issueId: issue.id,
          agentId: agent.id,
          state: "complete",
          trigger: "assign",
          requestedBy: ana.user.id,
          channelId: general,
          runId: emptyRunId,
          createdAt: new Date(now.getTime() + 4000),
          updatedAt: new Date(now.getTime() + 4000),
        },
        {
          id: sReadableWithSteps,
          workspaceId,
          issueId: issue.id,
          agentId: agent.id,
          state: "complete",
          trigger: "assign",
          requestedBy: ana.user.id,
          channelId: general,
          runId: readableRunId,
          createdAt: new Date(now.getTime() + 5000),
          updatedAt: new Date(now.getTime() + 5000),
        },
        {
          id: sOtherRequester,
          workspaceId,
          issueId: issue.id,
          agentId: agent.id,
          state: "complete",
          trigger: "assign",
          requestedBy: beto.user.id,
          channelId: general,
          runId: readableRunId,
          createdAt: new Date(now.getTime() + 6000),
          updatedAt: new Date(now.getTime() + 6000),
        },
      ]);

      // Add 14 more sessions so any per-session N+1 would exceed the O(1) SQL bound.
      for (let i = 0; i < 14; i++) {
        await db.insert(schema.issueSessions).values({
          id: newId("ises"),
          workspaceId,
          issueId: issue.id,
          agentId: agent.id,
          state: "complete",
          trigger: "assign",
          requestedBy: ana.user.id,
          channelId: general,
          runId: readableRunId,
          createdAt: new Date(now.getTime() + (10 + i) * 1000),
          updatedAt: new Date(now.getTime() + (10 + i) * 1000),
        });
      }

      const anaViewer = { workspaceId, userId: ana.user.id, role: "owner" as const };
      const { result: sessions, sqlCount } = await countSql(() =>
        sessionsOfIssue(server.deps, anaViewer, issue),
      );
      expect(sessions).toHaveLength(20);
      expect(sqlCount).toBeLessThanOrEqual(6);

      const byId = new Map(sessions.map((s) => [s.id, s]));
      // Requester + readable channel + runId === null -> []
      expect(byId.get(sPendingReadable)?.activities).toEqual([]);
      // Requester + unreadable channel + runId === null -> null
      expect(byId.get(sPendingUnreadableChan)?.activities).toBeNull();
      // Requester + readable channel + non-null unreadable runId -> null
      expect(byId.get(sUnreadableRun)?.activities).toBeNull();
      // Requester + readable channel + readable run with 0 steps -> []
      expect(byId.get(sReadableEmptyRun)?.activities).toEqual([]);
      // Requester + readable channel + readable run with steps -> non-empty array
      expect(byId.get(sReadableWithSteps)?.activities?.length).toBeGreaterThan(0);
      // Non-requester -> null
      expect(byId.get(sOtherRequester)?.activities).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "toIssues pre-indexes parent, sub-issues, blocks, and deduplicates debates matched by both issueIds and origin",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "Issues");
      const db = server.deps.db;
      const now = new Date("2030-07-01T11:00:00.000Z");
      const cols = await columnsOf(db, workspaceId);
      const colId = cols[0]?.id;
      if (!colId) throw new Error("missing board column");

      const parentId = newId("iss");
      const childId = newId("iss");
      const blockerId = newId("iss");
      await db.insert(schema.issues).values([
        {
          id: parentId,
          workspaceId,
          number: 1,
          title: "Parent",
          columnId: colId,
          boardPosition: 0,
          createdBy: { type: "person", id: ana.user.id },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: childId,
          workspaceId,
          number: 2,
          title: "Child",
          columnId: colId,
          boardPosition: 1,
          parentId,
          createdBy: { type: "person", id: ana.user.id },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: blockerId,
          workspaceId,
          number: 3,
          title: "Blocker",
          columnId: colId,
          boardPosition: 2,
          createdBy: { type: "person", id: ana.user.id },
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await db.insert(schema.issueBlocks).values({
        workspaceId,
        blockerId,
        blockedId: childId,
        createdBy: { type: "person", id: ana.user.id },
      });
      const debateBothId = newId("deb");
      const debateOriginOnlyId = newId("deb");
      await db.insert(schema.debates).values([
        {
          id: debateBothId,
          workspaceId,
          title: "Both issueIds and origin",
          goal: "Goal",
          channelId: general,
          issueIds: [childId, childId],
          origin: { issueId: childId },
          createdBy: { type: "person", id: ana.user.id },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: debateOriginOnlyId,
          workspaceId,
          title: "Origin only",
          goal: "Goal",
          channelId: general,
          issueIds: [],
          origin: { issueId: parentId },
          createdBy: { type: "person", id: ana.user.id },
          createdAt: now,
          updatedAt: now,
        },
      ]);

      const rows = await db.select().from(schema.issues).where(eq(schema.issues.workspaceId, workspaceId));
      const out = await toIssues(server.deps, { workspaceId, userId: ana.user.id, role: "owner" }, rows);
      const byId = new Map(out.map((i) => [i.id, i]));

      expect(byId.get(parentId)?.subIssues.map((s) => s.id)).toEqual([childId]);
      expect(byId.get(parentId)?.debates).toEqual([{ id: debateOriginOnlyId, title: "Origin only" }]);

      expect(byId.get(childId)?.parent).toEqual({ id: parentId, number: 1, title: "Parent" });
      expect(byId.get(childId)?.blockedBy.map((b) => b.id)).toEqual([blockerId]);
      expect(byId.get(childId)?.debates).toEqual([{ id: debateBothId, title: "Both issueIds and origin" }]);

      expect(byId.get(blockerId)?.blocks.map((b) => b.id)).toEqual([childId]);
    },
    SERVER_TEST_MS,
  );
});
