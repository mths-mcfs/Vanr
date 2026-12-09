// The desk answers for its bridge's sector alone (#287 PR-5), through the real server's routes, bus and desk binding on
// PGlite (only the model provider is scripted): a bridge with no agent replies to a customer on the sector's desk model
// and bills the sector with no agent, a draft runs on the sector, and the bridge keeps answering only on the authority
// of the admin who set it up (S6).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import { recoverPendingDeskDeliveries } from "../src/integrations/desk-bridges";
import { resetDeskRuntimeForTest } from "../src/integrations/desk-compiler";
import type { RunningServer } from "../src/server";
import { type ScriptedDesk, scriptedDesk } from "./desk-kit";
import { deskWorld, messageRow, pendingReply } from "./desk-runtime-scenarios";
import { SERVER_TEST_MS, settle, startTestServer } from "./harness";
import { call } from "./route-calls";

const { members, runs, sectors, usageLines } = schema;

let server: RunningServer;
const model: ScriptedDesk = scriptedDesk();
const sent: string[] = [];

beforeAll(async () => {
  server = await startServer();
}, SERVER_TEST_MS);
afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

function startServer() {
  const fetchExternal: typeof fetch = Object.assign(
    async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(String(init?.body ?? ""));
      return Response.json({ ok: true });
    },
    { preconnect: () => {} },
  );
  return startTestServer({
    fetchExternal,
    modelProvider: model.provider,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
}

type World = Awaited<ReturnType<typeof deskWorld>>;

const setProfile = (world: World, profile: Record<string, string>) =>
  server.deps.db.update(sectors).set({ executionProfile: profile }).where(eq(sectors.id, world.sectorId));
const setCreatorRole = (world: World, role: "owner" | "member") =>
  server.deps.db
    .update(members)
    .set({ role })
    .where(and(eq(members.workspaceId, world.workspaceId), eq(members.userId, world.admin.user.id)));
const removeCreator = (world: World) =>
  server.deps.db
    .delete(members)
    .where(and(eq(members.workspaceId, world.workspaceId), eq(members.userId, world.admin.user.id)));
const deskConfig = (extra: Record<string, unknown> = {}) => ({
  deskConfig: { debounceMs: 0, tools: ["save_lead_field", "trigger_sector_process"], ...extra },
});

describe("a bridge with no agent answers for its sector", () => {
  test(
    "it replies to the customer on the bridge's model, then the sector's fast model, then its model, and bills the sector with no agent",
    async () => {
      const world = await deskWorld(server, model);
      expect((await world.bridgeRow())?.agentId).toBeNull();
      const turn = async (text: string) => {
        const before = model.requests.length;
        await world.post(`[[reply:${text}]]`);
        await settle(server);
        return model.requests.slice(before).map((r) => r.model);
      };

      expect(await turn("Default")).toEqual(["claude-haiku-5-5"]);
      await setProfile(world, { model: "claude-opus-5-5" });
      expect(await turn("Profile model")).toEqual(["claude-opus-5-5"]);
      await setProfile(world, { model: "claude-opus-5-5", fastModel: "claude-sonnet-5-5" });
      expect(await turn("Fast model")).toEqual(["claude-sonnet-5-5"]);
      expect((await world.patch(deskConfig({ model: "claude-opus-5-5" }))).status).toBe(200);
      expect(await turn("Bridge model")).toEqual(["claude-opus-5-5"]);
      expect((await world.patch(deskConfig({ model: "not-a-model" }))).status).toBe(400);

      const replies = await world.outbound();
      expect(replies.map((r) => [r.body, r.senderType, r.senderId, r.senderName, r.deliveryStatus])).toEqual(
        ["Default", "Profile model", "Fast model", "Bridge model"].map((body) => [
          body,
          "agent",
          null,
          "Sales",
          "sent",
        ]),
      );
      const lines = await server.deps.db
        .select()
        .from(usageLines)
        .where(eq(usageLines.sectorId, world.sectorId));
      expect(lines.map((l) => l.model).sort()).toEqual(
        ["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5-5"].sort(),
      );
      expect(lines.every((l) => l.agentId === null)).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "only the sector's members and workspace admins draft: an outsider gets 403 before any model call or reservation",
    async () => {
      const world = await deskWorld(server, model);
      const res = await world.post("[[reply:Hello]]");
      await settle(server);
      const conv = `${world.w}/desk/conversations/${res.body.conversationId as string}`;
      const ledger = server.deps.ledger;
      const reserve = ledger.reserve.bind(ledger);
      const reserved: (string | null | undefined)[] = [];
      ledger.reserve = (input) => {
        reserved.push(input.sectorId);
        return reserve(input);
      };
      try {
        const asked = model.requests.length;
        const outsider = await call(world.member, "POST", `${conv}/draft`, { instruction: "Be brief" });
        expect([outsider.status, outsider.body.error?.code]).toEqual([403, "forbidden"]);
        expect([model.requests.length - asked, reserved]).toEqual([0, []]);

        const admin = await call(world.admin, "POST", `${conv}/draft`, { instruction: "Be brief" });
        expect(admin.status).toBe(200);
        await world.joinSector(world.member);
        const member = await call(world.member, "POST", `${conv}/draft`, { instruction: "Be brief" });
        expect(member.status).toBe(200);
        expect(reserved).toEqual([world.sectorId, world.sectorId]);
      } finally {
        ledger.reserve = reserve;
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "an operator's draft runs on the bridge's sector with no agent, and a paused sector drafts nothing",
    async () => {
      const world = await deskWorld(server, model);
      await world.joinSector(world.member);
      const res = await world.post("[[reply:Hello]]");
      await settle(server);
      const conv = `${world.w}/desk/conversations/${res.body.conversationId as string}`;
      const drafted = await call(world.member, "POST", `${conv}/draft`, { instruction: "Be brief" });
      expect([drafted.status, drafted.body.draft?.agentId]).toEqual([200, null]);
      const [run] = await server.deps.db.select().from(runs).where(eq(runs.id, drafted.body.draft.runId));
      expect(run).toMatchObject({ agentId: null, sectorId: world.sectorId });

      await server.deps.db
        .update(sectors)
        .set({ status: "paused", pausedAt: new Date() })
        .where(eq(sectors.id, world.sectorId));
      const paused = await call(world.member, "POST", `${conv}/draft`, { instruction: "Be brief" });
      expect([paused.status, paused.body.error?.code]).toEqual([409, "desk.sector_paused"]);
    },
    SERVER_TEST_MS,
  );
});

describe("a stopped sector admits no turn", () => {
  for (const stop of ["paused", "archived"] as const) {
    test(
      `a bridge on a ${stop} sector starts no turn: the sector's provider is not even looked up`,
      async () => {
        const world = await deskWorld(server, model);
        await server.deps.db
          .update(sectors)
          .set(stop === "paused" ? { status: "paused", pausedAt: new Date() } : { archivedAt: new Date() })
          .where(eq(sectors.id, world.sectorId));
        // The turn never even looks up the sector's provider; the later fences (the reservation, the save) would
        // also stop it, but only after the work.
        const lookups: string[] = [];
        const runtime = server.deps.runtime;
        const lookup = runtime.providerForSector.bind(runtime);
        runtime.providerForSector = (workspaceId, sectorId, m) => {
          lookups.push(sectorId);
          return lookup(workspaceId, sectorId, m);
        };
        try {
          await world.post("[[reply:Stopped]]");
          await settle(server);
        } finally {
          runtime.providerForSector = lookup;
        }
        expect(lookups).toEqual([]);
        expect(world.asked()).toHaveLength(0);
        expect(await world.outbound()).toHaveLength(0);
      },
      SERVER_TEST_MS,
    );
  }
});

describe("the creator's authority (S6)", () => {
  for (const loss of ["demoted", "removed"] as const) {
    test(
      `a bridge whose creating admin was ${loss} stops answering: no turn starts, and a reply already saved is not sent`,
      async () => {
        const world = await deskWorld(server, model);
        const pending = await pendingReply(server, world, `Saved ${world.tag}`);
        if (loss === "demoted") await setCreatorRole(world, "member");
        else await removeCreator(world);

        await world.post("[[reply:Should not go]]");
        await settle(server);
        expect(world.asked()).toHaveLength(0);

        await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
        await settle(server);
        const row = await messageRow(server, pending.messageId);
        expect([row?.deliveryStatus, row?.deliveryError]).toEqual(["revoked", "creator_unauthorized"]);
        expect(sent.some((b) => b.includes(`Saved ${world.tag}`) || b.includes("Should not go"))).toBe(false);
      },
      SERVER_TEST_MS,
    );
  }

  test(
    "the same bridge answers again once its creator is an admin again",
    async () => {
      const world = await deskWorld(server, model);
      await setCreatorRole(world, "member");
      await world.post("[[reply:Held]]");
      await settle(server);
      expect(world.asked()).toHaveLength(0);
      await setCreatorRole(world, "owner");
      await world.post("[[reply:Back]]");
      await settle(server);
      expect(world.asked()).toHaveLength(1);
      expect((await world.outbound()).map((r) => [r.body, r.deliveryStatus])).toEqual([["Back", "sent"]]);
    },
    SERVER_TEST_MS,
  );
});
