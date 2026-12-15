// Batched GET /dms (including self-DM, person DMs, and agent DMs) and batched channel ACL checks
// in visibleApprovals (GET /approvals, GET /approvals/:id) and visibleProposals (GET /proposals).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { openDm } from "../src/channels";
import { DECISION_TTL_MS, trailEntry } from "../src/control";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { swapPrincipal } from "./principal";
import { call, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

async function ok(who: Person, method: string, path: string, payload?: unknown) {
  const res = await call(who, method, path, payload);
  expect(res.status).toBeGreaterThanOrEqual(200);
  expect(res.status).toBeLessThan(300);
  return res.body;
}

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@dms-control-batch.test`;

async function countSql<T>(fn: () => Promise<T>, match?: RegExp): Promise<{ result: T; queries: number }> {
  const client = (
    server.deps.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }
  ).$client;
  const orig = client.query.bind(client);
  let queries = 0;
  client.query = (...args: unknown[]) => {
    const sqlText = typeof args[0] === "string" ? args[0] : "";
    if (!match || match.test(sqlText)) queries++;
    return orig(...args);
  };
  try {
    const result = await fn();
    return { result, queries };
  } finally {
    client.query = orig;
  }
}

describe("GET /dms batching", () => {
  test(
    "resolves self-DM, person DMs, and agent DMs with unread counts in bounded SQL",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId } = await seedWorkspace(server, ana, "DmBatch");
      const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
      const db = server.deps.db;

      const liaId = newId("agt");
      await swapPrincipal(db, {
        id: liaId,
        workspaceId,
        name: "Lia",
        handle: `lia${++seq}`,
        model: "claude-haiku-5-5",
        ownerUserId: ana.user.id,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      });

      // Open self-DM, DM with Beto, DM with Lia, plus 20 more person DMs to prove O(1) SQL.
      const w = ws(workspaceId);
      const selfDm = (await ok(ana, "POST", `${w}/dms`, { userId: ana.user.id })).channelId as string;
      const betoDm = (await ok(ana, "POST", `${w}/dms`, { userId: beto.user.id })).channelId as string;
      const liaDm = (await ok(ana, "POST", `${w}/dms`, { agentId: liaId })).channelId as string;

      await ok(beto, "POST", `${w}/channels/${betoDm}/messages`, { body: "hey", clientId: "dm-b1" });

      // Warm up auth session and record baseline channel/agent SQL count with 3 DMs (self, person, agent).
      const dmSql = /"channel_memberships"|"agents"/;
      await ok(ana, "GET", `${w}/dms`);
      const baseline = await countSql(() => ok(ana, "GET", `${w}/dms`), dmSql);

      const extraPersonIds: string[] = [];
      for (let i = 0; i < 20; i++) {
        const uid = newId("usr");
        await db.insert(schema.users).values({
          id: uid,
          email: `extra-${++seq}@dms-control-batch.test`,
          name: `Extra ${i}`,
          emailVerified: true,
        });
        await db.insert(schema.members).values({
          workspaceId,
          userId: uid,
          handle: `extra_${seq}`,
          role: "member",
        });
        await openDm(db, { workspaceId, userId: ana.user.id, other: { type: "person", id: uid } });
        extraPersonIds.push(uid);
      }

      const { result, queries } = await countSql(() => ok(ana, "GET", `${w}/dms`), dmSql);
      const dms = result.dms as {
        channelId: string;
        with: { type: string; id: string; name: string };
        unread: number;
      }[];

      expect(dms).toHaveLength(23);
      expect(dms.find((d) => d.channelId === selfDm)).toEqual({
        channelId: selfDm,
        with: { type: "person", id: ana.user.id, name: "Ana" },
        unread: 0,
      });
      expect(dms.find((d) => d.channelId === betoDm)).toEqual({
        channelId: betoDm,
        with: { type: "person", id: beto.user.id, name: "Beto" },
        unread: 1,
      });
      expect(dms.find((d) => d.channelId === liaDm)).toEqual({
        channelId: liaDm,
        with: { type: "agent", id: liaId, name: "Lia" },
        unread: 0,
      });
      // Adding 20 more DMs executes the exact same 4 channel_memberships/agents queries as 3 DMs (O(1) batching).
      expect(queries).toBe(baseline.queries);
      expect(queries).toBe(4);
    },
    SERVER_TEST_MS,
  );
});

describe("visibleApprovals and visibleProposals batching", () => {
  test(
    "filters approvals and proposals across many channels in bounded SQL while enforcing private and sector ACL",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "CtrlBatch");
      const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"));
      const db = server.deps.db;
      const w = ws(workspaceId);

      const liaId = newId("agt");
      await swapPrincipal(db, {
        id: liaId,
        workspaceId,
        name: "Lia",
        handle: `lia${++seq}`,
        model: "claude-haiku-5-5",
        ownerUserId: ana.user.id,
        instructions: "Be brief.",
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      });

      // Sectors for channel-less approvals.
      const mySectorId = newId("sec");
      const otherSectorId = newId("sec");
      await db.insert(schema.sectors).values([
        { id: mySectorId, workspaceId, name: "Eng", slug: `eng-${++seq}`, createdBy: ana.user.id },
        { id: otherSectorId, workspaceId, name: "Fin", slug: `fin-${++seq}`, createdBy: ana.user.id },
      ]);
      await db.insert(schema.sectorMembers).values({
        workspaceId,
        sectorId: mySectorId,
        userId: carla.user.id,
        role: "member",
      });

      // Create 20 channels: 10 public, 5 private with Carla, 5 private without Carla.
      const readableChannels: string[] = [general];
      const hiddenChannels: string[] = [];
      for (let i = 0; i < 10; i++) {
        readableChannels.push(
          await seedChannel(server, workspaceId, {
            name: `pub-${++seq}`,
            visibility: "public",
            members: [ana],
          }),
        );
      }
      for (let i = 0; i < 5; i++) {
        readableChannels.push(
          await seedChannel(server, workspaceId, {
            name: `priv-in-${++seq}`,
            visibility: "private",
            members: [ana, carla],
          }),
        );
      }
      for (let i = 0; i < 5; i++) {
        hiddenChannels.push(
          await seedChannel(server, workspaceId, {
            name: `priv-out-${++seq}`,
            visibility: "private",
            members: [ana, beto],
          }),
        );
      }

      const expiresAt = new Date(Date.now() + DECISION_TTL_MS);
      const trail = [trailEntry(new Date(), "requested", "Lia asked")];
      const approvalBase = {
        workspaceId,
        agentId: liaId,
        tool: "post_message",
        scope: "chat:post_message",
        title: "Post update",
        detail: "update",
        payloadHash: "h1",
        effect: "K2" as const,
        requesterUserId: ana.user.id,
        expiresAt,
        trail,
      };

      const expectedCarlaApprovalIds = new Set<string>();
      const hiddenApprovalIds = new Set<string>();
      const approvalInserts: (typeof schema.approvals.$inferInsert)[] = [];

      for (const chId of readableChannels) {
        const id = newId("apv");
        expectedCarlaApprovalIds.add(id);
        approvalInserts.push({ ...approvalBase, id, channelId: chId });
      }
      for (const chId of hiddenChannels) {
        const id = newId("apv");
        hiddenApprovalIds.add(id);
        approvalInserts.push({ ...approvalBase, id, channelId: chId });
      }
      // Channel-less approvals: no sector (visible), Carla's sector (visible), other sector (hidden from Carla, visible to Ana).
      const noSectorId = newId("apv");
      const mySectorApvId = newId("apv");
      const otherSectorApvId = newId("apv");
      expectedCarlaApprovalIds.add(noSectorId);
      expectedCarlaApprovalIds.add(mySectorApvId);
      hiddenApprovalIds.add(otherSectorApvId);
      approvalInserts.push(
        { ...approvalBase, id: noSectorId, channelId: null, sectorId: null },
        { ...approvalBase, id: mySectorApvId, channelId: null, sectorId: mySectorId },
        { ...approvalBase, id: otherSectorApvId, channelId: null, sectorId: otherSectorId },
      );
      await db.insert(schema.approvals).values(approvalInserts);

      // Proposals across readable and hidden channels.
      const expectedCarlaProposalIds = new Set<string>();
      const proposalInserts: (typeof schema.proposals.$inferInsert)[] = [];
      for (const chId of readableChannels) {
        const id = newId("prp");
        expectedCarlaProposalIds.add(id);
        proposalInserts.push({
          id,
          workspaceId,
          agentId: liaId,
          targetKind: "agent_prompt",
          recipientAgentId: liaId,
          title: "Prompt tweak",
          before: "Be brief.",
          after: "Be very brief.",
          why: "Clarity",
          channelId: chId,
        });
      }
      for (const chId of hiddenChannels) {
        const id = newId("prp");
        proposalInserts.push({
          id,
          workspaceId,
          agentId: liaId,
          targetKind: "agent_prompt",
          recipientAgentId: liaId,
          title: "Private prompt tweak",
          before: "Be brief.",
          after: "Be secret.",
          why: "Secret context",
          channelId: chId,
        });
      }
      await db.insert(schema.proposals).values(proposalInserts);

      // Carla fetches GET /approvals: sees readable channels + no-sector + own-sector only, in constant SQL.
      const channelAclSql = /"channels"/;
      const carlaApv = await countSql(() => ok(carla, "GET", `${w}/approvals`), channelAclSql);
      const gotApvIds = new Set((carlaApv.result.approvals as { id: string }[]).map((a) => a.id));
      expect(gotApvIds).toEqual(expectedCarlaApprovalIds);
      expect(carlaApv.queries).toBeLessThanOrEqual(2);

      // Hidden approval returns 404 on GET /approvals/:id for Carla, 200 for Ana (owner).
      const firstHiddenId = [...hiddenApprovalIds][0] ?? "";
      expect(firstHiddenId).not.toBe("");
      expect((await call(carla, "GET", `${w}/approvals/${firstHiddenId}`)).status).toBe(404);
      expect((await call(ana, "GET", `${w}/approvals/${otherSectorApvId}`)).status).toBe(200);

      // Carla fetches GET /proposals: sees only readable-channel proposals, in constant SQL.
      const carlaPrp = await countSql(() => ok(carla, "GET", `${w}/proposals`), channelAclSql);
      const gotPrpIds = new Set((carlaPrp.result.proposals as { id: string }[]).map((p) => p.id));
      expect(gotPrpIds).toEqual(expectedCarlaProposalIds);
      expect(carlaPrp.queries).toBeLessThanOrEqual(2);
    },
    SERVER_TEST_MS,
  );
});
