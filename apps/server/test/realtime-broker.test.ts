import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRealtime, type SocketLike } from "@vanr/client";
import type postgres from "postgres";
import {
  type BrokerEnvelope,
  createInMemoryBroker,
  createPostgresNotifyBroker,
  decodeBrokerEnvelope,
  encodeBrokerEnvelope,
  MAX_PG_NOTIFY_BYTES,
  PG_REALTIME_CHANNEL,
  type PostgresNotifyClient,
  type RealtimeBroker,
} from "../src/realtime/broker";
import { type BrowserSocket, type BrowserSocketData, Hub, type Publisher } from "../src/realtime/hub";

type AssertAssignable<T, _U extends T> = true;
type _PgClientAssignable = AssertAssignable<PostgresNotifyClient, ReturnType<typeof postgres>>;

const hubForSocket = new WeakMap<BrowserSocket, Hub>();
const opened: BrowserSocket[] = [];
let server: ReturnType<typeof Bun.serve<BrowserSocketData>>;

beforeAll(() => {
  server = Bun.serve<BrowserSocketData>({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      const data: BrowserSocketData = {
        kind: "browser",
        workspaceId: url.searchParams.get("w") ?? "",
        userId: url.searchParams.get("u") ?? "",
        sessionId: url.searchParams.get("s") ?? "s1",
        channels: new Set(),
        lastTypingAt: new Map(),
      };
      if (srv.upgrade(req, { data })) return undefined;
      return new Response("upgrade", { status: 426 });
    },
    websocket: {
      open(ws) {
        opened.push(ws);
      },
      message() {},
      close(ws) {
        hubForSocket.get(ws)?.remove(ws);
      },
    },
  });
});

afterAll(() => server.stop(true));

interface Client {
  frames: unknown[];
  ws: WebSocket;
  socket: BrowserSocket;
}

async function connectTo(hub: Hub, workspaceId: string, userId: string, sessionId = "s1"): Promise<Client> {
  const before = opened.length;
  const ws = new WebSocket(`ws://localhost:${server.port}/?w=${workspaceId}&u=${userId}&s=${sessionId}`);
  const frames: unknown[] = [];
  ws.addEventListener("message", (ev) => frames.push(JSON.parse(String(ev.data))));
  await new Promise((resolve) => ws.addEventListener("open", resolve));
  while (opened.length === before) await Bun.sleep(1);
  const socket = opened.at(-1);
  if (!socket) throw new Error("missing socket");
  hubForSocket.set(socket, hub);
  hub.add(socket);
  return { frames, ws, socket };
}

const settle = () => Bun.sleep(30);

describe("realtime broker", () => {
  test("encodeBrokerEnvelope preserves small payloads and degrades oversized payloads to resync_required", () => {
    expect(MAX_PG_NOTIFY_BYTES).toBe(7_500);
    expect(PG_REALTIME_CHANNEL).toBe("vanr_realtime");

    const small: BrokerEnvelope = {
      originNodeId: "node_a",
      kind: "channel",
      channelId: "ch_1",
      event: { type: "message.posted", text: "hello" },
    };
    const encodedSmall = encodeBrokerEnvelope(small);
    expect(Buffer.byteLength(encodedSmall, "utf8")).toBeLessThanOrEqual(MAX_PG_NOTIFY_BYTES);
    expect(decodeBrokerEnvelope(encodedSmall)).toEqual(small);

    const exactAsciiPad =
      MAX_PG_NOTIFY_BYTES -
      Buffer.byteLength(
        encodeBrokerEnvelope({ ...small, event: { type: "message.posted", text: "" } }),
        "utf8",
      );
    const boundary: BrokerEnvelope = {
      ...small,
      event: { type: "message.posted", text: "a".repeat(exactAsciiPad) },
    };
    expect(Buffer.byteLength(encodeBrokerEnvelope(boundary), "utf8")).toBe(MAX_PG_NOTIFY_BYTES);
    expect(decodeBrokerEnvelope(encodeBrokerEnvelope(boundary))).toEqual(boundary);

    const multibyte: BrokerEnvelope = {
      originNodeId: "node_a",
      kind: "channel",
      channelId: "ch_1",
      event: { type: "message.posted", text: "é".repeat(4_000) },
    };
    expect((multibyte.event.text as string).length).toBeLessThan(MAX_PG_NOTIFY_BYTES);
    const encodedCompact = encodeBrokerEnvelope(multibyte);
    expect(Buffer.byteLength(encodedCompact, "utf8")).toBeLessThanOrEqual(MAX_PG_NOTIFY_BYTES);
    expect(decodeBrokerEnvelope(encodedCompact)).toEqual({
      originNodeId: "node_a",
      kind: "resync",
      scope: "channel",
      channelId: "ch_1",
      originalType: "message.posted",
    });
  });

  test("decodeBrokerEnvelope validates envelopes fail-closed", () => {
    const validCases: { raw: string; expected: BrokerEnvelope }[] = [
      {
        raw: JSON.stringify({
          originNodeId: "n1",
          kind: "channel",
          channelId: "c1",
          exceptUserId: "u2",
          extra: true,
          event: { type: "x" },
        }),
        expected: {
          originNodeId: "n1",
          kind: "channel",
          channelId: "c1",
          exceptUserId: "u2",
          event: { type: "x" },
        },
      },
      {
        raw: JSON.stringify({
          originNodeId: "n1",
          kind: "user",
          workspaceId: "w1",
          userId: "u1",
          channelId: "c1",
          event: { type: "y" },
        }),
        expected: {
          originNodeId: "n1",
          kind: "user",
          workspaceId: "w1",
          userId: "u1",
          channelId: "c1",
          event: { type: "y" },
        },
      },
      {
        raw: JSON.stringify({
          originNodeId: "n1",
          kind: "workspace",
          workspaceId: "w1",
          event: { type: "z" },
        }),
        expected: {
          originNodeId: "n1",
          kind: "workspace",
          workspaceId: "w1",
          event: { type: "z" },
        },
      },
    ];
    for (const c of validCases) {
      expect(decodeBrokerEnvelope(c.raw)).toEqual(c.expected);
    }

    const invalidCases = [
      "{not-json",
      "null",
      "[]",
      JSON.stringify({ kind: "workspace", workspaceId: "w1", event: { type: "a" } }),
      JSON.stringify({ originNodeId: "", kind: "workspace", workspaceId: "w1", event: { type: "a" } }),
      JSON.stringify({ originNodeId: "n1", kind: "invalid", workspaceId: "w1", event: { type: "a" } }),
      JSON.stringify({ originNodeId: "n1", kind: "workspace", workspaceId: "w1", event: {} }),
      JSON.stringify({ originNodeId: "n1", kind: "workspace", workspaceId: "w1", event: null }),
      JSON.stringify({ originNodeId: "n1", kind: "channel", event: { type: "a" } }),
      JSON.stringify({
        originNodeId: "n1",
        kind: "channel",
        channelId: "c1",
        exceptUserId: 12,
        event: { type: "a" },
      }),
      JSON.stringify({ originNodeId: "n1", kind: "user", workspaceId: "w1", event: { type: "a" } }),
      JSON.stringify({ originNodeId: "n1", kind: "user", userId: "u1", event: { type: "a" } }),
      JSON.stringify({
        originNodeId: "n1",
        kind: "user",
        workspaceId: "w1",
        userId: "u1",
        channelId: 9,
        event: { type: "a" },
      }),
      JSON.stringify({ originNodeId: "n1", kind: "workspace", event: { type: "a" } }),
    ];
    for (const raw of invalidCases) {
      expect(decodeBrokerEnvelope(raw)).toBeNull();
    }
  });

  test("two hubs fan out across an in-memory broker without echo loops and clean up on close", async () => {
    const inner = createInMemoryBroker();
    let publishCount = 0;
    const broker: RealtimeBroker = {
      publish(envelope) {
        publishCount++;
        return inner.publish(envelope);
      },
      subscribe: (handler) => inner.subscribe(handler),
      close: () => inner.close(),
    };

    const hubA: Hub = new Hub({ broker, nodeId: "node_a", replayBudget: { windowMs: 60_000 } });
    const hubB: Hub = new Hub({ broker, nodeId: "node_b", replayBudget: { windowMs: 60_000 } });
    const publisherCheck: Publisher = hubA;
    expect(publisherCheck).toBe(hubA);

    const ana = await connectTo(hubA, "w1", "ana");
    const bia = await connectTo(hubB, "w1", "bia");
    const caio = await connectTo(hubB, "w1", "caio");
    hubA.subscribe(ana.socket, "c1");
    hubB.subscribe(bia.socket, "c1");
    hubB.subscribe(caio.socket, "c1");

    const seenA: string[] = [];
    const seenB: string[] = [];
    hubA.onPublish((target, event) => seenA.push(`${target}:${event.type}`));
    hubB.onPublish((target, event) => seenB.push(`${target}:${event.type}`));

    hubA.toChannel("c1", { type: "message.posted", n: 1 }, { exceptUserId: "caio" });
    hubA.toUser("w1", "bia", { type: "draft.delta", text: "hi" }, { channelId: "c1" });
    hubA.toUser("w1", "bia", { type: "notification.created" });
    hubA.toWorkspace("w1", { type: "agent.updated" });
    await settle();

    expect(publishCount).toBe(4);
    expect(seenA).toEqual([
      "channel:c1:message.posted",
      "user:w1:bia:draft.delta",
      "user:w1:bia:notification.created",
      "workspace:w1:agent.updated",
    ]);
    expect(seenB).toEqual(seenA);

    expect(ana.frames).toEqual([
      { type: "event", channelId: "c1", seq: 1, event: { type: "message.posted", n: 1 } },
      { type: "event", scope: "workspace", event: { type: "agent.updated" } },
    ]);
    expect(bia.frames).toEqual([
      { type: "event", channelId: "c1", seq: 1, event: { type: "message.posted", n: 1 } },
      { type: "event", scope: "user", channelId: "c1", seq: 2, event: { type: "draft.delta", text: "hi" } },
      { type: "event", scope: "user", event: { type: "notification.created" } },
      { type: "event", scope: "workspace", event: { type: "agent.updated" } },
    ]);
    expect(caio.frames).toEqual([{ type: "event", scope: "workspace", event: { type: "agent.updated" } }]);

    hubA.subscribeWithReplay(ana.socket, "c1", 0);
    await hubA.close();
    expect(
      (hubA as unknown as { sessionSweepTimer: ReturnType<typeof setTimeout> | null }).sessionSweepTimer,
    ).toBeNull();

    seenA.length = 0;
    hubB.toWorkspace("w1", { type: "after.close" });
    await settle();
    expect(seenA).toEqual([]);
    expect(publishCount).toBe(5);

    await hubB.close();
    await broker.close();
    ana.ws.close();
    bia.ws.close();
    caio.ws.close();
  });

  test("hub tolerates synchronous and asynchronous broker publish failures", async () => {
    const syncFailBroker: RealtimeBroker = {
      publish() {
        throw new Error("sync boom");
      },
      subscribe: () => () => {},
      close: async () => {},
    };
    const asyncFailBroker: RealtimeBroker = {
      publish: async () => {
        throw new Error("async boom");
      },
      subscribe: () => () => {},
      close: async () => {},
    };
    const hub1 = new Hub({ broker: syncFailBroker, nodeId: "n1" });
    const hub2 = new Hub({ broker: asyncFailBroker, nodeId: "n2" });
    expect(() => hub1.toWorkspace("w1", { type: "x" })).not.toThrow();
    expect(() => hub2.toWorkspace("w1", { type: "y" })).not.toThrow();
    await settle();
    await hub1.close();
    await hub2.close();
  });

  test("createPostgresNotifyBroker encodes, decodes, handles errors, and closes cleanly", async () => {
    await expect(createPostgresNotifyBroker({})).rejects.toThrow("url or client");

    let onNotify!: (raw: string) => void;
    let listenedChannel = "";
    const sent: { channel: string; payload: string }[] = [];
    let unlistens = 0;
    let ends = 0;
    let failNotify = false;
    const errors: unknown[] = [];

    const client: PostgresNotifyClient = {
      async listen(channel, cb) {
        listenedChannel = channel;
        onNotify = cb;
        return {
          async unlisten() {
            unlistens++;
          },
        };
      },
      async notify(channel, payload) {
        if (failNotify) throw new Error("notify failed");
        sent.push({ channel, payload });
      },
      async end() {
        ends++;
      },
    };

    const broker = await createPostgresNotifyBroker({
      client,
      onError: (err) => errors.push(err),
    });
    expect(listenedChannel).toBe(PG_REALTIME_CHANNEL);

    const received: BrokerEnvelope[] = [];
    broker.subscribe((env) => received.push(env));
    broker.subscribe(() => {
      throw new Error("handler boom");
    });

    await broker.publish({
      originNodeId: "node_a",
      kind: "channel",
      channelId: "ch_big",
      event: { type: "wiki.updated", body: "x".repeat(MAX_PG_NOTIFY_BYTES + 200) },
    });
    expect(sent).toHaveLength(1);
    expect(Buffer.byteLength(sent[0]?.payload ?? "", "utf8")).toBeLessThanOrEqual(MAX_PG_NOTIFY_BYTES);
    expect(decodeBrokerEnvelope(sent[0]?.payload ?? "")).toEqual({
      originNodeId: "node_a",
      kind: "resync",
      scope: "channel",
      channelId: "ch_big",
      originalType: "wiki.updated",
    });

    onNotify("{bad-json");
    onNotify(sent[0]?.payload ?? "");
    expect(received).toHaveLength(1);
    expect(errors).toHaveLength(1);

    failNotify = true;
    await broker.publish({
      originNodeId: "node_a",
      kind: "workspace",
      workspaceId: "w1",
      event: { type: "ping" },
    });
    expect(errors).toHaveLength(2);

    await expect(
      broker.publish({
        originNodeId: "node_a",
        kind: "drop_user",
        workspaceId: "w1",
        userId: "u1",
        channelId: "ch_1",
      }),
    ).rejects.toThrow("notify failed");
    expect(errors).toHaveLength(3);

    await broker.close();
    await broker.close();
    expect(unlistens).toBe(1);
    expect(ends).toBe(1);

    let failedEnds = 0;
    await expect(
      createPostgresNotifyBroker({
        client: {
          listen: async () => {
            throw new Error("listen failed");
          },
          notify: async () => {},
          end: async () => {
            failedEnds++;
          },
        },
      }),
    ).rejects.toThrow("listen failed");
    expect(failedEnds).toBe(1);
  });

  test("propagates channel removal, workspace removal, and sign-out across hubs before subsequent events", async () => {
    const broker = createInMemoryBroker();
    const hubA = new Hub({ broker, nodeId: "node_a" });
    const hubB = new Hub({ broker, nodeId: "node_b" });

    const cChannel = await connectTo(hubB, "w1", "u_chan", "s_chan");
    const cWorkspace = await connectTo(hubB, "w1", "u_ws", "s_ws");
    const cSession = await connectTo(hubB, "w1", "u_sess", "s_sess");
    const closedCodes: Record<string, number> = {};
    cWorkspace.ws.addEventListener("close", (ev) => {
      closedCodes.ws = ev.code;
    });
    cSession.ws.addEventListener("close", (ev) => {
      closedCodes.sess = ev.code;
    });

    hubB.subscribe(cChannel.socket, "ch_priv");
    hubB.subscribe(cWorkspace.socket, "ch_priv");
    hubB.subscribe(cSession.socket, "ch_priv");

    hubA.dropUser("w1", "u_chan", "ch_priv");
    hubA.toChannel("ch_priv", { type: "message.posted", secret: "after-channel-drop" });

    hubA.dropUser("w1", "u_ws");
    hubA.toWorkspace("w1", { type: "workspace.updated", secret: "after-ws-drop" });

    hubA.dropSession("s_sess");
    hubA.toChannel("ch_priv", { type: "message.posted", secret: "after-session-drop" });

    await settle();

    expect(cChannel.frames).toContainEqual({ type: "unsubscribed", channelId: "ch_priv" });
    expect(JSON.stringify(cChannel.frames)).not.toContain("after-channel-drop");
    expect(JSON.stringify(cChannel.frames)).not.toContain("after-session-drop");
    expect(closedCodes.ws).toBe(4003);
    expect(closedCodes.sess).toBe(4401);
    expect(JSON.stringify(cWorkspace.frames)).not.toContain("after-ws-drop");
    expect(JSON.stringify(cSession.frames)).not.toContain("after-session-drop");

    cChannel.ws.close();
    await hubA.close();
    await hubB.close();
    await broker.close();
  });

  test("oversized channel, user, and workspace broker events trigger real RealtimeClient resync with zero ignored frames", async () => {
    const encodedBroker: RealtimeBroker = (() => {
      const handlers = new Set<(env: BrokerEnvelope) => void>();
      return {
        publish(envelope) {
          const decoded = decodeBrokerEnvelope(encodeBrokerEnvelope(envelope));
          if (!decoded) return;
          for (const h of [...handlers]) h(decoded);
        },
        subscribe(handler) {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
        async close() {
          handlers.clear();
        },
      };
    })();

    const hubA = new Hub({ broker: encodedBroker, nodeId: "node_a" });
    const hubB = new Hub({ broker: encodedBroker, nodeId: "node_b" });

    let clientSocket!: SocketLike;
    const ignored: unknown[] = [];
    const channelResyncs: { channelId: string; reason: string }[] = [];
    let reconnects = 0;

    const client = createRealtime({
      baseUrl: `http://localhost:${server.port}`,
      workspaceId: "w_big",
      createSocket: () => {
        const fake: SocketLike = {
          readyState: 1,
          send() {},
          close() {},
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        };
        clientSocket = fake;
        return fake;
      },
      onIgnoredFrame: (info) => ignored.push(info),
      onChannelResync: (channelId, reason) => channelResyncs.push({ channelId, reason }),
      onReconnect: () => {
        reconnects++;
      },
    });
    client.start();
    clientSocket.onopen?.({});
    clientSocket.onmessage?.({ data: JSON.stringify({ type: "ready", workspaceId: "w_big", userId: "u1" }) });
    client.subscribe("ch_big");

    const remoteConn = await connectTo(hubB, "w_big", "u1", "s_big");
    hubB.subscribe(remoteConn.socket, "ch_big");

    const huge = "x".repeat(MAX_PG_NOTIFY_BYTES + 500);
    hubA.toChannel("ch_big", { type: "message.posted", body: huge });
    hubA.toUser("w_big", "u1", { type: "notification.created", body: huge });
    hubA.toWorkspace("w_big", { type: "workspace.updated", body: huge });

    await settle();
    for (const frame of remoteConn.frames) {
      clientSocket.onmessage?.({ data: JSON.stringify(frame) });
    }

    expect(ignored).toEqual([]);
    expect(channelResyncs).toEqual([{ channelId: "ch_big", reason: "evicted" }]);
    expect(reconnects).toBe(2);

    client.stop();
    remoteConn.ws.close();
    await hubA.close();
    await hubB.close();
    await encodedBroker.close();
  });

  test("user-scoped oversized resync re-checks channel subscription after async authorization", async () => {
    const encodedBroker: RealtimeBroker = (() => {
      const handlers = new Set<(env: BrokerEnvelope) => void>();
      return {
        publish(envelope) {
          const decoded = decodeBrokerEnvelope(encodeBrokerEnvelope(envelope));
          if (!decoded) return;
          for (const h of [...handlers]) h(decoded);
        },
        subscribe(handler) {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
        async close() {
          handlers.clear();
        },
      };
    })();

    let releaseAuth!: () => void;
    const authGate = new Promise<void>((r) => {
      releaseAuth = r;
    });
    let authEntered!: () => void;
    const reachedAuth = new Promise<void>((r) => {
      authEntered = r;
    });

    const hubA = new Hub({ broker: encodedBroker, nodeId: "node_a" });
    const hubB = new Hub({
      broker: encodedBroker,
      nodeId: "node_b",
      authorizeDelivery: async () => {
        authEntered();
        await authGate;
        return true;
      },
    });

    const conn = await connectTo(hubB, "w_race", "u_race", "s_race");
    hubB.subscribe(conn.socket, "ch_race");

    const huge = "x".repeat(MAX_PG_NOTIFY_BYTES + 500);
    hubA.toUser("w_race", "u_race", { type: "draft.delta", body: huge }, { channelId: "ch_race" });

    await reachedAuth;
    hubB.unsubscribe(conn.socket, "ch_race");
    releaseAuth();
    await settle();

    expect(conn.frames).toEqual([{ type: "resync", scope: "user" }]);

    conn.ws.close();
    await hubA.close();
    await hubB.close();
    await encodedBroker.close();
  });

  test("delayed async notification client cannot reorder private event ahead of revocation, and failed revocation still blocks events from B and C via receiver-side authorization", async () => {
    const handlers = new Set<(env: BrokerEnvelope) => void>();
    const deliveredKinds: string[] = [];
    let failRevocation = false;
    const delayedBroker: RealtimeBroker = {
      async publish(envelope) {
        if (envelope.kind === "drop_user" || envelope.kind === "drop_session") {
          await Bun.sleep(40);
          if (failRevocation) throw new Error("revocation notify failed");
        } else {
          await Bun.sleep(1);
        }
        deliveredKinds.push(envelope.kind);
        for (const h of [...handlers]) h(envelope);
      },
      subscribe(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      async close() {
        handlers.clear();
      },
    };

    const allowedAccess = new Set<string>([
      "u_delayed:ch_delayed",
      "u_revoked_local:ch_local",
      "u_revoked_remote:ch_remote",
    ]);
    const authorizeDelivery = async (ws: BrowserSocket, target: { channelId?: string }) =>
      target.channelId ? allowedAccess.has(`${ws.data.userId}:${target.channelId}`) : true;

    const hubA = new Hub({ broker: delayedBroker, nodeId: "node_a", authorizeDelivery });
    const hubB = new Hub({ broker: delayedBroker, nodeId: "node_b", authorizeDelivery });
    const hubC = new Hub({ broker: delayedBroker, nodeId: "node_c", authorizeDelivery });

    const remote = await connectTo(hubB, "w1", "u_delayed", "s_delayed");
    hubB.subscribe(remote.socket, "ch_delayed");

    const dropPromise = hubA.dropUser("w1", "u_delayed", "ch_delayed");
    hubA.toChannel("ch_delayed", { type: "message.posted", secret: "must-not-overtake" });
    await dropPromise;
    await settle();

    expect(deliveredKinds).toEqual(["drop_user", "channel"]);
    expect(remote.frames).toEqual([{ type: "unsubscribed", channelId: "ch_delayed" }]);

    const revokedLocal = await connectTo(hubB, "w1", "u_revoked_local", "s_revoked_local");
    hubB.subscribe(revokedLocal.socket, "ch_local");
    const revokedRemote = await connectTo(hubB, "w1", "u_revoked_remote", "s_revoked_remote");
    hubB.subscribe(revokedRemote.socket, "ch_remote");

    failRevocation = true;
    allowedAccess.delete("u_revoked_local:ch_local");
    allowedAccess.delete("u_revoked_remote:ch_remote");
    await hubA.dropUser("w1", "u_revoked_local", "ch_local");
    await hubA.dropUser("w1", "u_revoked_remote", "ch_remote");

    hubB.toChannel("ch_local", { type: "message.posted", secret: "from-replica-b" });
    hubC.toChannel("ch_remote", { type: "message.posted", secret: "from-replica-c" });
    await settle();

    expect(revokedLocal.frames).toEqual([{ type: "unsubscribed", channelId: "ch_local" }]);
    expect(revokedRemote.frames).toEqual([{ type: "unsubscribed", channelId: "ch_remote" }]);
    expect(JSON.stringify(revokedLocal.frames)).not.toContain("from-replica-b");
    expect(JSON.stringify(revokedRemote.frames)).not.toContain("from-replica-c");

    remote.ws.close();
    revokedLocal.ws.close();
    revokedRemote.ws.close();
    await hubA.close();
    await hubB.close();
    await hubC.close();
    await delayedBroker.close();
  });
});
