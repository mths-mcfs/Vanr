import { describe, expect, test } from "bun:test";
import { ManualClock } from "../clock.ts";
import { fakeSockets } from "../testing/fake-socket.ts";
import { type AnyRealtimeEvent, RealtimeClient } from "./socket.ts";

describe("RealtimeClient resumable stream cursors", () => {
  test("tracks channel seq, sends afterSeq on reconnect, deduplicates seq, and preserves user scope", () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const received: AnyRealtimeEvent[] = [];
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
    });
    rt.onAny((ev) => received.push(ev));
    rt.start();
    sockets.last.open();

    rt.subscribe("ch_1");
    expect(sockets.last.sent).toEqual([{ type: "subscribe", channelId: "ch_1" }]);

    sockets.last.push({ type: "subscribed", channelId: "ch_1", epoch: "gen_1", seq: 0 });
    expect(rt.channelCursor("ch_1")).toBe(0);
    expect(rt.channelStreamEpoch("ch_1")).toBe("gen_1");

    // Receive seq 1 (channel) and seq 2 (user-scoped private draft on same channel)
    sockets.last.push({
      type: "event",
      channelId: "ch_1",
      seq: 1,
      event: { type: "run.text_delta", runId: "r_pub", agentId: "a1", text: "Hi ", seq: 0 },
    });
    sockets.last.push({
      type: "event",
      scope: "user",
      channelId: "ch_1",
      seq: 2,
      event: {
        type: "run.text_delta",
        runId: "r_draft",
        agentId: "a1",
        channelId: "ch_1",
        text: "Draft ",
        seq: 0,
      },
    });
    // Duplicate seq 2 is ignored
    sockets.last.push({
      type: "event",
      scope: "user",
      channelId: "ch_1",
      seq: 2,
      event: {
        type: "run.text_delta",
        runId: "r_draft",
        agentId: "a1",
        channelId: "ch_1",
        text: "DUP",
        seq: 0,
      },
    });

    expect(rt.channelCursor("ch_1")).toBe(2);
    expect(received).toHaveLength(2);
    expect(received[0]?.scope).toEqual({ kind: "channel", channelId: "ch_1" });
    expect(received[1]?.scope).toEqual({ kind: "user" });

    // Drop and reconnect -> client sends afterSeq: 2 AND epoch: "gen_1"
    sockets.last.drop();
    clock.advance(500);
    sockets.last.open();
    expect(sockets.last.sent).toEqual([
      { type: "subscribe", channelId: "ch_1", afterSeq: 2, epoch: "gen_1" },
    ]);

    // Server sends subscribed ack with replayed: 2, then replayed frames 3 and 4, then live frame 5
    sockets.last.push({ type: "subscribed", channelId: "ch_1", epoch: "gen_1", seq: 4, replayed: 2 });
    sockets.last.push({
      type: "event",
      channelId: "ch_1",
      seq: 3,
      replay: true,
      event: { type: "run.text_delta", runId: "r_pub", agentId: "a1", text: "there", seq: 1 },
    });
    sockets.last.push({
      type: "event",
      scope: "user",
      channelId: "ch_1",
      seq: 4,
      replay: true,
      event: {
        type: "run.text_delta",
        runId: "r_draft",
        agentId: "a1",
        channelId: "ch_1",
        text: "continued",
        seq: 1,
      },
    });
    sockets.last.push({
      type: "event",
      channelId: "ch_1",
      seq: 5,
      event: { type: "run.text_delta", runId: "r_pub", agentId: "a1", text: "!", seq: 2 },
    });

    expect(rt.channelCursor("ch_1")).toBe(5);
    expect(received.map((e) => [e.seq, e.replay ?? false, (e.payload as { text?: string }).text])).toEqual([
      [1, false, "Hi "],
      [2, false, "Draft "],
      [3, true, "there"],
      [4, true, "continued"],
      [5, false, "!"],
    ]);
  });

  test("signals onChannelResync and resets cursor when buffer evicted or server restarted", () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const resyncs: Array<[string, string]> = [];
    const received: AnyRealtimeEvent[] = [];
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
      onChannelResync: (channelId, reason) => resyncs.push([channelId, reason]),
    });
    rt.onAny((ev) => received.push(ev));
    rt.start();
    sockets.last.open();
    rt.subscribe("ch_1");
    sockets.last.push({ type: "subscribed", channelId: "ch_1", seq: 50 });

    sockets.last.drop();
    clock.advance(500);
    sockets.last.open();
    expect(sockets.last.sent).toEqual([{ type: "subscribe", channelId: "ch_1", afterSeq: 50 }]);

    // Server restarted -> seq reset to 1, resync: true, reason: cursor_ahead
    sockets.last.push({
      type: "subscribed",
      channelId: "ch_1",
      seq: 1,
      resync: true,
      reason: "cursor_ahead",
    });
    expect(resyncs).toEqual([["ch_1", "cursor_ahead"]]);
    expect(rt.channelCursor("ch_1")).toBe(1);

    // Next live event seq 2 is accepted (NOT dropped by old cursor 50!)
    sockets.last.push({
      type: "event",
      channelId: "ch_1",
      seq: 2,
      event: { type: "run.text_delta", runId: "r2", agentId: "a1", text: "fresh", seq: 0 },
    });
    expect(received).toHaveLength(1);
    expect(rt.channelCursor("ch_1")).toBe(2);

    // Forbidden clears channel cursor and epoch
    sockets.last.push({ type: "error", code: "forbidden", channelId: "ch_1" });
    expect(rt.channelCursor("ch_1")).toBeUndefined();
    expect(rt.channelStreamEpoch("ch_1")).toBeUndefined();
  });

  test("handles epoch_mismatch resync even when new server seq >= old cursor", () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const resyncs: Array<[string, string]> = [];
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
      onChannelResync: (channelId, reason) => resyncs.push([channelId, reason]),
    });
    rt.start();
    sockets.last.open();
    rt.subscribe("ch_1");
    sockets.last.push({ type: "subscribed", channelId: "ch_1", epoch: "gen_old", seq: 10 });

    sockets.last.drop();
    clock.advance(500);
    sockets.last.open();
    expect(sockets.last.sent).toEqual([
      { type: "subscribe", channelId: "ch_1", afterSeq: 10, epoch: "gen_old" },
    ]);

    // Restarted server emitted 12 events on new epoch "gen_new"
    sockets.last.push({
      type: "subscribed",
      channelId: "ch_1",
      epoch: "gen_new",
      seq: 12,
      resync: true,
      reason: "epoch_mismatch",
    });
    expect(resyncs).toEqual([["ch_1", "epoch_mismatch"]]);
    expect(rt.channelCursor("ch_1")).toBe(12);
    expect(rt.channelStreamEpoch("ch_1")).toBe("gen_new");
  });

  test("early live event during resume is buffered and emitted strictly AFTER lower replayed same-run deltas", () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const received: AnyRealtimeEvent[] = [];
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
    });
    rt.onAny((ev) => received.push(ev));
    rt.start();
    sockets.last.open();
    rt.subscribe("ch_1");
    sockets.last.push({ type: "subscribed", channelId: "ch_1", epoch: "gen_1", seq: 1 });

    // Disconnect at cursor 1 and reconnect
    sockets.last.drop();
    clock.advance(500);
    sockets.last.open();
    expect(sockets.last.sent).toEqual([
      { type: "subscribe", channelId: "ch_1", afterSeq: 1, epoch: "gen_1" },
    ]);

    // While server awaits canReadChannel, same-run delta seq 3 (textSeq 1, "B") arrives BEFORE subscribed ack!
    sockets.last.push({
      type: "event",
      scope: "user",
      channelId: "ch_1",
      seq: 3,
      event: {
        type: "run.text_delta",
        runId: "r_same",
        agentId: "a1",
        channelId: "ch_1",
        text: "B",
        seq: 1,
      },
    });
    // Buffered until replay completes: cursor stays 1 and nothing emitted out of order yet!
    expect(rt.channelCursor("ch_1")).toBe(1);
    expect(received).toHaveLength(0);

    // Server finishes auth, acks seq 3 with replayed: 1 (seq 2 only; seq 3 already sent via noteSent)
    sockets.last.push({ type: "subscribed", channelId: "ch_1", epoch: "gen_1", seq: 3, replayed: 1 });
    sockets.last.push({
      type: "event",
      channelId: "ch_1",
      seq: 2,
      replay: true,
      event: { type: "run.text_delta", runId: "r_same", agentId: "a1", text: "A", seq: 0 },
    });
    // Replaying seq 2 finishes replay and flushes buffered seq 3 in strict ascending order [2, 3]!
    expect(rt.channelCursor("ch_1")).toBe(3);
    // Duplicate seq 3 is still suppressed
    sockets.last.push({
      type: "event",
      scope: "user",
      channelId: "ch_1",
      seq: 3,
      event: {
        type: "run.text_delta",
        runId: "r_same",
        agentId: "a1",
        channelId: "ch_1",
        text: "DUP",
        seq: 1,
      },
    });
    // Next live seq 4 delivers normally
    sockets.last.push({
      type: "event",
      channelId: "ch_1",
      seq: 4,
      event: { type: "run.text_delta", runId: "r_same", agentId: "a1", text: "C", seq: 2 },
    });

    expect(rt.channelCursor("ch_1")).toBe(4);
    expect(received.map((e) => [e.seq, (e.payload as { text?: string }).text])).toEqual([
      [2, "A"],
      [3, "B"],
      [4, "C"],
    ]);
  });

  test("buffered early seq dropped before ack replays in strict order on next reconnect without duplicates", () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const received: AnyRealtimeEvent[] = [];
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
    });
    rt.onAny((ev) => received.push(ev));
    rt.start();
    sockets.last.open();
    rt.subscribe("ch_1");
    sockets.last.push({ type: "subscribed", channelId: "ch_1", epoch: "gen_1", seq: 1 });

    // Disconnect #1 and reconnect
    sockets.last.drop();
    clock.advance(500);
    sockets.last.open();
    // Early `toUser` seq 3 arrives BEFORE `subscribed` ack -> buffered (NOT emitted yet)
    sockets.last.push({
      type: "event",
      scope: "user",
      channelId: "ch_1",
      seq: 3,
      event: {
        type: "run.text_delta",
        runId: "r_same",
        agentId: "a1",
        channelId: "ch_1",
        text: "B",
        seq: 1,
      },
    });
    expect(rt.channelCursor("ch_1")).toBe(1);
    expect(received).toHaveLength(0);

    // Socket drops AGAIN BEFORE `subscribed` ack -> unconfirmed buffer discarded, next reconnect replays [2, 3]
    sockets.last.drop();
    clock.advance(2000);
    sockets.last.open();
    expect(sockets.last.sent).toEqual([
      { type: "subscribe", channelId: "ch_1", afterSeq: 1, epoch: "gen_1" },
    ]);

    // Server acks same epoch with replayed: 2 (both seq 2 and seq 3)
    sockets.last.push({ type: "subscribed", channelId: "ch_1", epoch: "gen_1", seq: 3, replayed: 2 });
    sockets.last.push({
      type: "event",
      channelId: "ch_1",
      seq: 2,
      replay: true,
      event: { type: "run.text_delta", runId: "r_same", agentId: "a1", text: "A", seq: 0 },
    });
    sockets.last.push({
      type: "event",
      scope: "user",
      channelId: "ch_1",
      seq: 3,
      replay: true,
      event: {
        type: "run.text_delta",
        runId: "r_same",
        agentId: "a1",
        channelId: "ch_1",
        text: "B",
        seq: 1,
      },
    });
    expect(rt.channelCursor("ch_1")).toBe(3);

    // Subsequent live seq 4 delivers normally
    sockets.last.push({
      type: "event",
      channelId: "ch_1",
      seq: 4,
      event: { type: "run.text_delta", runId: "r_same", agentId: "a1", text: "C", seq: 2 },
    });
    expect(rt.channelCursor("ch_1")).toBe(4);
    expect(received.map((e) => [e.seq, (e.payload as { text?: string }).text])).toEqual([
      [2, "A"],
      [3, "B"],
      [4, "C"],
    ]);
  });

  test("unsubscribed toUser event with channelId and seq does not seed channelSeq before subscribe", () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
    });
    rt.start();
    sockets.last.open();
    // User is NOT subscribed to `ch_unsub`, yet receives a `toUser` event carrying `channelId` + `seq`.
    sockets.last.push({
      type: "event",
      scope: "user",
      channelId: "ch_unsub",
      seq: 9,
      event: {
        type: "run.text_delta",
        runId: "r_u",
        agentId: "a1",
        channelId: "ch_unsub",
        text: "hi",
        seq: 0,
      },
    });
    expect(rt.channelCursor("ch_unsub")).toBeUndefined();
    // Later initial subscribe sends clean `{ type: "subscribe", channelId }` without stale `afterSeq`
    rt.subscribe("ch_unsub");
    expect(sockets.last.sent).toEqual([{ type: "subscribe", channelId: "ch_unsub" }]);
  });

  test("requester-only pre-ack live frame seq 2 is flushed BEFORE channel replay seq 3 without dropping seq 2", () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const received: AnyRealtimeEvent[] = [];
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
    });
    rt.onAny((ev) => received.push(ev));
    rt.start();
    sockets.last.open();
    rt.subscribe("ch_1");
    sockets.last.push({ type: "subscribed", channelId: "ch_1", epoch: "gen_1", seq: 1 });

    // Disconnect at cursor 1 and reconnect
    sockets.last.drop();
    clock.advance(500);
    sockets.last.open();
    // Requester-only live frame seq 2 arrives pre-ack -> buffered
    sockets.last.push({
      type: "event",
      scope: "user",
      channelId: "ch_1",
      seq: 2,
      event: {
        type: "run.text_delta",
        runId: "r_draft",
        agentId: "a1",
        channelId: "ch_1",
        text: "draft-2",
        seq: 0,
      },
    });
    expect(received).toHaveLength(0);
    // Server finishes auth, skips already-sent seq 2 via noteSent, and replays channel seq 3 only
    sockets.last.push({ type: "subscribed", channelId: "ch_1", epoch: "gen_1", seq: 3, replayed: 1 });
    sockets.last.push({
      type: "event",
      channelId: "ch_1",
      seq: 3,
      replay: true,
      event: { type: "run.text_delta", runId: "r_pub", agentId: "a1", text: "pub-3", seq: 0 },
    });
    // Both seq 2 and seq 3 MUST be emitted in strict ascending order [2, 3] and cursor ends at 3!
    expect(rt.channelCursor("ch_1")).toBe(3);
    expect(received.map((e) => [e.seq, (e.payload as { text?: string }).text])).toEqual([
      [2, "draft-2"],
      [3, "pub-3"],
    ]);
  });

  test("tracks confirmed channel subscriptions and notifies onChannelSubscribed", () => {
    const sockets = fakeSockets();
    const clock = new ManualClock();
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      createSocket: sockets.create,
      clock,
    });
    const acked: string[] = [];
    rt.onChannelSubscribed((id) => acked.push(id));
    rt.start();
    sockets.last.open();

    rt.subscribe("ch_1");
    expect(rt.isChannelSubscribed("ch_1")).toBe(false);
    sockets.last.push({ type: "subscribed", channelId: "ch_1", epoch: "gen_1", seq: 0 });
    expect(rt.isChannelSubscribed("ch_1")).toBe(true);
    expect(acked).toEqual(["ch_1"]);

    rt.unsubscribe("ch_1");
    expect(rt.isChannelSubscribed("ch_1")).toBe(false);
    rt.subscribe("ch_2");
    sockets.last.push({ type: "subscribed", channelId: "ch_2", epoch: "gen_1", seq: 0 });
    expect(rt.isChannelSubscribed("ch_2")).toBe(true);
    sockets.last.drop(1006);
    expect(rt.isChannelSubscribed("ch_2")).toBe(false);
  });
});
