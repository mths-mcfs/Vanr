// The hub on real browser sockets: a Bun server upgrades each client with its workspace and user, and the
// tests read what each client receives.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { EventType } from "@ag-ui/core";
import { toAgUiEvents, validateAgUiEvent } from "./ag-ui";
import { type BrowserSocket, type BrowserSocketData, Hub, type RealtimeEvent } from "./hub";

const hub = new Hub();
const opened = new Map<string, BrowserSocket>();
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
        sessionId: "s",
        channels: new Set(),
        lastTypingAt: new Map(),
      };
      if (srv.upgrade(req, { data })) return undefined;
      return new Response("upgrade", { status: 426 });
    },
    websocket: {
      open(ws) {
        hub.add(ws);
        opened.set(`${ws.data.workspaceId}:${ws.data.userId}:${opened.size}`, ws);
      },
      message() {},
      close(ws) {
        hub.remove(ws);
      },
    },
  });
});
afterAll(() => server.stop(true));

interface Client {
  frames: unknown[];
  closed: Promise<number>;
  ws: WebSocket;
  socket: BrowserSocket;
}

async function connect(workspaceId: string, userId: string): Promise<Client> {
  const before = opened.size;
  const ws = new WebSocket(`ws://localhost:${server.port}/?w=${workspaceId}&u=${userId}`);
  const frames: unknown[] = [];
  ws.addEventListener("message", (ev) => frames.push(JSON.parse(String(ev.data))));
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (ev) => resolve(ev.code)));
  await new Promise((resolve) => ws.addEventListener("open", resolve));
  while (opened.size === before) await Bun.sleep(1);
  const socket = [...opened.values()].at(-1);
  if (!socket) throw new Error("no server socket");
  return { frames, closed, ws, socket };
}

/** Lets the frames already sent arrive. */
const settle = () => Bun.sleep(30);

const event = (type: string): RealtimeEvent => ({ type, n: 1 });

describe("realtime hub", () => {
  test("a channel event reaches only the channel's subscribers, except the user asked to skip", async () => {
    const ana = await connect("w1", "ana");
    const bia = await connect("w1", "bia");
    const caio = await connect("w1", "caio");
    hub.subscribe(ana.socket, "c1");
    hub.subscribe(bia.socket, "c1");
    hub.toChannel("c1", event("message.posted"), { exceptUserId: "bia" });
    await settle();
    expect(ana.frames).toEqual([{ type: "event", channelId: "c1", seq: 1, event: event("message.posted") }]);
    expect(bia.frames).toEqual([]);
    expect(caio.frames).toEqual([]);
    hub.unsubscribe(ana.socket, "c1");
    hub.toChannel("c1", event("message.updated"));
    await settle();
    expect(ana.frames).toHaveLength(1);
    expect(bia.frames).toEqual([{ type: "event", channelId: "c1", seq: 2, event: event("message.updated") }]);
    for (const c of [ana, bia, caio]) c.ws.close();
  });

  test("user and workspace events stay inside their workspace", async () => {
    const mine = await connect("w2", "dani");
    const myOtherTab = await connect("w2", "dani");
    const colleague = await connect("w2", "edu");
    const elsewhere = await connect("w3", "dani");
    hub.toUser("w2", "dani", event("notification.created"));
    hub.toWorkspace("w2", event("agent.updated"));
    await settle();
    const user = { type: "event", scope: "user", event: event("notification.created") };
    const workspace = { type: "event", scope: "workspace", event: event("agent.updated") };
    expect(mine.frames).toEqual([user, workspace]);
    expect(myOtherTab.frames).toEqual([user, workspace]);
    expect(colleague.frames).toEqual([workspace]);
    expect(elsewhere.frames).toEqual([]);
    for (const c of [mine, myOtherTab, colleague, elsewhere]) c.ws.close();
  });

  test("online while a socket is open; a closed socket gets nothing more", async () => {
    const fabi = await connect("w4", "fabi");
    hub.subscribe(fabi.socket, "c4");
    expect(hub.isOnline("w4", "fabi")).toBe(true);
    expect(hub.isOnline("w4", "nobody")).toBe(false);
    fabi.ws.close();
    await fabi.closed;
    while (hub.isOnline("w4", "fabi")) await Bun.sleep(1);
    hub.toChannel("c4", event("message.posted"));
    hub.toWorkspace("w4", event("agent.updated"));
    await settle();
    expect(fabi.frames).toEqual([]);
  });

  test("losing access: from one channel stops its events and says so; from the workspace closes the sockets with 4003", async () => {
    const gabi = await connect("w5", "gabi");
    const gabiOtherTab = await connect("w5", "gabi");
    hub.subscribe(gabi.socket, "c5");
    hub.subscribe(gabi.socket, "c6");
    hub.dropUser("w5", "gabi", "c5");
    hub.toChannel("c5", event("message.posted"));
    hub.toChannel("c6", event("message.posted"));
    await settle();
    expect(gabi.frames).toEqual([
      { type: "unsubscribed", channelId: "c5" },
      { type: "event", channelId: "c6", seq: 1, event: event("message.posted") },
    ]);
    // A tab that didn't follow the channel has nothing to drop.
    expect(gabiOtherTab.frames).toEqual([]);
    gabi.frames.length = 0;
    hub.dropUser("w5", "gabi");
    expect(await gabi.closed).toBe(4003);
    expect(gabi.frames).toEqual([{ type: "unsubscribed", channelId: "c6" }]);
    expect(await gabiOtherTab.closed).toBe(4003);
  });

  test("a listener sees every publication with its target until it unsubscribes", async () => {
    const seen: [string, string][] = [];
    const stop = hub.onPublish((target, e) => seen.push([target, e.type]));
    hub.toChannel("c7", event("a"));
    hub.toUser("w7", "hugo", event("b"));
    hub.toWorkspace("w7", event("c"));
    stop();
    hub.toWorkspace("w7", event("d"));
    expect(seen).toEqual([
      ["channel:c7", "a"],
      ["user:w7:hugo", "b"],
      ["workspace:w7", "c"],
    ]);
  });

  test("resumable replay preserves exact original audience: requester-only drafts NEVER leak to another member", async () => {
    // Emit events while both Ana and Bob are disconnected (realistic reconnect window)
    hub.toChannel("c8", { type: "run.text_delta", runId: "r_pub", agentId: "a1", text: "public-1", seq: 0 });
    hub.toUser(
      "w8",
      "ana",
      {
        type: "run.text_delta",
        runId: "r_draft",
        agentId: "a1",
        channelId: "c8",
        text: "secret-draft",
        seq: 0,
      },
      { channelId: "c8" },
    );
    hub.toChannel("c8", { type: "person.typing", userId: "bob", ttlMs: 6000 }, { exceptUserId: "bob" });
    hub.toChannel("c8", { type: "run.text_delta", runId: "r_pub", agentId: "a1", text: "public-2", seq: 1 });

    // Both reconnect
    const ana = await connect("w8", "ana");
    const bob = await connect("w8", "bob");

    // Bob replays from seq 0: MUST see public-1 and public-2, MUST NOT see Ana's draft or his own typing!
    const bobRes = hub.subscribeWithReplay(bob.socket, "c8", 0);
    // Ana replays from seq 0: MUST see public-1, her own secret-draft, Bob's typing, and public-2!
    const anaRes = hub.subscribeWithReplay(ana.socket, "c8", 0);
    // Live event arrives immediately after subscribeWithReplay: MUST appear AFTER all replayed frames!
    hub.toChannel("c8", {
      type: "run.text_delta",
      runId: "r_pub",
      agentId: "a1",
      text: "public-3-live",
      seq: 2,
    });
    await settle();

    expect(bobRes).toEqual({ seq: 4, replayed: 2, resync: false });
    expect(anaRes).toEqual({ seq: 4, replayed: 4, resync: false });

    const bobEvents = bob.frames.filter((f: unknown) => (f as { type?: string }).type === "event") as Array<{
      seq: number;
      replay?: boolean;
      event: RealtimeEvent;
    }>;
    expect(bobEvents.map((e) => [e.seq, e.replay ?? false, e.event.text])).toEqual([
      [1, true, "public-1"],
      [4, true, "public-2"],
      [5, false, "public-3-live"],
    ]);
    expect(JSON.stringify(bob.frames)).not.toContain("secret-draft");

    const anaEvents = ana.frames.filter((f: unknown) => (f as { type?: string }).type === "event") as Array<{
      seq: number;
      scope?: string;
      replay?: boolean;
      event: RealtimeEvent;
    }>;
    expect(anaEvents.map((e) => [e.seq, e.scope ?? "channel", e.replay ?? false, e.event.type])).toEqual([
      [1, "channel", true, "run.text_delta"],
      [2, "user", true, "run.text_delta"],
      [3, "channel", true, "person.typing"],
      [4, "channel", true, "run.text_delta"],
      [5, "channel", false, "run.text_delta"],
    ]);

    // AG-UI replay also enforces strict audience isolation and schema validity
    const bobAgUi = hub.replayAgUi("c8", { workspaceId: "w8", userId: "bob" }, 0);
    const anaAgUi = hub.replayAgUi("c8", { workspaceId: "w8", userId: "ana" }, 0);
    expect(JSON.stringify(bobAgUi.events)).not.toContain("secret-draft");
    expect(JSON.stringify(anaAgUi.events)).toContain("secret-draft");
    for (const ev of [...bobAgUi.events, ...anaAgUi.events]) {
      expect(validateAgUiEvent(ev).success).toBe(true);
    }

    ana.ws.close();
    bob.ws.close();
  });

  test("buffer eviction and cursor-ahead trigger explicit resync signals without gapped replay", async () => {
    const smallHub = new Hub({ bufferSize: 3 });
    const ana = await connect("w9", "ana");
    // Swap registration onto smallHub for this unit test
    hub.remove(ana.socket);
    smallHub.add(ana.socket);

    for (let i = 1; i <= 6; i++) {
      smallHub.toChannel("c9", {
        type: "run.text_delta",
        runId: "r1",
        agentId: "a1",
        text: `d${i}`,
        seq: i - 1,
      });
    }
    // Buffer holds seq 4, 5, 6. Asking afterSeq=1 is evicted!
    const evicted = smallHub.subscribeWithReplay(ana.socket, "c9", 1);
    expect(evicted).toEqual({ seq: 6, replayed: 0, resync: true, reason: "evicted" });

    // Asking afterSeq=3 is right before oldestSeq=4, so all missed events (4, 5, 6) are present!
    const exact = smallHub.subscribeWithReplay(ana.socket, "c9", 3);
    expect(exact).toEqual({ seq: 6, replayed: 3, resync: false });

    // Asking afterSeq=99 (ahead of server after restart) signals cursor_ahead resync
    const ahead = smallHub.subscribeWithReplay(ana.socket, "c9", 99);
    expect(ahead).toEqual({ seq: 6, replayed: 0, resync: true, reason: "cursor_ahead" });

    smallHub.remove(ana.socket);
    ana.ws.close();
  });

  test("toAgUiEvents adapts Vanr run lifecycle events into Zod-valid @ag-ui/core@1.0.5 events", () => {
    const events: RealtimeEvent[] = [
      { type: "run.status_changed", runId: "r1", agentId: "a1", channelId: "c1", status: "running" },
      { type: "run.thinking", runId: "r1", agentId: "a1", turn: 0 },
      { type: "run.text_delta", runId: "r1", agentId: "a1", text: "Hello", seq: 0, turn: 0 },
      {
        type: "run.tool_call",
        runId: "r1",
        agentId: "a1",
        toolUseId: "tu1",
        tool: "search",
        input: { q: "x" },
        turn: 0,
      },
      {
        type: "run.tool_result",
        runId: "r1",
        agentId: "a1",
        toolUseId: "tu1",
        tool: "search",
        text: "found",
        isError: false,
      },
      { type: "run.tool_call", runId: "r1", agentId: "a1", toolUseId: "tu1", tool: null, turn: 0 },
      { type: "delegation.started", runId: "r1", delegationId: "del1", delegateAgentId: "a2" },
      { type: "delegation.completed", runId: "r1", delegationId: "del1", delegateAgentId: "a2" },
      { type: "run.completed", runId: "r1", agentId: "a1", status: "done", messageId: "m1" },
      { type: "run.stopped", runId: "r2", agentId: "a1" },
    ];
    const adapted = events.flatMap((e, i) =>
      toAgUiEvents(e, { channelId: "c1", seq: i + 1, timestamp: 1700000000000 }),
    );
    expect(adapted.map((a) => a.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.STEP_STARTED,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_RESULT,
      EventType.TOOL_CALL_END,
      EventType.SUBAGENT_STARTED,
      EventType.SUBAGENT_FINISHED,
      EventType.RUN_FINISHED,
      EventType.RUN_FINISHED,
    ]);
    for (const ev of adapted) {
      const check = validateAgUiEvent(ev);
      expect(check.success).toBe(true);
    }
  });
});
