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

const { effectKeys, externalBridges, externalConversations, workspaces } = schema;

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
    [":2@s.whatsapp.net", false, ""],
    [":0@c.us", false, ""],
    ["  5511999990000@S.WHATSAPP.NET  ", false, "5511999990000"],
    ["5511999990000:2@s.whatsapp.net", false, "5511999990000"],
    ["5511999990000:0@c.us", false, "5511999990000"],
    ["5511999990000:12@S.WHATSAPP.NET", false, "5511999990000"],
    ["5511999990000:abc@s.whatsapp.net", false, "5511999990000:abc"],
    ["5511999990000@c.us", false, "5511999990000"],
    ["+55 (11) 99999-0000", false, "5511999990000"],
    ["120363000000:2@g.us", false, "120363000000:2@g.us"],
    ["user:2@example.com", false, "user:2@example.com"],
    ["User:2@Example.COM", false, "user:2@example.com"],
    ["Alice@Example.COM", false, "alice@example.com"],
    ["123-456", false, "123-456"],
    ["AbC-1234567", false, "abc-1234567"],
    ["  Room-AbC  ", true, "Room-AbC"],
    ["Alice@Example.COM", true, "Alice@Example.COM"],
    ["Alice@s.whatsapp.net", true, "Alice@s.whatsapp.net"],
    ["5511999990000:2@s.whatsapp.net", true, "5511999990000:2@s.whatsapp.net"],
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
        ":2@s.whatsapp.net",
        "+55 (11) 99999-0000",
        "5511999990000@s.whatsapp.net",
        "5511999990000:2@s.whatsapp.net",
        "5511999990000:0@c.us",
        "120363000000:2@g.us",
        "user:2@example.com",
        "Alice@Example.com",
        "alice@example.com",
      ]),
    ).toEqual(["+55 (11) 99999-0000", "120363000000:2@g.us", "user:2@example.com", "Alice@Example.com"]);
    expect(
      normAudienceList(
        ["  Room-A  ", "Room-A", "room-a", "5511999990000", "5511999990000:2@s.whatsapp.net", ""],
        true,
      ),
    ).toEqual(["Room-A", "room-a", "5511999990000", "5511999990000:2@s.whatsapp.net"]);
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
      name: "device-only whatsapp jid fails closed in open mode",
      audienceMode: "open",
      target: ":2@s.whatsapp.net",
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
      name: "blocklist blocks device-qualified s.whatsapp.net jid",
      audienceMode: "open",
      blocklist: ["5511999990000"],
      target: "5511999990000:2@s.whatsapp.net",
      isGroup: false,
      expected: { ok: false, reason: "sender_blocked" },
    },
    {
      name: "blocklist blocks device-qualified c.us jid",
      audienceMode: "open",
      blocklist: ["5511999990000"],
      target: "5511999990000:0@c.us",
      isGroup: false,
      expected: { ok: false, reason: "sender_blocked" },
    },
    {
      name: "group jid keeps device-like suffix intact",
      audienceMode: "open",
      allowlist: ["120363000000@g.us"],
      target: "120363000000:2@g.us",
      isGroup: true,
      expected: { ok: false, reason: "group_chat_not_allowlisted" },
    },
    {
      name: "plugin_adapter keeps whatsapp-like device suffix intact",
      audienceMode: "open",
      provider: "plugin_adapter",
      blocklist: ["5511999990000"],
      target: "5511999990000:2@s.whatsapp.net",
      isGroup: false,
      expected: { ok: true },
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
    expect(await checkOpenSenderRateLimit(deps, bridgeA, "5511999990000:2@s.whatsapp.net")).toEqual({
      ok: true,
    });
    expect(await checkOpenSenderRateLimit(deps, bridgeA, "5511999990000:0@c.us", { take: false })).toEqual({
      ok: false,
      reason: "sender_rate_limited",
      retryAfterSeconds: 60,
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
      {
        id: "br_email",
        workspaceId: "ws_1",
        platform: "email",
        provider: "email_imap",
        label: "Email",
        sealedSecrets: "sealed",
        webhookSecretHash: "h5",
        audienceMode: "open",
        destinationEpoch: 1,
        deskConfig: { openPolicy: { maxNewContactsPerDay: 1 } },
      },
      {
        id: "br_plugin",
        workspaceId: "ws_1",
        platform: "plugin",
        provider: "plugin_adapter",
        label: "Plugin",
        sealedSecrets: "sealed",
        webhookSecretHash: "h6",
        audienceMode: "open",
        destinationEpoch: 1,
        deskConfig: { openPolicy: { maxNewContactsPerDay: 1 } },
      },
    ]);
  }, 30_000);

  afterAll(() => opened?.close());

  beforeEach(async () => {
    await opened.db.delete(effectKeys);
    await opened.db.delete(externalConversations);
  });

  async function seedConv(
    id: string,
    workspaceId: string,
    bridgeId: string,
    destinationEpoch: number,
    createdAt: Date,
    opts?: { platform?: T.DeskPlatform; contactHandle?: string; externalKey?: string },
  ) {
    const conv = {
      id,
      workspaceId,
      bridgeId,
      platform: opts?.platform ?? ("whatsapp" as const),
      destinationEpoch,
      externalKey: opts?.externalKey ?? `chat:${id}`,
      contactHandle: opts?.contactHandle ?? id,
      createdAt,
      updatedAt: createdAt,
    };
    await opened.db.insert(externalConversations).values(conv);
    return { id: conv.id, createdAt: conv.createdAt };
  }

  function capBridge(
    id: string,
    destinationEpoch: number,
    maxNewContactsPerDay: number,
    audienceMode: T.DeskAudienceMode = "open",
  ) {
    return {
      id,
      workspaceId: "ws_1",
      destinationEpoch,
      audienceMode,
      deskConfig: { openPolicy: { maxNewContactsPerDay } },
    };
  }

  test("allows contacts 1..N across repeated checks, caps N+1, and exempts contacts older than 24h", async () => {
    const bridge = capBridge("br_open", 2, 2);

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
    expect(
      await checkOpenDailyContactCap(
        opened.db,
        bridge,
        { id: c3.id, createdAt: new Date(since.getTime() - 1) },
        now,
      ),
    ).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });
  });

  test.each([
    { name: "missing conversation with empty scope", seed: "none", convId: "missing_empty", createdAt: now },
    {
      name: "missing conversation with existing rows",
      seed: "precedent",
      convId: "missing_row",
      createdAt: now,
    },
    {
      name: "missing conversation with spoofed old createdAt",
      seed: "precedent",
      convId: "missing_spoofed",
      createdAt: new Date(since.getTime() - 1),
    },
    { name: "conversation in another workspace", seed: "other_ws", convId: "c_other_ws", createdAt: now },
    { name: "conversation in another bridge", seed: "other_br", convId: "c_other_br", createdAt: now },
    {
      name: "conversation in another destinationEpoch",
      seed: "other_epoch",
      convId: "c_other_epoch",
      createdAt: now,
    },
    {
      name: "conversation with invalid contactHandle",
      seed: "invalid_handle",
      convId: "c_invalid",
      createdAt: now,
    },
  ] as const)("fails closed for $name", async ({ seed, convId, createdAt }) => {
    const bridge = capBridge("br_open", 2, 2);
    if (seed === "precedent") await seedConv("c_pre", "ws_1", "br_open", 2, new Date(now.getTime() - 5_000));
    if (seed === "other_ws")
      await seedConv("c_other_ws", "ws_2", "br_ws2", 2, new Date(now.getTime() - 5_000));
    if (seed === "other_br")
      await seedConv("c_other_br", "ws_1", "br_other", 2, new Date(now.getTime() - 5_000));
    if (seed === "other_epoch")
      await seedConv("c_other_epoch", "ws_1", "br_open", 1, new Date(now.getTime() - 5_000));
    if (seed === "invalid_handle") {
      await seedConv("c_invalid", "ws_1", "br_open", 2, new Date(now.getTime() - 5_000), {
        contactHandle: ":2@s.whatsapp.net",
      });
    }

    expect(await checkOpenDailyContactCap(opened.db, bridge, { id: convId, createdAt }, now)).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });
  });

  test("persists admission order against late smaller-id inserts and expires slots after 24h", async () => {
    const bridge = capBridge("br_open", 2, 1);
    const sameAt = new Date(now.getTime() - 30_000);
    const convB = await seedConv("c_b", "ws_1", "br_open", 2, sameAt);
    expect(await checkOpenDailyContactCap(opened.db, bridge, convB, now)).toEqual({ ok: true });

    const convA = await seedConv("c_a", "ws_1", "br_open", 2, sameAt);
    const convAEarlier = await seedConv("c_a0", "ws_1", "br_open", 2, new Date(now.getTime() - 60_000));
    expect(await checkOpenDailyContactCap(opened.db, bridge, convA, now)).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });
    expect(await checkOpenDailyContactCap(opened.db, bridge, convAEarlier, now)).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });
    expect(
      await checkOpenDailyContactCap(opened.db, bridge, convB, new Date(now.getTime() + 10_000)),
    ).toEqual({
      ok: true,
    });

    const convD = await seedConv("c_d", "ws_1", "br_open", 2, now);
    expect(
      await checkOpenDailyContactCap(opened.db, bridge, convD, new Date(now.getTime() + 24 * 60 * 60_000)),
    ).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });
    const afterExpiry = new Date(now.getTime() + 24 * 60 * 60_000 + 1);
    expect(await checkOpenDailyContactCap(opened.db, bridge, convD, afterExpiry)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, bridge, convB, afterExpiry)).toEqual({ ok: true });
  });

  test.each([
    {
      name: "email case-insensitive multi-thread",
      bridgeId: "br_email",
      epoch: 1,
      platform: "email" as const,
      handles: ["Alice@Example.com", "alice@example.com", "bob@example.com"] as const,
    },
    {
      name: "whatsapp device-qualified multi-thread",
      bridgeId: "br_open",
      epoch: 2,
      platform: "whatsapp" as const,
      handles: [
        "+55 (11) 99999-0000",
        "5511999990000:2@s.whatsapp.net",
        "5511999990001@s.whatsapp.net",
      ] as const,
    },
  ])(
    "deduplicates multiple threads per canonical contact ($name)",
    async ({ bridgeId, epoch, platform, handles }) => {
      const bridge = capBridge(bridgeId, epoch, 1);
      const first = await seedConv(
        `${bridgeId}_1`,
        "ws_1",
        bridgeId,
        epoch,
        new Date(now.getTime() - 20_000),
        {
          platform,
          contactHandle: handles[0],
          externalKey: `${bridgeId}:1`,
        },
      );
      const sameContact = await seedConv(
        `${bridgeId}_2`,
        "ws_1",
        bridgeId,
        epoch,
        new Date(now.getTime() - 10_000),
        {
          platform,
          contactHandle: handles[1],
          externalKey: `${bridgeId}:2`,
        },
      );
      const otherContact = await seedConv(
        `${bridgeId}_3`,
        "ws_1",
        bridgeId,
        epoch,
        new Date(now.getTime() - 5_000),
        {
          platform,
          contactHandle: handles[2],
          externalKey: `${bridgeId}:3`,
        },
      );
      expect(await checkOpenDailyContactCap(opened.db, bridge, first, now)).toEqual({ ok: true });
      expect(await checkOpenDailyContactCap(opened.db, bridge, sameContact, now)).toEqual({ ok: true });
      expect(await checkOpenDailyContactCap(opened.db, bridge, otherContact, now)).toEqual({
        ok: false,
        reason: "daily_new_contacts_capped",
      });
    },
  );

  test("exempts established contacts without consuming cap slots and isolates epochs, literal dots, and plugin case", async () => {
    const older = new Date(since.getTime() - 1);
    const emailBridge = capBridge("br_email", 1, 1);
    await seedConv("em_old", "ws_1", "br_email", 1, older, {
      platform: "email",
      contactHandle: "  Veteran@Example.com  ",
      externalKey: "thread:old",
    });
    const emVeteranNew = await seedConv("em_vet_new", "ws_1", "br_email", 1, now, {
      platform: "email",
      contactHandle: "veteran@example.com",
      externalKey: "thread:vet-new",
    });
    const emNewbie = await seedConv("em_new", "ws_1", "br_email", 1, now, {
      platform: "email",
      contactHandle: "newbie@example.com",
      externalKey: "thread:new",
    });
    const emSecond = await seedConv("em_second", "ws_1", "br_email", 1, now, {
      platform: "email",
      contactHandle: "second@example.com",
      externalKey: "thread:second",
    });
    expect(await checkOpenDailyContactCap(opened.db, emailBridge, emVeteranNew, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, emailBridge, emNewbie, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, emailBridge, emSecond, now)).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });
    expect(await checkOpenDailyContactCap(opened.db, emailBridge, emVeteranNew, now)).toEqual({ ok: true });

    const waBridge = capBridge("br_open", 2, 1);
    await seedConv("wa_old_phone", "ws_1", "br_open", 2, older, {
      contactHandle: "  +55 (11) 98888-7777\t\r\n",
      externalKey: "wa:old-phone",
    });
    await seedConv("wa_old_custom", "ws_1", "br_open", 2, older, {
      contactHandle: "Legacy-Handle",
      externalKey: "wa:old-custom",
    });
    await seedConv("wa_old_fake_domain", "ws_1", "br_open", 2, older, {
      contactHandle: "5511977776666@sXwhatsappXnet",
      externalKey: "wa:old-fake",
    });
    await seedConv("wa_old_prev_epoch", "ws_1", "br_open", 1, older, {
      contactHandle: "5511966665555@s.whatsapp.net",
      externalKey: "wa:old-prev-epoch",
    });
    const waFiller = await seedConv("wa_fill", "ws_1", "br_open", 2, now, {
      contactHandle: "5511900001111@s.whatsapp.net",
      externalKey: "wa:fill",
    });
    const waVetDevice = await seedConv("wa_vet_dev", "ws_1", "br_open", 2, now, {
      contactHandle: "5511988887777:2@s.whatsapp.net",
      externalKey: "wa:vet-dev",
    });
    const waCustomNew = await seedConv("wa_custom_new", "ws_1", "br_open", 2, now, {
      contactHandle: "legacy-handle",
      externalKey: "wa:custom-new",
    });
    const waFakeNew = await seedConv("wa_fake_new", "ws_1", "br_open", 2, now, {
      contactHandle: "5511977776666",
      externalKey: "wa:fake-new",
    });
    const waEpochNew = await seedConv("wa_epoch_new", "ws_1", "br_open", 2, now, {
      contactHandle: "5511966665555",
      externalKey: "wa:epoch-new",
    });
    expect(await checkOpenDailyContactCap(opened.db, waBridge, waFiller, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, waBridge, waVetDevice, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, waBridge, waCustomNew, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, waBridge, waFakeNew, now)).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });
    expect(await checkOpenDailyContactCap(opened.db, waBridge, waEpochNew, now)).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });

    const pluginBridge = capBridge("br_plugin", 1, 1);
    await seedConv("pl_old", "ws_1", "br_plugin", 1, older, {
      platform: "plugin",
      contactHandle: "Veteran-ID",
      externalKey: "pl:old",
    });
    const plFill = await seedConv("pl_fill", "ws_1", "br_plugin", 1, now, {
      platform: "plugin",
      contactHandle: "Other-ID",
      externalKey: "pl:fill",
    });
    const plSameCase = await seedConv("pl_same", "ws_1", "br_plugin", 1, now, {
      platform: "plugin",
      contactHandle: "Veteran-ID",
      externalKey: "pl:same",
    });
    const plDiffCase = await seedConv("pl_diff", "ws_1", "br_plugin", 1, now, {
      platform: "plugin",
      contactHandle: "veteran-id",
      externalKey: "pl:diff",
    });
    expect(await checkOpenDailyContactCap(opened.db, pluginBridge, plFill, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, pluginBridge, plSameCase, now)).toEqual({ ok: true });
    expect(await checkOpenDailyContactCap(opened.db, pluginBridge, plDiffCase, now)).toEqual({
      ok: false,
      reason: "daily_new_contacts_capped",
    });
  });

  test("does not cap allowlist bridges", async () => {
    const bridge = capBridge("br_allow", 1, 1, "allowlist");
    await seedConv("a_1", "ws_1", "br_allow", 1, new Date(now.getTime() - 2_000));
    const conv2 = await seedConv("a_2", "ws_1", "br_allow", 1, new Date(now.getTime() - 1_000));

    expect(await checkOpenDailyContactCap(opened.db, bridge, conv2, now)).toEqual({ ok: true });
  });
});
