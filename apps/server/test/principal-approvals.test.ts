// Who decides the Principal Agent's approvals and who sees an approval asked outside any conversation. The Principal
// Agent acts for whoever asked it, so only that person decides its approvals, on the card and in the decision queue:
// never its owner, nor an admin standing in, and not once they left the workspace. Its approvals are never
// remembered, and a rule left from before the agent took the role never matches. An approval with no channel but a
// sector is for that sector's members and leads and workspace admins, not the whole workspace.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { openDm } from "../src/channels";
import { fromApproval } from "../src/decisions/projectors";
import { enqueueDecision } from "../src/decisions/service";
import { removeMember } from "../src/members";
import type { RunningServer } from "../src/server";
import { matchRule, rememberRule } from "../src/standing-rules";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, principalIn, seedWorkspace } from "./seed";
import { seedAgent } from "./tool-run";

const { approvals, sectors, sectorMembers } = schema;

let server: RunningServer;
beforeAll(async () => {
  // Every approval has a run waiting on it.
  server = await startTestServer({
    runtime: (port) => ({ ...port, awaitsApproval: () => true, resolveApproval: () => true }),
  });
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@principal-approvals.test`;

/**
 * Ana owns the workspace and its Principal Agent; Beto (admin) and Carla (member) ask it things in their own DMs;
 * Dora belongs to the Kitchen sector, Carla to none.
 */
async function world() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId } = await seedWorkspace(server, ana, "Bakery");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"), "admin");
  const carla = await memberOf(server, workspaceId, "Carla", email("carla"));
  const dora = await memberOf(server, workspaceId, "Dora", email("dora"));
  const principal = await principalIn(server, workspaceId);
  const kitchen = newId("sec");
  await server.deps.db
    .insert(sectors)
    .values({ id: kitchen, workspaceId, name: "Kitchen", slug: `kitchen-${++n}` });
  await server.deps.db
    .insert(sectorMembers)
    .values({ workspaceId, sectorId: kitchen, userId: dora.user.id, role: "member" });

  /** A pending approval, with its item in the decision queue. */
  async function ask(opts: {
    agentId?: string;
    requester: Person | null;
    channel?: "dm" | null;
    sectorId?: string | null;
    ruleKey?: string;
  }) {
    const channelId =
      opts.channel === null || !opts.requester
        ? null
        : await openDm(server.deps.db, {
            workspaceId,
            userId: opts.requester.user.id,
            other: { type: "agent", id: opts.agentId ?? principal.id },
          });
    const [row] = await server.deps.db
      .insert(approvals)
      .values({
        id: newId("apv"),
        workspaceId,
        agentId: opts.agentId ?? principal.id,
        channelId,
        tool: "trigger_sector_process",
        scope: "tool:trigger_sector_process",
        title: "Start Follow up in Sales",
        effect: "K2",
        payloadHash: "seen",
        ruleKey: opts.ruleKey ?? null,
        ruleLabel: opts.ruleKey ? "this exact start" : null,
        requesterUserId: opts.requester?.user.id ?? null,
        sectorId: opts.sectorId ?? null,
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning();
    if (!row) throw new Error("no approval");
    const { row: item } = await enqueueDecision(server.deps.db, fromApproval(row));
    return { approval: row, item };
  }

  const base = `/api/v1/workspaces/${workspaceId}`;
  const as = (who: Person) => ({
    approve: (id: string, more: Record<string, unknown> = {}) =>
      who.browser.json(`${base}/approvals/${id}/approve`, "POST", { payloadHash: "seen", ...more }),
    resolve: (id: string) =>
      who.browser.json(`${base}/decisions/${id}/resolve`, "POST", { choice: "approve", payloadHash: "seen" }),
    approvals: async (): Promise<{ id: string; decidable: boolean; ownerUserId: string }[]> =>
      (await body(await who.browser.json(`${base}/approvals?status=pending`, "GET"))).approvals,
    decisions: async (): Promise<{ id: string }[]> =>
      (await body(await who.browser.json(`${base}/decisions`, "GET"))).decisions,
  });
  return { workspaceId, ana, beto, carla, dora, principal, kitchen, ask, as };
}

describe("the Principal Agent's approvals", () => {
  test(
    "only the person who asked decides, on the card and in the queue; not its owner, not another admin",
    async () => {
      const w = await world();
      const { approval, item } = await w.ask({ requester: w.carla });
      // Carla's card names her as the one it waits on, and only she may decide it.
      const mine = (await w.as(w.carla).approvals()).find((a) => a.id === approval.id);
      expect(mine).toMatchObject({ decidable: true, ownerUserId: w.carla.user.id });
      const owners = (await w.as(w.ana).approvals()).find((a) => a.id === approval.id);
      expect(owners?.decidable ?? false).toBe(false);
      // Owning the agent shows nothing of a DM she doesn't read: the queue leaves Carla's item out for her.
      expect((await w.as(w.ana).decisions()).some((d) => d.id === item.id)).toBe(false);
      expect((await w.as(w.carla).decisions()).some((d) => d.id === item.id)).toBe(true);

      expect((await w.as(w.ana).approve(approval.id)).status).toBe(403);
      expect((await w.as(w.beto).approve(approval.id)).status).toBe(403);
      // In the queue, an item of a DM she doesn't read is not even there for her.
      expect([403, 404]).toContain((await w.as(w.ana).resolve(item.id)).status);
      expect((await w.as(w.carla).approve(approval.id)).status).toBe(200);

      // Beto (an admin who doesn't own the agent) decides his own, through the queue.
      const betos = await w.ask({ requester: w.beto });
      expect([403, 404]).toContain((await w.as(w.carla).resolve(betos.item.id)).status);
      expect((await w.as(w.beto).resolve(betos.item.id)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: once the requester left, nobody decides it, the owner and admins included",
    async () => {
      const w = await world();
      const { approval, item } = await w.ask({ requester: w.carla });
      await removeMember(server.deps.db, {
        workspaceId: w.workspaceId,
        actorId: w.ana.user.id,
        target: w.carla.user.id,
        at: new Date(),
      });
      expect((await w.as(w.ana).approve(approval.id)).status).toBe(403);
      expect([403, 404]).toContain((await w.as(w.beto).resolve(item.id)).status);
      // Nobody asked: nobody decides.
      const orphan = await w.ask({ requester: null });
      expect((await w.as(w.ana).approve(orphan.approval.id)).status).toBe(403);
    },
    SERVER_TEST_MS,
  );

  test(
    "never remembered: the route refuses, and a rule left from before the agent took the role never matches",
    async () => {
      const w = await world();
      const { approval } = await w.ask({ requester: w.carla, ruleKey: "sales:follow-up" });
      const remembered = await w.as(w.carla).approve(approval.id, { remember: true });
      expect(remembered.status).toBe(400);
      expect((await body(remembered)).error.code).toBe("approval.not_rememberable");

      // The same rule matches for an ordinary agent and stops matching while that agent is the Principal Agent.
      const lia = await seedAgent(server, w.workspaceId, w.ana, { name: "Lia" });
      const at = new Date();
      const rule = { workspaceId: w.workspaceId, agentId: lia.id, tool: "post_message", key: "#general" };
      await rememberRule(server.deps.db, {
        ...rule,
        label: "#general",
        approvalId: approval.id,
        actorUserId: w.ana.user.id,
        at,
      });
      expect(await matchRule(server.deps.db, { ...rule, at })).not.toBeNull();
      await server.deps.db
        .update(schema.agents)
        .set({ isPrimary: false })
        .where(eq(schema.agents.id, w.principal.id));
      await server.deps.db.update(schema.agents).set({ isPrimary: true }).where(eq(schema.agents.id, lia.id));
      expect(await matchRule(server.deps.db, { ...rule, at })).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "an ordinary agent's approval stays its owner's",
    async () => {
      const w = await world();
      const lia = await seedAgent(server, w.workspaceId, w.ana, { name: "Lia" });
      const { approval } = await w.ask({ agentId: lia.id, requester: w.carla });
      expect((await w.as(w.carla).approve(approval.id)).status).toBe(403);
      expect((await w.as(w.ana).approve(approval.id)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );
});

describe("an approval asked outside any conversation", () => {
  test(
    "a sector's shows to its members and to admins, never to the rest of the workspace",
    async () => {
      const w = await world();
      const lia = await seedAgent(server, w.workspaceId, w.ana, { name: "Lia" });
      const { approval, item } = await w.ask({
        agentId: lia.id,
        requester: null,
        channel: null,
        sectorId: w.kitchen,
      });
      const sees = async (who: Person) => ({
        card: (await w.as(who).approvals()).some((a) => a.id === approval.id),
        queue: (await w.as(who).decisions()).some((d) => d.id === item.id),
      });
      expect(await sees(w.carla)).toEqual({ card: false, queue: false });
      expect(await sees(w.dora)).toEqual({ card: true, queue: true });
      expect(await sees(w.beto)).toEqual({ card: true, queue: true });
      // One with neither a channel nor a sector stays the workspace's.
      const loose = await w.ask({ agentId: lia.id, requester: null, channel: null, sectorId: null });
      expect((await w.as(w.carla).approvals()).some((a) => a.id === loose.approval.id)).toBe(true);
      expect((await w.as(w.carla).decisions()).some((d) => d.id === loose.item.id)).toBe(true);
    },
    SERVER_TEST_MS,
  );
});
