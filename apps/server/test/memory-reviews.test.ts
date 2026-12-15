// Batched memory review queue ACL checks: origin.runId private-channel denial, sourceChannelId fallback,
// includeWorkspace opt-in, 300-row pre-ACL limit, and bounded SQL count.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import type { WorkspaceMember } from "../src/context";
import { createWorkspace, joinWorkspace } from "../src/members";
import { canDecideReview, type NewMemoryReview, queueMemoryReview, reviewsFor } from "../src/memory-reviews";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { swapPrincipal } from "./principal";
import { seedChannel } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@reviews-batch.test`;

async function countSql<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
  const client = (
    server.deps.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }
  ).$client;
  const orig = client.query.bind(client);
  let queries = 0;
  client.query = (...args: unknown[]) => {
    queries++;
    return orig(...args);
  };
  try {
    const result = await fn();
    return { result, queries };
  } finally {
    client.query = orig;
  }
}

async function setup() {
  const a = await signedIn(server, "Ana", email("ana"));
  const b = await signedIn(server, "Beto", email("beto"));
  const c = await signedIn(server, "Carla", email("carla"));
  const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
    name: "ReviewsBatch",
    context: "",
    user: a.user,
  });
  await joinWorkspace(server.deps.db, { workspaceId, userId: b.user.id, name: "Beto", role: "member" });
  await joinWorkspace(server.deps.db, { workspaceId, userId: c.user.id, name: "Carla", role: "member" });
  const ana: WorkspaceMember = { workspaceId, userId: a.user.id, role: "owner", handle: "ana" };
  const beto: WorkspaceMember = { workspaceId, userId: b.user.id, role: "member", handle: "beto" };
  const carla: WorkspaceMember = { workspaceId, userId: c.user.id, role: "member", handle: "carla" };
  const agentId = newId("agt");
  await swapPrincipal(server.deps.db, {
    id: agentId,
    workspaceId,
    name: "Lia",
    handle: `lia${++seq}`,
    model: "claude-haiku-5-5",
    ownerUserId: beto.userId,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
  const privateCh = await seedChannel(server, workspaceId, {
    name: `priv-${++seq}`,
    visibility: "private",
    members: [c],
  });
  const queue = (over: Partial<NewMemoryReview> = {}) =>
    queueMemoryReview(server.deps, {
      workspaceId,
      agentId,
      runId: null,
      scope: "agent",
      ownerUserId: null,
      channelId: null,
      op: "create",
      memoryId: null,
      path: `notes/${newId("p")}.md`,
      newPath: null,
      text: "Secret fact",
      kind: "fact",
      about: null,
      replaces: null,
      reasons: [{ flag: "A", source: "mail_read" }],
      origin: { at: server.deps.now().toISOString(), by: null, channel: null, name: null },
      tool: "memory",
      baseSha256: null,
      ...over,
    });
  return { workspaceId, defaultChannelId, privateCh, agentId, ana, beto, carla, a, b, c, queue };
}

describe("reviewsFor batched ACL", () => {
  test(
    "denies private-channel reviews resolved via row.origin.runId in both agent and workspace scopes",
    async () => {
      const { workspaceId, defaultChannelId, privateCh, agentId, ana, beto, queue } = await setup();
      const db = server.deps.db;

      const privRunChannel = newId("run");
      const privRunSource = newId("run");
      const pubRun = newId("run");
      await db.insert(schema.runs).values([
        {
          id: privRunChannel,
          workspaceId,
          agentId,
          channelId: privateCh,
          status: "done",
          model: "claude-haiku-5-5",
        },
        {
          id: privRunSource,
          workspaceId,
          agentId,
          channelId: null,
          sourceChannelId: privateCh,
          status: "done",
          model: "claude-haiku-5-5",
        },
        {
          id: pubRun,
          workspaceId,
          agentId,
          channelId: defaultChannelId,
          status: "done",
          model: "claude-haiku-5-5",
        },
      ]);

      const nowIso = server.deps.now().toISOString();
      // Both channelId and runId are null: the ONLY channel link is origin.runId.
      const agentViaOriginChannel = await queue({
        scope: "agent",
        channelId: null,
        runId: null,
        origin: { at: nowIso, by: null, channel: null, name: null, runId: privRunChannel },
      });
      const agentViaOriginSource = await queue({
        scope: "agent",
        channelId: null,
        runId: null,
        origin: { at: nowIso, by: null, channel: null, name: null, runId: privRunSource },
      });
      const wsViaOriginChannel = await queue({
        scope: "workspace",
        channelId: null,
        runId: null,
        origin: { at: nowIso, by: null, channel: null, name: null, runId: privRunChannel },
      });
      const wsViaOriginSource = await queue({
        scope: "workspace",
        channelId: null,
        runId: null,
        origin: { at: nowIso, by: null, channel: null, name: null, runId: privRunSource },
      });
      const agentPublic = await queue({
        scope: "agent",
        channelId: null,
        runId: null,
        origin: { at: nowIso, by: null, channel: null, name: null, runId: pubRun },
      });
      const wsPublic = await queue({
        scope: "workspace",
        channelId: null,
        runId: null,
        origin: { at: nowIso, by: null, channel: null, name: null, runId: pubRun },
      });
      const anaPersonal = await queue({
        scope: "person",
        ownerUserId: ana.userId,
        channelId: privateCh,
      });
      const betoPersonal = await queue({
        scope: "person",
        ownerUserId: beto.userId,
        channelId: privateCh,
      });

      // Neither Ana (owner/admin) nor Beto (agent owner) belongs to privateCh.
      for (const hidden of [
        agentViaOriginChannel,
        agentViaOriginSource,
        wsViaOriginChannel,
        wsViaOriginSource,
      ]) {
        expect(await canDecideReview(db, ana, hidden)).toBe(false);
        expect(await canDecideReview(db, beto, hidden)).toBe(false);
      }

      const anaDefaultIds = (await reviewsFor(db, ana)).map((r) => r.id).sort();
      expect(anaDefaultIds).toEqual([agentPublic.id, anaPersonal.id].sort());

      const anaWithWsIds = (await reviewsFor(db, ana, undefined, { includeWorkspace: true }))
        .map((r) => r.id)
        .sort();
      expect(anaWithWsIds).toEqual([agentPublic.id, wsPublic.id, anaPersonal.id].sort());

      const betoIds = (await reviewsFor(db, beto, undefined, { includeWorkspace: true }))
        .map((r) => r.id)
        .sort();
      expect(betoIds).toEqual([agentPublic.id, betoPersonal.id].sort());

      // Adding Ana to privateCh unlocks all four origin.runId reviews for her (matching canDecideReview).
      await db.insert(schema.channelMemberships).values({
        channelId: privateCh,
        memberType: "person",
        memberId: ana.userId,
      });
      const anaAfterJoin = (await reviewsFor(db, ana, undefined, { includeWorkspace: true }))
        .map((r) => r.id)
        .sort();
      expect(anaAfterJoin).toEqual(
        [
          agentViaOriginChannel.id,
          agentViaOriginSource.id,
          wsViaOriginChannel.id,
          wsViaOriginSource.id,
          agentPublic.id,
          wsPublic.id,
          anaPersonal.id,
        ].sort(),
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "preserves the 300-row limit before ACL and batches queries in O(1) SQL",
    async () => {
      const { workspaceId, defaultChannelId, privateCh, agentId, ana, beto } = await setup();
      const db = server.deps.db;

      const baseMs = Date.UTC(2026, 10, 1, 0, 0, 0);
      const privRun = newId("run");
      const pubRun = newId("run");
      await db.insert(schema.runs).values([
        {
          id: privRun,
          workspaceId,
          agentId,
          channelId: privateCh,
          status: "done",
          model: "claude-haiku-5-5",
        },
        {
          id: pubRun,
          workspaceId,
          agentId,
          channelId: defaultChannelId,
          status: "done",
          model: "claude-haiku-5-5",
        },
      ]);

      // Oldest row is readable; 300 newer rows are in privateCh (unreadable by Ana and Beto).
      const oldestReadableId = newId("mrv");
      const batch: (typeof schema.memoryReviews.$inferInsert)[] = [
        {
          id: oldestReadableId,
          workspaceId,
          agentId,
          runId: pubRun,
          scope: "agent",
          ownerUserId: null,
          channelId: null,
          op: "create",
          memoryId: null,
          path: "notes/oldest.md",
          newPath: null,
          text: "Oldest readable",
          kind: "fact",
          about: null,
          replaces: null,
          reasons: [{ flag: "A", source: "mail" }],
          origin: { at: new Date(baseMs).toISOString(), by: null, channel: null, name: null },
          tool: "memory",
          baseSha256: null,
          createdAt: new Date(baseMs),
        },
      ];
      for (let i = 1; i <= 300; i++) {
        batch.push({
          id: newId("mrv"),
          workspaceId,
          agentId,
          runId: null,
          scope: "agent",
          ownerUserId: null,
          channelId: null,
          op: "create",
          memoryId: null,
          path: `notes/priv-${i}.md`,
          newPath: null,
          text: `Hidden ${i}`,
          kind: "fact",
          about: null,
          replaces: null,
          reasons: [{ flag: "A", source: "mail" }],
          origin: {
            at: new Date(baseMs + i * 1000).toISOString(),
            by: null,
            channel: null,
            name: null,
            runId: privRun,
          },
          tool: "memory",
          baseSha256: null,
          createdAt: new Date(baseMs + i * 1000),
        });
      }
      await db.insert(schema.memoryReviews).values(batch);

      // Because LIMIT 300 applies BEFORE ACL, the 301st oldest readable row is outside the window.
      const adminRes = await countSql(() => reviewsFor(db, ana));
      expect(adminRes.result).toEqual([]);
      expect(adminRes.queries).toBeLessThanOrEqual(3);

      const ownerRes = await countSql(() => reviewsFor(db, beto));
      expect(ownerRes.result).toEqual([]);
      expect(ownerRes.queries).toBeLessThanOrEqual(4);

      // Marking one newer row non-pending lets the oldest readable row enter the 300-row window.
      const onePrivId = batch[1]?.id ?? "";
      expect(onePrivId).not.toBe("");
      await db
        .update(schema.memoryReviews)
        .set({ status: "rejected" })
        .where(eq(schema.memoryReviews.id, onePrivId));
      expect((await reviewsFor(db, ana)).map((r) => r.id)).toEqual([oldestReadableId]);
    },
    SERVER_TEST_MS,
  );
});
