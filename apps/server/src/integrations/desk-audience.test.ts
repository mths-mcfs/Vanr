import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type * as T from "@vanr/contract";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import type { AsyncRateLimitStore, RateLimitWindow } from "../rate-limit";
import {
  type AudienceDenyReason,
  checkOpenDailyContactCap,
  checkOpenSenderRateLimit,
  DEFAULT_OPEN_MAX_MSGS_PER_CONTACT_PER_MIN,
  DEFAULT_OPEN_MAX_NEW_CONTACTS_PER_DAY,
  deskOpenPolicyBody,
  evaluateAudienceGate,
  MAX_ALLOWLIST_ENTRIES,
  MAX_BLOCKLIST_ENTRIES,
  MAX_OPEN_MSGS_PER_CONTACT_PER_MIN,
  MAX_OPEN_NEW_CONTACTS_PER_DAY,
  matchesSenderList,
  normAudienceList,
  normAudienceSender,
  resetDeskAudienceLimitersForTest,
  resolveOpenPolicy,
  shouldPauseOnHumanReply,
} from "./desk-audience";

const { externalBridges, externalConversations, workspaces } = schema;

describe("deskOpenPolicyBody and SSOT constants", () => {
  test("exports the expected SSOT bounds and defaults", () => {
    expect(MAX_ALLOWLIST_ENTRIES).toBe(200);
    expect(MAX_BLOCKLIST_ENTRIES).toBe(500);
    expect(DEFAULT_OPEN_MAX_MSGS_PER_CONTACT_PER_MIN).toBe(10);
    expect(MAX_OPEN_MSGS_PER_CONTACT_PER_MIN).toBe(120);
    expect(DEFAULT_OPEN_MAX_NEW_CONTACTS_PER_DAY).toBe(100);
    expect(MAX_OPEN_NEW_CONTACTS_PER_DAY).toBe(10_000);
  });

  test.each([
    {},
    { maxMessagesPerContactPerMin: 1, maxNewContactsPerDay: 1, pauseOnHumanReply: false },
    {
      maxMessagesPerContactPerMin: MAX_OPEN_MSGS_PER_CONTACT_PER_MIN,
      maxNewContactsPerDay: MAX_OPEN_NEW_CONTACTS_PER_DAY,
      pauseOnHumanReply: true,
    },
  ])("accepts valid policy %p", (input) => {
    expect(deskOpenPolicyBody.safeParse(input).success).toBe(true);
  });

  test.each([
    { maxMessagesPerContactPerMin: 0 },
    { maxMessagesPerContactPerMin: -1 },
    { maxMessagesPerContactPerMin: 1.5 },
    { maxMessagesPerContactPerMin: MAX_OPEN_MSGS_PER_CONTACT_PER_MIN + 1 },
    { maxNewContactsPerDay: 0 },
    { maxNewContactsPerDay: 2.2 },
    { maxNewContactsPerDay: MAX_OPEN_NEW_CONTACTS_PER_DAY + 1 },
    { pauseOnHumanReply: "yes" },
    { extra: true },
  ])("rejects out-of-contract policy %p", (input) => {
    expect(deskOpenPolicyBody.safeParse(input).success).toBe(false);
  });
});

describe("sender normalization and matching", () => {
  test.each([
    ["", false, ""],
    ["   ", false, ""],
    ["@s.whatsapp.net", false, ""],
    ["@c.us", false, ""],
    ["  5511999990000@S.WHATSAPP.NET  ", false, "5511999990000"],
    ["5511999990000@c.us", false, "5511999990000"],
    ["+55 (11) 99999-0000", false, "5511999990000"],
    ["Alice@Example.COM", false, "alice@example.com"],
    ["123-456", false, "123-456"],
    ["AbC-1234567", false, "abc-1234567"],
    ["  Room-AbC  ", true, "Room-AbC"],
    ["Alice@Example.COM", true, "Alice@Example.COM"],
    ["Alice@s.whatsapp.net", true, "Alice@s.whatsapp.net"],
    ["   ", true, ""],
  ] as const)("normAudienceSender(%p, %p) -> %p", (raw, preserveCase, expected) => {
    expect(normAudienceSender(raw, preserveCase)).toBe(expected);
  });

  test("normAudienceList deduplicates by normalized key and drops empty entries", () => {
    expect(normAudienceList(undefined)).toEqual([]);
    expect(
      normAudienceList([
        "  ",
        "@s.whatsapp.net",
        "+55 (11) 99999-0000",
        "5511999990000@s.whatsapp.net",
        "Alice@Example.com",
        "alice@example.com",
      ]),
    ).toEqual(["+55 (11) 99999-0000", "Alice@Example.com"]);
    expect(normAudienceList(["  Room-A  ", "Room-A", "room-a", ""], true)).toEqual(["Room-A", "room-a"]);
  });

  test("matchesSenderList honors preserveCase and fails closed on blank input", () => {
    const list = ["+55 (11) 99999-0000", "Alice@Example.COM", "Room-A"];
    expect(matchesSenderList(list, "5511999990000@c.us")).toBe(true);
    expect(matchesSenderList(list, "alice@example.com")).toBe(true);
    expect(matchesSenderList(list, "room-a")).toBe(true);
    expect(matchesSenderList(list, "")).toBe(false);
    expect(matchesSenderList(list, "@s.whatsapp.net")).toBe(false);
    expect(matchesSenderList(list, "Room-A", true)).toBe(true);
    expect(matchesSenderList(list, "room-a", true)).toBe(false);
    expect(matchesSenderList(list, "alice@example.com", true)).toBe(false);
  });
});

describe("policy resolution and pauseOnHumanReply", () => {
  test("resolveOpenPolicy fills defaults for missing config or fields", () => {
    expect(resolveOpenPolicy(undefined)).toEqual({
      maxMessagesPerContactPerMin: 10,
      maxNewContactsPerDay: 100,
      pauseOnHumanReply: true,
    });
    expect(resolveOpenPolicy(null)).toEqual({
      maxMessagesPerContactPerMin: 10,
      maxNewContactsPerDay: 100,
      pauseOnHumanReply: true,
    });
    expect(
      resolveOpenPolicy({ openPolicy: { maxMessagesPerContactPerMin: 25, pauseOnHumanReply: false } }),
    ).toEqual({
      maxMessagesPerContactPerMin: 25,
      maxNewContactsPerDay: 100,
      pauseOnHumanReply: false,
    });
  });

  test.each([
    ["allowlist", {}, false],
    ["allowlist", { openPolicy: { pauseOnHumanReply: true } }, true],
    ["allowlist", { openPolicy: { pauseOnHumanReply: false } }, false],
    ["open", {}, true],
    ["open", { openPolicy: { pauseOnHumanReply: false } }, false],
    ["open", { openPolicy: { pauseOnHumanReply: true } }, true],
  ] as const)("shouldPauseOnHumanReply(%p, %p) -> %p", (audienceMode, deskConfig, expected) => {
    expect(shouldPauseOnHumanReply({ audienceMode, deskConfig })).toBe(expected);
  });
});

describe("evaluateAudienceGate", () => {
  type GateCase = {
    name: string;
    audienceMode: T.DeskAudienceMode;
    provider?: T.DeskProvider;
    allowlist?: string[];
    blocklist?: string[];
    target: string;
    isGroup: boolean;
    expected: { ok: true } | { ok: false; reason: AudienceDenyReason };
  };

  test.each<GateCase>([
    {
      name: "empty sender fails closed in allowlist mode",
      audienceMode: "allowlist",
      target: "  ",
      isGroup: false,
      expected: { ok: false, reason: "invalid_sender" },
    },
    {
      name: "bare whatsapp suffix fails closed in open mode",
      audienceMode: "open",
      target: "@s.whatsapp.net",
      isGroup: false,
      expected: { ok: false, reason: "invalid_sender" },
    },
    {
      name: "blocklist overrides allowlist in allowlist mode",
      audienceMode: "allowlist",
      allowlist: ["+55 (11) 99999-0000"],
      blocklist: ["5511999990000@s.whatsapp.net"],
      target: "5511999990000@c.us",
      isGroup: false,
      expected: { ok: false, reason: "sender_blocked" },
    },
    {
      name: "blocklist overrides open mode for direct contact",
      audienceMode: "open",
      blocklist: ["5511999990000"],
      target: "+55 (11) 99999-0000",
      isGroup: false,
      expected: { ok: false, reason: "sender_blocked" },
    },
    {
      name: "blocklist overrides allowlisted group in open mode",
      audienceMode: "open",
      allowlist: ["120363000000@g.us"],
      blocklist: ["120363000000@g.us"],
      target: "120363000000@g.us",
      isGroup: true,
      expected: { ok: false, reason: "sender_blocked" },
    },
    {
      name: "allowlist mode allows listed direct sender",
      audienceMode: "allowlist",
      allowlist: ["Alice@Example.com"],
      target: "alice@example.com",
      isGroup: false,
      expected: { ok: true },
    },
    {
      name: "allowlist mode denies unlisted direct sender",
      audienceMode: "allowlist",
      allowlist: ["5511999990001"],
      target: "5511999990002",
      isGroup: false,
      expected: { ok: false, reason: "sender_not_allowlisted" },
    },
    {
      name: "allowlist mode denies unlisted group",
      audienceMode: "allowlist",
      target: "120363000000@g.us",
      isGroup: true,
      expected: { ok: false, reason: "group_chat_not_allowlisted" },
    },
    {
      name: "open mode allows unknown unblocked direct sender",
      audienceMode: "open",
      target: "5511888887777@s.whatsapp.net",
      isGroup: false,
      expected: { ok: true },
    },
    {
      name: "open mode denies group absent from allowlist",
      audienceMode: "open",
      target: "120363000000@g.us",
      isGroup: true,
      expected: { ok: false, reason: "group_chat_not_allowlisted" },
    },
    {
      name: "open mode allows explicitly allowlisted unblocked group",
      audienceMode: "open",
      allowlist: ["120363000000@g.us"],
      target: "120363000000@g.us",
      isGroup: true,
      expected: { ok: true },
    },
    {
      name: "plugin_adapter matches allowlist case-sensitively",
      audienceMode: "allowlist",
      provider: "plugin_adapter",
      allowlist: ["plugin:Room-A"],
      target: "plugin:room-a",
      isGroup: false,
      expected: { ok: false, reason: "sender_not_allowlisted" },
    },
    {
      name: "plugin_adapter matches blocklist case-sensitively in open mode",
      audienceMode: "open",
      provider: "plugin_adapter",
      blocklist: ["plugin:Room-A"],
      target: "plugin:room-a",
      isGroup: false,
      expected: { ok: true },
    },
    {
      name: "plugin_adapter blocks exact-case match in open mode",
      audienceMode: "open",
      provider: "plugin_adapter",
      blocklist: ["plugin:Room-A"],
      target: "plugin:Room-A",
      isGroup: false,
      expected: { ok: false, reason: "sender_blocked" },
    },
    {
      name: "unknown audience mode fails closed",
      audienceMode: "unexpected" as T.DeskAudienceMode,
      target: "5511999990000",
      isGroup: false,
      expected: { ok: false, reason: "sender_not_allowlisted" },
    },
  ])("$name", ({ audienceMode, provider, allowlist, blocklist, target, isGroup, expected }) => {
    const result = evaluateAudienceGate(
      {
        audienceMode,
        provider: provider ?? "uazapi",
        allowlistJson: allowlist ?? [],
        blocklistJson: blocklist ?? [],
      },
      target,
      isGroup,
    );
    expect(result).toEqual(expected);
  });
});

describe("checkOpenSenderRateLimit", () => {
  beforeEach(() => resetDeskAudienceLimitersForTest());

  test("bypasses limiting when audienceMode is not open", async () => {
    const bridge = {
      id: "br_allow",
      audienceMode: "allowlist" as const,
      deskConfig: { openPolicy: { maxMessagesPerContactPerMin: 1 } },
    };
    const deps = { now: () => new Date("2026-12-29T12:00:00Z") };
    expect(await checkOpenSenderRateLimit(deps, bridge, "5511999990000")).toEqual({ ok: true });
    expect(await checkOpenSenderRateLimit(deps, bridge, "5511999990000")).toEqual({ ok: true });
    expect(await checkOpenSenderRateLimit(deps, bridge, "")).toEqual({ ok: true });
  });

  test("fails closed on invalid sender in open mode", async () => {
    const bridge = { id: "br_open", audienceMode: "open" as const, deskConfig: {} };
    const deps = { now: () => new Date("2026-12-29T12:00:00Z") };
    expect(await checkOpenSenderRateLimit(deps, bridge, "   ")).toEqual({
      ok: false,
      reason: "sender_rate_limited",
      retryAfterSeconds: 60,
    });
    expect(await checkOpenSenderRateLimit(deps, bridge, "@s.whatsapp.net")).toEqual({
      ok: false,
      reason: "sender_rate_limited",
      retryAfterSeconds: 60,
    });
  });

  test("enforces sliding window per bridge and normalized contact with peek and reset support", async () => {
    let nowMs = Date.parse("2026-12-29T12:00:00Z");
    const deps = { now: () => new Date(nowMs) };
    const bridgeA = {
      id: "br_a",
      audienceMode: "open" as const,
      deskConfig: { openPolicy: { maxMessagesPerContactPerMin: 2 } },
    };
    const bridgeB = {
      id: "br_b",
      audienceMode: "open" as const,
      deskConfig: { openPolicy: { maxMessagesPerContactPerMin: 2 } },
    };

    expect(await checkOpenSenderRateLimit(deps, bridgeA, "+55 (11) 99999-0000", { take: false })).toEqual({
      ok: true,
    });
    expect(await checkOpenSenderRateLimit(deps, bridgeA, "+55 (11) 99999-0000")).toEqual({ ok: true });
    expect(await checkOpenSenderRateLimit(deps, bridgeA, "5511999990000@s.whatsapp.net")).toEqual({
      ok: true,
    });
    expect(await checkOpenSenderRateLimit(deps, bridgeA, "5511999990000@c.us", { take: false })).toEqual({
      ok: false,
      reason: "sender_rate_limited",
      retryAfterSeconds: 60,
    });
    expect(await checkOpenSenderRateLimit(deps, bridgeA, "5511999990001")).toEqual({ ok: true });
    expect(await checkOpenSenderRateLimit(deps, bridgeB, "5511999990000")).toEqual({ ok: true });

    nowMs += 60_000;
    expect(await checkOpenSenderRateLimit(deps, bridgeA, "5511999990000")).toEqual({ ok: true });

    expect(await checkOpenSenderRateLimit(deps, bridgeA, "5511999990000")).toEqual({ ok: true });
    expect(await checkOpenSenderRateLimit(deps, bridgeA, "5511999990000")).toMatchObject({
      ok: false,
      reason: "sender_rate_limited",
    });
    resetDeskAudienceLimitersForTest();
    expect(await checkOpenSenderRateLimit(deps, bridgeA, "5511999990000")).toEqual({ ok: true });
  });

  test("keeps distinct-case plugin keys separate when preserveCase is true", async () => {
    const deps = { now: () => new Date("2026-12-29T12:00:00Z") };
    const bridge = {
      id: "br_plug",
      audienceMode: "open" as const,
      deskConfig: { openPolicy: { maxMessagesPerContactPerMin: 1 } },
    };
    expect(await checkOpenSenderRateLimit(deps, bridge, "Room-A", { preserveCase: true })).toEqual({
      ok: true,
    });
    expect(await checkOpenSenderRateLimit(deps, bridge, "Room-A", { preserveCase: true })).toMatchObject({
      ok: false,
      reason: "sender_rate_limited",
    });
    expect(await checkOpenSenderRateLimit(deps, bridge, "room-a", { preserveCase: true })).toEqual({
      ok: true,
    });
  });

  test("uses default maxMessagesPerContactPerMin when openPolicy is omitted", async () => {
    const deps = { now: () => new Date("2026-12-29T12:00:00Z") };
    const bridge = { id: "br_def", audienceMode: "open" as const, deskConfig: {} };
    for (let i = 0; i < DEFAULT_OPEN_MAX_MSGS_PER_CONTACT_PER_MIN; i++) {
      expect(await checkOpenSenderRateLimit(deps, bridge, "5511999990009")).toEqual({ ok: true });
    }
    expect(await checkOpenSenderRateLimit(deps, bridge, "5511999990009")).toMatchObject({
      ok: false,
      reason: "sender_rate_limited",
    });
  });

  test("delegates to shared rateLimitStore with exact key and fails closed on store errors", async () => {
    const calls: { op: "check" | "take"; key: string; now: number; window: RateLimitWindow }[] = [];
    const rateLimitStore: AsyncRateLimitStore = {
      async check(key, now, window) {
        calls.push({ op: "check", key, now, window });
        return { ok: true };
      },
      async take(key, now, window) {
        calls.push({ op: "take", key, now, window });
        return { ok: false, retryAfterSeconds: 17 };
      },
    };
    const at = new Date("2026-12-29T12:00:00Z");
    const bridge = {
      id: "br_shared",
      audienceMode: "open" as const,
      deskConfig: { openPolicy: { maxMessagesPerContactPerMin: 7 } },
    };

    expect(
      await checkOpenSenderRateLimit({ now: () => at, rateLimitStore }, bridge, "5511999990000@c.us", {
        take: false,
      }),
    ).toEqual({ ok: true });
    expect(
      await checkOpenSenderRateLimit({ now: () => at, rateLimitStore }, bridge, "+55 (11) 99999-0000"),
    ).toEqual({ ok: false, reason: "sender_rate_limited", retryAfterSeconds: 17 });
    expect(calls).toEqual([
      {
        op: "check",
        key: "desk:open:sender:br_shared:5511999990000",
        now: at.getTime(),
        window: { max: 7, windowMs: 60_000, maxBuckets: 4096 },
      },
      {
        op: "take",
        key: "desk:open:sender:br_shared:5511999990000",
        now: at.getTime(),
        window: { max: 7, windowMs: 60_000, maxBuckets: 4096 },
      },
    ]);

    const brokenStore: AsyncRateLimitStore = {
      check: async () => {
        throw new Error("store down");
      },
      take: async () => {
        throw new Error("store down");
      },
    };
    expect(
      await checkOpenSenderRateLimit({ now: () => at, rateLimitStore: brokenStore }, bridge, "5511999990000"),
    ).toEqual({ ok: false, reason: "sender_rate_limited", retryAfterSeconds: 60 });
  });
});

describe("checkOpenDailyContactCap (PGlite)", () => {
  let opened: OpenDb;
  const now = new Date("2026-12-29T12:00:00Z");
  const since = new Date(now.getTime() - 24 * 60 * 60_000);

  beforeAll(async () => {
    opened = await openDb({ kind: "pglite", dataDir: null });
    await opened.db.insert(workspaces).values([
      { id: "ws_1", name: "Primary" },
      { id: "ws_2", name: "Other" },
    ]);
    await opened.db.insert(externalBridges).values([
      {
        id: "br_open",
        workspaceId: "ws_1",
        platform: "whatsapp",
        provider: "uazapi",
        label: "Open",
        sealedSecrets: "sealed",
        webhookSecretHash: "h1",
        audienceMode: "open",
        destinationEpoch: 2,
        deskConfig: { openPolicy: { maxNewContactsPerDay: 2 } },
      },
      {
        id: "br_other",
        workspaceId: "ws_1",
        platform: "whatsapp",
        provider: "uazapi",
        label: "Other bridge",
        sealedSecrets: "sealed",
        webhookSecretHash: "h2",
        audienceMode: "open",
        destinationEpoch: 2,
        deskConfig: { openPolicy: { maxNewContactsPerDay: 2 } },
      },
      {
        id: "br_ws2",
        workspaceId: "ws_2",
        platform: "whatsapp",
        provider: "uazapi",
        label: "Other ws",
        sealedSecrets: "sealed",
        webhookSecretHash: "h3",
        audienceMode: "open",
        destinationEpoch: 2,
        deskConfig: { openPolicy: { maxNewContactsPerDay: 2 } },
      },
      {
        id: "br_allow",
        workspaceId: "ws_1",
        platform: "whatsapp",
        provider: "uazapi",
        label: "Allowlist",
        sealedSecrets: "sealed",
        webhookSecretHash: "h4",
        audienceMode: "allowlist",
        destinationEpoch: 1,
        deskConfig: { openPolicy: { maxNewContactsPerDay: 1 } },
      },
    ]);
  }, 30_000);

  afterAll(() => opened?.close());

  beforeEach(async () => {
    await opened.db.delete(externalConversations);
  });

  async function seedConv(
    id: string,
    workspaceId: string,
    bridgeId: string,
    destinationEpoch: number,
    createdAt: Date,
  ) {
    const conv = {
      id,
      workspaceId,
      bridgeId,
      platform: "whatsapp" as const,
      destinationEpoch,
      externalKey: `chat:${id}`,
      contactHandle: id,
      createdAt,
      updatedAt: createdAt,
    };
    await opened.db.insert(externalConversations).values(conv);
    return { id: conv.id, createdAt: conv.createdAt };
  }

  test("allows contacts 1..N across repeated checks, caps N+1, and exempts contacts older than 24h", async () => {
    const bridge = {
      id: "br_open",
      workspaceId: "ws_1",
      destinationEpoch: 2,
      audienceMode: "open" as const,
      deskConfig: { openPolicy: { maxNewContactsPerDay: 2 } },
    };

    const old = await seedConv("c_old", "ws_1", "br_open", 2, new Date(since.getTime() - 1));
    await seedConv("c_prev_epoch", "ws_1", "br_open", 1, new Date(now.getTime() - 60_000));
    await seedConv("c_other_br", "ws_1", "br_other", 2, new Date(now.getTime() - 60_000));
    await seedConv("c_other_ws", "ws_2", "br_ws2", 2, new Date(now.getTime() - 60_000));

    const c1 = await seedConv("c_1", "ws_1", "br_open", 2, since);
    const c2 = await seedConv("c_2", "ws_1", "br_open", 2, new Date(now.getTime() - 10_000));
    const c3 = await seedConv("c_3", "ws_1", "br_open", 2, new Date(now.getTime() - 5_000));

    expect(await checkOpenDailyContactCap(opened.db, bridge, c1, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, bridge, c1, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, bridge, c2, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, bridge, c2, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, bridge, c3, now)).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });
    expect(await checkOpenDailyContactCap(opened.db, bridge, old, now)).toEqual({ ok: true });
    const unusedDb = {
      select: () => {
        throw new Error("db must not be queried for contacts older than 24h");
      },
    } as unknown as Parameters<typeof checkOpenDailyContactCap>[0];
    expect(await checkOpenDailyContactCap(unusedDb, bridge, old, now)).toEqual({ ok: true });
  });

  test("breaks same-timestamp ties deterministically by conversation id", async () => {
    const bridge = {
      id: "br_open",
      workspaceId: "ws_1",
      destinationEpoch: 2,
      audienceMode: "open" as const,
      deskConfig: { openPolicy: { maxNewContactsPerDay: 1 } },
    };
    const sameAt = new Date(now.getTime() - 30_000);
    const convB = await seedConv("c_b", "ws_1", "br_open", 2, sameAt);
    const convA = await seedConv("c_a", "ws_1", "br_open", 2, sameAt);

    expect(await checkOpenDailyContactCap(opened.db, bridge, convA, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, bridge, convB, now)).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });
  });

  test("does not cap allowlist bridges", async () => {
    const bridge = {
      id: "br_allow",
      workspaceId: "ws_1",
      destinationEpoch: 1,
      audienceMode: "allowlist" as const,
      deskConfig: { openPolicy: { maxNewContactsPerDay: 1 } },
    };
    await seedConv("a_1", "ws_1", "br_allow", 1, new Date(now.getTime() - 2_000));
    const conv2 = await seedConv("a_2", "ws_1", "br_allow", 1, new Date(now.getTime() - 1_000));

    expect(await checkOpenDailyContactCap(opened.db, bridge, conv2, now)).toEqual({ ok: true });
  });
});
