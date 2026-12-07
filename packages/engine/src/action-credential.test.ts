import { describe, expect, test } from "bun:test";
import {
  ALL_CONNECTIONS,
  actionCredential,
  type ChannelRule,
  credentialsFor,
  effectiveLevel,
  rankCredentials,
  serviceKey,
  stillPreferred,
} from "./action-credential";

describe("action credential: level by workspace and channel", () => {
  const rules: ChannelRule[] = [
    { channelId: "ch_fin", connectionId: "con_stripe", level: "approval" },
    { channelId: "ch_fin", connectionId: ALL_CONNECTIONS, level: "read" },
    { channelId: "ch_rh", connectionId: "con_linear", level: "off" },
  ];

  test("with no rule in the channel, the workspace level applies", () => {
    expect(effectiveLevel("write", rules, "ch_geral", ["con_linear"])).toEqual({
      level: "write",
      ask: false,
    });
    expect(effectiveLevel("read", rules, "ch_geral", ["con_linear"])).toEqual({ level: "read", ask: false });
  });

  test("a channel only restricts: the strictest of the connection rule and the * rule wins", () => {
    // `*` = read beats the connection's `approval`.
    expect(effectiveLevel("write", rules, "ch_fin", ["con_stripe"])).toEqual({ level: "read", ask: false });
    expect(effectiveLevel("write", rules, "ch_rh", ["con_linear"])).toBeNull();
    expect(effectiveLevel("write", rules, "ch_rh", ["con_stripe"])).toEqual({ level: "write", ask: false });
  });

  test("a channel never widens what the workspace did not grant", () => {
    const open: ChannelRule[] = [{ channelId: "c", connectionId: "x", level: "approval" }];
    expect(effectiveLevel(null, open, "c", ["x"])).toBeNull();
    expect(effectiveLevel("read", open, "c", ["x"])).toEqual({ level: "read", ask: true });
    expect(effectiveLevel("write", open, "c", ["x"])).toEqual({ level: "write", ask: true });
  });

  test("a rule set on one account of a service applies to the other account of the same service", () => {
    const rules: ChannelRule[] = [{ channelId: "c", connectionId: "con_workspace_linear", level: "off" }];
    // The agent got its own Linear account: the rule on the workspace account still applies to it.
    expect(effectiveLevel("write", rules, "c", ["con_agente_linear", "con_workspace_linear"])).toBeNull();
    expect(effectiveLevel("write", rules, "c", ["con_agente_linear"])).toEqual({
      level: "write",
      ask: false,
    });
  });

  test("fuzz: the effective level never exceeds the workspace's or the channel's", () => {
    const levels = ["off", "read", "approval"] as const;
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let i = 0; i < 500; i++) {
      const workspace = (["read", "write", null] as const)[rnd(3)] ?? null;
      const rs: ChannelRule[] = Array.from({ length: rnd(4) }, () => ({
        channelId: ["a", "b"][rnd(2)] ?? "a",
        connectionId: ["x", "y", ALL_CONNECTIONS][rnd(3)] ?? "x",
        level: levels[rnd(3)] ?? "off",
      }));
      const out = effectiveLevel(workspace, rs, "a", ["x"]);
      const applicable = rs.filter(
        (r) => r.channelId === "a" && (r.connectionId === "x" || r.connectionId === "*"),
      );
      if (!workspace || applicable.some((r) => r.level === "off")) expect(out).toBeNull();
      else {
        expect(out).not.toBeNull();
        if (workspace === "read" || applicable.some((r) => r.level === "read"))
          expect(out?.level).toBe("read");
        if (applicable.some((r) => r.level === "approval") && !applicable.some((r) => r.level === "read"))
          expect(out?.ask).toBe(true);
      }
    }
  });
});

describe("action credential: which credential applies to the agent", () => {
  const cands = [
    { id: "workspace_linear", key: "linear", agentId: null },
    { id: "workspace_notion", key: "notion", agentId: null },
    { id: "lia_linear", key: "linear", agentId: "ag_lia" },
    { id: "rui_notion", key: "notion", agentId: "ag_rui" },
  ];

  test("the agent's own account replaces the workspace's for the same service", () => {
    expect(credentialsFor(cands, "ag_lia").map((c) => c.id)).toEqual(["workspace_notion", "lia_linear"]);
  });

  test("another agent's own account never shows up", () => {
    expect(credentialsFor(cands, "ag_rui").map((c) => c.id)).toEqual(["workspace_linear", "rui_notion"]);
    expect(credentialsFor(cands, "ag_novo").map((c) => c.id)).toEqual([
      "workspace_linear",
      "workspace_notion",
    ]);
  });

  test("the key of a custom MCP is its address, without trailing slash and case-insensitive", () => {
    expect(serviceKey({ connector: "custom", custom: true, serverUrl: "https://X.test/mcp/" })).toBe(
      serviceKey({ connector: "custom", custom: true, serverUrl: "https://x.test/mcp" }),
    );
    expect(serviceKey({ connector: "linear", custom: false, serverUrl: "https://mcp.linear.app" })).toBe(
      "linear",
    );
  });
});

describe("action credential: sector > agent > workspace", () => {
  // One service (linear): a workspace account granted to the sector, the agent's own, a plain workspace account
  // and another agent's own.
  const linear = [
    { id: "ws_plain", agentId: null, sectorGranted: false },
    { id: "rui_own", agentId: "ag_rui", sectorGranted: false },
    { id: "lia_own", agentId: "ag_lia", sectorGranted: false },
    { id: "ws_sales", agentId: null, sectorGranted: true },
  ];
  const ids = (list: { id: string; tier: string }[]) => list.map((c) => `${c.tier}:${c.id}`);

  test("with a sector, all three exist: the sector's first, then the agent's own, then the workspace's", () => {
    expect(ids(rankCredentials(linear, { agentId: "ag_lia", sectorId: "sec_sales" }))).toEqual([
      "sector:ws_sales",
      "agent:lia_own",
      "workspace:ws_plain",
    ]);
  });

  test("without a sector the grant is ignored and the agent's own comes first, as before", () => {
    const ranked = rankCredentials(linear, { agentId: "ag_lia", sectorId: null });
    expect(ids(ranked)).toEqual(["agent:lia_own", "workspace:ws_plain", "workspace:ws_sales"]);
    // Same first pick as credentialsFor, the conversational path.
    const keyed = linear.map((c) => ({ ...c, key: "linear" }));
    expect(credentialsFor(keyed, "ag_lia").map((c) => c.id)).toEqual(ranked.slice(0, 1).map((c) => c.id));
  });

  test("another agent's own account never shows up, with or without a sector", () => {
    for (const sectorId of ["sec_sales", null])
      expect(rankCredentials(linear, { agentId: "ag_lia", sectorId }).some((c) => c.id === "rui_own")).toBe(
        false,
      );
    expect(ids(rankCredentials(linear, { agentId: null, sectorId: "sec_sales" }))).toEqual([
      "sector:ws_sales",
      "workspace:ws_plain",
    ]);
  });

  test("a revoked sector grant fails the queued continuation that used it", () => {
    const before = rankCredentials(linear, { agentId: "ag_lia", sectorId: "sec_sales" });
    const used = before[0];
    if (!used) throw new Error("no credential");
    expect(stillPreferred(before, used)).toBe(true);
    const revoked = linear.map((c) => ({ ...c, sectorGranted: false }));
    const after = rankCredentials(revoked, { agentId: "ag_lia", sectorId: "sec_sales" });
    // The account is still the workspace's, but not the sector's anymore.
    expect(after.some((c) => c.id === used.id)).toBe(true);
    expect(stillPreferred(after, used)).toBe(false);
  });

  test("a workspace account stops acting once something more specific shows up", () => {
    const plain = linear.filter((c) => c.id === "ws_plain");
    const before = rankCredentials(plain, { agentId: "ag_lia", sectorId: "sec_sales" });
    const used = before[0];
    if (!used) throw new Error("no credential");
    expect(stillPreferred(rankCredentials(linear, { agentId: "ag_lia", sectorId: "sec_sales" }), used)).toBe(
      false,
    );
    expect(stillPreferred([], used)).toBe(false);
  });
});

describe("action credential: the requester's credential never gets in", () => {
  test("the requester's connection, mailbox or database is rejected", () => {
    for (const kind of ["connection", "mailbox", "database"] as const)
      expect(() =>
        actionCredential({
          agentId: "ag",
          requesterId: "u1",
          credential: { kind, id: "x", owner: "requester", label: "Ana" },
        }),
      ).toThrow(/requester/);
  });

  test("the person's own environment plan passes; the requester is kept only for audit", () => {
    expect(
      actionCredential({
        agentId: "ag",
        requesterId: "u1",
        credential: { kind: "environment_plan", id: "m1", owner: "requester", label: "Mac da Ana" },
      }),
    ).toEqual({
      actorAgentId: "ag",
      actingFor: "u1",
      credential: { kind: "environment_plan", id: "m1", owner: "requester", label: "Mac da Ana" },
    });
    expect(
      actionCredential({
        agentId: "ag",
        requesterId: null,
        credential: { kind: "connection", id: "c", owner: "agent", label: "Linear da Lia" },
      }).actingFor,
    ).toBeNull();
  });
});
