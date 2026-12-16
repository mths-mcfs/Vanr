// The invalidation table: it covers every event of the server's table (or says why the event changes
// nothing cached), its keys name real methods inside the event's workspace, and an event refetches only
// the queries under its keys.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { Message } from "@vanr/contract";
import { endpoints } from "../src/api/index.ts";
import { createClient, type ResultOf } from "../src/client.ts";
import {
  INVALIDATION,
  invalidateForChannelResync,
  invalidateForEvent,
  keysForEvent,
} from "../src/react/invalidation.ts";
import { queryKey } from "../src/react/keys.ts";
import { BROWSER_EVENTS, type BrowserEventName, NOT_BROWSER_EVENTS } from "../src/realtime/events.ts";
import type { AnyRealtimeEvent } from "../src/realtime/socket.ts";
import { parse } from "../src/schema.ts";
import table from "./event-table.json";

function makeMessage(fields: Partial<Message> & Pick<Message, "id" | "body">): Message {
  return {
    actions: [],
    agentMentionIds: [],
    author: { type: "person", id: "usr_ada" },
    channelId: "ch_1",
    clientId: null,
    createdAt: "2026-11-03T10:00:00.000Z",
    editedAt: null,
    memories: [],
    meta: {},
    reactions: [],
    receipts: { claimedBy: [], handled: [], viewedBy: [] },
    replyCount: 0,
    runId: null,
    threadId: null,
    usage: null,
    ...fields,
  };
}

/** A payload that answers any field with another such value, so every rule can run without real data. */
function anyPayload(): unknown {
  const handler: ProxyHandler<object> = {
    get: (_t, key) => (key === Symbol.toPrimitive ? () => "x" : anyPayload()),
  };
  return new Proxy({}, handler);
}

describe("invalidation table", () => {
  test("every event in the server's table is handled or explained", () => {
    const missing = table.events.filter(
      (name) => !Object.hasOwn(INVALIDATION, name) && !Object.hasOwn(NOT_BROWSER_EVENTS, name),
    );
    expect(missing).toEqual([]);
    expect(Object.keys(INVALIDATION).sort()).toEqual(Object.keys(BROWSER_EVENTS).sort());
  });

  test("an event that invalidates nothing says why", () => {
    for (const [name, rule] of Object.entries(INVALIDATION)) {
      if ("none" in rule) expect(rule.none.length, name).toBeGreaterThan(10);
    }
    for (const [name, why] of Object.entries(NOT_BROWSER_EVENTS)) expect(why.length, name).toBeGreaterThan(5);
  });

  test("every key names a real method and stays inside the event's workspace", () => {
    for (const name of Object.keys(INVALIDATION) as BrowserEventName[]) {
      const event = { type: name, payload: anyPayload(), scope: { kind: "channel", channelId: "ch_1" } };
      for (const prefix of keysForEvent(event as AnyRealtimeEvent, "workspace_1")) {
        expect(Object.hasOwn(endpoints, prefix.method), `${name} -> ${prefix.method}`).toBe(true);
        expect(prefix.args?.workspaceId, name).toBe("workspace_1");
        expect(endpoints[prefix.method].path, `${name} -> ${prefix.method}`).toContain(":workspaceId");
      }
    }
  });

  test("an event refetches the queries under its keys and leaves the rest alone", async () => {
    const qc = new QueryClient();
    const client = createClient();
    const seed = (key: readonly unknown[]) => qc.setQueryData(key, []);
    const ch1 = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    const ch1Thread = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { threadId: "t" },
    });
    const ch2 = queryKey(client, "listChannelMessages", { workspaceId: "w", channelId: "ch_2" });
    const otherWs = queryKey(client, "listChannelMessages", { workspaceId: "w2", channelId: "ch_1" });
    const channels = queryKey(client, "listChannels", { workspaceId: "w" });
    const otherClient = queryKey(createClient(), "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
    });
    for (const k of [ch1, ch1Thread, ch2, otherWs, channels, otherClient]) seed(k);

    await invalidateForEvent(
      qc,
      {
        type: "message.claimed",
        payload: { messageId: "msg_1", agentId: "agt_1" },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    const stale = (k: readonly unknown[]) => qc.getQueryState(k)?.isInvalidated;
    expect([ch1, ch1Thread].map(stale)).toEqual([true, true]);
    expect([ch2, otherWs, channels, otherClient].some(stale)).toBe(false);
  });

  test("row changes and recalc progress refresh base queries only in their workspace", async () => {
    const qc = new QueryClient();
    const client = createClient();
    const baseId = "linked";
    const keys = ["w", "other"].flatMap((workspaceId) => [
      queryKey(client, "createBaseTableQuery", { workspaceId, baseId, tableId: "t", body: {} }),
      queryKey(client, "createBaseTableAggregate", { workspaceId, baseId, tableId: "t", body: {} }),
      queryKey(client, "getBaseRow", { workspaceId, baseId, rowId: "r" }),
      queryKey(client, "getBase", { workspaceId, baseId }),
      queryKey(client, "listBases", { workspaceId }),
    ]);
    for (const key of keys) qc.setQueryData(key, []);
    await invalidateForEvent(
      qc,
      { type: "base.rows", payload: { baseId: "owner", tableId: "t" }, scope: { kind: "workspace" } },
      "w",
      client,
    );
    expect(keys.filter((key) => qc.getQueryState(key)?.isInvalidated)).toEqual(keys.slice(0, 5));
    for (const done of [false, true]) {
      const key = queryKey(client, "getBase", { workspaceId: "w", baseId });
      qc.setQueryData(key, {});
      const payload = parse(BROWSER_EVENTS["base.recalc"], { baseId, tableId: "t", processed: 3, done });
      const event = { type: "base.recalc", payload, scope: { kind: "workspace" } } as const;
      await invalidateForEvent(qc, event, "w", client);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    }
    qc.clear();
  });

  test("file updates refresh active text after extraction and version changes", async () => {
    const qc = new QueryClient();
    let text: ResultOf<"getFileText"> = { version: 1, status: "pending", pages: [] };
    const client = createClient({ fetch: async () => Response.json(text) });
    const args = { workspaceId: "w", fileId: "f" };
    const query = new QueryObserver(qc, {
      queryKey: queryKey(client, "getFileText", args),
      queryFn: () => client.api.getFileText(args),
    });
    const off = query.subscribe(() => {});
    await query.refetch();
    text = { version: 2, status: "ready", pages: [{ page: 1, markdown: "extracted" }] };
    const event = { type: "file.updated", payload: { fileId: "f" }, scope: { kind: "workspace" } } as const;
    await invalidateForEvent(qc, event, "w", client);
    expect(query.getCurrentResult().data).toEqual(text);
    off();
    qc.clear();
  });

  test("a posted message refreshes its channel, the channel list and its thread", () => {
    const keys = keysForEvent(
      {
        type: "message.posted",
        payload: { message: { channelId: "ch_9", threadId: "th_1" } } as never,
        scope: { kind: "channel", channelId: "ch_9" },
      },
      "w",
    ).map((k) => [k.method, k.args]);
    expect(keys).toEqual([
      ["listChannelMessages", { workspaceId: "w", channelId: "ch_9" }],
      ["listChannels", { workspaceId: "w" }],
      ["getDms", { workspaceId: "w" }],
      ["getThread", { workspaceId: "w", threadId: "th_1" }],
      ["listThreads", { workspaceId: "w" }],
    ]);
  });

  test("streamed run output invalidates nothing", () => {
    const event = {
      type: "run.text_delta",
      payload: { agentId: "agt_1" },
      scope: { kind: "workspace" },
    } as const;
    expect(keysForEvent(event, "w")).toEqual([]);
  });

  test("project, issue and sector events invalidate project and issue queries inside the event's workspace", () => {
    for (const type of ["project.updated", "project.deleted"] as const) {
      const keys = keysForEvent(
        { type, payload: { projectId: "prj_1" }, scope: { kind: "workspace" } },
        "w",
      ).map((k) => [k.method, k.args]);
      expect(keys).toEqual([
        ["listProjects", { workspaceId: "w" }],
        ["getProject", { workspaceId: "w", projectId: "prj_1" }],
        ["listProjectStatuses", { workspaceId: "w", projectId: "prj_1" }],
        ["listProjectMembers", { workspaceId: "w", projectId: "prj_1" }],
        ["listWorkTags", { workspaceId: "w" }],
        ["listWorkTemplates", { workspaceId: "w" }],
        ["listIssueViews", { workspaceId: "w" }],
        ["listIssues", { workspaceId: "w" }],
        ["getIssueActivity", { workspaceId: "w" }],
        ["getMyWork", { workspaceId: "w" }],
        ["getCalendar", { workspaceId: "w" }],
        ["listIssueChecklists", { workspaceId: "w" }],
        ["listIssueLinks", { workspaceId: "w" }],
        ["listIssueSessions", { workspaceId: "w" }],
        ["listMyIssueSessions", { workspaceId: "w" }],
        ["getIssueBySeq", { workspaceId: "w" }],
        ["listFiles", { workspaceId: "w" }],
        ["getFile", { workspaceId: "w" }],
        ["listNotifications", { workspaceId: "w" }],
        ["listNotificationCounts", { workspaceId: "w" }],
      ]);
    }
    expect(
      keysForEvent({ type: "work_tag.list_updated", payload: {}, scope: { kind: "workspace" } }, "w").map(
        (k) => [k.method, k.args],
      ),
    ).toEqual([["listWorkTags", { workspaceId: "w" }]]);
    expect(
      keysForEvent(
        { type: "work_template.list_updated", payload: {}, scope: { kind: "workspace" } },
        "w",
      ).map((k) => [k.method, k.args]),
    ).toEqual([["listWorkTemplates", { workspaceId: "w" }]]);
    expect(
      keysForEvent(
        { type: "issue_column.list_updated", payload: { columns: [] }, scope: { kind: "workspace" } },
        "w",
      ).map((k) => [k.method, k.args]),
    ).toEqual([
      ["listIssueColumns", { workspaceId: "w" }],
      ["listIssues", { workspaceId: "w" }],
      ["getMyWork", { workspaceId: "w" }],
      ["getCalendar", { workspaceId: "w" }],
    ]);
    const createdKeys = keysForEvent(
      { type: "issue.created", payload: { issueId: "iss_1", number: 1 }, scope: { kind: "workspace" } },
      "w",
    ).map((k) => k.method);
    expect(createdKeys).toContain("listProjects");
    expect(createdKeys).toContain("getMyWork");
    expect(createdKeys).toContain("getCalendar");
    const updatedKeys = keysForEvent(
      { type: "issue.updated", payload: { issueId: "iss_1" }, scope: { kind: "workspace" } },
      "w",
    ).map((k) => [k.method, k.args]);
    expect(updatedKeys).toContainEqual(["listProjects", { workspaceId: "w" }]);
    expect(updatedKeys).toContainEqual(["getMyWork", { workspaceId: "w" }]);
    expect(updatedKeys).toContainEqual(["getCalendar", { workspaceId: "w" }]);
    expect(updatedKeys).toContainEqual(["listIssueChecklists", { workspaceId: "w", issueId: "iss_1" }]);
    expect(updatedKeys).toContainEqual(["listIssueLinks", { workspaceId: "w", issueId: "iss_1" }]);
    const sectorKeys = keysForEvent(
      { type: "sector.updated", payload: { sectorId: "sec_1" }, scope: { kind: "workspace" } },
      "w",
    ).map((k) => k.method);
    expect(sectorKeys).toContain("listProjects");
    expect(sectorKeys).toContain("getProject");
    expect(sectorKeys).toContain("listWorkTags");
    expect(sectorKeys).toContain("listWorkTemplates");
    expect(sectorKeys).toContain("listIssueViews");
    expect(sectorKeys).toContain("listIssues");
    expect(sectorKeys).toContain("getIssueBySeq");
    expect(sectorKeys).toContain("getIssueActivity");
    expect(sectorKeys).toContain("getMyWork");
    expect(sectorKeys).toContain("getCalendar");
    expect(sectorKeys).toContain("listIssueChecklists");
    expect(sectorKeys).toContain("listIssueLinks");
    expect(sectorKeys).toContain("listIssueSessions");
    expect(sectorKeys).toContain("listMyIssueSessions");
    expect(sectorKeys).toContain("listFiles");
    expect(sectorKeys).toContain("getFile");
    expect(sectorKeys).toContain("listNotifications");
    expect(sectorKeys).toContain("listNotificationCounts");
  });

  test("S4: base, file, project and sector events refetch active observers with staleTime Infinity only in the affected workspace", async () => {
    const qc = new QueryClient();
    const client = createClient();
    const hits: Record<string, number> = {};
    const mount = (label: string, key: readonly unknown[]) => {
      hits[label] = 0;
      const obs = new QueryObserver(qc, {
        queryKey: key,
        queryFn: async () => {
          hits[label] = (hits[label] ?? 0) + 1;
          return { n: hits[label] };
        },
        staleTime: Number.POSITIVE_INFINITY,
      });
      const off = obs.subscribe(() => {});
      return { obs, off };
    };

    const watchers = [
      mount("w:links", queryKey(client, "listIssueLinks", { workspaceId: "w", issueId: "iss_1" })),
      mount("w2:links", queryKey(client, "listIssueLinks", { workspaceId: "w2", issueId: "iss_1" })),
      mount("w:activity", queryKey(client, "getIssueActivity", { workspaceId: "w", issueId: "iss_1" })),
      mount("w2:activity", queryKey(client, "getIssueActivity", { workspaceId: "w2", issueId: "iss_1" })),
      mount("w:files", queryKey(client, "listFiles", { workspaceId: "w" })),
      mount("w2:files", queryKey(client, "listFiles", { workspaceId: "w2" })),
      mount("w:notifs", queryKey(client, "listNotifications", { workspaceId: "w" })),
      mount("w2:notifs", queryKey(client, "listNotifications", { workspaceId: "w2" })),
      mount("w:counts", queryKey(client, "listNotificationCounts", { workspaceId: "w" })),
      mount("w2:counts", queryKey(client, "listNotificationCounts", { workspaceId: "w2" })),
    ];

    try {
      await Promise.all(watchers.map((w) => w.obs.refetch()));
      const reset = () => {
        for (const k of Object.keys(hits)) hits[k] = 0;
      };

      // Base events refetch listIssueLinks in workspace "w" only.
      for (const event of [
        { type: "base.rows", payload: { baseId: "db_1", tableId: "t_1" }, scope: { kind: "workspace" } },
        { type: "base.updated", payload: { baseId: "db_1" }, scope: { kind: "workspace" } },
        { type: "base.deleted", payload: { baseId: "db_1" }, scope: { kind: "workspace" } },
      ] as const) {
        reset();
        await invalidateForEvent(qc, event, "w", client);
        expect(hits["w:links"], event.type).toBe(1);
        expect(hits["w2:links"], event.type).toBe(0);
      }

      // File events (create/restore, update, delete) refetch getIssueActivity and listIssueLinks in "w" only.
      for (const event of [
        { type: "file.created", payload: { fileId: "f_1", channelId: null }, scope: { kind: "workspace" } },
        { type: "file.updated", payload: { fileId: "f_1", channelId: null }, scope: { kind: "workspace" } },
        { type: "file.deleted", payload: { fileId: "f_1", channelId: null }, scope: { kind: "workspace" } },
      ] as const) {
        reset();
        await invalidateForEvent(qc, event, "w", client);
        expect(hits["w:activity"], event.type).toBe(1);
        expect(hits["w:links"], event.type).toBe(1);
        expect(hits["w2:activity"], event.type).toBe(0);
        expect(hits["w2:links"], event.type).toBe(0);
      }

      // Project and sector events refetch activity, files, notifications, counts, and links in "w" only.
      for (const event of [
        { type: "project.updated", payload: { projectId: "prj_1" }, scope: { kind: "workspace" } },
        { type: "project.deleted", payload: { projectId: "prj_1" }, scope: { kind: "workspace" } },
        { type: "sector.updated", payload: { sectorId: "sec_1" }, scope: { kind: "workspace" } },
      ] as const) {
        reset();
        await invalidateForEvent(qc, event, "w", client);
        expect(hits["w:activity"], event.type).toBe(1);
        expect(hits["w:files"], event.type).toBe(1);
        expect(hits["w:notifs"], event.type).toBe(1);
        expect(hits["w:counts"], event.type).toBe(1);
        expect(hits["w:links"], event.type).toBe(1);
        expect(hits["w2:activity"], event.type).toBe(0);
        expect(hits["w2:files"], event.type).toBe(0);
        expect(hits["w2:notifs"], event.type).toBe(0);
        expect(hits["w2:counts"], event.type).toBe(0);
        expect(hits["w2:links"], event.type).toBe(0);
      }
    } finally {
      for (const w of watchers) w.off();
      qc.clear();
    }
  });
});

describe("incremental message cache patching", () => {
  test("message.posted patches active live page without refetching, preserves cursor pages, thread isolation, dedupe, and client/workspace scope", async () => {
    const qc = new QueryClient();
    let fetches = 0;
    const client = createClient({
      fetch: async () => {
        fetches += 1;
        return Response.json({ messages: [] });
      },
    });
    const otherClient = createClient();

    const m1 = makeMessage({ id: "msg_1", body: "older", createdAt: "2026-11-03T09:00:00.000Z" });
    const m2 = makeMessage({ id: "msg_2", body: "latest", createdAt: "2026-11-03T10:00:00.000Z" });
    const root = makeMessage({ id: "msg_root", body: "thread root", createdAt: "2026-11-03T09:30:00.000Z" });
    const reply1 = makeMessage({
      id: "msg_r1",
      body: "first reply",
      threadId: "msg_root",
      createdAt: "2026-11-03T09:35:00.000Z",
    });

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 2 },
    });
    const cursorKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { before: "msg_2", limit: 2 },
    });
    const threadKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { threadId: "msg_root", limit: 2 },
    });
    const otherThreadKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { threadId: "msg_other", limit: 2 },
    });
    const otherChannelKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_2",
      query: { limit: 2 },
    });
    const otherWsKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w2",
      channelId: "ch_1",
      query: { limit: 2 },
    });
    const otherClientKey = queryKey(otherClient, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 2 },
    });
    const channelsKey = queryKey(client, "listChannels", { workspaceId: "w" });
    const dmsKey = queryKey(client, "getDms", { workspaceId: "w" });
    const getThreadKey = queryKey(client, "getThread", { workspaceId: "w", threadId: "msg_root" });
    const listThreadsKey = queryKey(client, "listThreads", { workspaceId: "w" });

    // Mount an active observer on liveKey so any invalidation would trigger a real fetch.
    const liveObserver = new QueryObserver(qc, {
      queryKey: liveKey,
      queryFn: () =>
        client.api.listChannelMessages({ workspaceId: "w", channelId: "ch_1", query: { limit: 2 } }),
      staleTime: Number.POSITIVE_INFINITY,
    });
    qc.setQueryData(liveKey, [m1, m2]);
    qc.setQueryData(cursorKey, [m1]);
    qc.setQueryData(threadKey, [root, reply1]);
    qc.setQueryData(otherThreadKey, []);
    qc.setQueryData(otherChannelKey, [m1]);
    qc.setQueryData(otherWsKey, [m1]);
    qc.setQueryData(otherClientKey, [m1]);
    qc.setQueryData(channelsKey, []);
    qc.setQueryData(dmsKey, []);
    qc.setQueryData(getThreadKey, {});
    qc.setQueryData(listThreadsKey, { threads: [], nextCursor: null });
    const off = liveObserver.subscribe(() => {});

    // 1. Main feed message arrives: appended to live page (trimmed to limit: 2), zero refetch.
    const m3 = makeMessage({ id: "msg_3", body: "brand new", createdAt: "2026-11-03T10:05:00.000Z" });
    await invalidateForEvent(
      qc,
      { type: "message.posted", payload: { message: m3 }, scope: { kind: "channel", channelId: "ch_1" } },
      "w",
      client,
    );
    expect(fetches).toBe(0);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_2", "msg_3"]);
    // Historical cursor page, threads, other channels/workspaces/clients are untouched.
    expect((qc.getQueryData(cursorKey) as Message[]).map((m) => m.id)).toEqual(["msg_1"]);
    expect(qc.getQueryState(cursorKey)?.isInvalidated).toBe(false);
    expect((qc.getQueryData(threadKey) as Message[]).map((m) => m.id)).toEqual(["msg_root", "msg_r1"]);
    expect((qc.getQueryData(otherChannelKey) as Message[]).map((m) => m.id)).toEqual(["msg_1"]);
    expect((qc.getQueryData(otherWsKey) as Message[]).map((m) => m.id)).toEqual(["msg_1"]);
    expect((qc.getQueryData(otherClientKey) as Message[]).map((m) => m.id)).toEqual(["msg_1"]);
    // Derived unread/list invalidations are preserved.
    expect(qc.getQueryState(channelsKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(dmsKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(getThreadKey)?.isInvalidated).toBe(false);

    // 2. Duplicate message.posted with same id deduplicates in place.
    const m3Dup = makeMessage({
      id: "msg_3",
      body: "brand new",
      createdAt: "2026-11-03T10:05:00.000Z",
      replyCount: 1,
    });
    await invalidateForEvent(
      qc,
      { type: "message.posted", payload: { message: m3Dup }, scope: { kind: "channel", channelId: "ch_1" } },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => [m.id, m.replyCount])).toEqual([
      ["msg_2", 0],
      ["msg_3", 1],
    ]);

    // 3. Routine test opener stays out of the main feed.
    const routineTest = makeMessage({
      id: "msg_rt",
      body: "routine test",
      createdAt: "2026-11-03T10:06:00.000Z",
      meta: { routine: { routineId: "rtn_1", name: "Digest", test: true } },
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: routineTest },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_2", "msg_3"]);

    // 4. Thread reply patches ONLY its thread page (preserving root + limit cap) and invalidates thread summaries.
    const reply2 = makeMessage({
      id: "msg_r2",
      body: "second reply",
      threadId: "msg_root",
      createdAt: "2026-11-03T10:07:00.000Z",
    });
    const reply3 = makeMessage({
      id: "msg_r3",
      body: "third reply",
      threadId: "msg_root",
      createdAt: "2026-11-03T10:08:00.000Z",
    });
    await invalidateForEvent(
      qc,
      { type: "message.posted", payload: { message: reply2 }, scope: { kind: "channel", channelId: "ch_1" } },
      "w",
      client,
    );
    await invalidateForEvent(
      qc,
      { type: "message.posted", payload: { message: reply3 }, scope: { kind: "channel", channelId: "ch_1" } },
      "w",
      client,
    );
    expect((qc.getQueryData(threadKey) as Message[]).map((m) => m.id)).toEqual([
      "msg_root",
      "msg_r2",
      "msg_r3",
    ]);
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_2", "msg_3"]);
    expect((qc.getQueryData(otherThreadKey) as Message[]).map((m) => m.id)).toEqual([]);
    expect(qc.getQueryState(getThreadKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(listThreadsKey)?.isInvalidated).toBe(true);
    expect(fetches).toBe(0);

    off();
    qc.clear();
  });

  test("message.updated and message.deleted patch live and cursor pages in place, scrub quotes, protect tombstones, and keep derived invalidations", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const m1 = makeMessage({ id: "msg_1", body: "v1", createdAt: "2026-11-03T09:00:00.000Z" });
    const m2 = makeMessage({
      id: "msg_2",
      body: "replying to v1",
      createdAt: "2026-11-03T10:00:00.000Z",
      meta: {
        replyTo: {
          author: { type: "person", id: "usr_ada" },
          authorName: "Ada",
          excerpt: "v1",
          messageId: "msg_1",
          threadId: null,
        },
      },
    });

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    const cursorKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { before: "msg_2", limit: 50 },
    });
    const pinsKey = queryKey(client, "listChannelPinnedMessages", { workspaceId: "w", channelId: "ch_1" });
    const threadKey = queryKey(client, "getThread", { workspaceId: "w", threadId: "msg_root" });
    const threadsKey = queryKey(client, "listThreads", { workspaceId: "w" });

    qc.setQueryData(liveKey, [m1, m2]);
    qc.setQueryData(cursorKey, [m1]);
    qc.setQueryData(pinsKey, []);
    qc.setQueryData(threadKey, {});
    qc.setQueryData(threadsKey, { threads: [], nextCursor: null });

    // Edit existing message: updated in both live and cursor pages without invalidating message lists.
    const edited = { ...m1, body: "v2", editedAt: "2026-11-03T10:02:00.000Z" };
    await invalidateForEvent(
      qc,
      {
        type: "message.updated",
        payload: { message: edited },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("v2");
    expect((qc.getQueryData(cursorKey) as Message[])[0]?.body).toBe("v2");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(cursorKey)?.isInvalidated).toBe(false);

    // Edit for a message not present in cache never inserts it.
    await invalidateForEvent(
      qc,
      {
        type: "message.updated",
        payload: { message: makeMessage({ id: "msg_ghost", body: "ghost" }) },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_1", "msg_2"]);

    // Delete marks msg_1 as tombstone, scrubs quoting excerpt on msg_2, and invalidates pins/thread lists.
    await invalidateForEvent(
      qc,
      {
        type: "message.deleted",
        payload: { messageId: "msg_1", channelId: "ch_1", threadId: "msg_root" },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    const liveAfterDelete = qc.getQueryData(liveKey) as Message[];
    expect(liveAfterDelete[0]?.body).toBe("");
    expect(liveAfterDelete[0]?.deletedAt).toBeTruthy();
    expect(liveAfterDelete[1]?.meta.replyTo?.excerpt).toBe("");
    expect((qc.getQueryData(cursorKey) as Message[])[0]?.deletedAt).toBeTruthy();
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(pinsKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(threadKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(threadsKey)?.isInvalidated).toBe(true);

    // Late post echo cannot resurrect the deleted tombstone.
    await invalidateForEvent(
      qc,
      { type: "message.posted", payload: { message: edited }, scope: { kind: "channel", channelId: "ch_1" } },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("");
    expect((qc.getQueryData(liveKey) as Message[])[0]?.deletedAt).toBeTruthy();

    qc.clear();
  });

  test("filtered message queries and issue.updated fall back to standard invalidation, and channel resync refetches the channel", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const filteredKey = [
      ...queryKey(client, "listChannelMessages", {
        workspaceId: "w",
        channelId: "ch_1",
        query: { limit: 20, authorId: "usr_ada" } as never,
      }),
    ] as const;
    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 20 },
    });
    const otherChannelKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_2",
      query: { limit: 20 },
    });
    const issuesKey = queryKey(client, "listIssues", { workspaceId: "w" });

    qc.setQueryData(filteredKey, []);
    qc.setQueryData(liveKey, []);
    qc.setQueryData(otherChannelKey, []);
    qc.setQueryData(issuesKey, []);

    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: makeMessage({ id: "msg_1", body: "hi" }) },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect(qc.getQueryState(filteredKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_1"]);

    await invalidateForEvent(
      qc,
      { type: "issue.updated", payload: { issueId: "iss_1" }, scope: { kind: "workspace" } },
      "w",
      client,
    );
    expect(qc.getQueryState(issuesKey)?.isInvalidated).toBe(true);

    // Channel resync invalidates ch_1's message cache while leaving ch_2 intact.
    await invalidateForChannelResync(qc, "w", "ch_1", client);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(otherChannelKey)?.isInvalidated).toBe(false);

    qc.clear();
  });

  test("message.posted replaces existing retracted or updated messages in historical cursor pages without appending new ones", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const m1 = makeMessage({ id: "msg_1", body: "original", createdAt: "2026-11-03T09:00:00.000Z" });
    const m2 = makeMessage({
      id: "msg_2",
      body: "quoting original",
      createdAt: "2026-11-03T09:05:00.000Z",
      meta: {
        replyTo: {
          author: { type: "person", id: "usr_ada" },
          authorName: "Ada",
          excerpt: "original",
          messageId: "msg_1",
          threadId: null,
        },
      },
    });
    const cursorKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { before: "msg_3", limit: 50 },
    });
    qc.setQueryData(cursorKey, [m1, m2]);

    // Retracted message republished via message.posted updates in place in the cursor page.
    const retractedM1 = makeMessage({
      ...m1,
      body: "",
      meta: { retracted: { actorUserId: "usr_ada", at: "2026-11-03T10:00:00.000Z" } },
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: retractedM1 },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    const afterRetract = qc.getQueryData(cursorKey) as Message[];
    expect(afterRetract.map((m) => m.id)).toEqual(["msg_1", "msg_2"]);
    expect(afterRetract[0]?.body).toBe("");
    expect(afterRetract[0]?.meta.retracted?.actorUserId).toBe("usr_ada");
    expect(qc.getQueryState(cursorKey)?.isInvalidated).toBe(true);

    // Reset cursor page to clean state; a brand-new message.posted still does not append or invalidate it.
    qc.setQueryData(cursorKey, afterRetract);
    const m4 = makeMessage({ id: "msg_4", body: "brand new", createdAt: "2026-11-03T10:10:00.000Z" });
    await invalidateForEvent(
      qc,
      { type: "message.posted", payload: { message: m4 }, scope: { kind: "channel", channelId: "ch_1" } },
      "w",
      client,
    );
    expect((qc.getQueryData(cursorKey) as Message[]).map((m) => m.id)).toEqual(["msg_1", "msg_2"]);
    expect(qc.getQueryState(cursorKey)?.isInvalidated).toBe(false);

    qc.clear();
  });

  test("error-state message queries fall back to invalidation and recover on realtime events", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = createClient();

    let shouldFail = true;
    let fetches = 0;
    const errorKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    const staleErrorKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 25 },
    });
    const healthyKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 10 },
    });

    const recovered = makeMessage({ id: "msg_recovered", body: "back online" });
    // Mount active observer while server fails so the active query settles into status="error", fetchStatus="idle".
    const observer = new QueryObserver<Message[]>(qc, {
      queryKey: errorKey,
      queryFn: async () => {
        fetches += 1;
        if (shouldFail) throw new Error("network down");
        return [recovered];
      },
      retry: false,
    });
    const settledError = new Promise<void>((resolve) => {
      const unsub = observer.subscribe((result) => {
        if (result.status === "error" && result.fetchStatus === "idle") {
          unsub();
          resolve();
        }
      });
    });
    const off = observer.subscribe(() => {});
    await settledError;

    // Stale-data error query: had data previously, then a refetch failed.
    qc.setQueryData(staleErrorKey, [makeMessage({ id: "msg_old", body: "stale" })]);
    await qc
      .fetchQuery({
        queryKey: staleErrorKey,
        queryFn: async () => {
          throw new Error("temporary failure");
        },
      })
      .catch(() => {});
    qc.setQueryData(healthyKey, [makeMessage({ id: "msg_ok", body: "ok" })]);

    expect(qc.getQueryState(errorKey)?.status).toBe("error");
    expect(qc.getQueryState(staleErrorKey)?.status).toBe("error");
    expect(qc.getQueryState(errorKey)?.fetchStatus).toBe("idle");

    // Flip server back online and emit a realtime message event: error query recovers via invalidation.
    shouldFail = false;
    const fetchesBeforeEvent = fetches;

    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: recovered },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );

    expect(fetches).toBeGreaterThan(fetchesBeforeEvent);
    expect(qc.getQueryState(errorKey)?.status).toBe("success");
    expect((qc.getQueryData(errorKey) as Message[]).map((m) => m.id)).toEqual(["msg_recovered"]);
    expect(qc.getQueryState(staleErrorKey)?.isInvalidated).toBe(true);
    // Healthy page still patched directly without invalidation.
    expect(qc.getQueryState(healthyKey)?.isInvalidated).toBe(false);
    expect((qc.getQueryData(healthyKey) as Message[]).map((m) => m.id)).toEqual(["msg_ok", "msg_recovered"]);

    off();
    qc.clear();
  });

  test("caps live pages without an explicit query.limit at the server default of 100 messages", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const defaultLimitKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
    });
    const initial = Array.from({ length: 100 }, (_, index) =>
      makeMessage({
        id: `msg_${String(index + 1).padStart(3, "0")}`,
        body: `message ${index + 1}`,
        createdAt: new Date(Date.parse("2026-11-03T08:00:00.000Z") + index * 1000).toISOString(),
      }),
    );
    qc.setQueryData(defaultLimitKey, initial);

    const msg101 = makeMessage({
      id: "msg_101",
      body: "message 101",
      createdAt: "2026-11-03T12:00:00.000Z",
    });
    await invalidateForEvent(
      qc,
      { type: "message.posted", payload: { message: msg101 }, scope: { kind: "channel", channelId: "ch_1" } },
      "w",
      client,
    );

    const after = qc.getQueryData(defaultLimitKey) as Message[];
    expect(after).toHaveLength(100);
    expect(after[0]?.id).toBe("msg_002");
    expect(after.at(-1)?.id).toBe("msg_101");

    qc.clear();
  });

  test("thread.info_changed patches cached root replyCount idempotently without losing it on later posts", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const root = makeMessage({
      id: "msg_root",
      body: "thread root",
      replyCount: 0,
      createdAt: "2026-11-03T09:00:00.000Z",
    });
    const other = makeMessage({
      id: "msg_other",
      body: "other message",
      createdAt: "2026-11-03T09:05:00.000Z",
    });

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 100 },
    });
    const threadPageKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { threadId: "msg_root", limit: 100 },
    });
    const getThreadKey = queryKey(client, "getThread", { workspaceId: "w", threadId: "msg_root" });
    const listThreadsKey = queryKey(client, "listThreads", { workspaceId: "w" });
    const channelThreadsKey = queryKey(client, "listChannelThreads", {
      workspaceId: "w",
      channelId: "ch_1",
    });

    qc.setQueryData(liveKey, [root, other]);
    qc.setQueryData(threadPageKey, [root]);
    qc.setQueryData(getThreadKey, {});
    qc.setQueryData(listThreadsKey, { threads: [], nextCursor: null });
    qc.setQueryData(channelThreadsKey, { threads: [], nextCursor: null });

    const infoEvent = {
      type: "thread.info_changed" as const,
      payload: { threadId: "msg_root", channelId: "ch_1", replyCount: 4 },
      scope: { kind: "channel" as const, channelId: "ch_1" },
    };

    // Emit twice to verify absolute idempotent assignment (4, never incremented to 8).
    await invalidateForEvent(qc, infoEvent, "w", client);
    const refAfterFirst = qc.getQueryData(liveKey);
    await invalidateForEvent(qc, infoEvent, "w", client);

    expect(qc.getQueryData(liveKey)).toBe(refAfterFirst);
    expect((qc.getQueryData(liveKey) as Message[])[0]?.replyCount).toBe(4);
    expect((qc.getQueryData(threadPageKey) as Message[])[0]?.replyCount).toBe(4);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(getThreadKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(listThreadsKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(channelThreadsKey)?.isInvalidated).toBe(true);

    // Subsequent channel message.posted keeps root's patched replyCount intact.
    const nextPost = makeMessage({
      id: "msg_next",
      body: "follow-up in channel",
      createdAt: "2026-11-03T10:00:00.000Z",
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: nextPost },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    const liveAfterPost = qc.getQueryData(liveKey) as Message[];
    expect(liveAfterPost.map((m) => [m.id, m.replyCount])).toEqual([
      ["msg_root", 4],
      ["msg_other", 0],
      ["msg_next", 0],
    ]);

    qc.clear();
  });

  test("reconciles message.posted arriving during the initial pending fetch so a stale empty snapshot cannot win", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = createClient();
    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    const posted = makeMessage({
      id: "msg_during_init",
      body: "arrived during first fetch",
      createdAt: "2026-11-03T10:00:00.000Z",
    });

    let fetches = 0;
    let releaseFirst: ((rows: Message[]) => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      const observer = new QueryObserver<Message[]>(qc, {
        queryKey: liveKey,
        queryFn: () => {
          fetches += 1;
          if (fetches === 1) {
            resolve();
            // Intentionally ignore AbortSignal to verify stale resolution cannot clobber the restarted fetch.
            return new Promise<Message[]>((done) => {
              releaseFirst = done;
            });
          }
          return Promise.resolve([posted]);
        },
        staleTime: Number.POSITIVE_INFINITY,
      });
      observer.subscribe(() => {});
    });

    await firstStarted;
    expect(qc.getQueryState(liveKey)?.status).toBe("pending");
    expect(qc.getQueryState(liveKey)?.fetchStatus).toBe("fetching");

    // Post arrives while the very first fetch has no cached data yet.
    await invalidateForEvent(
      qc,
      { type: "message.posted", payload: { message: posted }, scope: { kind: "channel", channelId: "ch_1" } },
      "w",
      client,
    );

    // Now release the stale pre-event empty response; it must not overwrite the restarted fetch.
    releaseFirst?.([]);
    await Promise.resolve();
    await Promise.resolve();

    expect(fetches).toBe(2);
    expect(qc.getQueryState(liveKey)?.status).toBe("success");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_during_init"]);

    qc.clear();
  });

  test("preserves pending invalidation on inactive pages across message.posted and thread.info_changed so remount with staleTime Infinity still refetches", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = createClient();

    const root = makeMessage({
      id: "msg_root",
      body: "before disconnect",
      replyCount: 0,
      createdAt: "2026-11-03T09:00:00.000Z",
    });
    const missed = makeMessage({
      id: "msg_missed",
      body: "posted while disconnected",
      createdAt: "2026-11-03T09:30:00.000Z",
    });
    const afterReconnect = makeMessage({
      id: "msg_after",
      body: "posted after resync signal",
      createdAt: "2026-11-03T10:00:00.000Z",
    });

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    qc.setQueryData(liveKey, [root]);

    // Simulate reconnect/resync invalidating an inactive channel page.
    await invalidateForChannelResync(qc, "w", "ch_1", client);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // Partial realtime events while inactive must NOT clear isInvalidated.
    await invalidateForEvent(
      qc,
      {
        type: "thread.info_changed",
        payload: { threadId: "msg_root", channelId: "ch_1", replyCount: 2 },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: afterReconnect },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // Remounting with staleTime: Infinity must still trigger the resync refetch and recover missed history.
    let fetches = 0;
    const serverSnapshot = [{ ...root, replyCount: 2 }, missed, afterReconnect];
    const observer = new QueryObserver<Message[]>(qc, {
      queryKey: liveKey,
      queryFn: async () => {
        fetches += 1;
        return serverSnapshot;
      },
      staleTime: Number.POSITIVE_INFINITY,
    });
    const fetched = new Promise<void>((resolve) => {
      const unsub = observer.subscribe((result) => {
        if (fetches > 0 && result.fetchStatus === "idle") {
          unsub();
          resolve();
        }
      });
    });
    const off = observer.subscribe(() => {});
    await fetched;

    expect(fetches).toBe(1);
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual([
      "msg_root",
      "msg_missed",
      "msg_after",
    ]);
    expect((qc.getQueryData(liveKey) as Message[])[0]?.replyCount).toBe(2);

    off();
    qc.clear();
  });

  test("does not insert republished moved thread roots into the channel feed or evict rows at limit, while keeping cursor in-place replacement", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const m0 = makeMessage({ id: "msg_0", body: "older page row", createdAt: "2026-11-03T08:00:00.000Z" });
    const m1 = makeMessage({ id: "msg_1", body: "valid row 1", createdAt: "2026-11-03T09:00:00.000Z" });
    const m2 = makeMessage({ id: "msg_2", body: "valid row 2", createdAt: "2026-11-03T10:00:00.000Z" });

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 2 },
    });
    const cursorKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { before: "msg_1", limit: 2 },
    });
    const movedThreadKey = queryKey(client, "getThread", {
      workspaceId: "w",
      threadId: "msg_moved_cached",
    });

    qc.setQueryData(liveKey, [m1, m2]);
    qc.setQueryData(cursorKey, [m0]);
    qc.setQueryData(movedThreadKey, {
      id: "msg_moved_cached",
      channelId: "ch_1",
      context: {
        channelId: "ch_1",
        count: 1,
        lastMessageId: "msg_moved_cached",
        moved: true,
        omittedMessageIds: [],
        rootMessageId: "msg_moved_cached",
      },
    });

    // 1. Cached moved thread root republished via message.posted: never inserted (m1 is NOT evicted),
    // and routes to fallback reconciliation in case `return` cleared `source_channel_id` on the server.
    const cachedMovedRoot = makeMessage({
      id: "msg_moved_cached",
      body: "moved out earlier",
      threadId: null,
      createdAt: "2026-11-03T10:05:00.000Z",
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: cachedMovedRoot },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_1", "msg_2"]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // Reset liveKey to clean non-invalidated state before testing ambiguous uncached moved thread roots.
    qc.setQueryData(liveKey, [m1, m2]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    // 2. Moved thread root with replies (not in getThread cache) republished via message.posted:
    // never blindly inserted (m1 is NOT evicted); falls back to invalidation to verify with server.
    const movedWithReplies = makeMessage({
      id: "msg_moved_root",
      body: "moved thread root",
      threadId: null,
      replyCount: 3,
      createdAt: "2026-11-03T10:10:00.000Z",
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: movedWithReplies },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_1", "msg_2"]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // 3. In-place replacement for a message already present on a cursor page still works directly.
    const retractedM0 = makeMessage({
      ...m0,
      body: "",
      meta: { retracted: { actorUserId: "usr_ada", at: "2026-11-03T10:15:00.000Z" } },
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: retractedM0 },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    const cursorRows = qc.getQueryData(cursorKey) as Message[];
    expect(cursorRows.map((m) => m.id)).toEqual(["msg_0"]);
    expect(cursorRows[0]?.meta.retracted?.actorUserId).toBe("usr_ada");
    expect(qc.getQueryState(cursorKey)?.isInvalidated).toBe(true);

    qc.clear();
  });

  test("preserves reader-hydrated runId, usage, and extras on shared message.posted republish", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    const action = {
      id: "act_1",
      kind: "wiki_written" as const,
      messageId: "msg_agent",
      agentId: "agt_1",
      requesterUserId: "usr_ada",
      target: { id: "doc_1", type: "wiki", title: "Spec" },
      params: {},
      revertedAt: null,
      reverterUserId: null,
      revertibleUntil: null,
      createdAt: "2026-11-03T10:00:00.000Z",
    };
    const hydratedReply = makeMessage({
      id: "msg_agent",
      author: { type: "agent", id: "agt_1" },
      body: "Here is the answer.",
      createdAt: "2026-11-03T10:00:00.000Z",
      runId: "run_agent_1",
      usage: { inputTokens: 250, outputTokens: 80, model: "claude-sonnet-4" },
      actions: [action],
      reactions: [{ reaction: "👍", count: 1, userIds: ["usr_ada"], agentIds: [] }],
      memories: [{ id: "mem_1", agentId: "agt_1", text: "saved fact" }],
      receipts: { viewedBy: ["agt_1"], claimedBy: [], handled: [] },
      meta: {
        replyTo: {
          author: { type: "person", id: "usr_ada" },
          authorName: "Ada",
          excerpt: "deleted quote text",
          messageId: "msg_quoted",
          threadId: null,
        },
      },
    });
    qc.setQueryData(liveKey, [hydratedReply]);

    // Shared republishMessage event scrubs the quoted excerpt while omitting reader-hydrated runId/usage/extras.
    const sharedRepublish = makeMessage({
      id: "msg_agent",
      author: { type: "agent", id: "agt_1" },
      body: "Here is the answer.",
      createdAt: "2026-11-03T10:00:00.000Z",
      runId: null,
      usage: null,
      actions: [],
      reactions: [],
      memories: [],
      receipts: { viewedBy: [], claimedBy: [], handled: [] },
      meta: {
        replyTo: {
          author: { type: "person", id: "usr_ada" },
          authorName: "Ada",
          excerpt: "",
          messageId: "msg_quoted",
          threadId: null,
        },
      },
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: sharedRepublish },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );

    const afterQuoteScrub = (qc.getQueryData(liveKey) as Message[])[0];
    expect(afterQuoteScrub?.meta.replyTo?.excerpt).toBe("");
    expect(afterQuoteScrub?.runId).toBe("run_agent_1");
    expect(afterQuoteScrub?.usage).toEqual({ inputTokens: 250, outputTokens: 80, model: "claude-sonnet-4" });
    expect(afterQuoteScrub?.actions).toEqual([action]);
    expect(afterQuoteScrub?.reactions).toEqual([
      { reaction: "👍", count: 1, userIds: ["usr_ada"], agentIds: [] },
    ]);
    expect(afterQuoteScrub?.memories).toEqual([{ id: "mem_1", agentId: "agt_1", text: "saved fact" }]);
    expect(afterQuoteScrub?.receipts).toEqual({ viewedBy: ["agt_1"], claimedBy: [], handled: [] });
    // Quote scrub masks immediately AND schedules fallback reconciliation against the server.
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // Reset clean state before testing retraction republish.
    if (afterQuoteScrub !== undefined) qc.setQueryData(liveKey, [afterQuoteScrub]);
    // Retraction republish clears body & memories and applies reverted actions while still keeping runId/usage.
    const revertedAction = { ...action, revertedAt: "2026-11-03T10:05:00.000Z", reverterUserId: "usr_ada" };
    const retractedRepublish = makeMessage({
      id: "msg_agent",
      author: { type: "agent", id: "agt_1" },
      body: "",
      createdAt: "2026-11-03T10:00:00.000Z",
      runId: null,
      usage: null,
      actions: [revertedAction],
      memories: [],
      meta: { retracted: { actorUserId: "usr_ada", at: "2026-11-03T10:05:00.000Z" } },
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: retractedRepublish },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );

    const afterRetract = (qc.getQueryData(liveKey) as Message[])[0];
    expect(afterRetract?.body).toBe("");
    expect(afterRetract?.meta.retracted?.actorUserId).toBe("usr_ada");
    expect(afterRetract?.memories).toEqual([]);
    expect(afterRetract?.actions).toEqual([revertedAction]);
    expect(afterRetract?.runId).toBe("run_agent_1");
    expect(afterRetract?.usage).toEqual({ inputTokens: 250, outputTokens: 80, model: "claude-sonnet-4" });

    qc.clear();
  });

  test("reconciles in-flight message queries on unseen message.updated and message.deleted without inserting into idle pages", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = createClient();

    const mA = makeMessage({ id: "msg_a", body: "A", createdAt: "2026-11-03T09:00:00.000Z" });
    const mBv1 = makeMessage({ id: "msg_b", body: "B v1", createdAt: "2026-11-03T09:05:00.000Z" });
    const mBv2 = makeMessage({
      id: "msg_b",
      body: "B v2",
      createdAt: "2026-11-03T09:05:00.000Z",
      editedAt: "2026-11-03T09:06:00.000Z",
    });
    const mCAlive = makeMessage({ id: "msg_c", body: "C alive", createdAt: "2026-11-03T09:10:00.000Z" });
    const mCDeleted = makeMessage({
      id: "msg_c",
      body: "",
      createdAt: "2026-11-03T09:10:00.000Z",
      deletedAt: "2026-11-03T09:11:00.000Z",
    });

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    qc.setQueryData(liveKey, [mA]);

    let fetches = 0;
    let releaseStale: ((rows: Message[]) => void) | undefined;
    let onNextFetchStart: (() => void) | undefined;
    let freshSnapshot: Message[] = [mA, mBv2];

    const observer = new QueryObserver<Message[]>(qc, {
      queryKey: liveKey,
      queryFn: () => {
        fetches += 1;
        if (fetches === 1 || fetches === 3) {
          onNextFetchStart?.();
          onNextFetchStart = undefined;
          // Ignore AbortSignal to prove stale resolution cannot overwrite the restarted fetch.
          return new Promise<Message[]>((resolve) => {
            releaseStale = resolve;
          });
        }
        return Promise.resolve(freshSnapshot);
      },
      staleTime: Number.POSITIVE_INFINITY,
    });
    const off = observer.subscribe(() => {});

    // 1. Trigger in-flight refetch on [mA]; message.updated for unseen msg_b arrives mid-fetch.
    const firstStarted = new Promise<void>((resolve) => {
      onNextFetchStart = resolve;
    });
    const firstRefetch = observer.refetch();
    await firstStarted;
    expect(qc.getQueryState(liveKey)?.status).toBe("success");
    expect(qc.getQueryState(liveKey)?.fetchStatus).toBe("fetching");

    await invalidateForEvent(
      qc,
      {
        type: "message.updated",
        payload: { message: mBv2 },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    releaseStale?.([mA, mBv1]);
    await firstRefetch.catch(() => {});
    await Promise.resolve();
    await Promise.resolve();

    expect(fetches).toBe(2);
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => [m.id, m.body])).toEqual([
      ["msg_a", "A"],
      ["msg_b", "B v2"],
    ]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    // 2. Same race for message.deleted on unseen msg_c during an in-flight refetch.
    freshSnapshot = [mA, mBv2, mCDeleted];
    const thirdStarted = new Promise<void>((resolve) => {
      onNextFetchStart = resolve;
    });
    const thirdRefetch = observer.refetch();
    await thirdStarted;
    expect(qc.getQueryState(liveKey)?.fetchStatus).toBe("fetching");

    await invalidateForEvent(
      qc,
      {
        type: "message.deleted",
        payload: { messageId: "msg_c", channelId: "ch_1", threadId: null },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    releaseStale?.([mA, mBv2, mCAlive]);
    await thirdRefetch.catch(() => {});
    await Promise.resolve();
    await Promise.resolve();

    expect(fetches).toBe(4);
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => [m.id, m.deletedAt ?? null])).toEqual([
      ["msg_a", null],
      ["msg_b", null],
      ["msg_c", "2026-11-03T09:11:00.000Z"],
    ]);

    // 3. Once idle, message.updated for an unseen ID must NOT insert it or trigger a refetch.
    expect(qc.getQueryState(liveKey)?.fetchStatus).toBe("idle");
    await invalidateForEvent(
      qc,
      {
        type: "message.updated",
        payload: { message: makeMessage({ id: "msg_unseen", body: "ghost edit" }) },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect(fetches).toBe(4);
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_a", "msg_b", "msg_c"]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    off();
    qc.clear();
  });

  test("invalidateForChannelResync cancels and restarts active pending fetches while keeping inactive queries invalidated until remount", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = createClient();

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    const inactiveCursorKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { before: "msg_old", limit: 50 },
    });

    const preResync = makeMessage({
      id: "msg_pre_resync",
      body: "stale snapshot",
      createdAt: "2026-11-03T09:00:00.000Z",
    });
    const postResync = makeMessage({
      id: "msg_post_resync",
      body: "fresh after resync",
      createdAt: "2026-11-03T10:00:00.000Z",
    });
    const oldCursorMsg = makeMessage({
      id: "msg_old_cursor",
      body: "older history",
      createdAt: "2026-11-03T08:00:00.000Z",
    });

    // Seed an inactive query that must remain invalidated (no refetch) until remounted.
    qc.setQueryData(inactiveCursorKey, [oldCursorMsg]);

    let activeFetches = 0;
    let releaseFirst: ((rows: Message[]) => void) | undefined;
    let offActive: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      const observer = new QueryObserver<Message[]>(qc, {
        queryKey: liveKey,
        queryFn: () => {
          activeFetches += 1;
          if (activeFetches === 1) {
            resolve();
            // Intentionally ignore AbortSignal so a reused pre-resync fetch would win if not cancelled.
            return new Promise<Message[]>((done) => {
              releaseFirst = done;
            });
          }
          return Promise.resolve([postResync]);
        },
        staleTime: Number.POSITIVE_INFINITY,
      });
      offActive = observer.subscribe(() => {});
    });

    await firstStarted;
    expect(qc.getQueryState(liveKey)?.status).toBe("pending");
    expect(qc.getQueryState(liveKey)?.fetchStatus).toBe("fetching");
    expect(qc.getQueryData(liveKey)).toBeUndefined();

    // Resync arrives while the active query is still on its initial pending fetch.
    await invalidateForChannelResync(qc, "w", "ch_1", client);

    // Releasing the stale pre-resync fetch must not clobber the restarted fetch.
    releaseFirst?.([preResync]);
    await Promise.resolve();
    await Promise.resolve();

    expect(activeFetches).toBe(2);
    expect(qc.getQueryState(liveKey)?.status).toBe("success");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_post_resync"]);

    // Inactive query stayed invalidated without fetching until remount.
    expect(qc.getQueryState(inactiveCursorKey)?.isInvalidated).toBe(true);
    let inactiveFetches = 0;
    const remountObserver = new QueryObserver<Message[]>(qc, {
      queryKey: inactiveCursorKey,
      queryFn: async () => {
        inactiveFetches += 1;
        return [oldCursorMsg];
      },
      staleTime: Number.POSITIVE_INFINITY,
    });
    const remountDone = new Promise<void>((resolve) => {
      const unsub = remountObserver.subscribe((result) => {
        if (inactiveFetches > 0 && result.fetchStatus === "idle") {
          unsub();
          resolve();
        }
      });
    });
    const offInactive = remountObserver.subscribe(() => {});
    await remountDone;

    expect(inactiveFetches).toBe(1);
    expect(qc.getQueryState(inactiveCursorKey)?.isInvalidated).toBe(false);

    offActive?.();
    offInactive();
    qc.clear();
  });

  test("routes scrubbed-quote republish of an uncached moved thread root (0 replies) to fallback reconciliation without evicting a 1-row page", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const m1 = makeMessage({
      id: "msg_1",
      body: "only row on page",
      createdAt: "2026-11-03T09:00:00.000Z",
    });
    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 1 },
    });
    qc.setQueryData(liveKey, [m1]);

    // Moved thread root with 0 replies and no getThread cache entry, republished with a scrubbed quote.
    const movedRootScrubbed = makeMessage({
      id: "msg_moved_quote_only",
      body: "moved root quoting deleted message",
      threadId: null,
      replyCount: 0,
      createdAt: "2026-11-03T10:00:00.000Z",
      meta: {
        replyTo: {
          author: { type: "person", id: "usr_ada" },
          authorName: "Ada",
          excerpt: "",
          messageId: "msg_deleted_target",
          threadId: null,
        },
      },
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: movedRootScrubbed },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );

    // Must not insert the ambiguous scrubbed-quote republish or evict m1; routes to fallback invalidation.
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_1"]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // A normal brand-new post with an active (non-empty) quote still patches directly without invalidation.
    qc.setQueryData(liveKey, [m1]);
    const normalQuotePost = makeMessage({
      id: "msg_normal_quote",
      body: "quoting an active message",
      createdAt: "2026-11-03T10:05:00.000Z",
      meta: {
        replyTo: {
          author: { type: "person", id: "usr_ada" },
          authorName: "Ada",
          excerpt: "still visible",
          messageId: "msg_1",
          threadId: null,
        },
      },
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: normalQuotePost },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_normal_quote"]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    qc.clear();
  });

  test("ignores strictly older out-of-order edits and falls back on same-millisecond edit ties without overwriting the newer edit", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const initial = makeMessage({
      id: "msg_1",
      body: "v0",
      createdAt: "2026-11-03T09:00:00.000Z",
      editedAt: null,
    });
    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    qc.setQueryData(liveKey, [initial]);

    // Edit #2 arrives first.
    const edit2 = makeMessage({
      ...initial,
      body: "edit #2 (latest)",
      editedAt: "2026-11-03T10:00:02.000Z",
    });
    await invalidateForEvent(
      qc,
      { type: "message.updated", payload: { message: edit2 }, scope: { kind: "channel", channelId: "ch_1" } },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("edit #2 (latest)");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    // Edit #1 (strictly older editedAt) arrives late: ignored without invalidation.
    const edit1Older = makeMessage({
      ...initial,
      body: "edit #1 (stale)",
      editedAt: "2026-11-03T10:00:01.000Z",
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.updated",
        payload: { message: edit1Older },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("edit #2 (latest)");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    // Late unedited message.posted echo (editedAt: null) cannot regress edit #2 either.
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: initial },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("edit #2 (latest)");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    // Same-millisecond tie with a different body: never overwrites edit #2; routes to fallback reconciliation.
    const edit1SameMs = makeMessage({
      ...initial,
      body: "edit #1 (same ms)",
      editedAt: "2026-11-03T10:00:02.000Z",
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.updated",
        payload: { message: edit1SameMs },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("edit #2 (latest)");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    qc.clear();
  });

  test("routes same-millisecond createdAt ties at page limit boundary to fallback reconciliation instead of risking wrong eviction", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const m1 = makeMessage({ id: "msg_a", body: "first", createdAt: "2026-11-03T10:00:00.000Z" });
    const m2 = makeMessage({ id: "msg_c", body: "second", createdAt: "2026-11-03T10:00:05.000Z" });
    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 2 },
    });
    qc.setQueryData(liveKey, [m1, m2]);

    // New message with identical millisecond createdAt as the newest boundary row at limit: fallback, no eviction.
    const sameNewestMs = makeMessage({
      id: "msg_b",
      body: "same ms as newest",
      createdAt: "2026-11-03T10:00:05.000Z",
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: sameNewestMs },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_a", "msg_c"]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // Same-millisecond eviction cut tie (two oldest rows share createdAt when a newer message pushes over limit).
    const t1 = makeMessage({ id: "msg_t1", body: "tie 1", createdAt: "2026-11-03T10:00:00.000Z" });
    const t2 = makeMessage({ id: "msg_t2", body: "tie 2", createdAt: "2026-11-03T10:00:00.000Z" });
    qc.setQueryData(liveKey, [t1, t2]);
    const newer = makeMessage({ id: "msg_t3", body: "newer", createdAt: "2026-11-03T10:00:09.000Z" });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: newer },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[]).map((m) => m.id)).toEqual(["msg_t1", "msg_t2"]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    qc.clear();
  });

  test("preserves cached root replyCount across concurrent edits while still honoring authoritative thread.info_changed", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const root = makeMessage({
      id: "msg_root",
      body: "v1",
      replyCount: 4,
      createdAt: "2026-11-03T09:00:00.000Z",
    });
    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    qc.setQueryData(liveKey, [root]);

    // Concurrent edit carrying stale lower replyCount (2) must not regress cached replyCount (4).
    const editedRoot = makeMessage({
      ...root,
      body: "v2 edited",
      replyCount: 2,
      editedAt: "2026-11-03T09:05:00.000Z",
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.updated",
        payload: { message: editedRoot },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    const afterEdit = (qc.getQueryData(liveKey) as Message[])[0];
    expect(afterEdit?.body).toBe("v2 edited");
    expect(afterEdit?.replyCount).toBe(4);

    // Authoritative thread.info_changed can still lower replyCount (e.g. after a reply deletion).
    await invalidateForEvent(
      qc,
      {
        type: "thread.info_changed",
        payload: { threadId: "msg_root", channelId: "ch_1", replyCount: 3 },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.replyCount).toBe(3);

    qc.clear();
  });

  test("prevents delayed message.posted echoes from reversing retractions, resurrecting scrubbed quotes, or un-deleting file flags", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });

    // 1. Entering retraction (un-retracted -> retracted) still patches cleanly in place with editedAt: null.
    const original = makeMessage({
      id: "msg_ret",
      author: { type: "agent", id: "agt_1" },
      body: "Original agent post",
      createdAt: "2026-11-03T09:00:00.000Z",
      editedAt: null,
    });
    qc.setQueryData(liveKey, [original]);

    const retracted = makeMessage({
      ...original,
      body: "",
      meta: { retracted: { actorUserId: "usr_ada", at: "2026-11-03T09:01:00.000Z" } },
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: retracted },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("");
    expect((qc.getQueryData(liveKey) as Message[])[0]?.meta.retracted?.actorUserId).toBe("usr_ada");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // Reset to clean retracted state so step 2 tests delayed original echo directly.
    qc.setQueryData(liveKey, [retracted]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    // 2. Delayed original message.posted arriving after retraction must NOT restore body or clear meta.retracted;
    //    it routes to fallback invalidation instead.
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: original },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("");
    expect((qc.getQueryData(liveKey) as Message[])[0]?.meta.retracted?.actorUserId).toBe("usr_ada");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // 3. After message.deleted scrubs Q's replyTo.excerpt to "", a delayed message.posted for Q
    //    (editedAt: null, original non-empty excerpt) must NOT resurrect the deleted excerpt.
    const target = makeMessage({
      id: "msg_target",
      body: "Secret target",
      createdAt: "2026-11-03T09:10:00.000Z",
    });
    const quotingOriginal = makeMessage({
      id: "msg_quoting",
      body: "Replying to target",
      createdAt: "2026-11-03T09:11:00.000Z",
      editedAt: null,
      meta: {
        replyTo: {
          author: { type: "person", id: "usr_ada" },
          authorName: "Ada",
          excerpt: "Secret target",
          messageId: "msg_target",
          threadId: null,
        },
      },
    });
    qc.setQueryData(liveKey, [target, quotingOriginal]);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    await invalidateForEvent(
      qc,
      {
        type: "message.deleted",
        payload: { messageId: "msg_target", channelId: "ch_1", threadId: null },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[1]?.meta.replyTo?.excerpt).toBe("");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: quotingOriginal },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[1]?.meta.replyTo?.excerpt).toBe("");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // 4. Delayed message.posted echo cannot un-delete a file attachment's deleted flag.
    const withDeletedFile = makeMessage({
      id: "msg_file",
      body: "Attachment",
      createdAt: "2026-11-03T09:20:00.000Z",
      meta: {
        files: [{ id: "file_1", title: "spec.pdf", version: 1, deleted: true }],
      },
    });
    const staleFileEcho = makeMessage({
      ...withDeletedFile,
      meta: {
        files: [{ id: "file_1", title: "spec.pdf", version: 1, deleted: false }],
      },
    });
    qc.setQueryData(liveKey, [withDeletedFile]);
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: staleFileEcho },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.meta.files?.[0]?.deleted).toBe(true);
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    qc.clear();
  });

  test("masks delayed undo snapshots immediately while reconciling with the server so redone posts and quotes are restored", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = createClient();

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });

    const redonePost = makeMessage({
      id: "msg_redone",
      author: { type: "agent", id: "agt_1" },
      body: "Restored agent answer",
      createdAt: "2026-11-03T10:00:00.000Z",
      editedAt: null,
    });
    const redoneQuote = makeMessage({
      id: "msg_quoting_redone",
      author: { type: "person", id: "usr_ada" },
      body: "Follow-up on answer",
      createdAt: "2026-11-03T10:01:00.000Z",
      editedAt: null,
      meta: {
        replyTo: {
          author: { type: "agent", id: "agt_1" },
          authorName: "Scout",
          excerpt: "Restored agent answer",
          messageId: "msg_redone",
          threadId: null,
        },
      },
    });
    qc.setQueryData(liveKey, [redonePost, redoneQuote]);

    let fetches = 0;
    let releaseFetch: ((rows: Message[]) => void) | undefined;
    let onFetchStart: (() => void) | undefined;
    const observer = new QueryObserver<Message[]>(qc, {
      queryKey: liveKey,
      queryFn: () => {
        fetches += 1;
        onFetchStart?.();
        onFetchStart = undefined;
        return new Promise<Message[]>((resolve) => {
          releaseFetch = resolve;
        });
      },
      staleTime: Number.POSITIVE_INFINITY,
    });
    const off = observer.subscribe(() => {});

    // 1. Delayed undo snapshot of the retracted post arrives after redo:
    //    masks immediately before refetch resolves, then server reconciliation restores the redone post.
    const delayedUndoPost = makeMessage({
      ...redonePost,
      body: "",
      meta: { retracted: { actorUserId: "usr_ada", at: "2026-11-03T10:02:00.000Z" } },
    });
    const firstFetchStarted = new Promise<void>((resolve) => {
      onFetchStart = resolve;
    });
    const postPromise = invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: delayedUndoPost },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    await firstFetchStarted;

    // Immediately masked while reconciliation fetch is in flight.
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("");
    expect((qc.getQueryData(liveKey) as Message[])[0]?.meta.retracted?.actorUserId).toBe("usr_ada");
    expect(fetches).toBe(1);

    // Server returns canonical redone state -> post is restored.
    releaseFetch?.([redonePost, redoneQuote]);
    await postPromise;
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("Restored agent answer");
    expect((qc.getQueryData(liveKey) as Message[])[0]?.meta.retracted).toBeUndefined();

    // 2. Delayed undo snapshot of the quoting message (editedAt: null, excerpt: "") arrives after redo:
    //    scrubs quote immediately before refetch resolves, then server reconciliation restores the quote excerpt.
    const delayedUndoQuote = makeMessage({
      ...redoneQuote,
      meta: {
        replyTo: {
          author: { type: "agent", id: "agt_1" },
          authorName: "Scout",
          excerpt: "",
          messageId: "msg_redone",
          threadId: null,
        },
      },
    });
    const secondFetchStarted = new Promise<void>((resolve) => {
      onFetchStart = resolve;
    });
    const quotePromise = invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: delayedUndoQuote },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    await secondFetchStarted;

    expect((qc.getQueryData(liveKey) as Message[])[1]?.meta.replyTo?.excerpt).toBe("");
    expect(fetches).toBe(2);

    releaseFetch?.([redonePost, redoneQuote]);
    await quotePromise;
    expect((qc.getQueryData(liveKey) as Message[])[1]?.meta.replyTo?.excerpt).toBe("Restored agent answer");

    off();
    qc.clear();
  });

  test("falls back to server reconciliation when a stale message snapshot carries a newly deleted attachment and invalidates channel messages on file.deleted", async () => {
    const qc = new QueryClient();
    const client = createClient();

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    const otherChannelKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_2",
      query: { limit: 50 },
    });

    const newerWithLiveFile = makeMessage({
      id: "msg_attach",
      body: "edited v2 body",
      createdAt: "2026-11-03T09:00:00.000Z",
      editedAt: "2026-11-03T09:05:00.000Z",
      meta: {
        files: [{ id: "file_1", title: "spec.pdf", version: 1, deleted: false }],
      },
    });
    qc.setQueryData(liveKey, [newerWithLiveFile]);
    qc.setQueryData(otherChannelKey, []);

    // Older editedAt snapshot hydrated after the attachment was deleted arrives via message.updated:
    // must NOT overwrite the newer body, and must trigger fallback reconciliation instead of dropping deleted: true.
    const staleWithDeletedFile = makeMessage({
      ...newerWithLiveFile,
      body: "older v1 body",
      editedAt: "2026-11-03T09:01:00.000Z",
      meta: {
        files: [{ id: "file_1", title: "spec.pdf", version: 1, deleted: true }],
      },
    });
    await invalidateForEvent(
      qc,
      {
        type: "message.updated",
        payload: { message: staleWithDeletedFile },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("edited v2 body");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // Same for stale message.posted snapshot carrying newly deleted attachment.
    qc.setQueryData(liveKey, [newerWithLiveFile]);
    await invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: staleWithDeletedFile },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect((qc.getQueryData(liveKey) as Message[])[0]?.body).toBe("edited v2 body");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);

    // Direct file.deleted event invalidates the file's channel messages without touching other channels.
    qc.setQueryData(liveKey, [newerWithLiveFile]);
    await invalidateForEvent(
      qc,
      {
        type: "file.deleted",
        payload: { fileId: "file_1", channelId: "ch_1" },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(otherChannelKey)?.isInvalidated).toBe(false);

    qc.clear();
  });

  test("masks back-to-back retracted post and scrubbed quote events before refetch resolves, then restores canonical state", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = createClient();

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });

    const redonePost = makeMessage({
      id: "msg_b2b_post",
      author: { type: "agent", id: "agt_1" },
      body: "Canonical redone answer",
      createdAt: "2026-11-03T10:00:00.000Z",
      editedAt: null,
    });
    const redoneQuote = makeMessage({
      id: "msg_b2b_quote",
      author: { type: "person", id: "usr_ada" },
      body: "Quoting the answer",
      createdAt: "2026-11-03T10:01:00.000Z",
      editedAt: null,
      meta: {
        replyTo: {
          author: { type: "agent", id: "agt_1" },
          authorName: "Scout",
          excerpt: "Canonical redone answer",
          messageId: "msg_b2b_post",
          threadId: null,
        },
      },
    });
    qc.setQueryData(liveKey, [redonePost, redoneQuote]);

    let fetches = 0;
    const resolvers: ((rows: Message[]) => void)[] = [];
    const fetchStarted: (() => void)[] = [];
    const nextFetch = () =>
      new Promise<void>((resolve) => {
        fetchStarted.push(resolve);
      });

    const observer = new QueryObserver<Message[]>(qc, {
      queryKey: liveKey,
      queryFn: () => {
        fetches += 1;
        fetchStarted.shift()?.();
        return new Promise<Message[]>((resolve) => {
          resolvers.push(resolve);
        });
      },
      staleTime: Number.POSITIVE_INFINITY,
    });
    const off = observer.subscribe(() => {});

    const delayedUndoPost = makeMessage({
      ...redonePost,
      body: "",
      meta: { retracted: { actorUserId: "usr_ada", at: "2026-11-03T10:02:00.000Z" } },
    });
    const delayedUndoQuote = makeMessage({
      ...redoneQuote,
      meta: {
        replyTo: {
          author: { type: "agent", id: "agt_1" },
          authorName: "Scout",
          excerpt: "",
          messageId: "msg_b2b_post",
          threadId: null,
        },
      },
    });

    // Dispatch BOTH undo events back-to-back BEFORE the first refetch resolves (matching server republish loop).
    const firstStarted = nextFetch();
    const firstPromise = invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: delayedUndoPost },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    await firstStarted;
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(liveKey)?.fetchStatus).toBe("fetching");

    const secondStarted = nextFetch();
    const secondPromise = invalidateForEvent(
      qc,
      {
        type: "message.posted",
        payload: { message: delayedUndoQuote },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );
    await secondStarted;

    // BOTH the post body AND the quote excerpt must be masked immediately while refetch is still pending!
    const whileFetching = qc.getQueryData(liveKey) as Message[];
    expect(whileFetching[0]?.body).toBe("");
    expect(whileFetching[0]?.meta.retracted?.actorUserId).toBe("usr_ada");
    expect(whileFetching[1]?.meta.replyTo?.excerpt).toBe("");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(true);
    expect(fetches).toBe(2);

    // Resolve the replacement fetch with canonical redone state (and release stale fetch #1 afterwards).
    resolvers[1]?.([redonePost, redoneQuote]);
    await secondPromise;
    resolvers[0]?.([delayedUndoPost, delayedUndoQuote]);
    await firstPromise;
    await Promise.resolve();
    await Promise.resolve();

    const restored = qc.getQueryData(liveKey) as Message[];
    expect(restored[0]?.body).toBe("Canonical redone answer");
    expect(restored[0]?.meta.retracted).toBeUndefined();
    expect(restored[1]?.meta.replyTo?.excerpt).toBe("Canonical redone answer");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);

    off();
    qc.clear();
  });

  test("file.deleted cancels an in-flight initial pending listChannelMessages fetch so deleted: true wins over stale deleted: false", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = createClient();

    const liveKey = queryKey(client, "listChannelMessages", {
      workspaceId: "w",
      channelId: "ch_1",
      query: { limit: 50 },
    });
    const staleWithLiveFile = makeMessage({
      id: "msg_file_init",
      body: "See attachment",
      createdAt: "2026-11-03T10:00:00.000Z",
      meta: {
        files: [{ id: "file_1", title: "spec.pdf", version: 1, deleted: false }],
      },
    });
    const freshWithDeletedFile = makeMessage({
      ...staleWithLiveFile,
      meta: {
        files: [{ id: "file_1", title: "spec.pdf", version: 1, deleted: true }],
      },
    });

    let fetches = 0;
    let releaseFirst: ((rows: Message[]) => void) | undefined;
    let off: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      const observer = new QueryObserver<Message[]>(qc, {
        queryKey: liveKey,
        queryFn: () => {
          fetches += 1;
          if (fetches === 1) {
            resolve();
            // Ignore AbortSignal to prove the stale response cannot clobber the replacement fetch.
            return new Promise<Message[]>((done) => {
              releaseFirst = done;
            });
          }
          return Promise.resolve([freshWithDeletedFile]);
        },
        staleTime: Number.POSITIVE_INFINITY,
      });
      off = observer.subscribe(() => {});
    });

    await firstStarted;
    expect(qc.getQueryState(liveKey)?.status).toBe("pending");
    expect(qc.getQueryState(liveKey)?.fetchStatus).toBe("fetching");
    expect(qc.getQueryData(liveKey)).toBeUndefined();

    // Deliver file.deleted while the initial empty-cache fetch is in flight.
    await invalidateForEvent(
      qc,
      {
        type: "file.deleted",
        payload: { fileId: "file_1", channelId: "ch_1" },
        scope: { kind: "channel", channelId: "ch_1" },
      },
      "w",
      client,
    );

    // Release the stale pre-deletion response (deleted: false); it must not win.
    releaseFirst?.([staleWithLiveFile]);
    await Promise.resolve();
    await Promise.resolve();

    expect(fetches).toBe(2);
    expect(qc.getQueryState(liveKey)?.status).toBe("success");
    expect(qc.getQueryState(liveKey)?.isInvalidated).toBe(false);
    expect((qc.getQueryData(liveKey) as Message[])[0]?.meta.files?.[0]?.deleted).toBe(true);

    off?.();
    qc.clear();
  });

  test("desk.conversation_updated invalidates listDeskMessages for that conversation", async () => {
    const ev = {
      type: "desk.conversation_updated" as const,
      payload: { conversationId: "ecv_1", bridgeId: "ebr_1" },
      scope: { kind: "workspace" as const },
    };
    expect(keysForEvent(ev, "w")).toEqual([
      { method: "listDeskConversations", args: { workspaceId: "w" } },
      { method: "getDeskConversation", args: { workspaceId: "w", conversationId: "ecv_1" } },
      { method: "listDeskMessages", args: { workspaceId: "w", conversationId: "ecv_1" } },
    ]);
    const qc = new QueryClient();
    const client = createClient();
    const k1 = queryKey(client, "listDeskMessages", { workspaceId: "w", conversationId: "ecv_1" });
    const k2 = queryKey(client, "listDeskMessages", { workspaceId: "w", conversationId: "ecv_2" });
    qc.setQueryData(k1, { messages: [], nextBefore: null });
    qc.setQueryData(k2, { messages: [], nextBefore: null });
    await invalidateForEvent(qc, ev, "w", client);
    expect(qc.getQueryState(k1)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(k2)?.isInvalidated).toBe(false);
    qc.clear();
  });

  test("a sector or bridge change refreshes every open desk conversation's header", async () => {
    const client = createClient();
    const conv = queryKey(client, "getDeskConversation", { workspaceId: "w", conversationId: "ecv_1" });
    const other = queryKey(client, "getDeskConversation", { workspaceId: "w2", conversationId: "ecv_1" });
    for (const ev of [
      {
        type: "sector.updated" as const,
        payload: { sectorId: "sec_1" },
        scope: { kind: "workspace" as const },
      },
      {
        type: "desk.bridge_updated" as const,
        payload: { bridgeId: "ebr_1" },
        scope: { kind: "workspace" as const },
      },
    ]) {
      const qc = new QueryClient();
      qc.setQueryData(conv, { id: "ecv_1" });
      qc.setQueryData(other, { id: "ecv_1" });
      await invalidateForEvent(qc, ev, "w", client);
      expect([ev.type, qc.getQueryState(conv)?.isInvalidated]).toEqual([ev.type, true]);
      expect(qc.getQueryState(other)?.isInvalidated).toBe(false);
      qc.clear();
    }
  });

  test("sector.updated and desk.bridge_updated reconcile an in-flight initial getDeskConversation fetch", async () => {
    const client = createClient();
    const conv = queryKey(client, "getDeskConversation", { workspaceId: "w", conversationId: "ecv_1" });
    for (const ev of [
      {
        type: "sector.updated" as const,
        payload: { sectorId: "sec_1" },
        scope: { kind: "workspace" as const },
      },
      {
        type: "desk.bridge_updated" as const,
        payload: { bridgeId: "ebr_1" },
        scope: { kind: "workspace" as const },
      },
    ]) {
      const qc = new QueryClient();
      let fetches = 0;
      let releaseFirst:
        | ((row: { id: string; runtime: { autoReplyStop: string | null } }) => void)
        | undefined;
      let off: (() => void) | undefined;
      const firstStarted = new Promise<void>((resolve) => {
        const observer = new QueryObserver<{ id: string; runtime: { autoReplyStop: string | null } }>(qc, {
          queryKey: conv,
          queryFn: () => {
            fetches += 1;
            if (fetches === 1) {
              resolve();
              return new Promise((done) => {
                releaseFirst = done;
              });
            }
            return Promise.resolve({ id: "ecv_1", runtime: { autoReplyStop: "sector_paused" } });
          },
          staleTime: Number.POSITIVE_INFINITY,
        });
        off = observer.subscribe(() => {});
      });

      await firstStarted;
      expect(qc.getQueryData(conv)).toBeUndefined();

      await invalidateForEvent(qc, ev, "w", client);
      // Stale initial fetch resolves after the event; the reconciled second fetch must win.
      releaseFirst?.({ id: "ecv_1", runtime: { autoReplyStop: null } });
      await Promise.resolve();
      await Promise.resolve();

      expect([ev.type, fetches]).toEqual([ev.type, 2]);
      expect(qc.getQueryState(conv)?.status).toBe("success");
      expect(qc.getQueryState(conv)?.isInvalidated).toBe(false);
      expect(
        (qc.getQueryData(conv) as { runtime: { autoReplyStop: string | null } } | undefined)?.runtime
          .autoReplyStop,
      ).toBe("sector_paused");

      off?.();
      qc.clear();
    }
  });
});
