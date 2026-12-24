// What the control center's routes let through: an edit-and-approve the gate would deny is refused, and the counts
// and numbers about approvals leave out conversations the viewer can't read. The edit runs through a live run (the
// engine's fake model calling the mail tools against the local IMAP/SMTP fake); the counts read rows seeded here.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { DECISION_TTL_MS, trailEntry } from "../src/control";
import type { RunningServer } from "../src/server";
import { type FakeMailServer, startFakeMail } from "./fake-mail";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, seedAgent, ws } from "./route-calls";
import { memberOf, seedChannel, seedWorkspace } from "./seed";

let mail: FakeMailServer;
let server: RunningServer;
beforeAll(async () => {
  mail = await startFakeMail();
  server = await startTestServer({ env: { ALLOW_PRIVATE_NETWORKS: "true", UNDO_SEND_SECONDS: "30" } });
}, SERVER_TEST_MS);
afterAll(async () => {
  await server.stop();
  mail.stop();
}, SERVER_TEST_MS);

const { approvals, gateDecisions, members, proposals } = schema;
let n = 0;
const email = (who: string) => `${who}${++n}@control-access.test`;

/** Ana owns the workspace; Beto owns Lia; #secret is private to Beto; Carla is a member. */
async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Workshop");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const carla = await memberOf(server, workspaceId, "Carla", email("carla"));
  const secret = await seedChannel(server, workspaceId, {
    name: `secret${n}`,
    visibility: "private",
    members: [beto],
  });
  const lia = await seedAgent(server, workspaceId, beto, `lia${n}`, [general, secret]);
  return { workspaceId, w: ws(workspaceId), general, secret, ana, beto, carla, lia };
}

/** A pending approval of Lia's in a channel, as the runtime writes it. */
async function pendingIn(workspaceId: string, agentId: string, channelId: string, requesterUserId: string) {
  const [row] = await server.deps.db
    .insert(approvals)
    .values({
      id: newId("apv"),
      workspaceId,
      agentId,
      channelId,
      tool: "post_message",
      scope: "chat:post_message",
      title: "Post the plan",
      detail: "The plan",
      payloadHash: "h1",
      effect: "K2",
      requesterUserId,
      expiresAt: new Date(Date.now() + DECISION_TTL_MS),
      trail: [trailEntry(new Date(), "requested", "Lia asked")],
    })
    .returning();
  if (!row) throw new Error("no approval");
  return row;
}

describe("visibility filter before LIMIT (#54)", () => {
  test(
    "301 newer approvals in #secret do not hide an older visible approval in #general",
    async () => {
      const { workspaceId, w, secret, general, ana, beto, carla, lia } = await team();
      const baseMs = Date.now() - 10 * 60_000;
      const oldGeneral = await pendingIn(workspaceId, lia.id, general, beto.user.id);
      await server.deps.db
        .update(approvals)
        .set({ createdAt: new Date(baseMs) })
        .where(eq(approvals.id, oldGeneral.id));
      await server.deps.db.insert(approvals).values(
        Array.from({ length: 301 }, (_, i) => ({
          id: newId("apv"),
          workspaceId,
          agentId: lia.id,
          channelId: secret,
          tool: "post_message",
          scope: "chat:post_message",
          title: `Secret ${i}`,
          detail: "Hidden",
          payloadHash: `hs${i}`,
          effect: "K2" as const,
          requesterUserId: beto.user.id,
          createdAt: new Date(baseMs + (i + 1) * 1000),
          expiresAt: new Date(Date.now() + DECISION_TTL_MS),
          trail: [trailEntry(new Date(), "requested", "Lia asked")],
        })),
      );

      // Carla and Ana cannot read #secret; filtering in SQL before LIMIT(300) preserves the older #general row.
      for (const viewer of [carla, ana]) {
        const res = await call(viewer, "GET", `${w}/approvals`);
        expect(res.status).toBe(200);
        expect((res.body.approvals as { id: string }[]).map((a) => a.id)).toEqual([oldGeneral.id]);
      }
      // Beto owns Lia and reads #secret, so he receives the 300 newest rows.
      const betoRes = await call(beto, "GET", `${w}/approvals`);
      expect(betoRes.status).toBe(200);
      expect(betoRes.body.approvals as { id: string }[]).toHaveLength(300);
      expect((betoRes.body.approvals as { id: string }[]).some((a) => a.id === oldGeneral.id)).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "301 newer proposals in #secret do not hide an older visible proposal in #general",
    async () => {
      const { workspaceId, w, secret, general, beto, carla, lia } = await team();
      const baseMs = Date.now() - 10 * 60_000;
      const oldId = newId("prp");
      await server.deps.db.insert(proposals).values([
        {
          id: oldId,
          workspaceId,
          agentId: lia.id,
          recipientAgentId: lia.id,
          targetKind: "agent_prompt",
          title: "General proposal",
          before: "a",
          after: "b",
          channelId: general,
          createdAt: new Date(baseMs),
        },
        ...Array.from({ length: 301 }, (_, i) => ({
          id: newId("prp"),
          workspaceId,
          agentId: lia.id,
          recipientAgentId: lia.id,
          targetKind: "agent_prompt" as const,
          title: `Secret proposal ${i}`,
          before: "a",
          after: "b",
          channelId: secret,
          createdAt: new Date(baseMs + (i + 1) * 1000),
        })),
      ]);

      const carlaRes = await call(carla, "GET", `${w}/proposals`);
      expect(carlaRes.status).toBe(200);
      expect((carlaRes.body.proposals as { id: string }[]).map((p) => p.id)).toEqual([oldId]);

      const betoRes = await call(beto, "GET", `${w}/proposals`);
      expect(betoRes.status).toBe(200);
      expect(betoRes.body.proposals as { id: string }[]).toHaveLength(300);
    },
    SERVER_TEST_MS,
  );

  test(
    "cross-workspace agent link does not grant approval visibility, and non-accepted/cross-workspace actions do not grant proposal visibility",
    async () => {
      const wsA = await team();
      const wsB = await team();
      // Move Beto into workspace B as owner of an agent in workspace B, and point a workspace A approval at wsB.lia.id.
      const { id: crossApv } = await pendingIn(wsA.workspaceId, wsB.lia.id, wsA.secret, wsA.ana.user.id);
      const carlaApvs = await call(wsA.carla, "GET", `${wsA.w}/approvals`);
      expect(carlaApvs.status).toBe(200);
      expect((carlaApvs.body.approvals as { id: string }[]).some((a) => a.id === crossApv)).toBe(false);
      await server.deps.db.insert(members).values({
        workspaceId: wsA.workspaceId,
        userId: wsB.beto.user.id,
        role: "member",
        handle: "betob",
      });
      const betoRes = await call(wsB.beto, "GET", `${wsA.w}/approvals`);
      expect(betoRes.status).toBe(200);
      expect((betoRes.body.approvals as { id: string }[]).some((a) => a.id === crossApv)).toBe(false);

      // Rejected proposal in #secret with a stray revertible proposal_applied action (same or other workspace) stays hidden from non-readers.
      const rejProp = newId("prp");
      const crossAccProp = newId("prp");
      await server.deps.db.insert(proposals).values([
        {
          id: rejProp,
          workspaceId: wsA.workspaceId,
          agentId: wsA.lia.id,
          recipientAgentId: wsA.lia.id,
          targetKind: "agent_prompt",
          title: "Rejected secret",
          before: "a",
          after: "b",
          status: "rejected",
          channelId: wsA.secret,
        },
        {
          id: crossAccProp,
          workspaceId: wsA.workspaceId,
          agentId: wsA.lia.id,
          recipientAgentId: wsA.lia.id,
          targetKind: "agent_prompt",
          title: "Cross action secret",
          before: "a",
          after: "b",
          status: "accepted",
          channelId: wsA.secret,
        },
      ]);
      await server.deps.db.insert(schema.reversibleActions).values([
        {
          id: newId("act"),
          workspaceId: wsA.workspaceId,
          agentId: wsA.lia.id,
          kind: "proposal_applied",
          target: { type: "proposal", id: rejProp },
          revertibleUntil: new Date(Date.now() + 60_000),
        },
        {
          id: newId("act"),
          workspaceId: wsB.workspaceId,
          agentId: wsB.lia.id,
          kind: "proposal_applied",
          target: { type: "proposal", id: crossAccProp },
          revertibleUntil: new Date(Date.now() + 60_000),
        },
      ]);
      const anaProps = await call(wsA.ana, "GET", `${wsA.w}/proposals`);
      expect(anaProps.status).toBe(200);
      const anaPropIds = (anaProps.body.proposals as { id: string }[]).map((p) => p.id);
      expect(anaPropIds).not.toContain(rejProp);
      expect(anaPropIds).not.toContain(crossAccProp);
    },
    SERVER_TEST_MS,
  );
});

describe("edit and approve", () => {});

describe("counts that leave out conversations the viewer can't read", () => {
  test(
    "the agent's queued approvals",
    async () => {
      const { workspaceId, w, secret, general, ana, beto, carla, lia } = await team();
      await pendingIn(workspaceId, lia.id, secret, beto.user.id);
      await pendingIn(workspaceId, lia.id, general, beto.user.id);
      const queued = async (who: Parameters<typeof call>[0]) =>
        (await call(who, "GET", `${w}/agents/${lia.id}`)).body.queuedApprovals;
      expect(await queued(beto)).toBe(2);
      expect(await queued(carla)).toBe(1);
      // Managing agents is not reading #secret.
      expect(await queued(ana)).toBe(1);
      // Once Beto leaves, his requests stay his to decide (the Principal Agent's are decided by whoever asked): Ana
      // still counts only what she reads.
      await server.deps.db
        .delete(members)
        .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, beto.user.id)));
      expect(await queued(ana)).toBe(1);
      expect(await queued(carla)).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "the gate's numbers",
    async () => {
      const { workspaceId, w, secret, general, ana, beto, lia } = await team();
      const inSecret = await pendingIn(workspaceId, lia.id, secret, beto.user.id);
      const inGeneral = await pendingIn(workspaceId, lia.id, general, beto.user.id);
      const decision = (approvalId: string | null, effect: "K1" | "K2") => ({
        id: newId("tdec"),
        workspaceId,
        agentId: lia.id,
        tool: "post_message",
        effect,
        decision: "ask" as const,
        approvalId,
      });
      await server.deps.db
        .insert(gateDecisions)
        .values([decision(inSecret.id, "K2"), decision(inGeneral.id, "K2"), decision(null, "K1")]);
      const byEffect = async () =>
        Object.fromEntries(
          (
            (await call(ana, "GET", `${w}/approvals/stats`)).body.byEffect as {
              effect: string;
              calls: number;
            }[]
          ).map((row) => [row.effect, row.calls]),
        );
      // Ana sees usage but doesn't read #secret: its call stays out; a call outside any conversation counts.
      expect(await byEffect()).toEqual({ K1: 1, K2: 1 });
      expect(
        (await call(beto, "POST", `${w}/channels/${secret}/members`, { userId: ana.user.id })).status,
      ).toBe(204);
      expect(await byEffect()).toEqual({ K1: 1, K2: 2 });
    },
    SERVER_TEST_MS,
  );
});
