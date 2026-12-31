import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as T from "@vanr/contract";
import { DESK_PAUSE_REASONS } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { sql } from "drizzle-orm";
import { seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, type Person, seedWorkspace } from "../../test/seed";
import type { WorkspaceMember } from "../context";
import { HttpError } from "../http";
import type { RunningServer } from "../server";
import {
  type DeskQueuePage,
  decodeDeskQueueCursor,
  encodeDeskQueueCursor,
  listDeskConversations,
  toDeskConversation,
} from "./queue";

const { externalConversations, sectorMembers } = schema;

let server: RunningServer;

beforeAll(async () => {
  server = await startTestServer({
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await server.stop();
}, SERVER_TEST_MS);

const b64u = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

const compareAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const expectBadCursor = (cursor: string, dir: "asc" | "desc") => {
  let caught: unknown;
  try {
    decodeDeskQueueCursor(cursor, dir);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HttpError);
  const http = caught as HttpError;
  expect(http.status).toBe(400);
  expect(http.code).toBe("invalid_request");
  expect(http.params).toEqual({ field: "cursor" });
};

async function createBridge(
  admin: Person,
  w: string,
  opts: {
    platform: T.DeskPlatform;
    provider: T.DeskProvider;
    label: string;
    sectorId: string | null;
    accountRef?: string;
  },
) {
  const res = await call(admin, "POST", `${w}/desk/bridges`, {
    platform: opts.platform,
    provider: opts.provider,
    label: opts.label,
    baseUrl: `https://${opts.provider}.example`,
    apiToken: newId("tok"),
    ...(opts.provider === "instagram_meta" || opts.provider === "messenger_meta"
      ? { webhookSecret: `${newId("wh")}_${newId("sec")}`, accountRef: opts.accountRef ?? newId("acct") }
      : {}),
    ...(opts.provider === "zapi" ? { accountRef: opts.accountRef ?? newId("inst") } : {}),
    sectorId: opts.sectorId,
  });
  expect(res.status).toBe(201);
  return (res.body as { bridge: T.DeskBridge }).bridge;
}

interface ConvSeed {
  id?: string;
  bridge: T.DeskBridge;
  status: T.DeskConversationStatus;
  assignedUserId?: string | null;
  pauseReason?: T.DeskPauseReason | null;
  contactName?: string | null;
  contactHandle?: string;
  subject?: string | null;
  lastMessagePreview?: string | null;
  lastMessageAt: Date | null;
  lastMessageAtRaw?: string;
  createdAt: Date;
  createdAtRaw?: string;
}

async function seedConv(workspaceId: string, item: ConvSeed): Promise<string> {
  const id = item.id ?? newId("ecv");
  const paused = item.pauseReason ?? null;
  await server.deps.db.insert(externalConversations).values({
    id,
    workspaceId,
    bridgeId: item.bridge.id,
    platform: item.bridge.platform,
    destinationEpoch: item.bridge.destinationEpoch,
    externalKey: `key:${id}`,
    contactName: item.contactName ?? null,
    contactHandle: item.contactHandle ?? `handle-${id}`,
    subject: item.subject ?? null,
    lastMessagePreview: item.lastMessagePreview ?? null,
    status: item.status,
    assignedUserId: item.assignedUserId ?? null,
    pauseReason: paused,
    pausedAt: paused ? item.createdAt : null,
    pauseExpiresAt: paused === "human_reply" ? new Date(item.createdAt.getTime() + 3_600_000) : null,
    lastMessageAt: item.lastMessageAt,
    createdAt: item.createdAt,
    updatedAt: item.createdAt,
  });
  if (item.lastMessageAtRaw !== undefined) {
    await server.deps.db.execute(
      sql`update external_conversations set last_message_at = ${item.lastMessageAtRaw}::timestamptz where id = ${id}`,
    );
  }
  if (item.createdAtRaw !== undefined) {
    await server.deps.db.execute(
      sql`update external_conversations set created_at = ${item.createdAtRaw}::timestamptz where id = ${id}`,
    );
  }
  return id;
}

describe("desk queue cursor codec and serializer", () => {
  test("round-trips valid cursors and rejects malformed or mismatched cursors with 400", () => {
    const ascCursor = encodeDeskQueueCursor("asc", "2026-06-15T12:34:56.789Z", "ecv_abc123");
    const descCursor = encodeDeskQueueCursor("desc", "2026-06-15T12:34:56.789Z", "ecv_xyz789");

    expect(decodeDeskQueueCursor(ascCursor, "asc")).toEqual({
      v: 1,
      d: "asc",
      t: "2026-06-15T12:34:56.789Z",
      id: "ecv_abc123",
    });
    expect(decodeDeskQueueCursor(descCursor, "desc")).toEqual({
      v: 1,
      d: "desc",
      t: "2026-06-15T12:34:56.789Z",
      id: "ecv_xyz789",
    });

    expectBadCursor(ascCursor, "desc");
    expectBadCursor(descCursor, "asc");

    const malformed = [
      "",
      "   ",
      "not-base64!",
      "YWJj+/==",
      "a".repeat(257),
      Buffer.from("{bad-json", "utf8").toString("base64url"),
      b64u({ v: 2, d: "asc", t: "2026-06-15T12:34:56.789Z", id: "ecv_1" }),
      b64u({ v: 1, d: "sideways", t: "2026-06-15T12:34:56.789Z", id: "ecv_1" }),
      b64u({ v: 1, d: "asc", t: "2026-06-15T12:34:56Z", id: "ecv_1" }),
      b64u({ v: 1, d: "asc", t: "2026-02-31T00:00:00.000Z", id: "ecv_1" }),
      b64u({ v: 1, d: "asc", t: "0000-01-01T00:00:00.000Z", id: "ecv_1" }),
      b64u({ v: 1, d: "asc", t: "not-a-date", id: "ecv_1" }),
      b64u({ v: 1, d: "asc", t: "2026-06-15T12:34:56.789Z", id: "" }),
      b64u({ v: 1, d: "asc", t: "2026-06-15T12:34:56.789Z", id: "x".repeat(129) }),
      b64u({ v: 1, d: "asc", t: "2026-06-15T12:34:56.789Z", id: "ecv_1", extra: true }),
    ];
    for (const bad of malformed) {
      expectBadCursor(bad, "asc");
    }

    const validJson = b64u({ v: 1, d: "asc", t: "2026-06-15T12:34:56.789Z", id: "ecv_1" });
    expect(validJson.length % 4 === 2 || validJson.length % 4 === 3).toBe(true);
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastChar = validJson.at(-1) as string;
    const tampered = validJson.slice(0, -1) + chars[(chars.indexOf(lastChar) ^ 1) % 64];
    expectBadCursor(tampered, "asc");
  });

  test("serializes dates and strips internal fields in toDeskConversation", () => {
    const now = new Date("2026-06-15T12:00:00.000Z");
    const out = toDeskConversation({
      id: "ecv_test",
      workspaceId: "ws_hidden",
      bridgeId: "brg_1",
      platform: "whatsapp",
      destinationEpoch: 1,
      externalKey: "k",
      contactName: "Alice",
      contactHandle: "5511999999999",
      contactAvatarUrl: null,
      subject: null,
      status: "pending",
      assignedUserId: null,
      autoReplyOverride: "inherit",
      pauseReason: "handoff",
      pausedAt: now,
      pauseExpiresAt: null,
      pausedByUserId: "usr_1",
      pauseSlaAt: now,
      pauseSlaNotifiedAt: now,
      unreadCount: 2,
      inboundSeq: 9,
      bindingRevision: 4,
      automationGeneration: 3,
      lastMessageAt: null,
      lastMessagePreview: "Hi",
      createdAt: now,
      updatedAt: now,
    });
    expect("workspaceId" in out).toBe(false);
    expect("inboundSeq" in out).toBe(false);
    expect("bindingRevision" in out).toBe(false);
    expect("automationGeneration" in out).toBe(false);
    expect("pauseSlaNotifiedAt" in out).toBe(false);
    expect(out.pausedAt).toBe(now.toISOString());
    expect(out.pauseExpiresAt).toBeNull();
    expect(out.pauseSlaAt).toBe(now.toISOString());
    expect(out.lastMessageAt).toBeNull();
    expect(out.createdAt).toBe(now.toISOString());
    expect(out.updatedAt).toBe(now.toISOString());
  });

  test("rejects contradictory filters directly at service level", async () => {
    const me: WorkspaceMember = { workspaceId: "ws_1", userId: "usr_1", role: "member", handle: "usr1" };
    const cases = [
      { mine: true, unassigned: true },
      { unassigned: true, assignedUserId: "usr_2" },
      { mine: true, assignedUserId: "usr_2" },
    ];
    for (const filter of cases) {
      await expect(listDeskConversations(server.deps, me, filter)).rejects.toMatchObject({
        status: 400,
        code: "invalid_request",
      });
    }
  });
});

describe("GET /api/v1/workspaces/:workspaceId/desk/conversations queue", () => {
  test(
    "orders 55 pending conversations oldest-first with ties, sub-ms timestamps, and null lastMessageAt",
    async () => {
      const tag = newId("q55").slice(-6);
      const admin = await signedIn(server, "Admin", `q55-admin-${tag}@desk.test`);
      const { workspaceId } = await seedWorkspace(server, admin, "Queue55");
      const w = ws(workspaceId);
      const sector = await seedDeskSector(server, workspaceId, { name: "Support" });
      const bridge = await createBridge(admin, w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Queue",
        sectorId: sector,
      });

      const baseMs = Date.parse("2026-01-10T00:00:00.000Z");
      const tieIso = "2026-01-15T12:00:00.500Z";
      const tieMs = Date.parse(tieIso);
      const expected: Array<{ id: string; sortMs: number }> = [];

      const oldestId = await seedConv(workspaceId, {
        id: "ecv_pend_oldest",
        bridge,
        status: "pending",
        lastMessageAt: new Date(baseMs - 10_000_000),
        createdAt: new Date(baseMs - 10_000_000),
      });
      expected.push({ id: oldestId, sortMs: baseMs - 10_000_000 });

      const nullFallbackIds = [
        { id: "ecv_pend_null_early", ms: baseMs - 5_000_000 },
        { id: "ecv_pend_null_tie", ms: tieMs },
        { id: "ecv_pend_null_late", ms: baseMs + 40 * 60_000 },
      ];
      for (const n of nullFallbackIds) {
        const id = await seedConv(workspaceId, {
          id: n.id,
          bridge,
          status: "pending",
          lastMessageAt: null,
          createdAt: new Date(n.ms),
        });
        expected.push({ id, sortMs: n.ms });
      }

      const tieSpecs = [
        { id: "ecv_pend_tie_04", raw: "2026-01-15T12:00:00.500900Z" },
        { id: "ecv_pend_tie_01", raw: "2026-01-15T12:00:00.500100Z" },
        { id: "ecv_pend_tie_06", raw: "2026-01-15T12:00:00.500000Z" },
        { id: "ecv_pend_tie_02", raw: "2026-01-15T12:00:00.500700Z" },
        { id: "ecv_pend_tie_05", raw: "2026-01-15T12:00:00.500300Z" },
        { id: "ecv_pend_tie_03", raw: "2026-01-15T12:00:00.500500Z" },
        { id: "ecv_pend_tie_07", raw: "2026-01-15T12:00:00.500200Z" },
        { id: "ecv_pend_tie_08", raw: "2026-01-15T12:00:00.500800Z" },
      ];
      for (const t of tieSpecs) {
        const id = await seedConv(workspaceId, {
          id: t.id,
          bridge,
          status: "pending",
          lastMessageAt: new Date(tieMs),
          lastMessageAtRaw: t.raw,
          createdAt: new Date(tieMs),
        });
        expected.push({ id, sortMs: tieMs });
      }

      for (let i = 0; i < 43; i++) {
        const tsMs = baseMs + (i + 1) * 60_000;
        const id = await seedConv(workspaceId, {
          id: `ecv_pend_seq_${String(i).padStart(2, "0")}`,
          bridge,
          status: "pending",
          lastMessageAt: new Date(tsMs),
          createdAt: new Date(baseMs),
        });
        expected.push({ id, sortMs: tsMs });
      }

      expect(expected).toHaveLength(55);
      expected.sort((a, b) => a.sortMs - b.sortMs || compareAscii(a.id, b.id));
      const expectedIds = expected.map((e) => e.id);

      const page1 = await call(admin, "GET", `${w}/desk/conversations?status=pending`);
      expect(page1.status).toBe(200);
      const body1 = page1.body as DeskQueuePage;
      expect(body1.conversations).toHaveLength(50);
      expect(body1.conversations[0]?.id).toBe(oldestId);
      expect(body1.conversations.map((c) => c.id)).toEqual(expectedIds.slice(0, 50));
      expect(typeof body1.nextCursor).toBe("string");

      const page2 = await call(
        admin,
        "GET",
        `${w}/desk/conversations?status=pending&cursor=${encodeURIComponent(body1.nextCursor as string)}`,
      );
      expect(page2.status).toBe(200);
      const body2 = page2.body as DeskQueuePage;
      expect(body2.conversations.map((c) => c.id)).toEqual(expectedIds.slice(50));
      expect(body2.nextCursor).toBeNull();

      const traversed: string[] = [];
      const pageSizes: number[] = [];
      let cursor: string | null = null;
      for (let step = 0; step < 10; step++) {
        const qs = cursor
          ? `?status=pending&limit=12&cursor=${encodeURIComponent(cursor)}`
          : "?status=pending&limit=12";
        const res = await call(admin, "GET", `${w}/desk/conversations${qs}`);
        expect(res.status).toBe(200);
        const body = res.body as DeskQueuePage;
        pageSizes.push(body.conversations.length);
        traversed.push(...body.conversations.map((c) => c.id));
        cursor = body.nextCursor;
        if (cursor === null) break;
      }
      expect(cursor).toBeNull();
      expect(pageSizes).toEqual([12, 12, 12, 12, 7]);
      expect(new Set(traversed).size).toBe(55);
      expect(traversed).toEqual(expectedIds);
    },
    SERVER_TEST_MS,
  );

  test(
    "orders open, resolved, and omitted status newest-first with ties and null lastMessageAt",
    async () => {
      const tag = newId("qnd").slice(-6);
      const admin = await signedIn(server, "Admin", `qnd-admin-${tag}@desk.test`);
      const { workspaceId } = await seedWorkspace(server, admin, "QueueDesc");
      const w = ws(workspaceId);
      const sector = await seedDeskSector(server, workspaceId, { name: "Ops" });
      const bridge = await createBridge(admin, w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Desc",
        sectorId: sector,
      });

      const baseMs = Date.parse("2026-02-01T10:00:00.000Z");
      const tieMs = baseMs + 5 * 60_000;
      const items: Array<{ id: string; status: T.DeskConversationStatus; sortMs: number }> = [];

      const seedRow = async (
        id: string,
        status: T.DeskConversationStatus,
        lastMessageAt: Date | null,
        createdAt: Date,
        lastMessageAtRaw?: string,
      ) => {
        await seedConv(workspaceId, { id, bridge, status, lastMessageAt, createdAt, lastMessageAtRaw });
        items.push({ id, status, sortMs: (lastMessageAt ?? createdAt).getTime() });
      };

      await seedRow("ecv_o_01", "open", new Date(baseMs), new Date(baseMs - 10_000));
      await seedRow("ecv_o_02", "open", null, new Date(baseMs + 1 * 60_000));
      await seedRow("ecv_o_03", "open", new Date(tieMs), new Date(baseMs), "2026-02-01T10:05:00.000900Z");
      await seedRow("ecv_o_04", "open", new Date(tieMs), new Date(baseMs), "2026-02-01T10:05:00.000100Z");
      await seedRow("ecv_o_05", "open", null, new Date(tieMs));
      await seedRow("ecv_o_06", "open", new Date(baseMs + 10 * 60_000), new Date(baseMs));

      await seedRow("ecv_r_01", "resolved", new Date(baseMs + 2 * 60_000), new Date(baseMs));
      await seedRow("ecv_r_02", "resolved", new Date(tieMs), new Date(baseMs));
      await seedRow("ecv_r_03", "resolved", null, new Date(tieMs));
      await seedRow("ecv_r_04", "resolved", new Date(baseMs + 12 * 60_000), new Date(baseMs));

      await seedRow("ecv_p_01", "pending", new Date(baseMs + 3 * 60_000), new Date(baseMs));
      await seedRow("ecv_p_02", "pending", null, new Date(baseMs + 15 * 60_000));

      const collectAll = async (status: T.DeskConversationStatus | undefined, limit: number) => {
        const ids: string[] = [];
        let cursor: string | null = null;
        for (let i = 0; i < 10; i++) {
          const params = new URLSearchParams({ limit: String(limit) });
          if (status) params.set("status", status);
          if (cursor) params.set("cursor", cursor);
          const res = await call(admin, "GET", `${w}/desk/conversations?${params.toString()}`);
          expect(res.status).toBe(200);
          const body = res.body as DeskQueuePage;
          ids.push(...body.conversations.map((c) => c.id));
          cursor = body.nextCursor;
          if (cursor === null) break;
        }
        expect(cursor).toBeNull();
        return ids;
      };

      const expectedDesc = (status?: T.DeskConversationStatus) =>
        items
          .filter((item) => !status || item.status === status)
          .sort((a, b) => b.sortMs - a.sortMs || compareAscii(b.id, a.id))
          .map((item) => item.id);

      expect(await collectAll("open", 2)).toEqual(expectedDesc("open"));
      expect(await collectAll("resolved", 2)).toEqual(expectedDesc("resolved"));
      expect(await collectAll(undefined, 3)).toEqual(expectedDesc(undefined));
    },
    SERVER_TEST_MS,
  );

  test(
    "applies operational filters, enforces fail-closed sector ACL and unbound bridge hiding, and rejects invalid queries with 400",
    async () => {
      const tag = newId("qfl").slice(-6);
      const admin = await signedIn(server, "Admin", `qfl-admin-${tag}@desk.test`);
      const { workspaceId } = await seedWorkspace(server, admin, "QueueFilters");
      const memberA = await memberOf(server, workspaceId, "MemA", `qfl-a-${tag}@desk.test`);
      const memberB = await memberOf(server, workspaceId, "MemB", `qfl-b-${tag}@desk.test`);
      const w = ws(workspaceId);

      const sectorA = await seedDeskSector(server, workspaceId, { name: "Sector A" });
      const sectorB = await seedDeskSector(server, workspaceId, { name: "Sector B" });
      await server.deps.db.insert(sectorMembers).values([
        { workspaceId, sectorId: sectorA, userId: memberA.user.id },
        { workspaceId, sectorId: sectorB, userId: memberB.user.id },
      ]);

      const brgWaA = await createBridge(admin, w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA A",
        sectorId: sectorA,
      });
      const brgIgB = await createBridge(admin, w, {
        platform: "instagram",
        provider: "instagram_meta",
        label: "IG B",
        sectorId: sectorB,
      });
      const brgUnbound = await createBridge(admin, w, {
        platform: "whatsapp",
        provider: "zapi",
        label: "Unbound",
        sectorId: null,
      });

      const t = (offset: number) => new Date(Date.parse("2026-03-01T12:00:00.000Z") + offset * 60_000);

      const cHuman = await seedConv(workspaceId, {
        id: "ecv_f_human",
        bridge: brgWaA,
        status: "pending",
        assignedUserId: memberA.user.id,
        pauseReason: "human_reply",
        contactName: "Maria Silva",
        contactHandle: "5511888811111",
        subject: "Quote Request",
        lastMessagePreview: "Need pricing 100%_raw\\path",
        lastMessageAt: t(1),
        createdAt: t(1),
      });
      const cHandoff = await seedConv(workspaceId, {
        id: "ecv_f_handoff",
        bridge: brgWaA,
        status: "pending",
        assignedUserId: null,
        pauseReason: "handoff",
        contactName: "Joao Souza",
        contactHandle: "5511777722222",
        subject: "Escalated billing",
        lastMessagePreview: "Plain message",
        lastMessageAt: t(2),
        createdAt: t(2),
      });
      const cTakeover = await seedConv(workspaceId, {
        id: "ecv_f_takeover",
        bridge: brgIgB,
        status: "open",
        assignedUserId: memberA.user.id,
        pauseReason: "takeover",
        contactName: "Ana Paula",
        contactHandle: "ig_ana_paula",
        subject: "VIP thread",
        lastMessagePreview: "Hello from Instagram",
        lastMessageAt: t(3),
        createdAt: t(3),
      });
      const cOperator = await seedConv(workspaceId, {
        id: "ecv_f_operator",
        bridge: brgIgB,
        status: "open",
        assignedUserId: memberB.user.id,
        pauseReason: "operator",
        contactName: "Carlos Lima",
        contactHandle: "ig_carlos",
        subject: "Operator hold",
        lastMessagePreview: "Paused manually",
        lastMessageAt: t(4),
        createdAt: t(4),
      });
      const cUnbound = await seedConv(workspaceId, {
        id: "ecv_f_unbound",
        bridge: brgUnbound,
        status: "pending",
        assignedUserId: memberA.user.id,
        pauseReason: null,
        contactName: "Ghost Contact",
        contactHandle: "5511666633333",
        subject: "No sector",
        lastMessagePreview: "Should stay hidden from non-admins",
        lastMessageAt: t(5),
        createdAt: t(5),
      });

      const listIds = async (who: Person, query: string) => {
        const res = await call(who, "GET", `${w}/desk/conversations${query}`);
        expect(res.status).toBe(200);
        const body = res.body as DeskQueuePage;
        return body.conversations.map((c) => c.id);
      };

      expect(await listIds(memberA, "?mine=true")).toEqual([cTakeover, cHuman]);
      expect(await listIds(memberA, "?mine=false")).toEqual([cTakeover, cHandoff, cHuman]);
      expect(await listIds(admin, "?unassigned=true")).toEqual([cHandoff]);
      expect(await listIds(admin, `?assignedUserId=${memberB.user.id}`)).toEqual([cOperator]);
      expect(await listIds(admin, `?assignedUserId=${memberA.user.id}`)).toEqual([
        cUnbound,
        cTakeover,
        cHuman,
      ]);

      for (const reason of DESK_PAUSE_REASONS) {
        const expectedByReason: Record<T.DeskPauseReason, string[]> = {
          human_reply: [cHuman],
          handoff: [cHandoff],
          takeover: [cTakeover],
          operator: [cOperator],
        };
        expect(await listIds(admin, `?pauseReason=${reason}`)).toEqual(expectedByReason[reason]);
      }

      expect(await listIds(admin, "?platform=instagram")).toEqual([cOperator, cTakeover]);
      expect(await listIds(admin, `?bridgeId=${brgWaA.id}`)).toEqual([cHandoff, cHuman]);
      expect(await listIds(admin, `?bridgeId=${brgUnbound.id}`)).toEqual([cUnbound]);
      expect(await listIds(memberA, `?bridgeId=${brgUnbound.id}`)).toEqual([]);

      expect(await listIds(admin, "?q=maria")).toEqual([cHuman]);
      expect(await listIds(admin, "?q=ig_carlos")).toEqual([cOperator]);
      expect(await listIds(admin, "?q=billing")).toEqual([cHandoff]);
      expect(await listIds(admin, `?q=${encodeURIComponent("100%_raw\\path")}`)).toEqual([cHuman]);
      expect(await listIds(admin, `?q=${encodeURIComponent("%")}`)).toEqual([cHuman]);
      expect(await listIds(admin, `?q=${encodeURIComponent("\\")}`)).toEqual([cHuman]);

      expect(
        await listIds(
          admin,
          `?status=pending&platform=whatsapp&sectorId=${sectorA}&unassigned=true&pauseReason=handoff&q=billing`,
        ),
      ).toEqual([cHandoff]);

      expect(await listIds(admin, `?sectorId=${sectorB}`)).toEqual([cOperator, cTakeover]);
      expect(await listIds(memberA, `?sectorId=${sectorB}`)).toEqual([cTakeover]);
      expect(await listIds(memberB, `?sectorId=${sectorA}`)).toEqual([]);

      const cUnassignedB = await seedConv(workspaceId, {
        id: "ecv_f_secb_only",
        bridge: brgIgB,
        status: "open",
        assignedUserId: null,
        lastMessageAt: t(6),
        createdAt: t(6),
      });
      expect(await listIds(memberA, `?sectorId=${sectorB}&unassigned=true`)).toEqual([]);
      expect(await listIds(admin, `?sectorId=${sectorB}&unassigned=true`)).toEqual([cUnassignedB]);

      const pendingPage = await call(admin, "GET", `${w}/desk/conversations?status=pending&limit=1`);
      expect(pendingPage.status).toBe(200);
      const pendingCursor = (pendingPage.body as DeskQueuePage).nextCursor as string;
      expect(typeof pendingCursor).toBe("string");

      const openPage = await call(admin, "GET", `${w}/desk/conversations?status=open&limit=1`);
      expect(openPage.status).toBe(200);
      const openCursor = (openPage.body as DeskQueuePage).nextCursor as string;
      expect(typeof openCursor).toBe("string");

      const badQueries = [
        "?mine=true&unassigned=true",
        `?unassigned=true&assignedUserId=${memberA.user.id}`,
        `?mine=true&assignedUserId=${memberA.user.id}`,
        "?pauseReason=invalid",
        "?status=archived",
        "?platform=telegram",
        "?mine=yes",
        "?unassigned=1",
        "?limit=",
        "?limit=abc",
        "?limit=1.5",
        "?cursor=",
        "?cursor=garbage!!!",
        `?cursor=${encodeURIComponent(b64u({ bad: true }))}`,
        `?cursor=${encodeURIComponent(b64u({ v: 2, d: "desc", t: "2026-03-01T12:00:00.000Z", id: "ecv_1" }))}`,
        `?cursor=${encodeURIComponent(b64u({ v: 1, d: "desc", t: "2026-02-31T00:00:00.000Z", id: "ecv_1" }))}`,
        `?cursor=${encodeURIComponent(b64u({ v: 1, d: "desc", t: "0000-01-01T00:00:00.000Z", id: "ecv_1" }))}`,
        `?status=open&cursor=${encodeURIComponent(pendingCursor)}`,
        `?status=resolved&cursor=${encodeURIComponent(pendingCursor)}`,
        `?cursor=${encodeURIComponent(pendingCursor)}`,
        `?status=pending&cursor=${encodeURIComponent(openCursor)}`,
      ];
      for (const qs of badQueries) {
        const res = await call(admin, "GET", `${w}/desk/conversations${qs}`);
        expect(res.status).toBe(400);
      }

      for (const qs of ["?limit=0", "?limit=-5"]) {
        const res = await call(admin, "GET", `${w}/desk/conversations${qs}`);
        expect(res.status).toBe(200);
        const body = res.body as DeskQueuePage;
        expect(body.conversations).toHaveLength(1);
        expect(typeof body.nextCursor).toBe("string");
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "clamps large integer limit values to 200",
    async () => {
      const tag = newId("qcl").slice(-6);
      const admin = await signedIn(server, "Admin", `qcl-admin-${tag}@desk.test`);
      const { workspaceId } = await seedWorkspace(server, admin, "QueueClamp");
      const w = ws(workspaceId);
      const sector = await seedDeskSector(server, workspaceId, { name: "Clamp" });
      const bridge = await createBridge(admin, w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Clamp",
        sectorId: sector,
      });
      const baseMs = Date.parse("2026-04-01T00:00:00.000Z");
      await server.deps.db.insert(externalConversations).values(
        Array.from({ length: 205 }, (_, i) => {
          const id = `ecv_clamp_${String(i).padStart(3, "0")}`;
          const at = new Date(baseMs + i * 1000);
          return {
            id,
            workspaceId,
            bridgeId: bridge.id,
            platform: bridge.platform,
            destinationEpoch: bridge.destinationEpoch,
            externalKey: `key:${id}`,
            contactHandle: `handle-${id}`,
            status: "open" as const,
            lastMessageAt: at,
            createdAt: at,
            updatedAt: at,
          };
        }),
      );
      for (const qs of ["?limit=201", "?limit=250"]) {
        const res = await call(admin, "GET", `${w}/desk/conversations${qs}`);
        expect(res.status).toBe(200);
        const body = res.body as DeskQueuePage;
        expect(body.conversations).toHaveLength(200);
        expect(typeof body.nextCursor).toBe("string");
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "emits sector.updated for the previous sector without sending desk.bridge_updated to former sector members on rebind or unbind",
    async () => {
      const tag = newId("qre").slice(-6);
      const admin = await signedIn(server, "Admin", `qre-admin-${tag}@desk.test`);
      const { workspaceId } = await seedWorkspace(server, admin, "QueueRebind");
      const memberA = await memberOf(server, workspaceId, "MemA", `qre-a-${tag}@desk.test`);
      const memberB = await memberOf(server, workspaceId, "MemB", `qre-b-${tag}@desk.test`);
      const memberC = await memberOf(server, workspaceId, "MemC", `qre-c-${tag}@desk.test`);
      const w = ws(workspaceId);
      const sectorA = await seedDeskSector(server, workspaceId, { name: "Sector A" });
      const sectorB = await seedDeskSector(server, workspaceId, { name: "Sector B" });
      const sectorC = await seedDeskSector(server, workspaceId, { name: "Sector C" });
      await server.deps.db.insert(sectorMembers).values([
        { workspaceId, sectorId: sectorA, userId: memberA.user.id },
        { workspaceId, sectorId: sectorB, userId: memberB.user.id },
        { workspaceId, sectorId: sectorC, userId: memberC.user.id },
      ]);
      const bridge = await createBridge(admin, w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Rebind",
        sectorId: null,
      });

      const deliveredToUser: Array<{ workspaceId: string; userId: string; type: string }> = [];
      const deliveredToWorkspace: Array<{ workspaceId: string; type: string; sectorId?: string }> = [];
      const originalToUser = server.deps.hub.toUser.bind(server.deps.hub);
      const originalToWorkspace = server.deps.hub.toWorkspace.bind(server.deps.hub);
      server.deps.hub.toUser = (wsId, userId, event) => {
        deliveredToUser.push({ workspaceId: wsId, userId, type: event.type });
        originalToUser(wsId, userId, event);
      };
      server.deps.hub.toWorkspace = (wsId, event) => {
        deliveredToWorkspace.push({
          workspaceId: wsId,
          type: event.type,
          ...("sectorId" in event && typeof event.sectorId === "string" ? { sectorId: event.sectorId } : {}),
        });
        originalToWorkspace(wsId, event);
      };
      try {
        const bindRes = await call(admin, "PATCH", `${w}/desk/bridges/${bridge.id}`, {
          sectorId: sectorA,
        });
        expect(bindRes.status).toBe(200);
        const bindRecipients = new Set(
          deliveredToUser
            .filter((e) => e.workspaceId === workspaceId && e.type === "desk.bridge_updated")
            .map((e) => e.userId),
        );
        expect(bindRecipients.has(admin.user.id)).toBe(true);
        expect(bindRecipients.has(memberA.user.id)).toBe(true);
        expect(bindRecipients.has(memberB.user.id)).toBe(false);
        expect(bindRecipients.has(memberC.user.id)).toBe(false);
        expect(
          deliveredToWorkspace.some(
            (e) => e.workspaceId === workspaceId && e.type === "sector.updated" && e.sectorId === sectorA,
          ),
        ).toBe(true);

        deliveredToUser.length = 0;
        deliveredToWorkspace.length = 0;
        const rebindRes = await call(admin, "PATCH", `${w}/desk/bridges/${bridge.id}`, {
          sectorId: sectorB,
        });
        expect(rebindRes.status).toBe(200);
        const rebindRecipients = new Set(
          deliveredToUser
            .filter((e) => e.workspaceId === workspaceId && e.type === "desk.bridge_updated")
            .map((e) => e.userId),
        );
        expect(rebindRecipients.has(admin.user.id)).toBe(true);
        expect(rebindRecipients.has(memberB.user.id)).toBe(true);
        expect(rebindRecipients.has(memberA.user.id)).toBe(false);
        expect(rebindRecipients.has(memberC.user.id)).toBe(false);
        expect(
          deliveredToWorkspace.some(
            (e) => e.workspaceId === workspaceId && e.type === "sector.updated" && e.sectorId === sectorA,
          ),
        ).toBe(true);
        expect(
          deliveredToWorkspace.some(
            (e) => e.workspaceId === workspaceId && e.type === "sector.updated" && e.sectorId === sectorB,
          ),
        ).toBe(true);

        deliveredToUser.length = 0;
        deliveredToWorkspace.length = 0;
        const unbindRes = await call(admin, "PATCH", `${w}/desk/bridges/${bridge.id}`, {
          sectorId: null,
        });
        expect(unbindRes.status).toBe(200);
        const unbindRecipients = new Set(
          deliveredToUser
            .filter((e) => e.workspaceId === workspaceId && e.type === "desk.bridge_updated")
            .map((e) => e.userId),
        );
        expect(unbindRecipients.has(admin.user.id)).toBe(true);
        expect(unbindRecipients.has(memberB.user.id)).toBe(false);
        expect(unbindRecipients.has(memberA.user.id)).toBe(false);
        expect(unbindRecipients.has(memberC.user.id)).toBe(false);
        expect(
          deliveredToWorkspace.some(
            (e) => e.workspaceId === workspaceId && e.type === "sector.updated" && e.sectorId === sectorB,
          ),
        ).toBe(true);

        await call(admin, "PATCH", `${w}/desk/bridges/${bridge.id}`, { sectorId: sectorA });
        deliveredToUser.length = 0;
        deliveredToWorkspace.length = 0;
        const deleteRes = await call(admin, "DELETE", `${w}/desk/bridges/${bridge.id}`);
        expect(deleteRes.status).toBe(204);
        const deleteRecipients = new Set(
          deliveredToUser
            .filter((e) => e.workspaceId === workspaceId && e.type === "desk.bridge_updated")
            .map((e) => e.userId),
        );
        expect(deleteRecipients.has(admin.user.id)).toBe(true);
        expect(deleteRecipients.has(memberA.user.id)).toBe(true);
        expect(deleteRecipients.has(memberB.user.id)).toBe(false);
        expect(deleteRecipients.has(memberC.user.id)).toBe(false);
        expect(
          deliveredToWorkspace.some(
            (e) => e.workspaceId === workspaceId && e.type === "sector.updated" && e.sectorId === sectorA,
          ),
        ).toBe(true);
      } finally {
        server.deps.hub.toUser = originalToUser;
        server.deps.hub.toWorkspace = originalToWorkspace;
      }
    },
    SERVER_TEST_MS,
  );
});
