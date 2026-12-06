// Wave 2E verification suite:
// 1. Live WebSocket resumable stream tests (real server + real sockets): disconnect/reconnect mid-stream
//    with two concurrent runs, strict replay-before-live ordering with zero duplicates, requester-only
//    private draft isolation on replay, permission revocation denial before replay, and buffer eviction /
//    cursor-ahead resync fallback wired into RealtimeClient + runs-store.
// 2. Real Postgres DBOS durability tests (run when VANR_TEST_POSTGRES_URL is set, matching CI's postgres
//    job): boot-order verification, debate & routine crash-after-side-effect recovery without duplicate
//    paid calls or duplicate side effects, interrupted agent run recovery, and one-recovery-owner legacy
//    cutover safety.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { EventType } from "@ag-ui/core";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { RealtimeClient } from "@vanr/client";
import { ManualClock } from "@vanr/client/testing";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelRequest } from "@vanr/engine/models/types";
import { and, eq } from "drizzle-orm";
import postgres from "postgres";
import { claim, settle } from "../src/claims";
import { textProvider } from "../src/debate-benchmark";
import {
  debateDeadlines,
  debateWorkflowId,
  openDebate,
  registerDebateWorkflow,
  resumeDebates,
  scheduleAdvance,
} from "../src/debates";
import { bindDurableDeps, DURABLE_SCHEMA, durableVersion, getDurableDeps } from "../src/durable";
import { validateAgUiEvent } from "../src/realtime/ag-ui";
import {
  type BrowserSocket,
  type BrowserSocketData,
  DEFAULT_CHANNEL_BUFFER_SIZE,
  DEFAULT_REPLAY_MAX_EVENTS,
  Hub,
} from "../src/realtime/hub";
import {
  drainQueues,
  insertRoutine,
  registerFire,
  routineWorkflowId,
  STALE_GRACE_MS,
  saveRoutine,
  startRoutineRun,
} from "../src/routines";
import { HarnessError } from "../src/runtime/remote-harness";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer, TestSocket, waitFor } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

const {
  agents,
  channelMemberships,
  debatePosts,
  debates,
  files,
  messages,
  routineExecutions,
  routines,
  runs,
} = schema;

describe("Wave 2E live WebSocket resumable stream", () => {
  let server: RunningServer;
  let workspaceId: string;
  let ana: Person;
  let bob: Person;

  beforeAll(async () => {
    server = await startTestServer();
    ana = await signedIn(server, "Ana", "ana@wave2e-ws.test");
    ({ workspaceId } = await seedWorkspace(server, ana, "Wave2E WS"));
    bob = await memberOf(server, workspaceId, "Bob", "bob@wave2e-ws.test");
  }, SERVER_TEST_MS);

  afterAll(async () => {
    await server?.stop();
  }, SERVER_TEST_MS);

  test(
    "disconnect/reconnect mid-stream with two concurrent runs preserves strict replay-before-live ordering and zero duplicates",
    async () => {
      const ch = await seedChannel(server, workspaceId, { name: "concurrent", members: [ana, bob] });
      const sock1 = await TestSocket.open(ana.browser, workspaceId);
      sock1.send({ type: "subscribe", channelId: ch });
      const sub1 = await sock1.next((f) => f.type === "subscribed" && f.channelId === ch);
      expect(sub1.seq).toBe(0);

      // Start two concurrent runs interleaved while Ana is connected
      server.deps.hub.toChannel(ch, {
        type: "run.text_delta",
        runId: "run_A",
        agentId: "agt_a",
        text: "Alpha-1 ",
        seq: 0,
      });
      server.deps.hub.toChannel(ch, {
        type: "run.text_delta",
        runId: "run_B",
        agentId: "agt_b",
        text: "Beta-1 ",
        seq: 0,
      });
      await waitFor(async () => sock1.frames.some((f) => f.type === "event" && f.seq === 2));
      sock1.close();
      await sock1.closed;

      // While Ana is disconnected, both runs continue streaming
      server.deps.hub.toChannel(ch, {
        type: "run.text_delta",
        runId: "run_A",
        agentId: "agt_a",
        text: "Alpha-2 ",
        seq: 1,
      });
      server.deps.hub.toChannel(ch, {
        type: "run.text_delta",
        runId: "run_B",
        agentId: "agt_b",
        text: "Beta-2 ",
        seq: 1,
      });
      server.deps.hub.toChannel(ch, {
        type: "run.text_delta",
        runId: "run_A",
        agentId: "agt_a",
        text: "Alpha-3",
        seq: 2,
      });

      // Ana reconnects with afterSeq: 2
      const sock2 = await TestSocket.open(ana.browser, workspaceId);
      sock2.send({ type: "subscribe", channelId: ch, afterSeq: 2 });
      const sub2 = await sock2.next((f) => f.type === "subscribed" && f.channelId === ch);
      expect(sub2).toMatchObject({ type: "subscribed", channelId: ch, seq: 5, replayed: 3 });
      expect(sub2.resync).toBeUndefined();

      // Live event arrives right after reconnect
      server.deps.hub.toChannel(ch, {
        type: "run.text_delta",
        runId: "run_B",
        agentId: "agt_b",
        text: "Beta-3-live",
        seq: 2,
      });
      await waitFor(async () => sock2.frames.some((f) => f.type === "event" && f.seq === 6));

      const events = sock2.frames.filter((f) => f.type === "event");
      expect(events.map((f) => [f.seq, f.replay ?? false, (f.event as { runId: string }).runId])).toEqual([
        [3, true, "run_A"],
        [4, true, "run_B"],
        [5, true, "run_A"],
        [6, false, "run_B"],
      ]);

      // Verify zero duplicates across disconnect + reconnect and complete reconstructed text for both runs
      const all = [...sock1.frames, ...sock2.frames].filter((f) => f.type === "event");
      const seqs = all.map((f) => f.seq);
      expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);

      const byRun = new Map<string, string>();
      for (const f of all) {
        const ev = f.event as { runId: string; text: string };
        byRun.set(ev.runId, (byRun.get(ev.runId) ?? "") + ev.text);
      }
      expect(byRun.get("run_A")).toBe("Alpha-1 Alpha-2 Alpha-3");
      expect(byRun.get("run_B")).toBe("Beta-1 Beta-2 Beta-3-live");

      sock2.close();
      await sock2.closed;
    },
    SERVER_TEST_MS,
  );

  test(
    "requester-only draft events NEVER leak to another channel member on WS replay or AG-UI replay",
    async () => {
      const ch = await seedChannel(server, workspaceId, { name: "draft-iso", members: [ana, bob] });

      // Emit a public run event + Ana's requester-only private draft + another public run event
      server.deps.hub.toChannel(ch, {
        type: "run.text_delta",
        runId: "run_pub",
        agentId: "agt_1",
        channelId: ch,
        text: "Visible to everyone",
        seq: 0,
      });
      server.deps.hub.toUser(
        workspaceId,
        ana.user.id,
        {
          type: "run.text_delta",
          runId: "run_draft",
          agentId: "agt_1",
          channelId: ch,
          text: "TOP_SECRET_ANA_DRAFT",
          seq: 0,
        },
        { channelId: ch },
      );
      server.deps.hub.toChannel(ch, {
        type: "run.completed",
        runId: "run_pub",
        agentId: "agt_1",
        channelId: ch,
        status: "done",
        messageId: "msg_1",
      });

      // Bob reconnects and replays from afterSeq: 0
      const bobSock = await TestSocket.open(bob.browser, workspaceId);
      bobSock.send({ type: "subscribe", channelId: ch, afterSeq: 0 });
      const bobSub = await bobSock.next((f) => f.type === "subscribed" && f.channelId === ch);
      expect(bobSub).toMatchObject({ type: "subscribed", channelId: ch, seq: 3, replayed: 2 });
      await waitFor(async () => bobSock.frames.some((f) => f.type === "event" && f.seq === 3));

      expect(JSON.stringify(bobSock.frames)).not.toContain("TOP_SECRET_ANA_DRAFT");
      expect(JSON.stringify(bobSock.frames)).not.toContain("run_draft");

      // Ana reconnects and replays from afterSeq: 0 -> sees her own private draft AND public events
      const anaSock = await TestSocket.open(ana.browser, workspaceId);
      anaSock.send({ type: "subscribe", channelId: ch, afterSeq: 0 });
      const anaSub = await anaSock.next((f) => f.type === "subscribed" && f.channelId === ch);
      expect(anaSub).toMatchObject({ type: "subscribed", channelId: ch, seq: 3, replayed: 3 });
      await waitFor(async () => anaSock.frames.some((f) => f.type === "event" && f.seq === 3));

      expect(JSON.stringify(anaSock.frames)).toContain("TOP_SECRET_ANA_DRAFT");

      // AG-UI replay enforces exact same audience boundary and Zod schema validity
      const bobAgUi = server.deps.hub.replayAgUi(ch, { workspaceId, userId: bob.user.id }, 0);
      const anaAgUi = server.deps.hub.replayAgUi(ch, { workspaceId, userId: ana.user.id }, 0);
      expect(JSON.stringify(bobAgUi.events)).not.toContain("TOP_SECRET_ANA_DRAFT");
      expect(JSON.stringify(anaAgUi.events)).toContain("TOP_SECRET_ANA_DRAFT");
      expect(anaAgUi.events.some((e) => e.type === EventType.TEXT_MESSAGE_CHUNK)).toBe(true);
      for (const e of [...bobAgUi.events, ...anaAgUi.events]) {
        expect(validateAgUiEvent(e).success).toBe(true);
      }

      bobSock.close();
      anaSock.close();
      await Promise.all([bobSock.closed, anaSock.closed]);
    },
    SERVER_TEST_MS,
  );

  test(
    "permission revocation denies replay BEFORE sending any buffered events",
    async () => {
      const priv = await seedChannel(server, workspaceId, {
        name: "priv-revoke",
        visibility: "private",
        members: [ana, bob],
      });
      server.deps.hub.toChannel(priv, {
        type: "run.text_delta",
        runId: "r_priv",
        agentId: "agt_1",
        text: "before-revoke",
        seq: 0,
      });

      // Revoke Bob's access to the private channel
      await server.deps.db
        .delete(channelMemberships)
        .where(and(eq(channelMemberships.channelId, priv), eq(channelMemberships.memberId, bob.user.id)));

      // Emit sensitive event after revocation
      server.deps.hub.toChannel(priv, {
        type: "run.text_delta",
        runId: "r_priv",
        agentId: "agt_1",
        text: "SENSITIVE_AFTER_REVOKE",
        seq: 1,
      });

      // Bob attempts to subscribe with afterSeq: 0 -> MUST get forbidden and ZERO replayed events
      const bobSock = await TestSocket.open(bob.browser, workspaceId);
      bobSock.send({ type: "subscribe", channelId: priv, afterSeq: 0 });
      const errFrame = await bobSock.next((f) => f.type === "error" && f.channelId === priv);
      expect(errFrame).toEqual({ type: "error", code: "forbidden", channelId: priv });
      await Bun.sleep(40);
      expect(bobSock.frames.filter((f) => f.type === "event")).toEqual([]);
      expect(JSON.stringify(bobSock.frames)).not.toContain("SENSITIVE_AFTER_REVOKE");

      bobSock.close();
      await bobSock.closed;
    },
    SERVER_TEST_MS,
  );

  test(
    "buffer eviction, cursor-ahead, and epoch-mismatch emit resync signals and trigger HTTP active-runs refetch",
    async () => {
      const ch = await seedChannel(server, workspaceId, { name: "eviction", members: [ana] });
      // Overflow the default per-channel ring buffer
      const total = DEFAULT_CHANNEL_BUFFER_SIZE + 12;
      for (let i = 0; i < total; i++) {
        server.deps.hub.toChannel(ch, {
          type: "run.text_delta",
          runId: "run_big",
          agentId: "agt_1",
          text: "x",
          seq: i,
        });
      }

      const sock = await TestSocket.open(ana.browser, workspaceId);
      sock.send({ type: "subscribe", channelId: ch, afterSeq: 1, epoch: server.deps.hub.streamEpoch });
      const ack = await sock.next((f) => f.type === "subscribed" && f.channelId === ch);
      expect(ack).toEqual({
        type: "subscribed",
        channelId: ch,
        epoch: server.deps.hub.streamEpoch,
        seq: total,
        resync: true,
        reason: "evicted",
      });
      await Bun.sleep(30);
      // Zero gapped replay frames emitted when evicted
      expect(sock.frames.filter((f) => f.type === "event")).toEqual([]);

      // Cursor ahead (simulating server restart without epoch)
      sock.send({
        type: "subscribe",
        channelId: ch,
        afterSeq: total + 500,
        epoch: server.deps.hub.streamEpoch,
      });
      const ahead = await sock.next(
        (f) => f.type === "subscribed" && f.channelId === ch && f.reason === "cursor_ahead",
      );
      expect(ahead).toEqual({
        type: "subscribed",
        channelId: ch,
        epoch: server.deps.hub.streamEpoch,
        seq: total,
        resync: true,
        reason: "cursor_ahead",
      });

      // Stale epoch even when afterSeq < total (restarted server emitted more events than client's old cursor)
      sock.send({
        type: "subscribe",
        channelId: ch,
        afterSeq: total - 2,
        epoch: "gen_stale_previous_boot",
      });
      const mismatch = await sock.next(
        (f) => f.type === "subscribed" && f.channelId === ch && f.reason === "epoch_mismatch",
      );
      expect(mismatch).toEqual({
        type: "subscribed",
        channelId: ch,
        epoch: server.deps.hub.streamEpoch,
        seq: total,
        resync: true,
        reason: "epoch_mismatch",
      });

      // Verify RealtimeClient receives the real server's eviction resync signal, resets cursor, and refetches HTTP active-runs
      const clock = new ManualClock();
      const resyncEvents: Array<[string, string]> = [];
      const httpRefetches: Array<{ channelId: string; status: number; runs: unknown }> = [];
      const cookie = [...ana.browser.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
      const client = new RealtimeClient({
        baseUrl: server.url,
        workspaceId,
        clock,
        random: () => 1,
        onChannelResync: (id, reason) => {
          resyncEvents.push([id, reason]);
          void ana.browser
            .json(`/api/v1/workspaces/${workspaceId}/channels/${id}/active-runs`, "GET")
            .then(async (res) =>
              httpRefetches.push({
                channelId: id,
                status: res.status,
                runs: ((await res.json()) as { runs: unknown }).runs,
              }),
            );
        },
        createSocket: (url) => {
          const ws = new WebSocket(url, { headers: { cookie, origin: server.url } } as never);
          const adapter = {
            get readyState() {
              return ws.readyState;
            },
            send: (d: string) => ws.send(d),
            close: (code?: number, reason?: string) => ws.close(code, reason),
            onopen: null as ((ev: unknown) => void) | null,
            onmessage: null as ((ev: { data: unknown }) => void) | null,
            onclose: null as ((ev: { code: number; reason: string }) => void) | null,
            onerror: null as ((ev: unknown) => void) | null,
          };
          ws.onopen = (ev) => adapter.onopen?.(ev);
          ws.onmessage = (ev) => adapter.onmessage?.({ data: ev.data });
          ws.onclose = (ev) => adapter.onclose?.({ code: ev.code, reason: ev.reason });
          ws.onerror = (ev) => adapter.onerror?.(ev);
          return adapter;
        },
      });
      client.subscribe(ch);
      client.start();
      await waitFor(async () => client.status === "open" && client.channelCursor(ch) === total);
      expect(client.channelStreamEpoch(ch)).toBe(server.deps.hub.streamEpoch);

      // Disconnect client, overflow the ring buffer while disconnected, and reconnect -> real resync + HTTP refetch!
      for (const s of server.deps.hub.sockets()) {
        if (s.data.userId === ana.user.id && s.data.channels.has(ch)) s.close(4000, "simulated drop");
      }
      await waitFor(async () => client.status === "reconnecting");
      for (let i = 0; i < DEFAULT_CHANNEL_BUFFER_SIZE + 5; i++) {
        server.deps.hub.toChannel(ch, {
          type: "run.text_delta",
          runId: "run_overflow",
          agentId: "agt_1",
          text: "y",
          seq: i,
        });
      }
      clock.advance(1000);
      await waitFor(async () => resyncEvents.length === 1 && httpRefetches.length === 1);
      expect(resyncEvents).toEqual([[ch, "evicted"]]);
      expect(httpRefetches).toEqual([{ channelId: ch, status: 200, runs: [] }]);
      expect(client.channelCursor(ch)).toBe(total + DEFAULT_CHANNEL_BUFFER_SIZE + 5);

      client.stop();
      sock.close();
      await sock.closed;
    },
    SERVER_TEST_MS,
  );

  test("subscribe replay enforces per-connection and per-session work/rate budgets with zero gapped frames", async () => {
    let clockMs = 1_000_000;
    const budgetedHub = new Hub({
      bufferSize: 100,
      streamEpoch: "gen_budget",
      now: () => clockMs,
      replayBudget: {
        windowMs: 5_000,
        maxRequests: 3,
        maxEvents: 5,
        maxBytes: 1_200,
        maxSessionRequests: 4,
        maxSessionEvents: 8,
        maxSessionBytes: 2_400,
      },
    });
    const makeSocket = (userId: string, sessionId: string, wsId = "w_budget") => {
      const sent: Record<string, unknown>[] = [];
      const data: BrowserSocketData = {
        kind: "browser",
        workspaceId: wsId,
        userId,
        sessionId,
        channels: new Set(),
        lastTypingAt: new Map(),
      };
      const ws = {
        data,
        send(frame: string) {
          sent.push(JSON.parse(frame) as Record<string, unknown>);
        },
        close() {},
      } as unknown as BrowserSocket;
      budgetedHub.add(ws);
      return { ws, sent };
    };

    // Emit 4 small events on ch_a and 3 small events on ch_b.
    for (let i = 0; i < 4; i++) {
      budgetedHub.toChannel("ch_a", { type: "run.text_delta", runId: "r1", text: `a${i}`, seq: i });
    }
    for (let i = 0; i < 3; i++) {
      budgetedHub.toChannel("ch_b", { type: "run.text_delta", runId: "r2", text: `b${i}`, seq: i });
    }
    // Emit 2 large events on ch_big that exceed maxBytes (1200) together.
    for (let i = 0; i < 2; i++) {
      budgetedHub.toChannel("ch_big", {
        type: "run.text_delta",
        runId: "r3",
        text: "Z".repeat(700),
        seq: i,
      });
    }

    const s1 = makeSocket("u1", "sess_1");
    // 1. Fresh subscribe without afterSeq and up-to-date afterSeq === latestSeq consume zero replay budget.
    for (let i = 0; i < 10; i++) {
      expect(budgetedHub.subscribeWithReplay(s1.ws, "ch_a")).toMatchObject({ resync: false, replayed: 0 });
      expect(budgetedHub.subscribeWithReplay(s1.ws, "ch_a", 4, "gen_budget")).toMatchObject({
        resync: false,
        replayed: 0,
      });
    }
    s1.sent.length = 0;

    // 2. First replay of 4 events fits maxEvents (5) and maxBytes (1200).
    const r1 = budgetedHub.subscribeWithReplay(s1.ws, "ch_a", 0, "gen_budget");
    expect(r1).toEqual({ epoch: "gen_budget", seq: 4, replayed: 4, resync: false });
    expect(s1.sent.filter((f) => f.type === "event")).toHaveLength(4);
    s1.sent.length = 0;

    // 3. Replaying 3 events on ch_b would hit 4 + 3 = 7 > maxEvents (5): MUST abort with ZERO gapped frames!
    const r2 = budgetedHub.subscribeWithReplay(s1.ws, "ch_b", 0, "gen_budget");
    expect(r2).toEqual({
      epoch: "gen_budget",
      seq: 3,
      replayed: 0,
      resync: true,
      reason: "replay_budget",
    });
    expect(s1.sent).toEqual([
      { type: "subscribed", channelId: "ch_b", epoch: "gen_budget", seq: 3, resync: true },
    ]);
    s1.sent.length = 0;

    // 4. A 1-event replay still fits (4 + 1 = 5 <= maxEvents), consuming request #3.
    const r3 = budgetedHub.subscribeWithReplay(s1.ws, "ch_b", 2, "gen_budget");
    expect(r3).toEqual({ epoch: "gen_budget", seq: 3, replayed: 1, resync: false });
    expect(s1.sent.filter((f) => f.type === "event")).toHaveLength(1);
    s1.sent.length = 0;

    // 5. Request #4 on same connection hits maxRequests (3) immediately without scanning/replaying!
    const r4 = budgetedHub.subscribeWithReplay(s1.ws, "ch_b", 2, "gen_budget");
    expect(r4).toEqual({
      epoch: "gen_budget",
      seq: 3,
      replayed: 0,
      resync: true,
      reason: "replay_budget",
    });
    expect(s1.sent.filter((f) => f.type === "event")).toHaveLength(0);

    // 6. Rapid reconnect on a NEW socket with the SAME sessionId shares per-session budget (used 5/8 events, 3/4 reqs):
    //    Replaying 4 events on ch_a would hit 5 + 4 = 9 > maxSessionEvents (8) -> throttled with 0 frames!
    const s2 = makeSocket("u1", "sess_1");
    const r5 = budgetedHub.subscribeWithReplay(s2.ws, "ch_a", 0, "gen_budget");
    expect(r5).toEqual({
      epoch: "gen_budget",
      seq: 4,
      replayed: 0,
      resync: true,
      reason: "replay_budget",
    });
    expect(s2.sent.filter((f) => f.type === "event")).toHaveLength(0);

    // 6b. Cross-workspace socket with the SAME authenticated sessionId MUST share the same per-session ledger
    //     (not reset by switching workspaceId!). sess_1 already hit 4/4 session requests!
    const sCrossWs = makeSocket("u1", "sess_1", "w_other_workspace");
    const rCrossWs = budgetedHub.subscribeWithReplay(sCrossWs.ws, "ch_b", 2, "gen_budget");
    expect(rCrossWs).toEqual({
      epoch: "gen_budget",
      seq: 3,
      replayed: 0,
      resync: true,
      reason: "replay_budget",
    });
    expect(sCrossWs.sent.filter((f) => f.type === "event")).toHaveLength(0);

    // 7. A different user/session is unaffected, and hits maxBytes (1200) on ch_big with ZERO gapped frames!
    const sOther = makeSocket("u2", "sess_2");
    const rBig = budgetedHub.subscribeWithReplay(sOther.ws, "ch_big", 0, "gen_budget");
    expect(rBig).toEqual({
      epoch: "gen_budget",
      seq: 2,
      replayed: 0,
      resync: true,
      reason: "replay_budget",
    });
    expect(sOther.sent.filter((f) => f.type === "event")).toHaveLength(0);

    // 8. Advancing the sliding window past windowMs replenishes both connection and session budgets cleanly.
    clockMs += 5_001;
    s1.sent.length = 0;
    const rReplenished = budgetedHub.subscribeWithReplay(s1.ws, "ch_a", 0, "gen_budget");
    expect(rReplenished).toEqual({ epoch: "gen_budget", seq: 4, replayed: 4, resync: false });
    expect(s1.sent.filter((f) => f.type === "event")).toHaveLength(4);

    // 9. dropSession cleans up session budget state cleanly.
    budgetedHub.dropSession("sess_1");
    const sAfterDrop = makeSocket("u1", "sess_1");
    expect(budgetedHub.subscribeWithReplay(sAfterDrop.ws, "ch_a", 0, "gen_budget")).toEqual({
      epoch: "gen_budget",
      seq: 4,
      replayed: 4,
      resync: false,
    });

    // 10. Disconnected sessions expire and evict idle replay ledgers after windowMs (zero retained charges, even below 256 sessions).
    const idleHub = new Hub({
      streamEpoch: "gen_idle",
      replayBudget: { windowMs: 25, maxRequests: 5, maxEvents: 10, maxBytes: 4_096 },
    });
    idleHub.toChannel("ch_idle", { type: "run.text_delta", runId: "r_idle", text: "z", seq: 0 });
    const idleSock = {
      data: {
        kind: "browser",
        workspaceId: "w_idle",
        userId: "u_idle",
        sessionId: "sess_idle_evict",
        channels: new Set(),
        lastTypingAt: new Map(),
      } satisfies BrowserSocketData,
      send() {},
      close() {},
    } as unknown as BrowserSocket;
    idleHub.add(idleSock);
    expect(idleHub.subscribeWithReplay(idleSock, "ch_idle", 0, "gen_idle")).toMatchObject({
      replayed: 1,
      resync: false,
    });
    idleHub.remove(idleSock);
    expect(idleHub.sockets()).toHaveLength(0);
    const idleLedgers = (idleHub as unknown as { sessionBudgets: Map<string, unknown> }).sessionBudgets;
    expect(idleLedgers.size).toBe(1);
    // Without ANY further traffic or sockets, the unref'd idle sweep timer evicts the expired ledger.
    await waitFor(async () => idleLedgers.size === 0);
    expect(idleLedgers.size).toBe(0);
  });

  test(
    "live WS subscribe replay budget emits wire-valid resync signal and triggers RealtimeClient HTTP refetch",
    async () => {
      const ch = await seedChannel(server, workspaceId, { name: "budget-live", members: [ana] });
      const count = Math.floor(DEFAULT_REPLAY_MAX_EVENTS / 2) - 80; // 420 events (< 500 buffer, 3x > 1000 per-conn budget)
      for (let i = 0; i < count; i++) {
        server.deps.hub.toChannel(ch, {
          type: "run.text_delta",
          runId: "run_bud",
          agentId: "agt_1",
          text: "x",
          seq: i,
        });
      }
      const sock = await TestSocket.open(ana.browser, workspaceId);
      const epoch = server.deps.hub.streamEpoch;
      // Replay #1 (420 events) and #2 (420 events = 840 total) succeed.
      sock.send({ type: "subscribe", channelId: ch, afterSeq: 0, epoch });
      const sub1 = await sock.next((f) => f.type === "subscribed" && f.channelId === ch);
      expect(sub1).toMatchObject({ type: "subscribed", channelId: ch, seq: count, replayed: count });
      await waitFor(async () => sock.frames.filter((f) => f.type === "event").length >= count);
      sock.frames.length = 0;

      sock.send({ type: "subscribe", channelId: ch, afterSeq: 0, epoch });
      const sub2 = await sock.next((f) => f.type === "subscribed" && f.channelId === ch);
      expect(sub2).toMatchObject({ type: "subscribed", channelId: ch, seq: count, replayed: count });
      await waitFor(async () => sock.frames.filter((f) => f.type === "event").length >= count);
      sock.frames.length = 0;

      // Replay #3 (840 + 420 > 1000) MUST trigger resync: true with ZERO replayed frames and wire-valid ack!
      sock.send({ type: "subscribe", channelId: ch, afterSeq: 0, epoch });
      const sub3 = await sock.next((f) => f.type === "subscribed" && f.channelId === ch);
      expect(sub3).toEqual({ type: "subscribed", channelId: ch, epoch, seq: count, resync: true });
      // Deterministic FIFO fence: a follow-up up-to-date subscribe ack arrives only after all prior frames flush.
      sock.send({ type: "subscribe", channelId: ch, afterSeq: count, epoch });
      const fence = await sock.next((f) => f.type === "subscribed" && f.channelId === ch);
      expect(fence).toEqual({ type: "subscribed", channelId: ch, epoch, seq: count });
      expect(sock.frames.filter((f) => f.type === "event")).toEqual([]);
      sock.close();
      await sock.closed;

      // Second socket on the same session consumes 840 more events (1680 total out of 2000 session budget),
      // then a real RealtimeClient reconnects needing 350 buffered events (still inside the 500-event ring buffer!):
      // the server sends the wire-valid budget resync ack and RealtimeClient triggers HTTP active-runs refetch.
      const sock2 = await TestSocket.open(ana.browser, workspaceId);
      for (let k = 0; k < 2; k++) {
        sock2.send({ type: "subscribe", channelId: ch, afterSeq: 0, epoch });
        await sock2.next((f) => f.type === "subscribed" && f.channelId === ch);
        await waitFor(async () => sock2.frames.filter((f) => f.type === "event").length >= count);
        sock2.frames.length = 0;
      }
      sock2.close();
      await sock2.closed;

      const clock = new ManualClock();
      const resyncEvents: Array<[string, string]> = [];
      const httpRefetches: Array<{ channelId: string; status: number }> = [];
      const cookie = [...ana.browser.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
      const client = new RealtimeClient({
        baseUrl: server.url,
        workspaceId,
        clock,
        random: () => 1,
        onChannelResync: (id, reason) => {
          resyncEvents.push([id, reason]);
          void ana.browser
            .json(`/api/v1/workspaces/${workspaceId}/channels/${id}/active-runs`, "GET")
            .then((res) => httpRefetches.push({ channelId: id, status: res.status }));
        },
        createSocket: (url) => {
          const ws = new WebSocket(url, { headers: { cookie, origin: server.url } } as never);
          const adapter = {
            get readyState() {
              return ws.readyState;
            },
            send: (d: string) => ws.send(d),
            close: (code?: number, reason?: string) => ws.close(code, reason),
            onopen: null as ((ev: unknown) => void) | null,
            onmessage: null as ((ev: { data: unknown }) => void) | null,
            onclose: null as ((ev: { code: number; reason: string }) => void) | null,
            onerror: null as ((ev: unknown) => void) | null,
          };
          ws.onopen = (ev) => adapter.onopen?.(ev);
          ws.onmessage = (ev) => adapter.onmessage?.({ data: ev.data });
          ws.onclose = (ev) => adapter.onclose?.({ code: ev.code, reason: ev.reason });
          ws.onerror = (ev) => adapter.onerror?.(ev);
          return adapter;
        },
      });
      client.subscribe(ch);
      client.start();
      await waitFor(async () => client.status === "open" && client.channelCursor(ch) === count);

      for (const s of server.deps.hub.sockets()) {
        if (s.data.userId === ana.user.id && s.data.channels.has(ch)) s.close(4000, "budget drop");
      }
      await waitFor(async () => client.status === "reconnecting");
      const burst = 350; // < DEFAULT_CHANNEL_BUFFER_SIZE (500), so NOT evicted; 1680 + 350 > 2000 session budget!
      for (let i = 0; i < burst; i++) {
        server.deps.hub.toChannel(ch, {
          type: "run.text_delta",
          runId: "run_bud_2",
          agentId: "agt_1",
          text: "y",
          seq: i,
        });
      }
      clock.advance(1000);
      await waitFor(async () => resyncEvents.length === 1 && httpRefetches.length === 1);
      expect(resyncEvents).toEqual([[ch, "evicted"]]);
      expect(httpRefetches).toEqual([{ channelId: ch, status: 200 }]);
      expect(client.channelCursor(ch)).toBe(count + burst);
      client.stop();
    },
    SERVER_TEST_MS,
  );
});

describe("DBOS durability hardening (atomic reply commit, wouldDo, absolute deadlineAt)", () => {
  test(
    "atomic final reply + runs.status='done' survives post-commit settlePost failure without bogus error notice or duplicate replay, and preserves dry-run wouldDo across crash recovery",
    async () => {
      let modelCalls = 0;
      const fake = fakeProvider();
      const srv = await startTestServer({
        modelProvider: {
          kind: "fake",
          stream: (req) => {
            modelCalls++;
            return fake.stream(req);
          },
        },
      });
      try {
        const ana = await signedIn(srv, "Ana", "ana@atomic-reply.test");
        const { workspaceId, general } = await seedWorkspace(srv, ana, "Atomic Reply");
        const [agt] = await srv.deps.db
          .insert(agents)
          .values({
            id: newId("agt"),
            workspaceId,
            name: "AtomBot",
            handle: "atombot",
            role: "support",
            instructions: "",
            model: "claude-haiku-5-5",
            ownerUserId: ana.user.id,
            appearance: { color: "blue", eyes: "dot", adornment: "none" },
          })
          .returning();
        if (!agt) throw new Error("agent insert failed");
        await srv.deps.db.insert(channelMemberships).values({
          channelId: general,
          memberType: "agent",
          memberId: agt.id,
        });
        await srv.deps.db.insert(schema.agentGrants).values({
          agentId: agt.id,
          workspaceId,
          connectionId: "",
          scope: "*",
        });

        // 1. Forced post-commit `settlePost` failure on final reply: reply + `runs.status = 'done'` +
        //    `runs.finalMessageId` commit atomically, ZERO failure notice posted, `cleanupInterruptedRuns`
        //    leaves the run `done`, and recovery reuses the committed reply with ZERO extra LLM calls!
        const rtn = await insertRoutine(srv.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Atomic Channel Routine",
            prompt: "Give a status update",
            agentId: agt.id,
            target: { kind: "channel", channelId: general },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 0,
              pauseAfterFailures: 3,
              alert: "dm",
              review: false,
            },
          },
        });
        const reg = await registerFire(srv.deps, rtn.id, { trigger: "webhook", key: "atomic-1" });
        if (reg.duplicate) throw new Error("unexpected duplicate");

        const origToChannel = srv.deps.hub.toChannel;
        const origDb = srv.deps.db;
        let injectedSettleFault = 0;
        let blockedFinishUpdate = 0;
        srv.deps.hub.toChannel = (...args) => {
          const ev = args[1] as { type?: string; message?: { author?: { type?: string } } };
          if (
            ev?.type === "message.posted" &&
            ev.message?.author?.type === "agent" &&
            injectedSettleFault++ === 0
          ) {
            throw new Error("SIMULATED_POST_COMMIT_SETTLE_CRASH");
          }
          return origToChannel.apply(srv.deps.hub, args);
        };
        // Also crash before finish()'s guarded top-level `db.update(runs)` can run, proving that
        // `runs.status = 'done'` and `finalMessageId` committed inside postMessage's own transaction.
        srv.deps.db = new Proxy(origDb, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
            return (table: unknown) => {
              const builder = origDb.update(table as never);
              if (table !== runs) return builder;
              return new Proxy(builder, {
                get(b, p) {
                  const v = Reflect.get(b, p, b);
                  if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                  return (row: { status?: string }) => {
                    if (row.status === "done") {
                      blockedFinishUpdate++;
                      throw new Error("SIMULATED_CRASH_BEFORE_FINISH_UPDATE");
                    }
                    return v.call(b, row);
                  };
                },
              });
            };
          },
        });
        let doneExec: Awaited<ReturnType<typeof startRoutineRun>>;
        try {
          doneExec = await startRoutineRun(srv.deps, reg.run);
        } finally {
          srv.deps.hub.toChannel = origToChannel;
          srv.deps.db = origDb;
        }
        expect(injectedSettleFault).toBe(1);
        expect(blockedFinishUpdate).toBe(1);
        expect(doneExec.status).toBe("ok");
        expect(doneExec.runId).toBeTruthy();
        expect(doneExec.messageId).toBeTruthy();
        const callsAfterFirst = modelCalls;

        // Verify `runs.status = 'done'` and `runs.finalMessageId` match the exact committed reply,
        // and NO bogus error notice message was inserted under that run!
        const [runRow] = await srv.deps.db
          .select()
          .from(runs)
          .where(eq(runs.id, doneExec.runId ?? ""));
        expect(runRow?.status).toBe("done");
        expect(runRow?.finalMessageId).toBe(doneExec.messageId);
        const runMsgs = await srv.deps.db
          .select()
          .from(messages)
          .where(eq(messages.runId, doneExec.runId ?? ""));
        expect(runMsgs).toHaveLength(1);
        expect(runMsgs[0]?.id).toBe(doneExec.messageId ?? undefined);

        // Simulate crash right after atomic commit (before routine_executions finished):
        // boot `cleanupInterruptedRuns()` MUST NOT mark the `done` run interrupted, and re-running
        // `startRoutineRun` MUST recover `ok` with ZERO extra LLM calls and ZERO duplicate replies!
        await srv.runtime.cleanupInterruptedRuns();
        const [runAfterCleanup] = await srv.deps.db
          .select()
          .from(runs)
          .where(eq(runs.id, doneExec.runId ?? ""));
        expect(runAfterCleanup?.status).toBe("done");

        const startedAt = new Date(Date.now() - 2_000);
        const deadlineAt = new Date(Date.now() + 30 * 60_000);
        await srv.deps.db
          .update(routineExecutions)
          .set({
            status: "queued",
            notBefore: startedAt,
            startedAt: null,
            deadlineAt: null,
            finishedAt: null,
            runId: null,
            messageId: null,
            summary: null,
          })
          .where(eq(routineExecutions.id, reg.run.id));
        const [rewound] = await srv.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, reg.run.id));
        if (!rewound) throw new Error("missing rewound execution");
        const recovered = await startRoutineRun(srv.deps, rewound);
        expect(recovered.status).toBe("ok");
        expect(recovered.messageId).toBe(doneExec.messageId);
        expect(recovered.runId).toBe(doneExec.runId);
        expect(modelCalls).toBe(callsAfterFirst);
        expect(
          await srv.deps.db
            .select()
            .from(messages)
            .where(eq(messages.runId, doneExec.runId ?? "")),
        ).toHaveLength(1);

        // 2. Dry-run (`test`) routine invoking `create_issue`: `runs.wouldDo` commits atomically with
        //    `runs.status = 'done'` and `finalMessageId`, so crash recovery preserves BOTH `[create_issue, reply]`
        //    in `routine_executions.wouldDo` with ZERO extra LLM calls!
        const dryRtn = await insertRoutine(srv.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Dry Run Routine",
            prompt: `Create issue [[tool:create_issue ${JSON.stringify({ title: "Durable dry-run issue" })}]]`,
            agentId: agt.id,
            target: { kind: "channel", channelId: general },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 0,
              pauseAfterFailures: 3,
              alert: "dm",
              review: false,
            },
          },
        });
        const regDry = await registerFire(srv.deps, dryRtn.id, {
          trigger: "test",
          key: "dry-run-1",
          params: { by: ana.user.id },
        });
        if (regDry.duplicate) throw new Error("unexpected duplicate");
        const firstDry = await startRoutineRun(srv.deps, regDry.run);
        expect(firstDry.status).toBe("ok");
        expect(firstDry.wouldDo).toEqual([
          expect.objectContaining({ tool: "create_issue", decision: "allow" }),
          expect.objectContaining({ tool: "reply", title: "Reply in #general", decision: "allow" }),
        ]);
        const callsAfterDry = modelCalls;
        // Verify `runs.wouldDo` and `runs.finalMessageId` were persisted on the `runs` row itself!
        const [dryRunRow] = await srv.deps.db
          .select()
          .from(runs)
          .where(eq(runs.id, firstDry.runId ?? ""));
        expect(dryRunRow?.status).toBe("done");
        expect(dryRunRow?.finalMessageId).toBe(firstDry.messageId);
        expect(dryRunRow?.wouldDo).toEqual([
          expect.objectContaining({ tool: "create_issue", decision: "allow" }),
        ]);

        // Rewind `routine_executions` (clearing `wouldDo`, `messageId`, `runId`) to simulate crash right
        // after `runs.status = 'done'` committed and BEFORE `routine_executions` finished.
        await srv.deps.db
          .update(routineExecutions)
          .set({
            status: "queued",
            notBefore: startedAt,
            startedAt: null,
            deadlineAt,
            finishedAt: null,
            runId: null,
            messageId: null,
            wouldDo: null,
            summary: null,
          })
          .where(eq(routineExecutions.id, regDry.run.id));
        const [dryRewound] = await srv.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regDry.run.id));
        if (!dryRewound) throw new Error("missing dryRewound");
        const recoveredDry = await startRoutineRun(srv.deps, dryRewound);
        expect(recoveredDry.status).toBe("ok");
        expect(recoveredDry.messageId).toBe(firstDry.messageId);
        expect(recoveredDry.wouldDo).toEqual([
          expect.objectContaining({ tool: "create_issue", decision: "allow" }),
          expect.objectContaining({ tool: "reply", title: "Reply in #general", decision: "allow" }),
        ]);
        // Zero extra LLM calls on recovery and zero real issues created!
        expect(modelCalls).toBe(callsAfterDry);
        expect(
          await srv.deps.db.select().from(schema.issues).where(eq(schema.issues.workspaceId, workspaceId)),
        ).toHaveLength(0);

        // 3. Step-limit terminal failure commits failure notice + `runs.status = 'failed', finalMessageId = null`
        //    atomically; recovery preserves `step_limit` and NEVER misclassifies the failure notice as `ok`!
        const limitRtn = await insertRoutine(srv.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Step Limit Routine",
            prompt: `Trigger tool [[tool:create_issue ${JSON.stringify({ title: "Will hit step limit" })}]]`,
            agentId: agt.id,
            target: { kind: "channel", channelId: general },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 1,
              maxMinutes: 30,
              retries: 0,
              pauseAfterFailures: 3,
              alert: "off",
              review: false,
            },
          },
        });
        const regLimit = await registerFire(srv.deps, limitRtn.id, {
          trigger: "webhook",
          key: "step-limit-1",
        });
        if (regLimit.duplicate) throw new Error("unexpected duplicate");
        const failedLimit = await startRoutineRun(srv.deps, regLimit.run);
        expect(failedLimit.status).toBe("failed");
        expect(failedLimit.reason).toBe("step_limit");
        const [limitRunRow] = await srv.deps.db
          .select()
          .from(runs)
          .where(eq(runs.id, failedLimit.runId ?? ""));
        expect(limitRunRow?.status).toBe("failed");
        expect(limitRunRow?.errorCode).toBe("step_limit");
        expect(limitRunRow?.finalMessageId).toBeNull();
        const limitMsgs = await srv.deps.db
          .select()
          .from(messages)
          .where(eq(messages.runId, failedLimit.runId ?? ""));
        expect(limitMsgs).toHaveLength(1);
        expect(limitMsgs[0]?.body).toContain("step_limit");
        const callsAfterLimit = modelCalls;

        await srv.deps.db
          .update(routineExecutions)
          .set({ status: "queued", notBefore: startedAt, finishedAt: null, runId: null, messageId: null })
          .where(eq(routineExecutions.id, regLimit.run.id));
        const [limitRewound] = await srv.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regLimit.run.id));
        if (!limitRewound) throw new Error("missing limitRewound");
        const recoveredLimit = await startRoutineRun(srv.deps, limitRewound);
        expect(recoveredLimit.status).toBe("failed");
        expect(recoveredLimit.reason).toBe("step_limit");
        expect(modelCalls).toBe(callsAfterLimit);
      } finally {
        await srv.stop();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "absolute deadlineAt in runtime.runFor() deducts admission delay before arming timeouts and aborts immediately when admission exhausts the deadline",
    async () => {
      let nowMs = Date.now();
      let modelCalls = 0;
      let holdModelStream = false;
      const srv = await startTestServer({
        now: () => new Date(nowMs),
        modelProvider: {
          kind: "fake",
          stream: (req) => {
            modelCalls++;
            if (holdModelStream) {
              return (async function* () {
                await new Promise<void>((_resolve, reject) => {
                  const onAbort = () =>
                    reject(req.signal.reason ?? new DOMException("Aborted", "AbortError"));
                  if (req.signal.aborted) onAbort();
                  else req.signal.addEventListener("abort", onAbort, { once: true });
                });
              })();
            }
            return textProvider(() => "Should not succeed after deadline").stream(req);
          },
        },
      });
      try {
        const ana = await signedIn(srv, "Ana", "ana@deadline-at.test");
        const { workspaceId, general } = await seedWorkspace(srv, ana, "DeadlineAt");
        const [agt] = await srv.deps.db
          .insert(agents)
          .values({
            id: newId("agt"),
            workspaceId,
            name: "ClockBot",
            handle: "clockbot",
            role: "support",
            instructions: "",
            model: "claude-haiku-5-5",
            ownerUserId: ana.user.id,
            appearance: { color: "blue", eyes: "dot", adornment: "none" },
          })
          .returning();
        if (!agt) throw new Error("agent insert failed");
        await srv.deps.db.insert(channelMemberships).values({
          channelId: general,
          memberType: "agent",
          memberId: agt.id,
        });

        // Case A: Admission delay exhausts the absolute `deadlineAt` -> fails immediately with `time_limit` and ZERO model calls!
        const [chanRow] = await srv.deps.db
          .select()
          .from(schema.channels)
          .where(eq(schema.channels.id, general));
        if (!chanRow) throw new Error("missing channel");
        const [trigA] = await srv.deps.db
          .insert(messages)
          .values({
            id: newId("msg"),
            workspaceId,
            channelId: general,
            authorKind: "person",
            authorId: ana.user.id,
            body: "Delayed admission past deadline",
            createdAt: new Date(nowMs),
          })
          .returning();
        if (!trigA) throw new Error("missing trigger A");

        const origSpent = srv.deps.ledger.spent;
        let advanceDuringAdmissionMs = 1_500;
        let admissionHooked = false;
        srv.deps.ledger.spent = async (...args) => {
          if (!admissionHooked) {
            admissionHooked = true;
            // Deterministically simulate 1.5s of queueing/admission delay inside `this.admit(...)`!
            nowMs += advanceDuringAdmissionMs;
          }
          return origSpent.apply(srv.deps.ledger, args);
        };
        try {
          const startedA = await srv.deps.runtime.runFor({
            agent: agt,
            channel: chanRow,
            trigger: trigA,
            limits: {
              scopes: [],
              maxTurns: 4,
              timeoutMs: 60_000, // Full cap is 60s, but absolute deadline is only 1s from now!
              deadlineAt: new Date(nowMs + 1_000),
            },
          });
          expect(startedA.ok).toBe(true);
          if (!startedA.ok) throw new Error("expected runFor ok");
          await startedA.done;
          expect(admissionHooked).toBe(true);
          expect(modelCalls).toBe(0);
          const [runA] = await srv.deps.db.select().from(runs).where(eq(runs.id, startedA.runId));
          expect(runA).toMatchObject({ status: "failed", errorCode: "time_limit" });

          // Case B: Admission delay consumes 9,920ms of a 10,000ms deadline (with 60,000ms full timeoutMs) ->
          // timer MUST be armed for ~80ms remaining, NOT 10s or 60s!
          const [trigB] = await srv.deps.db
            .insert(messages)
            .values({
              id: newId("msg"),
              workspaceId,
              channelId: general,
              authorKind: "person",
              authorId: ana.user.id,
              body: "Delayed admission partial remaining",
              createdAt: new Date(nowMs),
            })
            .returning();
          if (!trigB) throw new Error("missing trigger B");
          holdModelStream = true;
          admissionHooked = false;
          advanceDuringAdmissionMs = 9_920;
          const wallBefore = Date.now();
          const startedB = await srv.deps.runtime.runFor({
            agent: agt,
            channel: chanRow,
            trigger: trigB,
            limits: {
              scopes: [],
              maxTurns: 4,
              timeoutMs: 60_000,
              deadlineAt: nowMs + 10_000, // epoch ms form also supported
            },
          });
          expect(startedB.ok).toBe(true);
          if (!startedB.ok) throw new Error("expected runFor ok");
          await startedB.done;
          const elapsedWallMs = Date.now() - wallBefore;
          expect(admissionHooked).toBe(true);
          expect(modelCalls).toBe(1);
          // Aborted near 80ms remaining rather than 10,000ms or 60,000ms!
          expect(elapsedWallMs).toBeLessThan(2_000);
          const [runB] = await srv.deps.db.select().from(runs).where(eq(runs.id, startedB.runId));
          expect(runB).toMatchObject({ status: "failed", errorCode: "time_limit" });
        } finally {
          srv.deps.ledger.spent = origSpent;
        }
      } finally {
        await srv.stop();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "lost commit acknowledgment after reply + runs.status='done' commit resolves from stored receipt with zero bogus failure notices, and standalone deadlineAt never joins an uncapped live run",
    async () => {
      let holdLiveStream = false;
      let liveStreamStarted!: () => void;
      const liveEntered = new Promise<void>((r) => {
        liveStreamStarted = r;
      });
      let releaseLiveStream!: () => void;
      const liveReleased = new Promise<void>((r) => {
        releaseLiveStream = r;
      });
      const fake = fakeProvider();
      const srv = await startTestServer({
        modelProvider: {
          kind: "fake",
          stream: (req) => {
            if (holdLiveStream) {
              return (async function* () {
                liveStreamStarted();
                await liveReleased;
                yield { type: "text" as const, text: "Uncapped live finished" };
              })();
            }
            return fake.stream(req);
          },
        },
      });
      try {
        const ana = await signedIn(srv, "Ana", "ana@lost-ack.test");
        const { workspaceId, general } = await seedWorkspace(srv, ana, "Lost Ack");
        const [agt] = await srv.deps.db
          .insert(agents)
          .values({
            id: newId("agt"),
            workspaceId,
            name: "AckBot",
            handle: "ackbot",
            role: "support",
            instructions: "",
            model: "claude-haiku-5-5",
            ownerUserId: ana.user.id,
            appearance: { color: "blue", eyes: "dot", adornment: "none" },
          })
          .returning();
        if (!agt) throw new Error("agent insert failed");
        await srv.deps.db.insert(channelMemberships).values({
          channelId: general,
          memberType: "agent",
          memberId: agt.id,
        });
        const [chanRow] = await srv.deps.db
          .select()
          .from(schema.channels)
          .where(eq(schema.channels.id, general));
        if (!chanRow) throw new Error("missing channel");

        // 1. Inject a lost commit acknowledgment: the DB commits the reply + `runs.status = 'done'`
        //    transaction, then throws BEFORE returning to `postMessage` (so `onCommitted` never fires!).
        const rtn = await insertRoutine(srv.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Lost Ack Routine",
            prompt: "Give concise update",
            agentId: agt.id,
            target: { kind: "channel", channelId: general },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 0,
              pauseAfterFailures: 3,
              alert: "off",
              review: false,
            },
          },
        });
        const reg = await registerFire(srv.deps, rtn.id, { trigger: "webhook", key: "lost-ack-1" });
        if (reg.duplicate) throw new Error("unexpected duplicate");

        const origDb = srv.deps.db;
        let injectedLostAck = 0;
        srv.deps.db = new Proxy(origDb, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
            return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
              const result = await (value as (...args: unknown[]) => Promise<unknown>).call(
                target,
                fn,
                ...rest,
              );
              const maybeMsg = result as { authorKind?: string; authorId?: string; runId?: string | null };
              if (
                maybeMsg &&
                maybeMsg.authorKind === "agent" &&
                maybeMsg.authorId === agt.id &&
                maybeMsg.runId &&
                injectedLostAck++ === 0
              ) {
                throw new Error("SIMULATED_LOST_COMMIT_ACK");
              }
              return result;
            };
          },
        });
        let exec: Awaited<ReturnType<typeof startRoutineRun>>;
        try {
          exec = await startRoutineRun(srv.deps, reg.run);
        } finally {
          srv.deps.db = origDb;
        }
        expect(injectedLostAck).toBe(1);
        expect(exec.status).toBe("ok");
        expect(exec.runId).toBeTruthy();
        expect(exec.messageId).toBeTruthy();
        const [runAfter] = await srv.deps.db
          .select()
          .from(runs)
          .where(eq(runs.id, exec.runId ?? ""));
        expect(runAfter?.status).toBe("done");
        expect(runAfter?.finalMessageId).toBe(exec.messageId);
        // Conversation holds ONLY the 1 committed reply — ZERO bogus `run.failed` notice!
        const runMsgs = await srv.deps.db
          .select()
          .from(messages)
          .where(eq(messages.runId, exec.runId ?? ""));
        expect(runMsgs).toHaveLength(1);
        expect(runMsgs[0]?.id).toBe(exec.messageId ?? undefined);

        // 2. Standalone expired `deadlineAt` MUST NOT join an active uncapped run (returns `{ ok: false, code: "busy" }`),
        //    and once the live run completes, a fresh standalone expired `deadlineAt` fails immediately with `time_limit`.
        const [trigLive] = await srv.deps.db
          .insert(messages)
          .values({
            id: newId("msg"),
            workspaceId,
            channelId: general,
            authorKind: "person",
            authorId: ana.user.id,
            body: "Hold uncapped live stream",
          })
          .returning();
        const [trigExpired] = await srv.deps.db
          .insert(messages)
          .values({
            id: newId("msg"),
            workspaceId,
            channelId: general,
            authorKind: "person",
            authorId: ana.user.id,
            body: "Expired standalone deadline",
          })
          .returning();
        if (!trigLive || !trigExpired) throw new Error("missing triggers");

        holdLiveStream = true;
        const liveRun = await srv.deps.runtime.runFor({
          agent: agt,
          channel: chanRow,
          trigger: trigLive,
        });
        expect(liveRun.ok).toBe(true);
        if (!liveRun.ok) throw new Error("expected live run ok");
        await liveEntered;

        const rejected = await srv.runtime.runFor({
          agent: agt,
          channel: chanRow,
          trigger: trigExpired,
          deadlineAt: Date.now() - 1_000,
        });
        expect(rejected).toEqual({ ok: false, code: "busy" });

        releaseLiveStream();
        await liveRun.done;
        holdLiveStream = false;

        const standaloneExpired = await srv.runtime.runFor({
          agent: agt,
          channel: chanRow,
          trigger: trigExpired,
          deadlineAt: Date.now() - 1_000,
        });
        expect(standaloneExpired.ok).toBe(true);
        if (!standaloneExpired.ok) throw new Error("expected fresh standalone run");
        await standaloneExpired.done;
        const [expiredRunRow] = await srv.deps.db
          .select()
          .from(runs)
          .where(eq(runs.id, standaloneExpired.runId));
        expect(expiredRunRow).toMatchObject({ status: "failed", errorCode: "time_limit" });
      } finally {
        releaseLiveStream();
        await srv.stop();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "lost commit ack followed by 1 or 2 transient receipt-read failures completes public replies and private drafts as done/answered with zero failure notices or duplicate drafts",
    async () => {
      const srv = await startTestServer({ modelProvider: fakeProvider() });
      try {
        const ana = await signedIn(srv, "Ana", "ana@lost-ack-reads.test");
        const { workspaceId, general } = await seedWorkspace(srv, ana, "Lost Ack Reads");
        const [pubBot] = await srv.deps.db
          .insert(agents)
          .values({
            id: newId("agt"),
            workspaceId,
            name: "PubAck",
            handle: "puback",
            role: "support",
            instructions: "",
            model: "claude-haiku-5-5",
            ownerUserId: ana.user.id,
            appearance: { color: "blue", eyes: "dot", adornment: "none" },
          })
          .returning();
        const [draftBot] = await srv.deps.db
          .insert(agents)
          .values({
            id: newId("agt"),
            workspaceId,
            name: "DraftAck",
            handle: "draftack",
            role: "support",
            instructions: "",
            model: "claude-haiku-5-5",
            ownerUserId: ana.user.id,
            appearance: { color: "green", eyes: "dot", adornment: "none" },
          })
          .returning();
        if (!pubBot || !draftBot) throw new Error("agent insert failed");
        await srv.deps.db.insert(channelMemberships).values([
          { channelId: general, memberType: "agent", memberId: pubBot.id, draftFirst: false },
          { channelId: general, memberType: "agent", memberId: draftBot.id, draftFirst: true },
        ]);

        const runScenario = async (opts: {
          agent: typeof pubBot;
          clientId: string;
          failReceiptReads: number;
          isDraft: boolean;
        }) => {
          const completedEvents: Array<{ runId?: string; status?: string; messageId?: string | null }> = [];
          const off = srv.deps.hub.onPublish((_target, ev) => {
            if (ev.type === "run.completed") {
              completedEvents.push(ev as { runId?: string; status?: string; messageId?: string | null });
            }
          });
          const origDb = srv.deps.db;
          let lostAckFired = false;
          let failedReadsLeft = opts.failReceiptReads;
          let targetRunId: string | null = null;
          srv.deps.db = new Proxy(origDb, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              if (prop === "transaction") {
                return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
                  const res = await (value as (...a: unknown[]) => Promise<unknown>).call(
                    target,
                    fn,
                    ...rest,
                  );
                  const row = res as {
                    authorKind?: string;
                    authorId?: string;
                    agentId?: string;
                    runId?: string | null;
                  };
                  const isPublicReply =
                    !opts.isDraft &&
                    row?.authorKind === "agent" &&
                    row?.authorId === opts.agent.id &&
                    Boolean(row?.runId);
                  const isPrivateDraft =
                    opts.isDraft && row?.agentId === opts.agent.id && Boolean(row?.runId);
                  if (!lostAckFired && (isPublicReply || isPrivateDraft)) {
                    lostAckFired = true;
                    targetRunId = row.runId ?? null;
                    throw new Error("SIMULATED_LOST_COMMIT_ACK");
                  }
                  return res;
                };
              }
              if (prop === "select") {
                return (...selectArgs: unknown[]) => {
                  const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
                  return new Proxy(builder as object, {
                    get(b, p) {
                      const v = Reflect.get(b, p, b);
                      if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                      return (tbl: unknown) => {
                        const q = (v as (t: unknown) => unknown).call(b, tbl);
                        if (tbl === runs && lostAckFired && failedReadsLeft > 0) {
                          failedReadsLeft--;
                          const rejectProxy = (obj: object): object =>
                            new Proxy(obj, {
                              get(qb, qp) {
                                if (qp === "then") {
                                  return (ok: unknown, reject: (e: unknown) => unknown) =>
                                    Promise.reject(new Error("SIMULATED_RECEIPT_READ_FAIL")).then(
                                      ok as never,
                                      reject,
                                    );
                                }
                                if (qp === "catch") {
                                  return (reject: (e: unknown) => unknown) =>
                                    Promise.reject(new Error("SIMULATED_RECEIPT_READ_FAIL")).catch(reject);
                                }
                                const qv = Reflect.get(qb, qp, qb);
                                if (typeof qv !== "function") return qv;
                                return (...args: unknown[]) => {
                                  const next = qv.apply(qb, args);
                                  return next && typeof next === "object"
                                    ? rejectProxy(next as object)
                                    : next;
                                };
                              },
                            });
                          return rejectProxy(q as object);
                        }
                        return q;
                      };
                    },
                  });
                };
              }
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          try {
            const res = await ana.browser.json(
              `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
              "POST",
              { body: `@${opts.agent.handle} please answer`, clientId: opts.clientId },
            );
            expect(res.status).toBe(201);
            const triggerMsg = (await res.json()) as { id: string };
            await srv.deps.runtime.settle();
            expect(lostAckFired).toBe(true);
            expect(failedReadsLeft).toBe(0);
            expect(targetRunId).toBeTruthy();

            const [runRow] = await origDb
              .select()
              .from(runs)
              .where(eq(runs.id, targetRunId ?? ""));
            expect(runRow?.status).toBe("done");

            const [dispatch] = await origDb
              .select()
              .from(schema.messageDispatches)
              .where(
                and(
                  eq(schema.messageDispatches.messageId, triggerMsg.id),
                  eq(schema.messageDispatches.agentId, opts.agent.id),
                ),
              );
            expect(dispatch?.state).toBe("handled");
            expect(dispatch?.status).toBe("answered");

            expect(completedEvents.filter((e) => e.runId === targetRunId)).toEqual([
              expect.objectContaining({
                runId: targetRunId,
                status: "done",
                messageId: opts.isDraft ? null : runRow?.finalMessageId,
              }),
            ]);

            if (opts.isDraft) {
              const drafts = await origDb
                .select()
                .from(schema.agentDrafts)
                .where(eq(schema.agentDrafts.runId, targetRunId ?? ""));
              expect(drafts).toHaveLength(1);
            } else {
              expect(runRow?.finalMessageId).toBeTruthy();
              const runMsgs = await origDb
                .select()
                .from(messages)
                .where(eq(messages.runId, targetRunId ?? ""));
              expect(runMsgs).toHaveLength(1);
              expect(runMsgs[0]?.id).toBe(runRow?.finalMessageId ?? undefined);
            }
          } finally {
            srv.deps.db = origDb;
            off();
          }
        };

        // 1. Public reply + lost ACK + 1 failed receipt read (must still finish dispatch & emit run.completed: done)
        await runScenario({ agent: pubBot, clientId: "pub-fail-1", failReceiptReads: 1, isDraft: false });
        // 2. Public reply + lost ACK + 2 failed receipt reads (must not emit failed or mark dispatch failed)
        await runScenario({ agent: pubBot, clientId: "pub-fail-2", failReceiptReads: 2, isDraft: false });
        // 3. Private draft + lost ACK + 2 failed receipt reads (must not create a 2nd failure draft or mark failed)
        await runScenario({ agent: draftBot, clientId: "drf-fail-2", failReceiptReads: 2, isDraft: true });
      } finally {
        await srv.stop();
      }
    },
    SERVER_TEST_MS,
  );

  describe("Round 3 regressions", () => {
    let srv: RunningServer;
    let ana: Person;
    let workspaceId: string;
    let general: string;
    let bot: typeof agents.$inferSelect;
    let codexBot: typeof agents.$inferSelect;

    beforeAll(async () => {
      srv = await startTestServer({ modelProvider: fakeProvider() });
      ana = await signedIn(srv, "Ana", "ana@r3-regressions.test");
      ({ workspaceId, general } = await seedWorkspace(srv, ana, "Round 3 Regressions"));
      const [b] = await srv.deps.db
        .insert(agents)
        .values({
          id: newId("agt"),
          workspaceId,
          name: "R3Bot",
          handle: "r3bot",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        })
        .returning();
      const [cb] = await srv.deps.db
        .insert(agents)
        .values({
          id: newId("agt"),
          workspaceId,
          name: "CodexNoEnv",
          handle: "codexnoenv",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          harnessKind: "codex",
          harnessFallback: false,
          environmentId: null,
          ownerUserId: ana.user.id,
          appearance: { color: "purple", eyes: "dot", adornment: "none" },
        })
        .returning();
      if (!b || !cb) throw new Error("agent insert failed");
      bot = b;
      codexBot = cb;
      await srv.deps.db.insert(channelMemberships).values([
        { channelId: general, memberType: "agent", memberId: bot.id },
        { channelId: general, memberType: "agent", memberId: codexBot.id },
      ]);
    }, SERVER_TEST_MS);

    afterAll(async () => {
      await srv?.stop();
    }, SERVER_TEST_MS);

    const rejectChain = (obj: object, message: string): object =>
      new Proxy(obj, {
        get(qb, qp) {
          if (qp === "then") {
            return (ok: unknown, reject: (e: unknown) => unknown) =>
              Promise.reject(new Error(message)).then(ok as never, reject);
          }
          if (qp === "catch") {
            return (reject: (e: unknown) => unknown) => Promise.reject(new Error(message)).catch(reject);
          }
          const qv = Reflect.get(qb, qp, qb);
          if (typeof qv !== "function") return qv;
          return (...args: unknown[]) => {
            const next = qv.apply(qb, args);
            return next && typeof next === "object" ? rejectChain(next as object, message) : next;
          };
        },
      });

    test(
      "zero-row finish with unavailable receipt reads never emits failed completion or marks dispatch failed",
      async () => {
        const origDb = srv.deps.db;
        const completedEvents: Array<{ runId?: string; status?: string; messageId?: string | null }> = [];
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(ev as { runId?: string; status?: string; messageId?: string | null });
          }
        });
        let lostAckFired = false;
        let targetRunId: string | null = null;
        let failedRunReads = 0;
        const wrapSelectFailRuns = (target: object, prop: string | symbol) => {
          const value = Reflect.get(target, prop, target);
          if (prop === "select") {
            return (...selectArgs: unknown[]) => {
              const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
              return new Proxy(builder as object, {
                get(b, p) {
                  const v = Reflect.get(b, p, b);
                  if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                  return (tbl: unknown) => {
                    const q = (v as (x: unknown) => unknown).call(b, tbl);
                    if (tbl === runs && lostAckFired) {
                      failedRunReads++;
                      return rejectChain(q as object, "SIMULATED_RUN_READ_UNAVAILABLE");
                    }
                    return q;
                  };
                },
              });
            };
          }
          return typeof value === "function" ? value.bind(target) : value;
        };
        srv.deps.db = new Proxy(origDb, {
          get(target, prop) {
            if (prop === "transaction") {
              const txFn = Reflect.get(target, prop, target) as (
                fn: (tx: unknown) => Promise<unknown>,
                ...r: unknown[]
              ) => Promise<unknown>;
              return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
                const res = await txFn.call(
                  target,
                  async (tx: unknown) => {
                    const proxiedTx = new Proxy(tx as object, {
                      get(t, p) {
                        return wrapSelectFailRuns(t, p);
                      },
                    });
                    return fn(proxiedTx);
                  },
                  ...rest,
                );
                const row = res as { authorKind?: string; authorId?: string; runId?: string | null };
                if (
                  !lostAckFired &&
                  row?.authorKind === "agent" &&
                  row?.authorId === bot.id &&
                  Boolean(row?.runId)
                ) {
                  lostAckFired = true;
                  targetRunId = row.runId ?? null;
                  throw new Error("SIMULATED_LOST_ACK_ALL_READS_DOWN");
                }
                return res;
              };
            }
            return wrapSelectFailRuns(target, prop);
          },
        });
        try {
          const res = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
            "POST",
            { body: `@${bot.handle} answer with reads down`, clientId: "r3-case1" },
          );
          expect(res.status).toBe(201);
          const triggerMsg = (await res.json()) as { id: string };
          await srv.deps.runtime.settle();
          expect(lostAckFired).toBe(true);
          expect(failedRunReads).toBeGreaterThanOrEqual(4);
          expect(targetRunId).toBeTruthy();

          const [runRow] = await origDb
            .select()
            .from(runs)
            .where(eq(runs.id, targetRunId ?? ""));
          expect(runRow?.status).toBe("done");
          expect(runRow?.finalMessageId).toBeTruthy();

          const runMsgs = await origDb
            .select()
            .from(messages)
            .where(eq(messages.runId, targetRunId ?? ""));
          expect(runMsgs).toHaveLength(1);
          expect(runMsgs[0]?.id).toBe(runRow?.finalMessageId ?? undefined);

          // Must NEVER emit a false `failed` completion event or mark the dispatch `failed`!
          expect(completedEvents.filter((e) => e.runId === targetRunId)).toEqual([]);
          const [dispatch] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, triggerMsg.id),
                eq(schema.messageDispatches.agentId, bot.id),
              ),
            );
          expect(dispatch?.status).not.toBe("failed");
        } finally {
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "readable runs receipt with failed message lookup preserves finalMessageId on run.completed",
      async () => {
        const origDb = srv.deps.db;
        const completedEvents: Array<{ runId?: string; status?: string; messageId?: string | null }> = [];
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(ev as { runId?: string; status?: string; messageId?: string | null });
          }
        });
        let lostAckFired = false;
        let failedMsgLookup = false;
        let targetRunId: string | null = null;
        srv.deps.db = new Proxy(origDb, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop === "transaction") {
              return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
                const res = await (value as (...a: unknown[]) => Promise<unknown>).call(target, fn, ...rest);
                const row = res as { authorKind?: string; authorId?: string; runId?: string | null };
                if (
                  !lostAckFired &&
                  row?.authorKind === "agent" &&
                  row?.authorId === bot.id &&
                  Boolean(row?.runId)
                ) {
                  lostAckFired = true;
                  targetRunId = row.runId ?? null;
                  throw new Error("SIMULATED_LOST_ACK_MSG_LOOKUP_FAIL");
                }
                return res;
              };
            }
            if (prop === "select") {
              return (...selectArgs: unknown[]) => {
                const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                    return (tbl: unknown) => {
                      const q = (v as (x: unknown) => unknown).call(b, tbl);
                      if (tbl === messages && lostAckFired && !failedMsgLookup) {
                        failedMsgLookup = true;
                        return rejectChain(q as object, "SIMULATED_MESSAGE_LOOKUP_FAIL");
                      }
                      return q;
                    };
                  },
                });
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        try {
          const res = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
            "POST",
            { body: `@${bot.handle} answer with msg lookup fail`, clientId: "r3-case2" },
          );
          expect(res.status).toBe(201);
          const triggerMsg = (await res.json()) as { id: string };
          await srv.deps.runtime.settle();
          expect(lostAckFired).toBe(true);
          expect(failedMsgLookup).toBe(true);
          expect(targetRunId).toBeTruthy();

          const [runRow] = await origDb
            .select()
            .from(runs)
            .where(eq(runs.id, targetRunId ?? ""));
          expect(runRow?.status).toBe("done");
          expect(runRow?.finalMessageId).toBeTruthy();
          const [dispatch] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, triggerMsg.id),
                eq(schema.messageDispatches.agentId, bot.id),
              ),
            );
          expect(dispatch?.state).toBe("handled");
          expect(dispatch?.status).toBe("answered");
          expect(completedEvents.filter((e) => e.runId === targetRunId)).toEqual([
            expect.objectContaining({
              runId: targetRunId,
              status: "done",
              messageId: runRow?.finalMessageId,
            }),
          ]);
        } finally {
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "normal public harness failure emits saved notice messageId on run.completed",
      async () => {
        const origDb = srv.deps.db;
        const completedEvents: Array<{
          runId?: string;
          status?: string;
          messageId?: string | null;
          errorCode?: string;
        }> = [];
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(
              ev as { runId?: string; status?: string; messageId?: string | null; errorCode?: string },
            );
          }
        });
        try {
          const res = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
            "POST",
            { body: `@${codexBot.handle} run on missing runner`, clientId: "r3-case3" },
          );
          expect(res.status).toBe(201);
          const triggerMsg = (await res.json()) as { id: string };
          await srv.deps.runtime.settle();

          const [runRow] = await origDb.select().from(runs).where(eq(runs.sourceMessageId, triggerMsg.id));
          expect(runRow?.status).toBe("failed");
          expect(runRow?.errorCode).toBe("harness.no_environment");
          expect(runRow?.finalMessageId).toBeNull();
          const noticeMsgs = await origDb
            .select()
            .from(messages)
            .where(eq(messages.runId, runRow?.id ?? ""));
          expect(noticeMsgs).toHaveLength(1);
          const noticeId = noticeMsgs[0]?.id;
          expect(noticeId).toBeTruthy();
          expect(completedEvents.filter((e) => e.runId === runRow?.id)).toEqual([
            expect.objectContaining({
              runId: runRow?.id,
              status: "failed",
              errorCode: "harness.no_environment",
              messageId: noticeId,
            }),
          ]);
        } finally {
          off();
        }
      },
      SERVER_TEST_MS,
    );
  });

  describe("Round 4 regressions", () => {
    let srv: RunningServer;
    let ana: Person;
    let workspaceId: string;
    let general: string;
    let pubBot: typeof agents.$inferSelect;
    let draftBot: typeof agents.$inferSelect;

    beforeAll(async () => {
      srv = await startTestServer({ modelProvider: fakeProvider() });
      ana = await signedIn(srv, "Ana", "ana@r4-regressions.test");
      ({ workspaceId, general } = await seedWorkspace(srv, ana, "Round 4 Regressions"));
      const [pb] = await srv.deps.db
        .insert(agents)
        .values({
          id: newId("agt"),
          workspaceId,
          name: "R4Pub",
          handle: "r4pub",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        })
        .returning();
      const [dbot] = await srv.deps.db
        .insert(agents)
        .values({
          id: newId("agt"),
          workspaceId,
          name: "R4Draft",
          handle: "r4draft",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "green", eyes: "dot", adornment: "none" },
        })
        .returning();
      if (!pb || !dbot) throw new Error("agent insert failed");
      pubBot = pb;
      draftBot = dbot;
      await srv.deps.db.insert(channelMemberships).values([
        { channelId: general, memberType: "agent", memberId: pubBot.id, draftFirst: false },
        { channelId: general, memberType: "agent", memberId: draftBot.id, draftFirst: true },
      ]);
    }, SERVER_TEST_MS);

    afterAll(async () => {
      await srv?.stop();
    }, SERVER_TEST_MS);

    const rejectChain = (obj: object, message: string): object =>
      new Proxy(obj, {
        get(qb, qp) {
          if (qp === "then") {
            return (ok: unknown, reject: (e: unknown) => unknown) =>
              Promise.reject(new Error(message)).then(ok as never, reject);
          }
          if (qp === "catch") {
            return (reject: (e: unknown) => unknown) => Promise.reject(new Error(message)).catch(reject);
          }
          const qv = Reflect.get(qb, qp, qb);
          if (typeof qv !== "function") return qv;
          return (...args: unknown[]) => {
            const next = qv.apply(qb, args);
            return next && typeof next === "object" ? rejectChain(next as object, message) : next;
          };
        },
      });

    test(
      "unresolved zero-row finish defers onRunEnd until reads recover, then tick() finalizes dispatch/reaction/session/onRunEnd once, and boot cleanupInterruptedRuns() reconciles claimed dispatches of terminal runs",
      async () => {
        const origDb = srv.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{ runId?: string; status?: string; messageId?: string | null }> = [];
        const createdMessageIds: string[] = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(ev as { runId?: string; status?: string; messageId?: string | null });
          } else if (ev.type === "message.posted") {
            const msg = (ev as { message?: { id?: string } }).message;
            if (msg?.id) createdMessageIds.push(msg.id);
          }
        });

        const triggerUnresolvedDelegation = async (title: string) => {
          const createRes = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
            title,
          });
          expect(createRes.status).toBe(201);
          const issue = (await createRes.json()) as { id: string };

          let lostAckFired = false;
          let targetRunId: string | null = null;
          let failedRunReads = 0;
          const wrapSelectFailRuns = (target: object, prop: string | symbol) => {
            const value = Reflect.get(target, prop, target);
            if (prop === "select") {
              return (...selectArgs: unknown[]) => {
                const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                    return (tbl: unknown) => {
                      const q = (v as (x: unknown) => unknown).call(b, tbl);
                      if (tbl === runs && lostAckFired) {
                        failedRunReads++;
                        return rejectChain(q as object, "SIMULATED_R4_RUN_READ_DOWN");
                      }
                      return q;
                    };
                  },
                });
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          };
          srv.deps.db = new Proxy(origDb, {
            get(target, prop) {
              if (prop === "transaction") {
                const txFn = Reflect.get(target, prop, target) as (
                  fn: (tx: unknown) => Promise<unknown>,
                  ...r: unknown[]
                ) => Promise<unknown>;
                return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
                  const res = await txFn.call(
                    target,
                    async (tx: unknown) =>
                      fn(
                        new Proxy(tx as object, {
                          get(t, p) {
                            return wrapSelectFailRuns(t, p);
                          },
                        }),
                      ),
                    ...rest,
                  );
                  const row = res as { authorKind?: string; authorId?: string; runId?: string | null };
                  if (
                    !lostAckFired &&
                    row?.authorKind === "agent" &&
                    row?.authorId === pubBot.id &&
                    Boolean(row?.runId)
                  ) {
                    lostAckFired = true;
                    targetRunId = row.runId ?? null;
                    throw new Error("SIMULATED_R4_LOST_ACK");
                  }
                  return res;
                };
              }
              return wrapSelectFailRuns(target, prop);
            },
          });
          try {
            const delRes = await ana.browser.json(
              `/api/v1/workspaces/${workspaceId}/issues/${issue.id}`,
              "PATCH",
              { delegate: { type: "agent", id: pubBot.id } },
            );
            expect(delRes.status).toBe(200);
            await srv.deps.runtime.settle();
            expect(lostAckFired).toBe(true);
            expect(failedRunReads).toBeGreaterThanOrEqual(4);
            expect(targetRunId).toBeTruthy();
          } finally {
            srv.deps.db = origDb;
          }
          const runId = targetRunId ?? "";
          const [session] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issue.id));
          if (!session?.messageId) throw new Error("missing issue session trigger messageId");
          return { issueId: issue.id, runId, triggerMessageId: session.messageId };
        };

        try {
          // Part A: Live recovery via `tick()` after reads come back online.
          const partA = await triggerUnresolvedDelegation("R4 Tick Recovery");
          const [runA] = await origDb.select().from(runs).where(eq(runs.id, partA.runId));
          expect(runA?.status).toBe("done");
          expect(runA?.finalMessageId).toBeTruthy();

          // While unresolved, neither `onRunEnd` nor `run.completed` may have fired with `"failed"`.
          expect(runEnds.filter((e) => e.runId === partA.runId)).toEqual([]);
          expect(completedEvents.filter((e) => e.runId === partA.runId)).toEqual([]);

          // Reads recovered -> `tick()` settles the reply AND finishes dispatch, reaction, session, events, and `onRunEnd`.
          await srv.runtime.tick();
          await srv.deps.runtime.settle();

          expect(runEnds.filter((e) => e.runId === partA.runId)).toEqual([
            { runId: partA.runId, status: "done", errorCode: null },
          ]);
          expect(completedEvents.filter((e) => e.runId === partA.runId)).toEqual([
            expect.objectContaining({
              runId: partA.runId,
              status: "done",
              messageId: runA?.finalMessageId,
            }),
          ]);
          const [dispatchA] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, partA.triggerMessageId),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(dispatchA?.state).toBe("handled");
          expect(dispatchA?.status).toBe("answered");

          const ackReactionsA = await origDb
            .select()
            .from(schema.emojiReactions)
            .where(
              and(
                eq(schema.emojiReactions.messageId, partA.triggerMessageId),
                eq(schema.emojiReactions.actorId, pubBot.id),
                eq(schema.emojiReactions.reaction, "👀"),
              ),
            );
          expect(ackReactionsA).toHaveLength(0);

          const [sessionA] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, partA.issueId));
          expect(sessionA?.state).toBe("complete");

          const msgsA = await origDb.select().from(messages).where(eq(messages.runId, partA.runId));
          expect(msgsA).toHaveLength(1);
          expect(msgsA[0]?.id).toBe(runA?.finalMessageId ?? undefined);
          expect(msgsA[0]?.effectsPending).toBe(false);
          expect(createdMessageIds).toContain(runA?.finalMessageId ?? "");

          // A second tick must NOT duplicate `onRunEnd` or `run.completed`.
          await srv.runtime.tick();
          expect(runEnds.filter((e) => e.runId === partA.runId)).toHaveLength(1);
          expect(completedEvents.filter((e) => e.runId === partA.runId)).toHaveLength(1);

          // Part B: Boot recovery via `cleanupInterruptedRuns()` (simulating server crash before `tick()`).
          const partB = await triggerUnresolvedDelegation("R4 Boot Cleanup Recovery");
          const [runB] = await origDb.select().from(runs).where(eq(runs.id, partB.runId));
          expect(runB?.status).toBe("done");
          expect(runEnds.filter((e) => e.runId === partB.runId)).toEqual([]);

          // Also seed a truly interrupted active run so we verify boot recovery preserves its resendable `claimed` dispatch.
          const [interruptedTrigger] = await origDb
            .insert(messages)
            .values({
              id: newId("msg"),
              workspaceId,
              channelId: general,
              authorKind: "person",
              authorId: ana.user.id,
              body: "Interrupted active trigger",
            })
            .returning();
          if (!interruptedTrigger) throw new Error("missing interrupted trigger");
          const interruptedRunId = newId("run");
          await origDb.insert(runs).values({
            id: interruptedRunId,
            workspaceId,
            agentId: pubBot.id,
            channelId: general,
            sourceMessageId: interruptedTrigger.id,
            status: "running",
            model: pubBot.model,
          });
          await origDb.insert(schema.messageDispatches).values({
            messageId: interruptedTrigger.id,
            agentId: pubBot.id,
            state: "claimed",
            runId: interruptedRunId,
          });

          await srv.runtime.cleanupInterruptedRuns();

          const [runBAfter] = await origDb.select().from(runs).where(eq(runs.id, partB.runId));
          expect(runBAfter?.status).toBe("done");
          const [dispatchB] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, partB.triggerMessageId),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(dispatchB?.state).toBe("handled");
          expect(dispatchB?.status).toBe("answered");

          const ackReactionsB = await origDb
            .select()
            .from(schema.emojiReactions)
            .where(
              and(
                eq(schema.emojiReactions.messageId, partB.triggerMessageId),
                eq(schema.emojiReactions.actorId, pubBot.id),
                eq(schema.emojiReactions.reaction, "👀"),
              ),
            );
          expect(ackReactionsB).toHaveLength(0);

          const [sessionB] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, partB.issueId));
          expect(sessionB?.state).toBe("complete");

          const [interruptedRunAfter] = await origDb.select().from(runs).where(eq(runs.id, interruptedRunId));
          expect(interruptedRunAfter?.status).toBe("failed");
          expect(interruptedRunAfter?.errorCode).toBe("interrupted");
          const [interruptedDispatchAfter] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, interruptedTrigger.id),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(interruptedDispatchAfter?.state).toBe("claimed");
        } finally {
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "overlapping boot cleanup before reply or draft commit rolls back the insert and reconciles against failed/interrupted instead of emitting done/answered",
      async () => {
        const origDb = srv.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{
          runId?: string;
          status?: string;
          messageId?: string | null;
          errorCode?: string;
        }> = [];
        const draftEvents: Array<{ draft?: { runId?: string } }> = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(
              ev as { runId?: string; status?: string; messageId?: string | null; errorCode?: string },
            );
          } else if (ev.type === "draft.created") {
            draftEvents.push(ev as { draft?: { runId?: string } });
          }
        });

        const runOverlapScenario = async (agent: typeof pubBot, clientId: string, isDraft: boolean) => {
          let injectedCleanup = false;
          let capturedRunId: string | null = null;
          srv.deps.db = new Proxy(origDb, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              if (prop !== "insert") return typeof value === "function" ? value.bind(target) : value;
              return (tbl: unknown) => {
                const builder = (value as (t: unknown) => unknown).call(target, tbl);
                if (tbl !== schema.runEvents) return builder;
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "values") return typeof v === "function" ? v.bind(b) : v;
                    return (row: { kind?: string; runId?: string }) => {
                      const q = (v as (r: unknown) => PromiseLike<unknown>).call(b, row);
                      if (row?.kind !== "text" || injectedCleanup) return q;
                      return new Proxy(q as object, {
                        get(qo, qp) {
                          if (qp === "then") {
                            return (ok: (x: unknown) => unknown, fail: (e: unknown) => unknown) =>
                              q
                                .then(async (res) => {
                                  if (!injectedCleanup) {
                                    injectedCleanup = true;
                                    capturedRunId = row.runId ?? null;
                                    const prevDb = srv.deps.db;
                                    srv.deps.db = origDb;
                                    try {
                                      // Simulate boot recovery finalizing the run right before `post()` / `saveDraft()`.
                                      await srv.runtime.cleanupInterruptedRuns();
                                    } finally {
                                      srv.deps.db = prevDb;
                                    }
                                  }
                                  return res;
                                }, fail)
                                .then(ok, fail);
                          }
                          const qv = Reflect.get(qo, qp, qo);
                          return typeof qv === "function" ? qv.bind(qo) : qv;
                        },
                      });
                    };
                  },
                });
              };
            },
          });

          try {
            const res = await ana.browser.json(
              `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
              "POST",
              { body: `@${agent.handle} reply racing boot cleanup`, clientId },
            );
            expect(res.status).toBe(201);
            const triggerMsg = (await res.json()) as { id: string };
            await srv.deps.runtime.settle();
            expect(injectedCleanup).toBe(true);
            expect(capturedRunId).toBeTruthy();
            const runId = capturedRunId ?? "";

            const [runRow] = await origDb.select().from(runs).where(eq(runs.id, runId));
            expect(runRow?.status).toBe("failed");
            expect(runRow?.errorCode).toBe("interrupted");
            expect(runRow?.finalMessageId).toBeNull();

            // Zero reply messages or drafts may have survived — the transaction MUST have rolled back!
            const savedMsgs = await origDb.select().from(messages).where(eq(messages.runId, runId));
            expect(savedMsgs).toHaveLength(0);
            if (isDraft) {
              const savedDrafts = await origDb
                .select()
                .from(schema.agentDrafts)
                .where(eq(schema.agentDrafts.runId, runId));
              expect(savedDrafts).toHaveLength(0);
              expect(draftEvents.filter((e) => e.draft?.runId === runId)).toEqual([]);
            }

            // Events, listeners, and dispatch MUST reflect `failed / interrupted`, NEVER `done / answered`!
            expect(completedEvents.filter((e) => e.runId === runId)).toEqual([
              expect.objectContaining({
                runId,
                status: "failed",
                errorCode: "interrupted",
                messageId: null,
              }),
            ]);
            expect(runEnds.filter((e) => e.runId === runId)).toEqual([
              { runId, status: "failed", errorCode: "interrupted" },
            ]);
            const [dispatch] = await origDb
              .select()
              .from(schema.messageDispatches)
              .where(
                and(
                  eq(schema.messageDispatches.messageId, triggerMsg.id),
                  eq(schema.messageDispatches.agentId, agent.id),
                ),
              );
            expect(dispatch?.state).toBe("handled");
            expect(dispatch?.status).toBe("failed");
          } finally {
            srv.deps.db = origDb;
          }
        };

        try {
          await runOverlapScenario(pubBot, "r4-overlap-pub", false);
          await runOverlapScenario(draftBot, "r4-overlap-draft", true);
        } finally {
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );
  });

  describe("Round 5 regressions", () => {
    let srv: RunningServer;
    let ana: Person;
    let workspaceId: string;
    let general: string;
    let pubBot: typeof agents.$inferSelect;
    let codexDraftBot: typeof agents.$inferSelect;

    beforeAll(async () => {
      srv = await startTestServer({ modelProvider: fakeProvider() });
      ana = await signedIn(srv, "Ana", "ana@r5-regressions.test");
      ({ workspaceId, general } = await seedWorkspace(srv, ana, "Round 5 Regressions"));
      const [pb] = await srv.deps.db
        .insert(agents)
        .values({
          id: newId("agt"),
          workspaceId,
          name: "R5Pub",
          handle: "r5pub",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        })
        .returning();
      const [cd] = await srv.deps.db
        .insert(agents)
        .values({
          id: newId("agt"),
          workspaceId,
          name: "R5CodexDraft",
          handle: "r5codexdraft",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          harnessKind: "codex",
          harnessFallback: false,
          environmentId: null,
          ownerUserId: ana.user.id,
          appearance: { color: "purple", eyes: "dot", adornment: "none" },
        })
        .returning();
      if (!pb || !cd) throw new Error("agent insert failed");
      pubBot = pb;
      codexDraftBot = cd;
      await srv.deps.db.insert(channelMemberships).values([
        { channelId: general, memberType: "agent", memberId: pubBot.id, draftFirst: false },
        { channelId: general, memberType: "agent", memberId: codexDraftBot.id, draftFirst: true },
      ]);
    }, SERVER_TEST_MS);

    afterAll(async () => {
      await srv?.stop();
    }, SERVER_TEST_MS);

    const rejectChain = (obj: object, message: string): object =>
      new Proxy(obj, {
        get(qb, qp) {
          if (qp === "then") {
            return (ok: unknown, reject: (e: unknown) => unknown) =>
              Promise.reject(new Error(message)).then(ok as never, reject);
          }
          if (qp === "catch") {
            return (reject: (e: unknown) => unknown) => Promise.reject(new Error(message)).catch(reject);
          }
          const qv = Reflect.get(qb, qp, qb);
          if (typeof qv !== "function") return qv;
          return (...args: unknown[]) => {
            const next = qv.apply(qb, args);
            return next && typeof next === "object" ? rejectChain(next as object, message) : next;
          };
        },
      });

    const triggerLostAckAllReadsDown = async (opts: {
      issueTitle?: string;
      agent: typeof pubBot;
      isDraft: boolean;
      clientId?: string;
    }) => {
      const origDb = srv.deps.db;
      let issueId: string | null = null;
      if (opts.issueTitle) {
        const createRes = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
          title: opts.issueTitle,
        });
        expect(createRes.status).toBe(201);
        issueId = ((await createRes.json()) as { id: string }).id;
      }

      let lostAckFired = false;
      let targetRunId: string | null = null;
      const wrapSelectFailRuns = (target: object, prop: string | symbol) => {
        const value = Reflect.get(target, prop, target);
        if (prop === "select") {
          return (...selectArgs: unknown[]) => {
            const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
            return new Proxy(builder as object, {
              get(b, p) {
                const v = Reflect.get(b, p, b);
                if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                return (tbl: unknown) => {
                  const q = (v as (x: unknown) => unknown).call(b, tbl);
                  if (tbl === runs && lostAckFired) {
                    return rejectChain(q as object, "SIMULATED_R5_RUN_READ_DOWN");
                  }
                  return q;
                };
              },
            });
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      };
      srv.deps.db = new Proxy(origDb, {
        get(target, prop) {
          if (prop === "transaction") {
            const txFn = Reflect.get(target, prop, target) as (
              fn: (tx: unknown) => Promise<unknown>,
              ...r: unknown[]
            ) => Promise<unknown>;
            return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
              const res = await txFn.call(
                target,
                async (tx: unknown) =>
                  fn(
                    new Proxy(tx as object, {
                      get(t, p) {
                        return wrapSelectFailRuns(t, p);
                      },
                    }),
                  ),
                ...rest,
              );
              const row = res as {
                authorKind?: string;
                authorId?: string;
                agentId?: string;
                runId?: string | null;
              };
              const matched = opts.isDraft
                ? row?.agentId === opts.agent.id && Boolean(row?.runId)
                : row?.authorKind === "agent" && row?.authorId === opts.agent.id && Boolean(row?.runId);
              if (!lostAckFired && matched) {
                lostAckFired = true;
                targetRunId = row.runId ?? null;
                throw new Error("SIMULATED_R5_LOST_ACK");
              }
              return res;
            };
          }
          return wrapSelectFailRuns(target, prop);
        },
      });
      let triggerMessageId = "";
      try {
        if (issueId) {
          const delRes = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/issues/${issueId}`,
            "PATCH",
            { delegate: { type: "agent", id: opts.agent.id } },
          );
          expect(delRes.status).toBe(200);
        } else {
          const postRes = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
            "POST",
            { body: `@${opts.agent.handle} trigger r5`, clientId: opts.clientId ?? newId("c") },
          );
          expect(postRes.status).toBe(201);
          triggerMessageId = ((await postRes.json()) as { id: string }).id;
        }
        await srv.deps.runtime.settle();
        expect(lostAckFired).toBe(true);
        expect(targetRunId).toBeTruthy();
      } finally {
        srv.deps.db = origDb;
      }
      if (issueId) {
        const [session] = await origDb
          .select()
          .from(schema.issueSessions)
          .where(eq(schema.issueSessions.issueId, issueId));
        if (!session?.messageId) throw new Error("missing issue session trigger messageId");
        triggerMessageId = session.messageId;
      }
      return { issueId, runId: targetRunId ?? "", triggerMessageId };
    };

    test(
      "P2: failed top-level finish() after acknowledged reply commit defers onRunEnd and recovers dispatch, reaction, session, and run.completed on tick without duplicating message.posted",
      async () => {
        const origDb = srv.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{ runId?: string; status?: string; messageId?: string | null }> = [];
        const postedMessageIds: string[] = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(ev as { runId?: string; status?: string; messageId?: string | null });
          } else if (ev.type === "message.posted") {
            const msg = (ev as { message?: { id?: string } }).message;
            if (msg?.id) postedMessageIds.push(msg.id);
          }
        });

        const createRes = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
          title: "R5 Acked Reply Failed Top-Level Finish",
        });
        expect(createRes.status).toBe(201);
        const issue = (await createRes.json()) as { id: string };

        let failedFinishUpdate = false;
        srv.deps.db = new Proxy(origDb, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
            return (tbl: unknown) => {
              const builder = (value as (t: unknown) => unknown).call(target, tbl);
              if (tbl !== runs) return builder;
              return new Proxy(builder as object, {
                get(b, p) {
                  const v = Reflect.get(b, p, b);
                  if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                  return (vals: { status?: string }) => {
                    const q = (v as (x: unknown) => unknown).call(b, vals);
                    if (vals?.status === "done" && !failedFinishUpdate) {
                      failedFinishUpdate = true;
                      return rejectChain(q as object, "SIMULATED_R5_TOP_LEVEL_FINISH_FAIL");
                    }
                    return q;
                  };
                },
              });
            };
          },
        });

        try {
          const delRes = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/issues/${issue.id}`,
            "PATCH",
            { delegate: { type: "agent", id: pubBot.id } },
          );
          expect(delRes.status).toBe(200);
          await srv.deps.runtime.settle();
          expect(failedFinishUpdate).toBe(true);
        } finally {
          srv.deps.db = origDb;
        }

        try {
          const [sessionBefore] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issue.id));
          if (!sessionBefore?.runId || !sessionBefore.messageId) throw new Error("missing session");
          const runId = sessionBefore.runId;
          const [runRow] = await origDb.select().from(runs).where(eq(runs.id, runId));
          expect(runRow?.status).toBe("done");
          expect(runRow?.finalMessageId).toBeTruthy();

          // Cleanup did not finish yet: `onRunEnd` and `run.completed` MUST be deferred!
          expect(runEnds.filter((e) => e.runId === runId)).toEqual([]);
          expect(completedEvents.filter((e) => e.runId === runId)).toEqual([]);

          // Healthy tick finishes dispatch, 👀 reaction, issue session, `run.completed`, and `onRunEnd` once!
          await srv.runtime.tick();
          await srv.deps.runtime.settle();

          expect(runEnds.filter((e) => e.runId === runId)).toEqual([
            { runId, status: "done", errorCode: null },
          ]);
          expect(completedEvents.filter((e) => e.runId === runId)).toEqual([
            expect.objectContaining({ runId, status: "done", messageId: runRow?.finalMessageId }),
          ]);
          expect(postedMessageIds.filter((id) => id === runRow?.finalMessageId)).toHaveLength(1);

          const [dispatch] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, sessionBefore.messageId),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(dispatch?.state).toBe("handled");
          expect(dispatch?.status).toBe("answered");

          const acks = await origDb
            .select()
            .from(schema.emojiReactions)
            .where(
              and(
                eq(schema.emojiReactions.messageId, sessionBefore.messageId),
                eq(schema.emojiReactions.actorId, pubBot.id),
                eq(schema.emojiReactions.reaction, "👀"),
              ),
            );
          expect(acks).toHaveLength(0);

          const [sessionAfter] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issue.id));
          expect(sessionAfter?.state).toBe("complete");

          // Second healthy tick emits nothing further.
          await srv.runtime.tick();
          expect(runEnds.filter((e) => e.runId === runId)).toHaveLength(1);
          expect(completedEvents.filter((e) => e.runId === runId)).toHaveLength(1);
          expect(postedMessageIds.filter((id) => id === runRow?.finalMessageId)).toHaveLength(1);
        } finally {
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "P3: recovery emits draft.created once for a committed private failed draft after lost ACK and unreadable zero-row finish",
      async () => {
        const origDb = srv.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{
          runId?: string;
          status?: string;
          messageId?: string | null;
          errorCode?: string;
        }> = [];
        const draftEvents: Array<{ draft?: { id?: string; runId?: string } }> = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(
              ev as { runId?: string; status?: string; messageId?: string | null; errorCode?: string },
            );
          } else if (ev.type === "draft.created") {
            draftEvents.push(ev as { draft?: { id?: string; runId?: string } });
          }
        });

        try {
          const { runId, triggerMessageId } = await triggerLostAckAllReadsDown({
            agent: codexDraftBot,
            isDraft: true,
            clientId: "r5-failed-draft",
          });

          const [runRow] = await origDb.select().from(runs).where(eq(runs.id, runId));
          expect(runRow?.status).toBe("failed");
          expect(runRow?.errorCode).toBe("harness.no_environment");
          const savedDrafts = await origDb
            .select()
            .from(schema.agentDrafts)
            .where(eq(schema.agentDrafts.runId, runId));
          expect(savedDrafts).toHaveLength(1);

          expect(draftEvents.filter((e) => e.draft?.runId === runId)).toEqual([]);
          expect(completedEvents.filter((e) => e.runId === runId)).toEqual([]);
          expect(runEnds.filter((e) => e.runId === runId)).toEqual([]);

          await srv.runtime.tick();
          await srv.deps.runtime.settle();

          expect(draftEvents.filter((e) => e.draft?.runId === runId)).toEqual([
            expect.objectContaining({
              draft: expect.objectContaining({ id: savedDrafts[0]?.id, runId }),
            }),
          ]);
          expect(completedEvents.filter((e) => e.runId === runId)).toEqual([
            expect.objectContaining({
              runId,
              status: "failed",
              errorCode: "harness.no_environment",
              messageId: null,
            }),
          ]);
          expect(runEnds.filter((e) => e.runId === runId)).toEqual([
            { runId, status: "failed", errorCode: "harness.no_environment" },
          ]);
          const [dispatch] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, triggerMessageId),
                eq(schema.messageDispatches.agentId, codexDraftBot.id),
              ),
            );
          expect(dispatch?.state).toBe("handled");
          expect(dispatch?.status).toBe("failed");

          // Second tick must not emit a duplicate `draft.created`, `run.completed`, or `onRunEnd`.
          await srv.runtime.tick();
          expect(draftEvents.filter((e) => e.draft?.runId === runId)).toHaveLength(1);
          expect(completedEvents.filter((e) => e.runId === runId)).toHaveLength(1);
          expect(runEnds.filter((e) => e.runId === runId)).toHaveLength(1);
        } finally {
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "P3: failed 👀 reaction delete during finalization keeps cleanup retryable on both the next tick and boot cleanupInterruptedRuns()",
      async () => {
        const origDb = srv.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{ runId?: string; status?: string; messageId?: string | null }> = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(ev as { runId?: string; status?: string; messageId?: string | null });
          }
        });

        const failNextReactionDelete = () => {
          let failedOnce = false;
          srv.deps.db = new Proxy(origDb, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              if (prop !== "delete") return typeof value === "function" ? value.bind(target) : value;
              return (tbl: unknown) => {
                const q = (value as (t: unknown) => unknown).call(target, tbl);
                if (tbl === schema.emojiReactions && !failedOnce) {
                  failedOnce = true;
                  return rejectChain(q as object, "SIMULATED_R5_REACTION_DELETE_FAIL");
                }
                return q;
              };
            },
          });
          return () => failedOnce;
        };

        try {
          // Path A: Tick 1 fails reaction delete -> Tick 2 recovers 👀, dispatch, session, completion, and onRunEnd.
          const partA = await triggerLostAckAllReadsDown({
            issueTitle: "R5 Reaction Delete Retry Tick",
            agent: pubBot,
            isDraft: false,
          });
          const didFailA = failNextReactionDelete();
          try {
            await srv.runtime.tick();
          } finally {
            srv.deps.db = origDb;
          }
          expect(didFailA()).toBe(true);
          // After Tick 1 failure, 👀 is still present, dispatch is still claimed, and terminal events stay deferred.
          const acksAfterFailA = await origDb
            .select()
            .from(schema.emojiReactions)
            .where(
              and(
                eq(schema.emojiReactions.messageId, partA.triggerMessageId),
                eq(schema.emojiReactions.actorId, pubBot.id),
                eq(schema.emojiReactions.reaction, "👀"),
              ),
            );
          expect(acksAfterFailA).toHaveLength(1);
          const [dispAfterFailA] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, partA.triggerMessageId),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(dispAfterFailA?.state).toBe("claimed");
          expect(completedEvents.filter((e) => e.runId === partA.runId)).toEqual([]);
          expect(runEnds.filter((e) => e.runId === partA.runId)).toEqual([]);

          // Healthy Tick 2 completes everything cleanly.
          await srv.runtime.tick();
          await srv.deps.runtime.settle();
          const acksAfterTick2A = await origDb
            .select()
            .from(schema.emojiReactions)
            .where(
              and(
                eq(schema.emojiReactions.messageId, partA.triggerMessageId),
                eq(schema.emojiReactions.actorId, pubBot.id),
                eq(schema.emojiReactions.reaction, "👀"),
              ),
            );
          expect(acksAfterTick2A).toHaveLength(0);
          const [dispAfterTick2A] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, partA.triggerMessageId),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(dispAfterTick2A?.state).toBe("handled");
          expect(dispAfterTick2A?.status).toBe("answered");
          const [sessA] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, partA.issueId ?? ""));
          expect(sessA?.state).toBe("complete");
          expect(completedEvents.filter((e) => e.runId === partA.runId)).toHaveLength(1);
          expect(runEnds.filter((e) => e.runId === partA.runId)).toEqual([
            { runId: partA.runId, status: "done", errorCode: null },
          ]);

          // Path B: Tick 1 fails reaction delete -> server crashes -> boot `cleanupInterruptedRuns()` removes 👀,
          // reconciles dispatch to `handled/answered`, and completes the issue session.
          const partB = await triggerLostAckAllReadsDown({
            issueTitle: "R5 Reaction Delete Boot Cleanup",
            agent: pubBot,
            isDraft: false,
          });
          const didFailB = failNextReactionDelete();
          try {
            await srv.runtime.tick();
          } finally {
            srv.deps.db = origDb;
          }
          expect(didFailB()).toBe(true);

          await srv.runtime.cleanupInterruptedRuns();
          const acksAfterBootB = await origDb
            .select()
            .from(schema.emojiReactions)
            .where(
              and(
                eq(schema.emojiReactions.messageId, partB.triggerMessageId),
                eq(schema.emojiReactions.actorId, pubBot.id),
                eq(schema.emojiReactions.reaction, "👀"),
              ),
            );
          expect(acksAfterBootB).toHaveLength(0);
          const [dispAfterBootB] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, partB.triggerMessageId),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(dispAfterBootB?.state).toBe("handled");
          expect(dispAfterBootB?.status).toBe("answered");
          const [sessB] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, partB.issueId ?? ""));
          expect(sessB?.state).toBe("complete");
        } finally {
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "P3: failed effectsPending=false write after message.posted finishes remaining effects on retry without emitting a second message.posted",
      async () => {
        const origDb = srv.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{ runId?: string; status?: string; messageId?: string | null }> = [];
        const postedMessageIds: string[] = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(ev as { runId?: string; status?: string; messageId?: string | null });
          } else if (ev.type === "message.posted") {
            const msg = (ev as { message?: { id?: string } }).message;
            if (msg?.id) postedMessageIds.push(msg.id);
          }
        });

        try {
          const { issueId, runId, triggerMessageId } = await triggerLostAckAllReadsDown({
            issueTitle: "R5 EffectsPending Mark Fail Retry",
            agent: pubBot,
            isDraft: false,
          });
          const [runRow] = await origDb.select().from(runs).where(eq(runs.id, runId));
          const finalMessageId = runRow?.finalMessageId ?? "";
          expect(finalMessageId).toBeTruthy();

          // Fail ONLY `UPDATE messages SET effects_pending = false` during Tick 1 (after `message.posted`).
          let failedEffectsMark = false;
          srv.deps.db = new Proxy(origDb, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
              return (tbl: unknown) => {
                const builder = (value as (t: unknown) => unknown).call(target, tbl);
                if (tbl !== messages) return builder;
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                    return (vals: { effectsPending?: boolean }) => {
                      const q = (v as (x: unknown) => unknown).call(b, vals);
                      if (vals?.effectsPending === false && !failedEffectsMark) {
                        failedEffectsMark = true;
                        return rejectChain(q as object, "SIMULATED_R5_EFFECTS_MARK_FAIL");
                      }
                      return q;
                    };
                  },
                });
              };
            },
          });
          try {
            await srv.runtime.tick();
          } finally {
            srv.deps.db = origDb;
          }
          expect(failedEffectsMark).toBe(true);
          expect(postedMessageIds.filter((id) => id === finalMessageId)).toHaveLength(1);
          const [msgAfterTick1] = await origDb.select().from(messages).where(eq(messages.id, finalMessageId));
          expect(msgAfterTick1?.effectsPending).toBe(true);
          expect(completedEvents.filter((e) => e.runId === runId)).toEqual([]);
          expect(runEnds.filter((e) => e.runId === runId)).toEqual([]);

          // Healthy Tick 2 clears `effectsPending = false` and finishes cleanup WITHOUT a 2nd `message.posted`!
          await srv.runtime.tick();
          await srv.deps.runtime.settle();

          const [msgAfterTick2] = await origDb.select().from(messages).where(eq(messages.id, finalMessageId));
          expect(msgAfterTick2?.effectsPending).toBe(false);
          expect(postedMessageIds.filter((id) => id === finalMessageId)).toHaveLength(1);
          expect(completedEvents.filter((e) => e.runId === runId)).toEqual([
            expect.objectContaining({ runId, status: "done", messageId: finalMessageId }),
          ]);
          expect(runEnds.filter((e) => e.runId === runId)).toEqual([
            { runId, status: "done", errorCode: null },
          ]);
          const [dispatch] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, triggerMessageId),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(dispatch?.state).toBe("handled");
          expect(dispatch?.status).toBe("answered");
          const [sess] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issueId ?? ""));
          expect(sess?.state).toBe("complete");
        } finally {
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );
  });

  describe("Round 6 regressions", () => {
    let srv: RunningServer;
    let ana: Person;
    let workspaceId: string;
    let general: string;
    let pubBot: typeof agents.$inferSelect;
    let draftBot: typeof agents.$inferSelect;
    let codexPubBot: typeof agents.$inferSelect;
    let streamHandler: ((req: ModelRequest) => AsyncIterable<unknown>) | null = null;

    beforeAll(async () => {
      const fake = fakeProvider();
      srv = await startTestServer({
        modelProvider: {
          kind: "fake",
          stream: (req) =>
            (streamHandler ? streamHandler(req) : fake.stream(req)) as ReturnType<typeof fake.stream>,
        },
      });
      ana = await signedIn(srv, "Ana", "ana@r6-regressions.test");
      ({ workspaceId, general } = await seedWorkspace(srv, ana, "Round 6 Regressions"));
      const [pb] = await srv.deps.db
        .insert(agents)
        .values({
          id: newId("agt"),
          workspaceId,
          name: "R6Pub",
          handle: "r6pub",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        })
        .returning();
      const [dbot] = await srv.deps.db
        .insert(agents)
        .values({
          id: newId("agt"),
          workspaceId,
          name: "R6Draft",
          handle: "r6draft",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          ownerUserId: ana.user.id,
          appearance: { color: "green", eyes: "dot", adornment: "none" },
        })
        .returning();
      const [cpb] = await srv.deps.db
        .insert(agents)
        .values({
          id: newId("agt"),
          workspaceId,
          name: "R6CodexPub",
          handle: "r6codexpub",
          role: "support",
          instructions: "",
          model: "claude-haiku-5-5",
          harnessKind: "codex",
          harnessFallback: false,
          environmentId: null,
          ownerUserId: ana.user.id,
          appearance: { color: "purple", eyes: "dot", adornment: "none" },
        })
        .returning();
      if (!pb || !dbot || !cpb) throw new Error("agent insert failed");
      pubBot = pb;
      draftBot = dbot;
      codexPubBot = cpb;
      await srv.deps.db.insert(channelMemberships).values([
        { channelId: general, memberType: "agent", memberId: pubBot.id, draftFirst: false },
        { channelId: general, memberType: "agent", memberId: draftBot.id, draftFirst: true },
        { channelId: general, memberType: "agent", memberId: codexPubBot.id, draftFirst: false },
      ]);
    }, SERVER_TEST_MS);

    afterAll(async () => {
      streamHandler = null;
      await srv?.stop();
    }, SERVER_TEST_MS);

    const rejectChain = (obj: object, message: string): object =>
      new Proxy(obj, {
        get(qb, qp) {
          if (qp === "then") {
            return (ok: unknown, reject: (e: unknown) => unknown) =>
              Promise.reject(new Error(message)).then(ok as never, reject);
          }
          if (qp === "catch") {
            return (reject: (e: unknown) => unknown) => Promise.reject(new Error(message)).catch(reject);
          }
          const qv = Reflect.get(qb, qp, qb);
          if (typeof qv !== "function") return qv;
          return (...args: unknown[]) => {
            const next = qv.apply(qb, args);
            return next && typeof next === "object" ? rejectChain(next as object, message) : next;
          };
        },
      });

    test(
      "P2: failed terminal UPDATE runs in error and cancel handlers defers onRunEnd and recovers on tick()",
      async () => {
        const origDb = srv.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{
          runId?: string;
          status?: string;
          messageId?: string | null;
          errorCode?: string;
        }> = [];
        const stoppedEvents: Array<{ runId?: string }> = [];
        const postedMessageIds: string[] = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(
              ev as { runId?: string; status?: string; messageId?: string | null; errorCode?: string },
            );
          } else if (ev.type === "run.stopped") {
            stoppedEvents.push(ev as { runId?: string });
          } else if (ev.type === "message.posted") {
            const msg = (ev as { message?: { id?: string } }).message;
            if (msg?.id) postedMessageIds.push(msg.id);
          }
        });

        try {
          // Part A (error handler): public `harness.no_environment` notice commits + lost ACK + failed
          // receipt reads + rejected top-level `finish()` UPDATE runs -> defers `onRunEnd` and recovers on tick().
          const createA = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
            title: "R6 Error Handler Failed Finish Update",
          });
          expect(createA.status).toBe(201);
          const issueA = (await createA.json()) as { id: string };

          let lostAckA = false;
          let failedFinishUpdateA = false;
          let runIdA: string | null = null;
          const wrapSelectRunsDown = (target: object, prop: string | symbol) => {
            const value = Reflect.get(target, prop, target);
            if (prop === "select") {
              return (...selectArgs: unknown[]) => {
                const builder = (value as (...a: unknown[]) => unknown).apply(target, selectArgs);
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "from") return typeof v === "function" ? v.bind(b) : v;
                    return (tbl: unknown) => {
                      const q = (v as (x: unknown) => unknown).call(b, tbl);
                      if (tbl === runs && lostAckA && !failedFinishUpdateA) {
                        return rejectChain(q as object, "SIMULATED_R6_ERR_READ_DOWN");
                      }
                      return q;
                    };
                  },
                });
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          };
          srv.deps.db = new Proxy(origDb, {
            get(target, prop) {
              if (prop === "transaction") {
                const txFn = Reflect.get(target, prop, target) as (
                  fn: (tx: unknown) => Promise<unknown>,
                  ...r: unknown[]
                ) => Promise<unknown>;
                return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
                  const res = await txFn.call(
                    target,
                    async (tx: unknown) =>
                      fn(
                        new Proxy(tx as object, {
                          get(t, p) {
                            return wrapSelectRunsDown(t, p);
                          },
                        }),
                      ),
                    ...rest,
                  );
                  const row = res as { authorKind?: string; authorId?: string; runId?: string | null };
                  if (
                    !lostAckA &&
                    row?.authorKind === "agent" &&
                    row?.authorId === codexPubBot.id &&
                    row?.runId
                  ) {
                    lostAckA = true;
                    runIdA = row.runId;
                    throw new Error("SIMULATED_R6_HARNESS_LOST_ACK");
                  }
                  return res;
                };
              }
              if (prop === "update") {
                const upd = Reflect.get(target, prop, target) as (t: unknown) => unknown;
                return (tbl: unknown) => {
                  const builder = upd.call(target, tbl);
                  if (tbl !== runs || !lostAckA) return builder;
                  return new Proxy(builder as object, {
                    get(b, p) {
                      const v = Reflect.get(b, p, b);
                      if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                      return (vals: { status?: string }) => {
                        const q = (v as (x: unknown) => unknown).call(b, vals);
                        if (vals?.status === "failed" && !failedFinishUpdateA) {
                          failedFinishUpdateA = true;
                          return rejectChain(q as object, "SIMULATED_R6_ERR_FINISH_UPDATE_FAIL");
                        }
                        return q;
                      };
                    },
                  });
                };
              }
              return wrapSelectRunsDown(target, prop);
            },
          });
          try {
            const delResA = await ana.browser.json(
              `/api/v1/workspaces/${workspaceId}/issues/${issueA.id}`,
              "PATCH",
              { delegate: { type: "agent", id: codexPubBot.id } },
            );
            expect(delResA.status).toBe(200);
            await srv.deps.runtime.settle();
            expect(lostAckA).toBe(true);
            expect(failedFinishUpdateA).toBe(true);
            expect(runIdA).toBeTruthy();
          } finally {
            srv.deps.db = origDb;
          }

          const targetRunIdA = runIdA ?? "";
          const [sessionA] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issueA.id));
          if (!sessionA?.messageId) throw new Error("missing sessionA");
          const [noticeA] = await origDb.select().from(messages).where(eq(messages.runId, targetRunIdA));
          expect(noticeA?.id).toBeTruthy();

          // Before recovery tick, `onRunEnd` and `run.completed` MUST be deferred (zero premature `errorCode: null`).
          expect(runEnds.filter((e) => e.runId === targetRunIdA)).toEqual([]);
          expect(completedEvents.filter((e) => e.runId === targetRunIdA)).toEqual([]);

          await srv.runtime.tick();
          await srv.deps.runtime.settle();

          expect(runEnds.filter((e) => e.runId === targetRunIdA)).toEqual([
            { runId: targetRunIdA, status: "failed", errorCode: "harness.no_environment" },
          ]);
          expect(completedEvents.filter((e) => e.runId === targetRunIdA)).toEqual([
            expect.objectContaining({
              runId: targetRunIdA,
              status: "failed",
              errorCode: "harness.no_environment",
              messageId: noticeA?.id,
            }),
          ]);
          expect(postedMessageIds.filter((id) => id === noticeA?.id)).toHaveLength(1);
          const [noticeAAfter] = await origDb
            .select()
            .from(messages)
            .where(eq(messages.id, noticeA?.id ?? ""));
          expect(noticeAAfter?.effectsPending).toBe(false);
          const [dispA] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, sessionA.messageId),
                eq(schema.messageDispatches.agentId, codexPubBot.id),
              ),
            );
          expect(dispA?.state).toBe("handled");
          expect(dispA?.status).toBe("failed");
          const acksA = await origDb
            .select()
            .from(schema.emojiReactions)
            .where(
              and(
                eq(schema.emojiReactions.messageId, sessionA.messageId),
                eq(schema.emojiReactions.actorId, codexPubBot.id),
                eq(schema.emojiReactions.reaction, "👀"),
              ),
            );
          expect(acksA).toHaveLength(0);
          const [sessionAAfter] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issueA.id));
          expect(sessionAAfter?.state).toBe("error");

          // Part B (cancel handler): explicit stop before any output where ONLY `finish()` UPDATE runs throws.
          const createB = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
            title: "R6 Cancel Handler Failed Finish Update",
          });
          expect(createB.status).toBe(201);
          const issueB = (await createB.json()) as { id: string };

          let streamEnteredB!: () => void;
          const enteredB = new Promise<void>((r) => {
            streamEnteredB = r;
          });
          streamHandler = (req) =>
            (async function* () {
              streamEnteredB();
              await new Promise<void>((_res, rej) => {
                const onAbort = () => rej(req.signal.reason ?? new DOMException("Aborted", "AbortError"));
                if (req.signal.aborted) onAbort();
                else req.signal.addEventListener("abort", onAbort, { once: true });
              });
            })();

          let failedCancelUpdateB = false;
          srv.deps.db = new Proxy(origDb, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
              return (tbl: unknown) => {
                const builder = (value as (t: unknown) => unknown).call(target, tbl);
                if (tbl !== runs) return builder;
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                    return (vals: { status?: string }) => {
                      const q = (v as (x: unknown) => unknown).call(b, vals);
                      if (vals?.status === "canceled" && !failedCancelUpdateB) {
                        failedCancelUpdateB = true;
                        return rejectChain(q as object, "SIMULATED_R6_CANCEL_UPDATE_FAIL");
                      }
                      return q;
                    };
                  },
                });
              };
            },
          });

          let runIdB = "";
          let triggerMessageIdB = "";
          try {
            const delResB = await ana.browser.json(
              `/api/v1/workspaces/${workspaceId}/issues/${issueB.id}`,
              "PATCH",
              { delegate: { type: "agent", id: pubBot.id } },
            );
            expect(delResB.status).toBe(200);
            await enteredB;
            const [sessB] = await origDb
              .select()
              .from(schema.issueSessions)
              .where(eq(schema.issueSessions.issueId, issueB.id));
            if (!sessB?.runId || !sessB.messageId) throw new Error("missing sessB");
            runIdB = sessB.runId;
            triggerMessageIdB = sessB.messageId;

            await srv.runtime.cancel(runIdB, ana.user.id);
            await srv.deps.runtime.settle();
            expect(failedCancelUpdateB).toBe(true);
          } finally {
            streamHandler = null;
            srv.deps.db = origDb;
          }

          // Run is still `running`, dispatch `claimed`, and neither `run.stopped` nor `onRunEnd` has fired yet.
          const [runBBefore] = await origDb.select().from(runs).where(eq(runs.id, runIdB));
          expect(runBBefore?.status).toBe("running");
          expect(stoppedEvents.filter((e) => e.runId === runIdB)).toEqual([]);
          expect(runEnds.filter((e) => e.runId === runIdB)).toEqual([]);

          // Healthy tick persists `canceled`, removes 👀, handles dispatch, closes session, emits `run.stopped` & `onRunEnd` once.
          await srv.runtime.tick();
          await srv.deps.runtime.settle();

          const [runBAfter] = await origDb.select().from(runs).where(eq(runs.id, runIdB));
          expect(runBAfter?.status).toBe("canceled");
          expect(stoppedEvents.filter((e) => e.runId === runIdB)).toHaveLength(1);
          expect(runEnds.filter((e) => e.runId === runIdB)).toEqual([
            { runId: runIdB, status: "canceled", errorCode: null },
          ]);
          const [dispB] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, triggerMessageIdB),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(dispB?.state).toBe("handled");
          expect(dispB?.status).toBe("canceled");
          const acksB = await origDb
            .select()
            .from(schema.emojiReactions)
            .where(
              and(
                eq(schema.emojiReactions.messageId, triggerMessageIdB),
                eq(schema.emojiReactions.actorId, pubBot.id),
                eq(schema.emojiReactions.reaction, "👀"),
              ),
            );
          expect(acksB).toHaveLength(0);
          const [sessBAfter] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issueB.id));
          expect(sessBAfter?.state).toBe("canceled");

          // Second healthy tick emits nothing further.
          await srv.runtime.tick();
          expect(stoppedEvents.filter((e) => e.runId === runIdB)).toHaveLength(1);
          expect(runEnds.filter((e) => e.runId === runIdB)).toHaveLength(1);
        } finally {
          streamHandler = null;
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "P3: canceling a multi-turn private draft run after turn 1 saves its draft emits draft.created only once with zero DB faults",
      async () => {
        const origDb = srv.deps.db;
        const draftEvents: Array<{ draft?: { id?: string; runId?: string } }> = [];
        const stoppedEvents: Array<{ runId?: string }> = [];
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "draft.created") {
            draftEvents.push(ev as { draft?: { id?: string; runId?: string } });
          } else if (ev.type === "run.stopped") {
            stoppedEvents.push(ev as { runId?: string });
          }
        });

        let turnCount = 0;
        let turn1Entered!: () => void;
        const t1Entered = new Promise<void>((r) => {
          turn1Entered = r;
        });
        let releaseTurn1!: () => void;
        const t1Released = new Promise<void>((r) => {
          releaseTurn1 = r;
        });
        let turn2Entered!: () => void;
        const t2Entered = new Promise<void>((r) => {
          turn2Entered = r;
        });
        streamHandler = (req) => {
          const turn = ++turnCount;
          if (turn === 1) {
            return (async function* () {
              turn1Entered();
              await t1Released;
              yield { type: "text" as const, text: "Turn 1 private draft answer" };
              yield {
                type: "turn" as const,
                content: [{ type: "text" as const, text: "Turn 1 private draft answer" }],
                usage: { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 0, cachedTokens: 0 },
                stop: "end_turn" as const,
              };
            })();
          }
          return (async function* () {
            turn2Entered();
            await new Promise<void>((_res, rej) => {
              const onAbort = () => rej(req.signal.reason ?? new DOMException("Aborted", "AbortError"));
              if (req.signal.aborted) onAbort();
              else req.signal.addEventListener("abort", onAbort, { once: true });
            });
          })();
        };

        try {
          const res1 = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
            "POST",
            { body: `@${draftBot.handle} first turn draft`, clientId: "r6-draft-t1" },
          );
          expect(res1.status).toBe(201);
          const trig1 = (await res1.json()) as { id: string };
          await t1Entered;

          // Steer a second message during turn 1 so turn 1 saves its draft and loops into turn 2.
          const res2 = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
            "POST",
            { body: `@${draftBot.handle} second turn steered`, clientId: "r6-draft-t2" },
          );
          expect(res2.status).toBe(201);

          const [runRow] = await origDb.select().from(runs).where(eq(runs.sourceMessageId, trig1.id));
          if (!runRow) throw new Error("missing draft run");

          releaseTurn1();
          await t2Entered;

          // Cancel during turn 2 before any output — ZERO DB faults!
          await srv.runtime.cancel(runRow.id, ana.user.id);
          await srv.deps.runtime.settle();

          const savedDrafts = await origDb
            .select()
            .from(schema.agentDrafts)
            .where(eq(schema.agentDrafts.runId, runRow.id));
          expect(savedDrafts).toHaveLength(1);
          expect(draftEvents.filter((e) => e.draft?.runId === runRow.id)).toHaveLength(1);
          expect(stoppedEvents.filter((e) => e.runId === runRow.id)).toHaveLength(1);
          expect(runEnds.filter((e) => e.runId === runRow.id)).toEqual([
            { runId: runRow.id, status: "canceled", errorCode: null },
          ]);
        } finally {
          releaseTurn1();
          streamHandler = null;
          off();
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "P3: rolled-back turn-2 public harness notice never attaches turn-1 ordinary reply ID to run.completed",
      async () => {
        const origDb = srv.deps.db;
        const completedEvents: Array<{
          runId?: string;
          status?: string;
          messageId?: string | null;
          errorCode?: string;
        }> = [];
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(
              ev as { runId?: string; status?: string; messageId?: string | null; errorCode?: string },
            );
          }
        });

        let turnCount = 0;
        let turn1Entered!: () => void;
        const t1Entered = new Promise<void>((r) => {
          turn1Entered = r;
        });
        let releaseTurn1!: () => void;
        const t1Released = new Promise<void>((r) => {
          releaseTurn1 = r;
        });
        let failNoticeTx = false;
        let rolledBackNotice = false;

        streamHandler = () => {
          const turn = ++turnCount;
          if (turn === 1) {
            return (async function* () {
              turn1Entered();
              await t1Released;
              yield { type: "text" as const, text: "Turn 1 ordinary public reply" };
              yield {
                type: "turn" as const,
                content: [{ type: "text" as const, text: "Turn 1 ordinary public reply" }],
                usage: { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 0, cachedTokens: 0 },
                stop: "end_turn" as const,
              };
            })();
          }
          return {
            [Symbol.asyncIterator]() {
              return {
                async next(): Promise<IteratorResult<unknown>> {
                  failNoticeTx = true;
                  throw new HarnessError("offline", "Runner offline on turn 2", "codex", null);
                },
              };
            },
          };
        };

        srv.deps.db = new Proxy(origDb, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
            return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
              (value as (...a: unknown[]) => Promise<unknown>).call(
                target,
                async (tx: unknown) => {
                  const res = await fn(tx);
                  const row = res as { authorKind?: string; authorId?: string; runId?: string | null };
                  if (failNoticeTx && !rolledBackNotice && row?.authorKind === "agent" && row?.runId) {
                    rolledBackNotice = true;
                    // Throw INSIDE tx so PostgreSQL/PGlite rolls back the notice insert cleanly!
                    throw new Error("SIMULATED_R6_NOTICE_TX_ROLLBACK");
                  }
                  return res;
                },
                ...rest,
              );
          },
        });

        try {
          const res1 = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
            "POST",
            { body: `@${pubBot.handle} turn 1 normal reply`, clientId: "r6-harness-t1" },
          );
          expect(res1.status).toBe(201);
          const trig1 = (await res1.json()) as { id: string };
          await t1Entered;

          const res2 = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/channels/${general}/messages`,
            "POST",
            { body: `@${pubBot.handle} turn 2 harness offline`, clientId: "r6-harness-t2" },
          );
          expect(res2.status).toBe(201);

          const [runRow] = await origDb.select().from(runs).where(eq(runs.sourceMessageId, trig1.id));
          if (!runRow) throw new Error("missing multi-turn run");

          releaseTurn1();
          await srv.deps.runtime.settle();

          expect(rolledBackNotice).toBe(true);
          const [runAfter] = await origDb.select().from(runs).where(eq(runs.id, runRow.id));
          expect(runAfter?.status).toBe("failed");
          expect(runAfter?.errorCode).toBe("harness.offline");
          expect(runAfter?.finalMessageId).toBeNull();

          // Only turn 1's ordinary reply exists; the harness notice rolled back.
          const runMsgs = await origDb.select().from(messages).where(eq(messages.runId, runRow.id));
          expect(runMsgs).toHaveLength(1);
          expect(runMsgs[0]?.body).toBe("Turn 1 ordinary public reply");

          // `run.completed.messageId` MUST be `null`, NEVER turn 1's ordinary reply ID!
          expect(completedEvents.filter((e) => e.runId === runRow.id)).toEqual([
            expect.objectContaining({
              runId: runRow.id,
              status: "failed",
              errorCode: "harness.offline",
              messageId: null,
            }),
          ]);
          expect(runEnds.filter((e) => e.runId === runRow.id)).toEqual([
            { runId: runRow.id, status: "failed", errorCode: "harness.offline" },
          ]);
        } finally {
          releaseTurn1();
          streamHandler = null;
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "Round 7 P2: overlapping tick() retry write rejecting while original closeWaits()/ended() finishes preserves explicit canceled outcome",
      async () => {
        const origDb = srv.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const completedEvents: Array<{ runId?: string; status?: string; errorCode?: string }> = [];
        const stoppedEvents: Array<{ runId?: string }> = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.completed") {
            completedEvents.push(ev as { runId?: string; status?: string; errorCode?: string });
          } else if (ev.type === "run.stopped") {
            stoppedEvents.push(ev as { runId?: string });
          }
        });

        const createRes = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
          title: "R7 Overlapping Retry Cancel Preserved",
        });
        expect(createRes.status).toBe(201);
        const issue = (await createRes.json()) as { id: string };

        let streamEntered!: () => void;
        const entered = new Promise<void>((r) => {
          streamEntered = r;
        });
        streamHandler = (req) =>
          (async function* () {
            streamEntered();
            await new Promise<void>((_res, rej) => {
              const onAbort = () => rej(req.signal.reason ?? new DOMException("Aborted", "AbortError"));
              if (req.signal.aborted) onAbort();
              else req.signal.addEventListener("abort", onAbort, { once: true });
            });
          })();

        let closeWaitsEntered!: () => void;
        const cwEntered = new Promise<void>((r) => {
          closeWaitsEntered = r;
        });
        let releaseCloseWaits!: () => void;
        const cwReleased = new Promise<void>((r) => {
          releaseCloseWaits = r;
        });
        let retryWriteEntered!: () => void;
        const rwEntered = new Promise<void>((r) => {
          retryWriteEntered = r;
        });
        let releaseRetryWrite!: () => void;
        const rwReleased = new Promise<void>((r) => {
          releaseRetryWrite = r;
        });

        const holdThenReject = (
          obj: object,
          onEnter: () => void,
          gate: Promise<void>,
          message: string,
        ): object =>
          new Proxy(obj, {
            get(qb, qp) {
              if (qp === "then") {
                return (ok: unknown, reject: (e: unknown) => unknown) =>
                  (async () => {
                    onEnter();
                    await gate;
                    throw new Error(message);
                  })().then(ok as never, reject);
              }
              if (qp === "catch") {
                return (reject: (e: unknown) => unknown) =>
                  (async () => {
                    onEnter();
                    await gate;
                    throw new Error(message);
                  })().catch(reject);
              }
              const qv = Reflect.get(qb, qp, qb);
              if (typeof qv !== "function") return qv;
              return (...args: unknown[]) => {
                const next = qv.apply(qb, args);
                return next && typeof next === "object"
                  ? holdThenReject(next as object, onEnter, gate, message)
                  : next;
              };
            },
          });

        const holdThenRun = (obj: object, onEnter: () => void, gate: Promise<void>): object =>
          new Proxy(obj, {
            get(qb, qp) {
              if (qp === "then") {
                return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
                  (async () => {
                    onEnter();
                    await gate;
                    return await (qb as PromiseLike<unknown>);
                  })().then(ok, fail);
              }
              const qv = Reflect.get(qb, qp, qb);
              if (typeof qv !== "function") return qv;
              return (...args: unknown[]) => {
                const next = qv.apply(qb, args);
                return next && typeof next === "object" ? holdThenRun(next as object, onEnter, gate) : next;
              };
            },
          });

        let cancelUpdates = 0;
        let pausedCloseWaits = false;
        srv.deps.db = new Proxy(origDb, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
            return (tbl: unknown) => {
              const builder = (value as (t: unknown) => unknown).call(target, tbl);
              if (tbl === runs) {
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                    return (vals: { status?: string }) => {
                      const q = (v as (x: unknown) => unknown).call(b, vals);
                      if (vals?.status === "canceled") {
                        cancelUpdates++;
                        if (cancelUpdates === 1) {
                          return rejectChain(q as object, "SIMULATED_R7_CANCEL_FAIL_1");
                        }
                        if (cancelUpdates === 2) {
                          return holdThenReject(
                            q as object,
                            retryWriteEntered,
                            rwReleased,
                            "SIMULATED_R7_CANCEL_FAIL_2",
                          );
                        }
                      }
                      return q;
                    };
                  },
                });
              }
              if (tbl === schema.approvals && cancelUpdates >= 1 && !pausedCloseWaits) {
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                    return (vals: { status?: string }) => {
                      const q = (v as (x: unknown) => unknown).call(b, vals);
                      if (vals?.status === "canceled" && !pausedCloseWaits) {
                        pausedCloseWaits = true;
                        return holdThenRun(q as object, closeWaitsEntered, cwReleased);
                      }
                      return q;
                    };
                  },
                });
              }
              return builder;
            };
          },
        });

        let runId = "";
        let triggerMessageId = "";
        try {
          const delRes = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/issues/${issue.id}`,
            "PATCH",
            { delegate: { type: "agent", id: pubBot.id } },
          );
          expect(delRes.status).toBe(200);
          await entered;
          const [sess] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issue.id));
          if (!sess?.runId || !sess.messageId) throw new Error("missing R7 session");
          runId = sess.runId;
          triggerMessageId = sess.messageId;

          // 1. Explicitly stop the run: first terminal UPDATE runs rejects, original `closeWaits()` pauses.
          await srv.runtime.cancel(runId, ana.user.id);
          await cwEntered;

          // 2. Start `tick()` while original `closeWaits()` is still paused -> retry UPDATE runs enters and pauses.
          const tick1 = srv.runtime.tick();
          await rwEntered;

          // 3. Let original `closeWaits()` and `ended()` finish while `tick1`'s retry write is STILL in flight!
          releaseCloseWaits();
          await srv.deps.runtime.settle();

          // 4. Now reject `tick1`'s retry write and finish `tick1`.
          releaseRetryWrite();
          await tick1;
          expect(cancelUpdates).toBe(2);
        } finally {
          releaseCloseWaits();
          releaseRetryWrite();
          streamHandler = null;
          srv.deps.db = origDb;
        }

        try {
          // Next healthy tick MUST preserve `canceled` (NOT overwrite with `failed/internal`)!
          await srv.runtime.tick();
          await srv.deps.runtime.settle();

          const [runAfter] = await origDb.select().from(runs).where(eq(runs.id, runId));
          expect(runAfter?.status).toBe("canceled");
          expect(runAfter?.errorCode).toBeNull();
          expect(stoppedEvents.filter((e) => e.runId === runId)).toHaveLength(1);
          expect(completedEvents.filter((e) => e.runId === runId)).toEqual([]);
          expect(runEnds.filter((e) => e.runId === runId)).toEqual([
            { runId, status: "canceled", errorCode: null },
          ]);
          const [disp] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, triggerMessageId),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(disp?.state).toBe("handled");
          expect(disp?.status).toBe("canceled");
          const acks = await origDb
            .select()
            .from(schema.emojiReactions)
            .where(
              and(
                eq(schema.emojiReactions.messageId, triggerMessageId),
                eq(schema.emojiReactions.actorId, pubBot.id),
                eq(schema.emojiReactions.reaction, "👀"),
              ),
            );
          expect(acks).toHaveLength(0);
          const [sessAfter] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issue.id));
          expect(sessAfter?.state).toBe("canceled");
        } finally {
          off();
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "Round 8 P3: rejected retry on a generic fallback preserves generic marker so a subsequent resolved canceled outcome upgrades it cleanly",
      async () => {
        const origDb = srv.deps.db;
        const runEnds: Array<{ runId: string; status: string; errorCode: string | null }> = [];
        const stoppedEvents: Array<{ runId?: string }> = [];
        srv.runtime.onRunEnd((end) => {
          runEnds.push({ runId: end.runId, status: end.status, errorCode: end.errorCode });
        });
        const off = srv.deps.hub.onPublish((_t, ev) => {
          if (ev.type === "run.stopped") stoppedEvents.push(ev as { runId?: string });
        });

        const createRes = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/issues`, "POST", {
          title: "R8 Generic Fallback Upgrade After Rejected Retry",
        });
        expect(createRes.status).toBe(201);
        const issue = (await createRes.json()) as { id: string };

        let streamEntered!: () => void;
        const entered = new Promise<void>((r) => {
          streamEntered = r;
        });
        let releaseStream!: () => void;
        const released = new Promise<void>((r) => {
          releaseStream = r;
        });
        streamHandler = () => ({
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<unknown>> {
                streamEntered();
                await released;
                throw new Error("SIMULATED_R8_PRE_FINISH_CRASH");
              },
            };
          },
        });

        // Step 1: Cause `execute()` to exit before `finish()` by failing `releaseSessions()` on steered message,
        // so `ended()` enqueues the generic `failed/internal` fallback (`generic: true`).
        let failedRelease = false;
        let armedReleaseFail = false;
        srv.deps.db = new Proxy(origDb, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
            return (tbl: unknown) => {
              const builder = (value as (t: unknown) => unknown).call(target, tbl);
              if (tbl !== schema.issueSessions || !armedReleaseFail || failedRelease) return builder;
              return new Proxy(builder as object, {
                get(b, p) {
                  const v = Reflect.get(b, p, b);
                  if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                  return (vals: { state?: string; runId?: string | null }) => {
                    const q = (v as (x: unknown) => unknown).call(b, vals);
                    if (vals?.state === "pending" && vals?.runId === null && !failedRelease) {
                      failedRelease = true;
                      return rejectChain(q as object, "SIMULATED_R8_RELEASE_SESSIONS_FAIL");
                    }
                    return q;
                  };
                },
              });
            };
          },
        });

        let runId = "";
        let triggerMessageId = "";
        try {
          const delRes = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/issues/${issue.id}`,
            "PATCH",
            { delegate: { type: "agent", id: pubBot.id } },
          );
          expect(delRes.status).toBe(200);
          await entered;
          const [sess] = await origDb
            .select()
            .from(schema.issueSessions)
            .where(eq(schema.issueSessions.issueId, issue.id));
          if (!sess?.runId || !sess.messageId || !sess.channelId) throw new Error("missing R8 session");
          runId = sess.runId;
          triggerMessageId = sess.messageId;

          // Steer a message into the DM so `deferUnheard(live)` is non-empty and `releaseSessions()` runs an update.
          const steerRes = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/channels/${sess.channelId}/messages`,
            "POST",
            { body: "steered while running", clientId: "r8-steer-1" },
          );
          expect(steerRes.status).toBe(201);

          armedReleaseFail = true;
          releaseStream();
          await srv.deps.runtime.settle();
          expect(failedRelease).toBe(true);
        } finally {
          releaseStream();
          streamHandler = null;
          srv.deps.db = origDb;
        }

        try {
          // Step 2 (Tick 1): Reject `UPDATE runs` for the generic fallback -> MUST preserve `generic: true`.
          let rejectedGenericWrite = false;
          srv.deps.db = new Proxy(origDb, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
              return (tbl: unknown) => {
                const builder = (value as (t: unknown) => unknown).call(target, tbl);
                if (tbl !== runs || rejectedGenericWrite) return builder;
                return new Proxy(builder as object, {
                  get(b, p) {
                    const v = Reflect.get(b, p, b);
                    if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                    return (vals: { status?: string; errorCode?: string | null }) => {
                      const q = (v as (x: unknown) => unknown).call(b, vals);
                      if (
                        vals?.status === "failed" &&
                        vals?.errorCode === "internal" &&
                        !rejectedGenericWrite
                      ) {
                        rejectedGenericWrite = true;
                        return rejectChain(q as object, "SIMULATED_R8_GENERIC_RETRY_FAIL");
                      }
                      return q;
                    };
                  },
                });
              };
            },
          });
          try {
            await srv.runtime.tick();
          } finally {
            srv.deps.db = origDb;
          }
          expect(rejectedGenericWrite).toBe(true);

          // Step 3 (Tick 2): `retryUnresolvedFinishes()` reads `running`, then `runs` becomes `canceled` right
          // before `finish()`'s guarded UPDATE runs (0 rows), `finish()` resolves `canceled`, and reaction delete
          // fails so `finish()` requeues the resolved `canceled` fallback — which MUST upgrade the generic entry!
          let injectedConcurrentCancel = false;
          let failedReactionDelete = false;
          srv.deps.db = new Proxy(origDb, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target);
              if (prop === "update") {
                return (tbl: unknown) => {
                  const builder = (value as (t: unknown) => unknown).call(target, tbl);
                  if (tbl !== runs || injectedConcurrentCancel) return builder;
                  return new Proxy(builder as object, {
                    get(b, p) {
                      const v = Reflect.get(b, p, b);
                      if (p !== "set") return typeof v === "function" ? v.bind(b) : v;
                      return (vals: { status?: string }) => {
                        const q = (v as (x: unknown) => unknown).call(b, vals);
                        if (vals?.status === "failed" && !injectedConcurrentCancel) {
                          injectedConcurrentCancel = true;
                          const wrap = (obj: object): object =>
                            new Proxy(obj, {
                              get(o, op) {
                                if (op === "then") {
                                  return (ok: (x: unknown) => unknown, fail: (e: unknown) => unknown) =>
                                    (async () => {
                                      await origDb
                                        .update(runs)
                                        .set({ status: "canceled", finishedAt: new Date() })
                                        .where(eq(runs.id, runId));
                                      return await (o as PromiseLike<unknown>);
                                    })().then(ok, fail);
                                }
                                const ov = Reflect.get(o, op, o);
                                if (typeof ov !== "function") return ov;
                                return (...args: unknown[]) => {
                                  const next = ov.apply(o, args);
                                  return next && typeof next === "object" ? wrap(next as object) : next;
                                };
                              },
                            });
                          return wrap(q as object);
                        }
                        return q;
                      };
                    },
                  });
                };
              }
              if (prop === "delete") {
                return (tbl: unknown) => {
                  const q = (value as (t: unknown) => unknown).call(target, tbl);
                  if (tbl === schema.emojiReactions && injectedConcurrentCancel && !failedReactionDelete) {
                    failedReactionDelete = true;
                    return rejectChain(q as object, "SIMULATED_R8_REACTION_FAIL");
                  }
                  return q;
                };
              }
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          try {
            await srv.runtime.tick();
          } finally {
            srv.deps.db = origDb;
          }
          expect(injectedConcurrentCancel).toBe(true);
          expect(failedReactionDelete).toBe(true);

          // Verify the queued fallback upgraded from generic `failed/internal` to `canceled`!
          const queue = (
            srv.runtime as unknown as {
              unresolvedFinishes: Array<{
                live: { runId: string };
                fallback: { status: string; committed?: boolean; generic?: boolean };
              }>;
            }
          ).unresolvedFinishes;
          const entry = queue.find((item) => item.live.runId === runId);
          expect(entry?.fallback.status).toBe("canceled");
          expect(entry?.fallback.committed).toBe(true);
          expect(entry?.fallback.generic).toBe(false);

          // Step 4 (Tick 3): Healthy tick finishes cleanly as `canceled`.
          await srv.runtime.tick();
          await srv.deps.runtime.settle();
          expect(stoppedEvents.filter((e) => e.runId === runId)).toHaveLength(1);
          expect(runEnds.filter((e) => e.runId === runId)).toEqual([
            { runId, status: "canceled", errorCode: null },
          ]);
          const [disp] = await origDb
            .select()
            .from(schema.messageDispatches)
            .where(
              and(
                eq(schema.messageDispatches.messageId, triggerMessageId),
                eq(schema.messageDispatches.agentId, pubBot.id),
              ),
            );
          expect(disp?.state).toBe("handled");
          expect(disp?.status).toBe("canceled");
        } finally {
          srv.deps.db = origDb;
          off();
        }
      },
      SERVER_TEST_MS,
    );
  });
});

const lastText = (req: ModelRequest) =>
  req.messages
    .at(-1)
    ?.content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("") ?? "";

const debatePosition = (answer: string) =>
  `Position: ${answer}.\n${JSON.stringify({ answer, confidence: 0.8, reason: "", evidence: [] })}`;

function makeDebateProvider(onCall: (agent: string, isSynthesis: boolean) => string) {
  const scripted = textProvider((req) => {
    const agent = /^You are (\S+)/.exec(req.system)?.[1] ?? "?";
    return onCall(agent, /^Write the synthesis/.test(lastText(req)));
  });
  const fake = fakeProvider();
  const isDebate = (req: ModelRequest) => /^(Round \d+ of|Write the synthesis)/.test(lastText(req));
  return {
    kind: "fake" as const,
    stream: (req: ModelRequest) => (isDebate(req) ? scripted : fake).stream(req),
  };
}

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("Wave 2E DBOS durability on real Postgres"), () => {
  test(
    "debates: DBOS workflow recovery after crash-after-side-effect reuses effect_keys without duplicate turns, and legacy open debates stay on legacy recovery (zero forced cutover)",
    async () => {
      const url = await testDatabaseUrl("w2e_deb");
      const admin = postgres(url, { max: 1, onnotice: () => {} });
      let server1: RunningServer | null = null;
      let server2: RunningServer | null = null;
      try {
        const calls1: string[] = [];
        server1 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: makeDebateProvider((agent, synth) => {
            calls1.push(`${agent}:${synth ? "synth" : "turn"}`);
            return synth
              ? JSON.stringify({ summary: "Consensus reached", decision: "Ship" })
              : debatePosition("Ship");
          }),
        });
        expect(server1.deps.assignmentEngine.kind).toBe("dbos");

        const s1 = server1;
        const ana = await signedIn(s1, "Ana", "ana@w2e-deb.test");
        const { workspaceId } = await seedWorkspace(s1, ana, "W2E Debate");
        const mkAgent = async (handle: string) => {
          const [a] = await s1.deps.db
            .insert(agents)
            .values({
              id: newId("agt"),
              workspaceId,
              name: handle,
              handle,
              role: "support",
              instructions: "",
              model: "claude-haiku-5-5",
              ownerUserId: ana.user.id,
              appearance: { color: "blue", eyes: "dot", adornment: "none" },
            })
            .returning();
          if (!a) throw new Error("agent insert failed");
          return a;
        };
        const agtA = await mkAgent("Alpha");
        const agtB = await mkAgent("Beta");

        // 1. Run a real DBOS-backed debate to verify workflow registration & deterministic workflow ID
        const deb = await openDebate(server1.deps, {
          workspaceId,
          title: "DBOS crash recovery",
          goal: "Verify crash-after-side-effect",
          agentIds: [agtA.id, agtB.id],
          roundLimit: 0,
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          origin: { kind: "manual" },
        });
        await server1.deps.runtime.settle();
        const wfId = debateWorkflowId(deb.id);
        const [wfRow] = await admin<{ workflow_uuid: string; status: string; application_version: string }[]>`
          select workflow_uuid, status, application_version
          from ${admin(DURABLE_SCHEMA)}.workflow_status
          where workflow_uuid = ${wfId}
        `;
        expect(wfRow).toEqual({ workflow_uuid: wfId, status: "SUCCESS", application_version: "1" });

        // 2. Now simulate a crash right AFTER Alpha's paid LLM call settled in `effect_keys`, before posts/synthesis committed,
        //    AND insert a legacy pre-upgrade open debate with NO DBOS workflow row!
        const legacyDebateId = newId("deb");
        const at = new Date();
        await server1.deps.db.insert(debates).values({
          id: legacyDebateId,
          workspaceId,
          title: "Legacy pre-upgrade debate",
          goal: "Must recover via legacy loop without forced DBOS cutover",
          status: "open",
          phase: "debating",
          round: 0,
          roundLimit: 0,
          format: "decision",
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          leadUserId: ana.user.id,
          agentIds: [agtA.id],
          userIds: [],
          speakers: [{ type: "agent", id: agtA.id }],
          leadAgentId: agtA.id,
          pendingSpeakers: [{ type: "agent", id: agtA.id }],
          style: "standard",
          roles: {},
          channelId: null,
          origin: { kind: "manual" },
          options: [],
          pseudonyms: { [agtA.id]: "A" },
          spendCapPercent: 10,
          spendCapUsd: 1,
          createdAt: at,
          updatedAt: at,
        });

        // Reset `deb` to pre-commit open state with Alpha's side-effect already settled in `effect_keys`
        await server1.deps.db.delete(debatePosts).where(eq(debatePosts.debateId, deb.id));
        await server1.deps.db
          .update(debates)
          .set({
            status: "open",
            phase: "debating",
            round: 0,
            pendingSpeakers: [
              { type: "agent", id: agtA.id },
              { type: "agent", id: agtB.id },
            ],
            synthesis: null,
            endReason: null,
          })
          .where(eq(debates.id, deb.id));
        const alphaKey = `debate-turn:${deb.id}:0:${agtA.id}`;
        const claimed = await claim(server1.deps.db, {
          key: alphaKey,
          workspaceId,
          tool: "debate.turn",
          leaseMs: 60_000,
          now: at,
        });
        if (claimed === "held" || "done" in claimed) throw new Error("expected fresh claim");
        await settle(server1.deps.db, alphaKey, claimed.token, {
          content: JSON.stringify({ text: debatePosition("CachedAlpha"), runId: "run_cached_alpha" }),
          isError: false,
        });

        await server1.stop();
        server1 = null;

        // Rewind DBOS workflow row `deb:<id>` to PENDING (simulating abrupt crash mid-workflow before server #2 boots)
        await admin`
          delete from ${admin(DURABLE_SCHEMA)}.operation_outputs where workflow_uuid = ${wfId}
        `;
        await admin`
          update ${admin(DURABLE_SCHEMA)}.workflow_status
          set status = 'PENDING', output = null, error = null
          where workflow_uuid = ${wfId}
        `;

        // 3. Boot server #2 on the SAME Postgres database: DBOS launches BEFORE resumeDebates!
        const calls2: { agent: string; synth: boolean; goal: string }[] = [];
        server2 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: {
            kind: "fake",
            stream: (req) => {
              const agent = /^You are (\S+)/.exec(req.system)?.[1] ?? "?";
              const synth = /^Write the synthesis/.test(lastText(req));
              const isCrashDebate = req.system.includes("Verify crash-after-side-effect");
              calls2.push({ agent, synth, goal: isCrashDebate ? "dbos" : "legacy" });
              return textProvider(() =>
                synth
                  ? JSON.stringify({ summary: "Recovered synthesis", decision: "Ship" })
                  : debatePosition("Ship"),
              ).stream(req);
            },
          },
        });

        // Wait until BOTH the DBOS-recovered debate (including DBOS status commit) and the legacy debate finish
        const s2 = server2;
        await waitFor(async () => {
          const [d1] = await s2.deps.db.select().from(debates).where(eq(debates.id, deb.id));
          const [d2] = await s2.deps.db.select().from(debates).where(eq(debates.id, legacyDebateId));
          const [wf] = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid = ${wfId}
          `;
          return d1?.status === "done" && d2?.status === "done" && wf?.status === "SUCCESS";
        });
        await server2.deps.runtime.settle();

        // Alpha's paid turn for `deb` MUST NOT be called again (reused settled effect_keys!), Beta runs once, synthesis runs once
        const dbosCalls = calls2.filter((c) => c.goal === "dbos");
        expect(dbosCalls.filter((c) => !c.synth && c.agent === "Alpha")).toHaveLength(0);
        expect(dbosCalls.filter((c) => !c.synth && c.agent === "Beta")).toHaveLength(1);
        expect(dbosCalls.filter((c) => c.synth)).toHaveLength(1);

        // Verify Alpha's cached post was persisted once (no duplicate posts!)
        const postsAfter = await server2.deps.db
          .select()
          .from(debatePosts)
          .where(eq(debatePosts.debateId, deb.id));
        const alphaPosts = postsAfter.filter((p) => p.kind === "turn" && p.author.id === agtA.id);
        expect(alphaPosts).toHaveLength(1);
        expect(alphaPosts[0]?.body).toContain("CachedAlpha");

        // Verify DBOS recovered the original `deb:<id>` workflow with ZERO fork/double-recovery
        const wfAfter = await admin<{ workflow_uuid: string; status: string }[]>`
          select workflow_uuid, status
          from ${admin(DURABLE_SCHEMA)}.workflow_status
          where workflow_uuid like ${`${wfId}%`}
        `;
        expect([...wfAfter]).toEqual([{ workflow_uuid: wfId, status: "SUCCESS" }]);

        // Verify legacy pre-upgrade debate completed WITHOUT creating any DBOS workflow (zero forced cutover!)
        const legacyWfs = await admin<{ workflow_uuid: string }[]>`
          select workflow_uuid
          from ${admin(DURABLE_SCHEMA)}.workflow_status
          where workflow_uuid like ${`${debateWorkflowId(legacyDebateId)}%`}
        `;
        expect([...legacyWfs]).toEqual([]);
      } finally {
        await server1?.stop();
        await server2?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "routines: DBOS crash-after-side-effect recovery (file + interrupted agent run) and legacy running row cutover safety",
    async () => {
      const url = await testDatabaseUrl("w2e_rtn");
      const admin = postgres(url, { max: 1, onnotice: () => {} });
      let server1: RunningServer | null = null;
      let server2: RunningServer | null = null;
      try {
        server1 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: textProvider(() => "Generated report v1"),
        });

        const ana = await signedIn(server1, "Ana", "ana@w2e-rtn.test");
        const { workspaceId, general } = await seedWorkspace(server1, ana, "W2E Routine");
        const [agt] = await server1.deps.db
          .insert(agents)
          .values({
            id: newId("agt"),
            workspaceId,
            name: "Rita",
            handle: "rita",
            role: "support",
            instructions: "",
            model: "claude-haiku-5-5",
            ownerUserId: ana.user.id,
            appearance: { color: "blue", eyes: "dot", adornment: "none" },
          })
          .returning();
        if (!agt) throw new Error("agent insert failed");
        await server1.deps.db.insert(channelMemberships).values({
          channelId: general,
          memberType: "agent",
          memberId: agt.id,
        });

        // A. File routine: execute once so DBOS creates deterministic workflow `rtn:<id>`, then simulate
        //    crash right AFTER `createFile` + `effect_keys` settled and BEFORE `routine_executions` finished.
        const [fileRoutine] = await server1.deps.db
          .insert(routines)
          .values({
            id: newId("rtn"),
            workspaceId,
            name: "File Report",
            prompt: "Write report",
            agentId: agt.id,
            target: { kind: "file" },
            trigger: { kind: "webhook" },
            createdBy: ana.user.id,
          })
          .returning();
        if (!fileRoutine) throw new Error("fileRoutine insert failed");

        const regFile = await registerFire(server1.deps, fileRoutine.id, {
          trigger: "webhook",
          key: "file-crash-1",
        });
        if (regFile.duplicate) throw new Error("unexpected duplicate");
        const doneFile = await startRoutineRun(server1.deps, regFile.run);
        expect(doneFile.status).toBe("ok");
        const existingFileId = String(doneFile.summaryVars?.fileId ?? "");
        expect(existingFileId).toStartWith("file_");

        const fileWfId = routineWorkflowId(regFile.run.id);
        const [fileWf] = await admin<{ workflow_uuid: string; status: string }[]>`
          select workflow_uuid, status from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid = ${fileWfId}
        `;
        expect(fileWf).toEqual({ workflow_uuid: fileWfId, status: "SUCCESS" });

        // Simulate crash state for file routine: file & effect_keys already committed, routine_executions still `running`!
        const startedAt = new Date(Date.now() - 5_000);
        const deadlineAt = new Date(Date.now() + 30 * 60_000);
        await server1.deps.db
          .update(routineExecutions)
          .set({
            status: "running",
            startedAt,
            deadlineAt,
            finishedAt: null,
            summary: null,
            summaryVars: null,
          })
          .where(eq(routineExecutions.id, regFile.run.id));
        await server1.deps.db
          .update(routines)
          .set({ runningSince: startedAt, runningUntil: deadlineAt })
          .where(eq(routines.id, fileRoutine.id));

        // B. Conversation routine: simulate crash mid-agent-run (trigger message posted, agent run left `running`)
        const [chanRoutine] = await server1.deps.db
          .insert(routines)
          .values({
            id: newId("rtn"),
            workspaceId,
            name: "Channel Digest",
            prompt: "Summarize channel",
            agentId: agt.id,
            target: { kind: "channel", channelId: general },
            trigger: { kind: "webhook" },
            createdBy: ana.user.id,
          })
          .returning();
        if (!chanRoutine) throw new Error("chanRoutine insert failed");

        const regChan = await registerFire(server1.deps, chanRoutine.id, {
          trigger: "webhook",
          key: "chan-crash-1",
        });
        if (regChan.duplicate) throw new Error("unexpected duplicate");
        const doneChan = await startRoutineRun(server1.deps, regChan.run);
        expect(doneChan.status).toBe("ok");
        const chanWfId = routineWorkflowId(regChan.run.id);

        // Delete the reply message, mark the prior agent run as still `running` (simulating abrupt crash mid-run),
        // and revert routine_executions to `running`!
        if (doneChan.runId) {
          await server1.deps.db.delete(messages).where(eq(messages.runId, doneChan.runId));
          await server1.deps.db
            .update(runs)
            .set({ status: "running", finishedAt: null, errorCode: null, error: null })
            .where(eq(runs.id, doneChan.runId));
        }
        await server1.deps.db
          .update(routineExecutions)
          .set({ status: "running", startedAt, deadlineAt, finishedAt: null, runId: null, messageId: null })
          .where(eq(routineExecutions.id, regChan.run.id));
        await server1.deps.db
          .update(routines)
          .set({ runningSince: startedAt, runningUntil: deadlineAt })
          .where(eq(routines.id, chanRoutine.id));

        // C. Legacy pre-upgrade expired `running` execution (NO DBOS workflow!)
        const [legacyRoutine] = await server1.deps.db
          .insert(routines)
          .values({
            id: newId("rtn"),
            workspaceId,
            name: "Legacy Sweeper Routine",
            prompt: "Legacy",
            agentId: agt.id,
            target: { kind: "file" },
            trigger: { kind: "webhook" },
            createdBy: ana.user.id,
          })
          .returning();
        if (!legacyRoutine) throw new Error("legacyRoutine insert failed");
        const expiredStart = new Date(Date.now() - 60 * 60_000);
        const expiredDeadline = new Date(Date.now() - STALE_GRACE_MS - 60_000);
        const legacyExecId = newId("rrun");
        await server1.deps.db.insert(routineExecutions).values({
          id: legacyExecId,
          routineId: legacyRoutine.id,
          at: expiredStart,
          status: "running",
          trigger: "webhook",
          startedAt: expiredStart,
          deadlineAt: expiredDeadline,
        });
        await server1.deps.db
          .update(routines)
          .set({ runningSince: expiredStart, runningUntil: expiredDeadline })
          .where(eq(routines.id, legacyRoutine.id));

        // Also seed an expired `running` execution WITH an active PENDING DBOS workflow to prove
        // `drainQueues` / `recoverInterrupted` NEVER double-recovers a DBOS-owned execution!
        const [guardRoutine] = await server1.deps.db
          .insert(routines)
          .values({
            id: newId("rtn"),
            workspaceId,
            name: "DBOS Owned Guard",
            prompt: "Guard",
            agentId: agt.id,
            target: { kind: "file" },
            trigger: { kind: "webhook" },
            createdBy: ana.user.id,
          })
          .returning();
        if (!guardRoutine) throw new Error("guardRoutine insert failed");
        const regGuard = await registerFire(server1.deps, guardRoutine.id, {
          trigger: "webhook",
          key: "guard-1",
        });
        if (regGuard.duplicate) throw new Error("unexpected duplicate");
        await startRoutineRun(server1.deps, regGuard.run);
        const guardWfId = routineWorkflowId(regGuard.run.id);

        await server1.stop();
        server1 = null;

        // Rewind `fileWfId` and `chanWfId` in DBOS to PENDING (simulating crash right before step 3 / during step 2)
        await admin`
          delete from ${admin(DURABLE_SCHEMA)}.operation_outputs where workflow_uuid in (${fileWfId}, ${chanWfId})
        `;
        await admin`
          update ${admin(DURABLE_SCHEMA)}.workflow_status
          set status = 'PENDING', output = null, error = null
          where workflow_uuid in (${fileWfId}, ${chanWfId})
        `;

        // Boot server #2 on SAME Postgres DB with a counter on model calls!
        let fileModelCalls = 0;
        let chanModelCalls = 0;
        server2 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: textProvider((req) => {
            if (req.system.includes("write a document")) {
              fileModelCalls++;
              return "SHOULD NOT BE CALLED ON RECOVERED FILE";
            }
            chanModelCalls++;
            return "Recovered channel answer";
          }),
        });

        // Wait for DBOS to automatically recover BOTH `fileWfId` and `chanWfId` (including DBOS status commit)!
        const s2 = server2;
        await waitFor(async () => {
          const [fExec] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regFile.run.id));
          const [cExec] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regChan.run.id));
          const wfs = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid in (${fileWfId}, ${chanWfId})
          `;
          return (
            fExec?.status === "ok" &&
            cExec?.status === "ok" &&
            wfs.length === 2 &&
            wfs.every((w) => w.status === "SUCCESS")
          );
        });
        await server2.deps.runtime.settle();

        // 1. File routine recovered with ZERO extra LLM calls and ZERO duplicate files!
        expect(fileModelCalls).toBe(0);
        const workspaceFiles = await server2.deps.db
          .select()
          .from(files)
          .where(and(eq(files.workspaceId, workspaceId), eq(files.kind, "document")));
        // Only the 2 files created during server1 (fileRoutine + guardRoutine); zero duplicate from recovery!
        expect(workspaceFiles.filter((f) => f.title.startsWith("File Report"))).toHaveLength(1);
        const [recoveredFileExec] = await server2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regFile.run.id));
        expect(recoveredFileExec?.summaryVars?.fileId).toBe(existingFileId);

        // 2. Conversation routine recovered cleanly after interrupted agent run with ZERO duplicate trigger messages!
        expect(chanModelCalls).toBe(1);
        const triggerMsgs = await server2.deps.db
          .select()
          .from(messages)
          .where(eq(messages.clientId, `routine:${regChan.run.id}`));
        expect(triggerMsgs).toHaveLength(1);
        // Prior interrupted run was failed by boot cleanup BEFORE DBOS launched
        if (doneChan.runId) {
          const [prior] = await server2.deps.db.select().from(runs).where(eq(runs.id, doneChan.runId));
          expect(prior).toMatchObject({ status: "failed", errorCode: "interrupted" });
        }

        // 3. One recovery owner check: put guard execution into expired `running` with PENDING DBOS row,
        //    run `drainQueues`: legacy row MUST become `interrupted`, DBOS-owned row MUST be skipped!
        await server2.deps.db
          .update(routineExecutions)
          .set({ status: "running", startedAt: expiredStart, deadlineAt: expiredDeadline, finishedAt: null })
          .where(eq(routineExecutions.id, regGuard.run.id));
        await admin`
          update ${admin(DURABLE_SCHEMA)}.workflow_status
          set status = 'PENDING'
          where workflow_uuid = ${guardWfId}
        `;

        await drainQueues(server2.deps);
        await server2.deps.runtime.settle();

        const [legacyAfter] = await server2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, legacyExecId));
        expect(legacyAfter).toMatchObject({ status: "failed", reason: "interrupted" });
        // Legacy row NEVER forcibly migrated into DBOS!
        const legacyWfs = await admin<{ workflow_uuid: string }[]>`
          select workflow_uuid from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid like ${`${routineWorkflowId(legacyExecId)}%`}
        `;
        expect([...legacyWfs]).toEqual([]);

        // DBOS-owned row was NOT touched by legacy sweeper!
        const [guardAfter] = await server2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regGuard.run.id));
        expect(guardAfter?.status).toBe("running");

        // Restore guard workflow status so shutdown is clean
        await admin`
          update ${admin(DURABLE_SCHEMA)}.workflow_status
          set status = 'SUCCESS'
          where workflow_uuid = ${guardWfId}
        `;
      } finally {
        await server1?.stop();
        await server2?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "DBOS edge cases: local co-hosted server preserves DBOS owner deps, debate access-loss advances, routine debate child workflow, claimed routine version consistency, and transactional file receipt across post-commit failure",
    async () => {
      const url = await testDatabaseUrl("w2e_edge");
      const admin = postgres(url, { max: 1, onnotice: () => {} });
      let dbosSrv: RunningServer | null = null;
      let localSrv: RunningServer | null = null;
      let dbosSrv2: RunningServer | null = null;
      try {
        let modelCalls = 0;
        let d2InModel: (() => void) | null = null;
        const d2GatePrompt = "D2_HOLD_UNTIL_SHUTDOWN";
        const baseProvider = makeDebateProvider((_agent, synth) => {
          modelCalls++;
          return synth
            ? JSON.stringify({ summary: "Edge consensus", decision: "Ship" })
            : debatePosition("Ship");
        });
        dbosSrv = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: {
            kind: "fake",
            stream: (req) => {
              if (lastText(req).includes(d2GatePrompt)) {
                return (async function* () {
                  d2InModel?.();
                  await new Promise<void>((_resolve, reject) => {
                    const onAbort = () =>
                      reject(req.signal.reason ?? new DOMException("Aborted", "AbortError"));
                    if (req.signal.aborted) onAbort();
                    else req.signal.addEventListener("abort", onAbort, { once: true });
                  });
                })();
              }
              return baseProvider.stream(req);
            },
          },
        });
        const s1 = dbosSrv;

        // 1. Co-hosted local PGlite server MUST NOT overwrite or clear the active DBOS owner's depsGetter,
        //    and bindDurableDeps rejects a second binding in the same process.
        expect(() => bindDurableDeps(() => s1.deps)).toThrow(/already bound/);
        localSrv = await startTestServer({ engine: "local" });
        expect(getDurableDeps()).toBe(s1.deps);
        await localSrv.stop();
        localSrv = null;
        expect(getDurableDeps()).toBe(s1.deps);

        const ana = await signedIn(s1, "Ana", "ana@w2e-edge.test");
        const { workspaceId, general } = await seedWorkspace(s1, ana, "W2E Edge");
        const bob = await memberOf(s1, workspaceId, "Bob", "bob@w2e-edge.test");
        const priv = await seedChannel(s1, workspaceId, {
          name: "edge-priv",
          visibility: "private",
          members: [ana, bob],
        });
        const [agt] = await s1.deps.db
          .insert(agents)
          .values({
            id: newId("agt"),
            workspaceId,
            name: "EdgeBot",
            handle: "edgebot",
            role: "support",
            instructions: "",
            model: "claude-haiku-5-5",
            ownerUserId: ana.user.id,
            appearance: { color: "blue", eyes: "dot", adornment: "none" },
          })
          .returning();
        if (!agt) throw new Error("agent insert failed");
        await s1.deps.db.insert(channelMemberships).values({
          channelId: general,
          memberType: "agent",
          memberId: agt.id,
        });

        // 2. Debate parked in `human_turn` (`SUCCESS` workflow) whose only pending person loses private channel access:
        //    `resumeDebates` runs `dropOutside` and advances the debate to `done` instead of stalling forever.
        const humanDeb = await openDebate(s1.deps, {
          workspaceId,
          channelId: priv,
          title: "Access loss debate",
          goal: "Advance when pending person loses access",
          agentIds: [agt.id],
          speakers: [
            { type: "agent", id: agt.id },
            { type: "person", id: bob.user.id },
          ],
          roundLimit: 0,
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          origin: { kind: "manual" },
        });
        await s1.deps.runtime.settle();
        const [parked] = await s1.deps.db.select().from(debates).where(eq(debates.id, humanDeb.id));
        expect(parked?.phase).toBe("human_turn");
        // Revoke Bob's access directly in DB without calling releaseSeats -> resumeDebates must catch it via dropOutside!
        await s1.deps.db
          .delete(channelMemberships)
          .where(and(eq(channelMemberships.channelId, priv), eq(channelMemberships.memberId, bob.user.id)));
        await resumeDebates(s1.deps);
        await waitFor(async () => {
          const [d] = await s1.deps.db.select().from(debates).where(eq(debates.id, humanDeb.id));
          return d?.status === "done";
        });
        await s1.deps.runtime.settle();

        // 3. Debate routine opens debate inside `routine_execute` and launches `deb:<id>` from `routineWorkflowFn`
        //    workflow body (NOT inside the step!), advancing the debate to `done`.
        const debRoutine = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Debate Routine",
            prompt: "Run a structured debate",
            agentId: agt.id,
            target: { kind: "debate", agentIds: [agt.id], roundLimit: 1 },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 2,
              pauseAfterFailures: 3,
              alert: "dm",
              review: false,
            },
          },
        });
        const regDebRtn = await registerFire(s1.deps, debRoutine.id, {
          trigger: "webhook",
          key: "deb-rtn-1",
        });
        if (regDebRtn.duplicate) throw new Error("unexpected duplicate");
        const doneDebRtn = await startRoutineRun(s1.deps, regDebRtn.run);
        expect(doneDebRtn.status).toBe("ok");
        const openedDebId = String(doneDebRtn.summaryVars?.debateId ?? "");
        expect(openedDebId).toStartWith("deb_");
        await waitFor(async () => {
          const [d] = await s1.deps.db.select().from(debates).where(eq(debates.id, openedDebId));
          const [wf] = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid = ${debateWorkflowId(openedDebId)}
          `;
          return d?.status === "done" && wf?.status === "SUCCESS";
        });
        await s1.deps.runtime.settle();
        const [debChildWf] = await admin<{ workflow_uuid: string; status: string }[]>`
          select workflow_uuid, status from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid = ${debateWorkflowId(openedDebId)}
        `;
        expect(debChildWf).toEqual({ workflow_uuid: debateWorkflowId(openedDebId), status: "SUCCESS" });

        // 4. Routine claimed at v1 (`target: file`), then edited to v2 (`target: channel`) before `routine_execute`:
        //    `loadRunningContext` reloads claimed v1 from `routine_versions` so it still writes a file (NOT a channel message)!
        const versionedRtn = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Versioned File Routine",
            prompt: "Write v1 file",
            agentId: agt.id,
            target: { kind: "file" },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 2,
              pauseAfterFailures: 3,
              alert: "dm",
              review: false,
            },
          },
        });
        const regVer = await registerFire(s1.deps, versionedRtn.id, { trigger: "webhook", key: "ver-1" });
        if (regVer.duplicate) throw new Error("unexpected duplicate");
        const firstVer = await startRoutineRun(s1.deps, regVer.run);
        expect(firstVer.status).toBe("ok");
        // Now edit routine to v2 pointing to `general` channel
        await saveRoutine(
          s1.deps,
          versionedRtn,
          {
            active: true,
            restart: false,
            content: {
              name: "Versioned Channel Routine v2",
              prompt: "Post in channel v2",
              agentId: agt.id,
              target: { kind: "channel", channelId: general },
              triggers: [{ kind: "webhook" }],
              policy: {
                missed: "once",
                missedWindowMin: 60,
                overlap: "skip",
                maxCostUsd: 2,
                maxSteps: 12,
                maxMinutes: 30,
                retries: 2,
                pauseAfterFailures: 3,
                alert: "dm",
                review: false,
              },
            },
          },
          { type: "person", id: ana.user.id },
        );
        // Simulate crash right after `routine_claim` committed version=1 (before `routine_execute` ran):
        // delete the prior file & receipt, rewind routine_executions to `running` with `version: 1`, and rewind DBOS workflow to PENDING!
        const verWfId = routineWorkflowId(regVer.run.id);
        await s1.deps.db
          .delete(schema.effectKeys)
          .where(eq(schema.effectKeys.key, `routine-file:${regVer.run.id}`));
        await s1.deps.db
          .delete(files)
          .where(and(eq(files.workspaceId, workspaceId), eq(files.kind, "document")));
        const startedAt = new Date(Date.now() - 2_000);
        const deadlineAt = new Date(Date.now() + 30 * 60_000);
        await s1.deps.db
          .update(routineExecutions)
          .set({
            status: "running",
            version: 1,
            startedAt,
            deadlineAt,
            finishedAt: null,
            summary: null,
            summaryVars: null,
          })
          .where(eq(routineExecutions.id, regVer.run.id));
        await s1.deps.db
          .update(routines)
          .set({ runningSince: startedAt, runningUntil: deadlineAt })
          .where(eq(routines.id, versionedRtn.id));

        // 5. Open round with 0 pending speakers while its DBOS workflow is still `PENDING` (crash between answerRound & scheduleAdvance)
        const zeroPendingDeb = await openDebate(s1.deps, {
          workspaceId,
          title: "Zero pending recovery",
          goal: "Recover round with zero pending speakers",
          agentIds: [agt.id],
          roundLimit: 0,
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          origin: { kind: "manual" },
        });
        await s1.deps.runtime.settle();
        const zeroWfId = debateWorkflowId(zeroPendingDeb.id);
        // Rewind debate to open/human_turn with pendingSpeakers=[] and keep workflow PENDING with a cached step returning `false`
        await s1.deps.db
          .update(debates)
          .set({ status: "open", phase: "human_turn", pendingSpeakers: [], synthesis: null, endReason: null })
          .where(eq(debates.id, zeroPendingDeb.id));

        // 6. Transactional file receipt: simulate post-commit `reindex` failure in `createFile` ->
        //    the receipt committed inside `createFile.inTx` MUST remain `done` and retry reuses the file without calling the model again!
        const fileFailRtn = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Tx Receipt File",
            prompt: "Write tx receipt doc",
            agentId: agt.id,
            target: { kind: "file" },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 2,
              pauseAfterFailures: 3,
              alert: "dm",
              review: false,
            },
          },
        });
        const regTxFile = await registerFire(s1.deps, fileFailRtn.id, {
          trigger: "webhook",
          key: "tx-file-1",
        });
        if (regTxFile.duplicate) throw new Error("unexpected duplicate");
        const origToWorkspace = s1.deps.hub.toWorkspace;
        const origComplete = s1.deps.runtime.complete;
        let publishThrows = 0;
        let txModelCalls = 0;
        s1.deps.hub.toWorkspace = (...args) => {
          if (args[1]?.type === "file.created" && publishThrows++ === 0) {
            throw new Error("SIMULATED_POST_COMMIT_PUBLISH_FAILURE");
          }
          return origToWorkspace.apply(s1.deps.hub, args);
        };
        s1.deps.runtime.complete = async (...args) => {
          txModelCalls++;
          return origComplete.apply(s1.deps.runtime, args);
        };
        try {
          // First attempt commits the file + receipt in `createFile.inTx`, then throws during post-commit `publishFile`!
          const failedFirst = await startRoutineRun(s1.deps, regTxFile.run);
          expect(failedFirst.status).toBe("failed");
          expect(txModelCalls).toBe(1);
          const [receiptAfterPublishFail] = await s1.deps.db
            .select()
            .from(schema.effectKeys)
            .where(eq(schema.effectKeys.key, `routine-file:${regTxFile.run.id}`));
          expect(receiptAfterPublishFail?.status).toBe("done");
          // Retry attempt (same `retryOf = regTxFile.run.id`) MUST reuse the committed file with ZERO extra LLM calls!
          const [retryExec] = await s1.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.retryOf, regTxFile.run.id));
          if (!retryExec) throw new Error("expected queued retry execution");
          const retried = await startRoutineRun(s1.deps, retryExec);
          expect(retried.status).toBe("ok");
          expect(txModelCalls).toBe(1);
          const txDocs = await s1.deps.db
            .select()
            .from(files)
            .where(and(eq(files.workspaceId, workspaceId), eq(files.kind, "document")));
          expect(txDocs.filter((f) => f.title.startsWith("Tx Receipt File"))).toHaveLength(1);
        } finally {
          s1.deps.hub.toWorkspace = origToWorkspace;
          s1.deps.runtime.complete = origComplete;
        }

        // 7. `drainQueues` starvation check: 55 active DBOS-owned `running` executions with expired deadlines
        //    MUST be excluded in SQL before `LIMIT 50` so a legacy (non-DBOS) expired `running` execution is still swept!
        const expiredStart = new Date(Date.now() - 4 * 60 * 60_000);
        const expiredDeadline = new Date(Date.now() - 2 * 60 * 60_000);
        const dbosDummyIds: string[] = [];
        const currentVer = durableVersion();
        if (!currentVer) throw new Error("expected active DBOS version");
        for (let i = 0; i < 55; i++) {
          const execId = `rrun_dbos_busy_${i}`;
          dbosDummyIds.push(execId);
          await s1.deps.db.insert(routineExecutions).values({
            id: execId,
            routineId: fileFailRtn.id,
            trigger: "webhook",
            dedupeKey: `busy-key-${i}`,
            status: "running",
            attempt: 1,
            at: expiredStart,
            startedAt: expiredStart,
            deadlineAt: expiredDeadline,
          });
          await admin`
            insert into ${admin(DURABLE_SCHEMA)}.workflow_status
              (workflow_uuid, status, name, class_name, config_name, authenticated_user, assumed_role, authenticated_roles, request, output, error, executor_id, created_at, updated_at, application_version, application_id)
            values
              (${routineWorkflowId(execId)}, 'PENDING', 'routine', '', '', '', '', '[]', '{}', null, null, 'test', ${expiredStart.getTime()}, ${expiredStart.getTime()}, ${currentVer}, 'vanr-durable')
            on conflict (workflow_uuid) do nothing
          `;
        }
        const legacyStarveId = "rrun_legacy_unstarved";
        await s1.deps.db.insert(routineExecutions).values({
          id: legacyStarveId,
          routineId: fileFailRtn.id,
          trigger: "webhook",
          dedupeKey: "legacy-starve-key",
          status: "running",
          attempt: 1,
          at: new Date(Date.now() - 3 * 60 * 60_000),
          startedAt: new Date(Date.now() - 3 * 60 * 60_000),
          deadlineAt: new Date(Date.now() - 90 * 60_000),
        });
        await drainQueues(s1.deps);
        const [legacyAfterDrain] = await s1.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, legacyStarveId));
        expect(legacyAfterDrain?.status).toBe("failed");
        expect(legacyAfterDrain?.summaryKey).toBe("routines.run.interrupted");
        // Clean up the 55 synthetic DBOS rows before rebooting server #2 so DBOS doesn't try to recover fake IDs
        await admin`
          delete from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid like 'rtn:rrun_dbos_busy_%'
        `;
        await s1.deps.db.delete(routineExecutions).where(eq(routineExecutions.routineId, fileFailRtn.id));

        // 8. Lost/expired claim inside `createFile.inTx` rolls back the file row atomically (0 duplicate files)
        const lostClaimRtn = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Lost Claim Rollback File",
            prompt: "Write doc while claim gets stolen",
            agentId: agt.id,
            target: { kind: "file" },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 0,
              pauseAfterFailures: 3,
              alert: "dm",
              review: false,
            },
          },
        });
        const regLostClaim = await registerFire(s1.deps, lostClaimRtn.id, {
          trigger: "webhook",
          key: "lost-claim-1",
        });
        if (regLostClaim.duplicate) throw new Error("unexpected duplicate");
        let stolenCount = 0;
        const origCompleteLost = s1.deps.runtime.complete;
        s1.deps.runtime.complete = async (...args) => {
          const out = await origCompleteLost.apply(s1.deps.runtime, args);
          // Simulate another attempt stealing the `effect_keys` claim before `createFile.inTx` runs
          const stolen = await s1.deps.db
            .update(schema.effectKeys)
            .set({ runId: "stolen.token" })
            .where(eq(schema.effectKeys.key, `routine-file:${regLostClaim.run.id}`))
            .returning({ key: schema.effectKeys.key });
          stolenCount = stolen.length;
          return out;
        };
        try {
          const lostOut = await startRoutineRun(s1.deps, regLostClaim.run);
          expect(stolenCount).toBe(1);
          expect(lostOut.status).toBe("failed");
          expect(lostOut.summary).toContain("lost or expired before commit");
          const lostDocs = await s1.deps.db
            .select()
            .from(files)
            .where(and(eq(files.workspaceId, workspaceId), eq(files.kind, "document")));
          expect(lostDocs.filter((f) => f.title.startsWith("Lost Claim Rollback File"))).toHaveLength(0);
        } finally {
          s1.deps.runtime.complete = origCompleteLost;
        }

        // 9. `overlap: "queue"` dispatches queued execution B immediately via a fresh DBOS fork (`:f1`) when A completes
        const queueRtn = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "Overlap Queue Routine",
            prompt: "Write queued doc",
            agentId: agt.id,
            target: { kind: "file" },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "queue",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 0,
              pauseAfterFailures: 3,
              alert: "dm",
              review: false,
            },
          },
        });
        const regQ1 = await registerFire(s1.deps, queueRtn.id, { trigger: "webhook", key: "q-1" });
        const regQ2 = await registerFire(s1.deps, queueRtn.id, { trigger: "webhook", key: "q-2" });
        if (regQ1.duplicate || regQ2.duplicate) throw new Error("unexpected duplicate");
        let releaseQ1!: () => void;
        let q1Entered!: () => void;
        const q1Gate = new Promise<void>((r) => {
          releaseQ1 = r;
        });
        const q1Started = new Promise<void>((r) => {
          q1Entered = r;
        });
        const origCompleteQ = s1.deps.runtime.complete;
        let qCalls = 0;
        s1.deps.runtime.complete = async (...args) => {
          if (qCalls++ === 0) {
            q1Entered();
            await q1Gate;
          }
          return origCompleteQ.apply(s1.deps.runtime, args);
        };
        let p1: Promise<unknown> | null = null;
        try {
          p1 = startRoutineRun(s1.deps, regQ1.run);
          await q1Started;
          // Fire B while A is running -> B's base workflow `rtn:<B>` parks B as `queued` and finishes `SUCCESS`
          const parkedQ2 = await startRoutineRun(s1.deps, regQ2.run);
          expect(parkedQ2.status).toBe("queued");
          // Now release A -> `stepCompleteRoutine` computes fork `:f1` for B and launches it IMMEDIATELY!
          releaseQ1();
          const doneQ1 = (await p1) as Awaited<ReturnType<typeof startRoutineRun>>;
          expect(doneQ1.status).toBe("ok");
          await waitFor(async () => {
            const [bRow] = await s1.deps.db
              .select()
              .from(routineExecutions)
              .where(eq(routineExecutions.id, regQ2.run.id));
            return bRow?.status === "ok";
          });
          const [q2ForkWf] = await admin<{ workflow_uuid: string; status: string }[]>`
            select workflow_uuid, status from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid = ${routineWorkflowId(regQ2.run.id, 1)}
          `;
          expect(q2ForkWf?.workflow_uuid).toBe(routineWorkflowId(regQ2.run.id, 1));
        } finally {
          releaseQ1();
          s1.deps.runtime.complete = origCompleteQ;
          await p1?.catch(() => {});
        }

        // 10. Workspace-visible manual debate concluding triggers a `debate.concluded` routine from
        //     `debateWorkflowFn` body (outside `debate_step`) and runs its DBOS workflow to `ok`!
        const onConcludedRtn = await insertRoutine(s1.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "On Debate Concluded",
            prompt: "Summarize concluded debate",
            agentId: agt.id,
            target: { kind: "file" },
            triggers: [{ kind: "event", event: "debate.concluded" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 0,
              pauseAfterFailures: 3,
              alert: "dm",
              review: false,
            },
          },
        });
        const eventDeb = await openDebate(s1.deps, {
          workspaceId,
          title: "Event Trigger Debate",
          goal: "Trigger debate.concluded routine",
          agentIds: [agt.id],
          roundLimit: 0,
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          origin: { kind: "manual" },
        });
        await waitFor(async () => {
          const [d] = await s1.deps.db.select().from(debates).where(eq(debates.id, eventDeb.id));
          const [eRun] = await s1.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.routineId, onConcludedRtn.id));
          return d?.status === "done" && eRun?.status === "ok";
        });
        const [triggeredExec] = await s1.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.routineId, onConcludedRtn.id));
        if (!triggeredExec) throw new Error("expected debate.concluded execution");
        await waitFor(async () => {
          const [wf] = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid = ${routineWorkflowId(triggeredExec.id)}
          `;
          return wf?.status === "SUCCESS";
        });
        await s1.deps.runtime.settle();

        // 11. `advanceDurable` local fallback (`!canUseDurable(deps)`) checks `.more` on `step()` and stops
        //     after 1 step on a `human_turn` debate (never spinning 500 times).
        const humanFallbackDeb = await openDebate(s1.deps, {
          workspaceId,
          title: "Fallback human turn",
          goal: "Verify advanceDurable local fallback checks .more",
          agentIds: [],
          userIds: [ana.user.id],
          speakers: [{ type: "person", id: ana.user.id }],
          roundLimit: 0,
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          origin: { kind: "manual" },
          deferAdvance: true,
        });
        await s1.deps.db
          .update(debates)
          .set({ phase: "human_turn" })
          .where(eq(debates.id, humanFallbackDeb.id));
        let nowReads = 0;
        let fallbackQueries = 0;
        const origNow = s1.deps.now;
        const origSelect = s1.deps.db.select.bind(s1.deps.db);
        // Keep `s1.deps.db` identity intact so `canUseDurable(fallbackDeps)` returns `true` on read 0
        // inside `scheduleAdvance` (entering `advanceDurable`), then returns `false` on read 1 inside
        // `advanceDurable` when `now` flips, genuinely exercising `advanceDurable`'s local fallback!
        const fallbackDeps = { ...s1.deps };
        Object.defineProperty(fallbackDeps, "now", {
          enumerable: true,
          get() {
            return nowReads++ === 0 ? origNow : () => origNow();
          },
        });
        s1.deps.db.select = ((...args: Parameters<typeof origSelect>) => {
          fallbackQueries++;
          return origSelect(...args);
        }) as typeof s1.deps.db.select;
        try {
          scheduleAdvance(fallbackDeps, humanFallbackDeb.id);
          await s1.deps.runtime.settle();
        } finally {
          s1.deps.db.select = origSelect;
        }
        // Both `canUseDurable` checks ran (scheduleAdvance -> true, advanceDurable -> false), and
        // `step()` reads debate + dropOutside once and returns `{ more: false }` -> far below 500 spins!
        expect(nowReads).toBeGreaterThanOrEqual(2);
        expect(fallbackQueries).toBeGreaterThanOrEqual(1);
        expect(fallbackQueries).toBeLessThan(10);
        const [afterFallback] = await s1.deps.db
          .select()
          .from(debates)
          .where(eq(debates.id, humanFallbackDeb.id));
        expect(afterFallback?.status).toBe("open");
        expect(afterFallback?.phase).toBe("human_turn");

        // 12. Crash recovery of transactional `debate.concluded` outbox (S11 + S5):
        //     Interrupt right AFTER `synthesize`'s real DB transaction commits `status: "done"` AND inserts
        //     the real `debate:concluded:<id>` marker (never inserting the marker manually!), then verify
        //     `debateDeadlines` / server #2 drains the real marker once without re-synthesizing.
        const origToUserOutbox = s1.deps.hub.toUser;
        let outboxCrashArmed = false;
        let outboxDebIdForCrash = "";
        s1.deps.hub.toUser = (...args) => {
          if (
            outboxCrashArmed &&
            args[2]?.type === "debate.concluded" &&
            args[2]?.debateId === outboxDebIdForCrash
          ) {
            outboxCrashArmed = false;
            throw new Error("SIMULATED_CRASH_AFTER_DONE_COMMIT");
          }
          return origToUserOutbox.apply(s1.deps.hub, args);
        };
        let outboxDeb: Awaited<ReturnType<typeof openDebate>>;
        try {
          outboxDeb = await openDebate(s1.deps, {
            workspaceId,
            title: "Outbox Crash Recovery Debate",
            goal: "Verify debate.concluded outbox survives crash",
            agentIds: [agt.id],
            roundLimit: 0,
            createdBy: { type: "person", id: ana.user.id },
            requesterUserId: ana.user.id,
            origin: { kind: "manual" },
            deferAdvance: true,
          });
          outboxDebIdForCrash = outboxDeb.id;
          outboxCrashArmed = true;
          scheduleAdvance(s1.deps, outboxDeb.id);
          await waitFor(async () => {
            const [d] = await s1.deps.db.select().from(debates).where(eq(debates.id, outboxDeb.id));
            return d?.status === "done";
          });
          await s1.deps.runtime.settle();
        } finally {
          outboxCrashArmed = false;
          s1.deps.hub.toUser = origToUserOutbox;
        }
        // Prove the real `synthesize` transaction committed `status: "done"` + the real pending outbox row
        // BEFORE the crash, and NO routine execution was created yet!
        const outboxSynthPostsBefore = await s1.deps.db
          .select()
          .from(debatePosts)
          .where(and(eq(debatePosts.debateId, outboxDeb.id), eq(debatePosts.kind, "synthesis")));
        expect(outboxSynthPostsBefore).toHaveLength(1);
        const [realOutboxBefore] = await s1.deps.db
          .select()
          .from(schema.effectKeys)
          .where(eq(schema.effectKeys.key, `debate:concluded:${outboxDeb.id}`));
        expect(realOutboxBefore?.status).toBe("pending");
        const outboxExecsBefore = await s1.deps.db
          .select()
          .from(routineExecutions)
          .where(
            and(
              eq(routineExecutions.routineId, onConcludedRtn.id),
              eq(routineExecutions.dedupeKey, `event:debate.concluded:${outboxDeb.id}`),
            ),
          );
        expect(outboxExecsBefore).toHaveLength(0);

        // 13. Routine conversation recovery edge cases (S2, S3, S4, S6):
        //     - User cancellation (`status: "canceled", errorCode: null`) -> terminal `canceled` (no re-run)
        //     - Terminal failure (`status: "failed", errorCode: "step_limit"`) -> terminal `step_limit` (no re-run)
        //     - Interrupted failure (`status: "failed", errorCode: "interrupted"`) WITH a failure-notice message
        //       (`"I couldn't finish this (step_limit)."`) -> MUST NOT treat notice as `ok`, MUST re-run!
        //     - Shutdown interruption (`status: "canceled", errorCode: "interrupted"`) -> recovers & replies!
        //     - Expired deadline (`deadlineAt < now`) on recovery -> fails `time_limit` without calling `runFor`!
        let convChanSeq = 0;
        const makeConvRoutine = async (name: string, retries = 0, prompt = "Reply in channel") => {
          const chId = await seedChannel(s1, workspaceId, {
            name: `conv-${++convChanSeq}`,
            members: [ana],
          });
          await s1.deps.db.insert(channelMemberships).values({
            channelId: chId,
            memberType: "agent",
            memberId: agt.id,
          });
          return insertRoutine(s1.deps, {
            workspaceId,
            active: true,
            createdBy: ana.user.id,
            author: { type: "person", id: ana.user.id },
            content: {
              name,
              prompt,
              agentId: agt.id,
              target: { kind: "channel", channelId: chId },
              triggers: [{ kind: "webhook" }],
              policy: {
                missed: "once",
                missedWindowMin: 60,
                overlap: "skip",
                maxCostUsd: 2,
                maxSteps: 12,
                maxMinutes: 30,
                retries,
                pauseAfterFailures: 3,
                alert: "dm",
                review: false,
              },
            },
          });
        };
        const userCancelRtn = await makeConvRoutine("User Cancel Routine");
        const shutdownIntRtn = await makeConvRoutine("Shutdown Interrupt Routine");
        const termFailRtn = await makeConvRoutine("Terminal Failure Routine");
        const noticeCrashRtn = await makeConvRoutine("Interrupted Notice Routine");
        const deadlineExpRtn = await makeConvRoutine("Expired Deadline Routine");
        const oldVerRtn = await makeConvRoutine("Old Version Fork Routine");

        const regUserCancel = await registerFire(s1.deps, userCancelRtn.id, {
          trigger: "webhook",
          key: "user-cancel-1",
        });
        const regShutdownInt = await registerFire(s1.deps, shutdownIntRtn.id, {
          trigger: "webhook",
          key: "shutdown-int-1",
        });
        const regTermFail = await registerFire(s1.deps, termFailRtn.id, {
          trigger: "webhook",
          key: "term-fail-1",
        });
        const regNoticeCrash = await registerFire(s1.deps, noticeCrashRtn.id, {
          trigger: "webhook",
          key: "notice-crash-1",
        });
        const regDeadlineExp = await registerFire(s1.deps, deadlineExpRtn.id, {
          trigger: "webhook",
          key: "deadline-exp-1",
        });
        const regOldVer = await registerFire(s1.deps, oldVerRtn.id, {
          trigger: "webhook",
          key: "old-ver-1",
        });
        if (
          regUserCancel.duplicate ||
          regShutdownInt.duplicate ||
          regTermFail.duplicate ||
          regNoticeCrash.duplicate ||
          regDeadlineExp.duplicate ||
          regOldVer.duplicate
        ) {
          throw new Error("unexpected duplicate");
        }
        expect((await startRoutineRun(s1.deps, regUserCancel.run)).status).toBe("ok");
        expect((await startRoutineRun(s1.deps, regShutdownInt.run)).status).toBe("ok");
        expect((await startRoutineRun(s1.deps, regTermFail.run)).status).toBe("ok");
        expect((await startRoutineRun(s1.deps, regNoticeCrash.run)).status).toBe("ok");

        const loadPrior = async (execId: string) => {
          const [trig] = await s1.deps.db
            .select()
            .from(messages)
            .where(eq(messages.clientId, `routine:${execId}`));
          if (!trig) throw new Error(`missing trigger for ${execId}`);
          const [runRow] = await s1.deps.db
            .select()
            .from(schema.runs)
            .where(eq(schema.runs.sourceMessageId, trig.id));
          if (!runRow) throw new Error(`missing prior run for ${execId}`);
          return { trig, runRow };
        };
        const { trig: ucTrigger, runRow: ucPriorRun } = await loadPrior(regUserCancel.run.id);
        const { trig: siTrigger, runRow: siPriorRun } = await loadPrior(regShutdownInt.run.id);
        const { trig: tfTrigger, runRow: tfPriorRun } = await loadPrior(regTermFail.run.id);
        const { trig: ncTrigger, runRow: ncPriorRun } = await loadPrior(regNoticeCrash.run.id);

        await s1.deps.db.delete(messages).where(eq(messages.runId, ucPriorRun.id));
        await s1.deps.db.delete(messages).where(eq(messages.runId, siPriorRun.id));
        await s1.deps.db.delete(messages).where(eq(messages.runId, tfPriorRun.id));
        // Keep a failure-notice message on `ncPriorRun` to prove S3 does NOT turn it into `ok`!
        await s1.deps.db
          .update(messages)
          .set({ body: "I couldn't finish this (step_limit)." })
          .where(eq(messages.runId, ncPriorRun.id));

        await s1.deps.db
          .update(schema.runs)
          .set({ status: "canceled", errorCode: null, error: null })
          .where(eq(schema.runs.id, ucPriorRun.id));
        await s1.deps.db
          .update(schema.runs)
          .set({ status: "canceled", errorCode: "interrupted", error: null })
          .where(eq(schema.runs.id, siPriorRun.id));
        await s1.deps.db
          .update(schema.runs)
          .set({ status: "failed", errorCode: "step_limit", error: "Step limit reached" })
          .where(eq(schema.runs.id, tfPriorRun.id));
        await s1.deps.db
          .update(schema.runs)
          .set({ status: "failed", errorCode: "interrupted", error: "Server restarted" })
          .where(eq(schema.runs.id, ncPriorRun.id));

        for (const [execRow, rtnRow] of [
          [regUserCancel.run, userCancelRtn],
          [regShutdownInt.run, shutdownIntRtn],
          [regTermFail.run, termFailRtn],
          [regNoticeCrash.run, noticeCrashRtn],
        ] as const) {
          await s1.deps.db
            .update(routineExecutions)
            .set({
              status: "running",
              startedAt,
              deadlineAt,
              finishedAt: null,
              summary: null,
              summaryKey: null,
            })
            .where(eq(routineExecutions.id, execRow.id));
          await s1.deps.db
            .update(routines)
            .set({ runningSince: startedAt, runningUntil: deadlineAt })
            .where(eq(routines.id, rtnRow.id));
        }

        // S4: Set `regDeadlineExp` to `running` with an ALREADY-EXPIRED `deadlineAt` -> recovery MUST fail `time_limit` without calling `runFor`!
        const pastDeadline = new Date(Date.now() - 5_000);
        await s1.deps.db
          .update(routineExecutions)
          .set({ status: "running", startedAt: new Date(Date.now() - 60_000), deadlineAt: pastDeadline })
          .where(eq(routineExecutions.id, regDeadlineExp.run.id));
        await s1.deps.db
          .update(routines)
          .set({ runningSince: new Date(Date.now() - 60_000), runningUntil: pastDeadline })
          .where(eq(routines.id, deadlineExpRtn.id));
        const dlRes = await startRoutineRun(s1.deps, regDeadlineExp.run);
        expect(dlRes.status).toBe("failed");
        expect(dlRes.reason).toBe("time_limit");
        const [dlTrigger] = await s1.deps.db
          .select()
          .from(messages)
          .where(eq(messages.clientId, `routine:${regDeadlineExp.run.id}`));
        const dlRuns = dlTrigger
          ? await s1.deps.db.select().from(schema.runs).where(eq(schema.runs.sourceMessageId, dlTrigger.id))
          : [];
        expect(dlRuns).toHaveLength(0);

        // S6: Seed `regOldVer` as an expired `running` execution (past `STALE_GRACE_MS`) whose DBOS workflow
        // is `PENDING` on an OLDER `application_version` ("v0-old") -> `drainQueues` on server #2 MUST cancel
        // & fork `:f1` (closing with `time_limit`) instead of failing it `interrupted` as legacy!
        const oldVerStart = new Date(Date.now() - 4 * 60 * 60_000);
        const oldVerDeadline = new Date(Date.now() - STALE_GRACE_MS - 60_000);
        await s1.deps.db
          .update(routineExecutions)
          .set({ status: "running", startedAt: oldVerStart, deadlineAt: oldVerDeadline })
          .where(eq(routineExecutions.id, regOldVer.run.id));
        await s1.deps.db
          .update(routines)
          .set({ runningSince: oldVerStart, runningUntil: oldVerDeadline })
          .where(eq(routines.id, oldVerRtn.id));
        await admin`
          insert into ${admin(DURABLE_SCHEMA)}.workflow_status
            (workflow_uuid, status, name, class_name, config_name, authenticated_user, assumed_role, authenticated_roles, request, output, error, executor_id, created_at, updated_at, application_version, application_id)
          values
            (${routineWorkflowId(regOldVer.run.id)}, 'PENDING', 'routine', '', '', '', '', '[]', '{}', null, null, 'test', ${oldVerStart.getTime()}, ${oldVerStart.getTime()}, 'v0-old', 'vanr-durable')
          on conflict (workflow_uuid) do nothing
        `;

        // D2: Start a live conversation routine gated inside the model provider stream until `dbosSrv.stop()`
        // aborts it -> `runtime.stop()` MUST run BEFORE `DBOS.shutdown()` and `unbindDurable`, so shutdown
        // completes cleanly without pool-ended errors, persists `runs.status = "canceled", errorCode = "interrupted"`,
        // and schedules a retry that server #2 completes to `ok`!
        const d2Rtn = await makeConvRoutine("D2 Shutdown Routine", 1, d2GatePrompt);
        const regD2 = await registerFire(s1.deps, d2Rtn.id, { trigger: "webhook", key: "d2-shutdown-1" });
        if (regD2.duplicate) throw new Error("unexpected duplicate");
        const d2EnteredModel = new Promise<void>((r) => {
          d2InModel = r;
        });
        const ucWfId = routineWorkflowId(regUserCancel.run.id);
        const siWfId = routineWorkflowId(regShutdownInt.run.id);
        const tfWfId = routineWorkflowId(regTermFail.run.id);
        const ncWfId = routineWorkflowId(regNoticeCrash.run.id);
        const d2Promise = startRoutineRun(s1.deps, regD2.run);
        await d2EnteredModel;
        // Stop server #1 while `d2` is genuinely blocked in the model stream -> MUST complete cleanly!
        await dbosSrv.stop();
        dbosSrv = null;
        const d2Result = await d2Promise;
        expect(d2Result).toMatchObject({ status: "failed", reason: "interrupted" });
        const d2RunsAfterStop = await admin<{ status: string; error_code: string | null }[]>`
          select r.status, r.error_code
          from runs r
          join messages m on m.id = r.source_message_id
          where m.client_id = ${`routine:${regD2.run.id}`}
        `;
        expect([...d2RunsAfterStop]).toEqual([{ status: "canceled", error_code: "interrupted" }]);
        const d2QueuedAfterStop = await admin<{ id: string }[]>`
          select id from routine_executions
          where routine_id = ${d2Rtn.id} and status = 'queued'
        `;
        expect(d2QueuedAfterStop).toHaveLength(1);
        // Make the queued retry for `d2` due immediately so server #2 executes it on boot/tick
        await admin`
          update routine_executions set not_before = now() - interval '1 second'
          where routine_id = ${d2Rtn.id} and status = 'queued'
        `;

        // Rewind workflows to PENDING so server #2 recovers them all via DBOS:
        await admin`
          delete from ${admin(DURABLE_SCHEMA)}.operation_outputs where workflow_uuid in (${verWfId}, ${ucWfId}, ${siWfId}, ${tfWfId}, ${ncWfId})
        `;
        await admin`
          update ${admin(DURABLE_SCHEMA)}.workflow_status
          set status = 'PENDING', output = null, error = null
          where workflow_uuid in (${verWfId}, ${zeroWfId}, ${ucWfId}, ${siWfId}, ${tfWfId}, ${ncWfId})
        `;
        await admin`
          update ${admin(DURABLE_SCHEMA)}.operation_outputs
          set output = (
            select output from ${admin(DURABLE_SCHEMA)}.operation_outputs
            where workflow_uuid = ${zeroWfId}
            order by function_id desc
            limit 1
          )
          where workflow_uuid = ${zeroWfId} and function_id = 0
        `;
        await admin`
          delete from ${admin(DURABLE_SCHEMA)}.operation_outputs where workflow_uuid = ${zeroWfId} and function_id > 0
        `;

        // Boot server #2 on the SAME Postgres DB to verify recovery of both `verWfId` (v1 file) and `zeroWfId` (0 pending speakers)
        dbosSrv2 = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: makeDebateProvider((_agent, synth) =>
            synth
              ? JSON.stringify({ summary: "Zero-pending synthesis", decision: "Ship" })
              : debatePosition("Ship"),
          ),
        });
        const s2 = dbosSrv2;

        // Trigger a periodic tick (`debateDeadlines` + `drainQueues`) on server #2 to also exercise S5 + S6!
        await debateDeadlines(s2.deps);
        await drainQueues(s2.deps);

        await waitFor(async () => {
          const [vExec] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regVer.run.id));
          const [zDeb] = await s2.deps.db.select().from(debates).where(eq(debates.id, zeroPendingDeb.id));
          const [outboxExec] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(
              and(
                eq(routineExecutions.routineId, onConcludedRtn.id),
                eq(routineExecutions.dedupeKey, `event:debate.concluded:${outboxDeb.id}`),
              ),
            );
          const [ucAfter] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regUserCancel.run.id));
          const [siAfter] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regShutdownInt.run.id));
          const [tfAfter] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regTermFail.run.id));
          const [ncAfter] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regNoticeCrash.run.id));
          const [oldVerAfter] = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regOldVer.run.id));
          const d2Rows = await s2.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.routineId, d2Rtn.id));
          return (
            vExec?.status === "ok" &&
            zDeb?.status === "done" &&
            outboxExec?.status === "ok" &&
            ucAfter?.status === "failed" &&
            siAfter?.status === "ok" &&
            tfAfter?.status === "failed" &&
            ncAfter?.status === "ok" &&
            oldVerAfter?.status === "failed" &&
            oldVerAfter?.reason === "time_limit" &&
            d2Rows.some((r) => r.status === "ok")
          );
        });
        await s2.deps.runtime.settle();

        // Outbox drained cleanly without re-synthesizing `outboxDeb`!
        const outboxSynthPostsAfter = await s2.deps.db
          .select()
          .from(debatePosts)
          .where(and(eq(debatePosts.debateId, outboxDeb.id), eq(debatePosts.kind, "synthesis")));
        expect(outboxSynthPostsAfter).toHaveLength(1);
        const [remainingOutbox] = await s2.deps.db
          .select()
          .from(schema.effectKeys)
          .where(eq(schema.effectKeys.key, `debate:concluded:${outboxDeb.id}`));
        expect(remainingOutbox).toBeUndefined();

        // User-canceled & terminal-failed routines preserved terminal status with ZERO new agent runs;
        // shutdown-interrupted & interrupted-with-notice routines recovered with a fresh run!
        const [ucExecAfter] = await s2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regUserCancel.run.id));
        expect(ucExecAfter?.reason).toBe("canceled");
        expect(ucExecAfter?.summaryKey).toBe("routines.run.canceled");
        expect(
          await s2.deps.db.select().from(schema.runs).where(eq(schema.runs.sourceMessageId, ucTrigger.id)),
        ).toHaveLength(1);
        expect(
          await s2.deps.db.select().from(schema.runs).where(eq(schema.runs.sourceMessageId, siTrigger.id)),
        ).toHaveLength(2);
        const [tfExecAfter] = await s2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regTermFail.run.id));
        expect(tfExecAfter?.reason).toBe("step_limit");
        expect(
          await s2.deps.db.select().from(schema.runs).where(eq(schema.runs.sourceMessageId, tfTrigger.id)),
        ).toHaveLength(1);
        expect(
          await s2.deps.db.select().from(schema.runs).where(eq(schema.runs.sourceMessageId, ncTrigger.id)),
        ).toHaveLength(2);

        // S6: Expired old-version DBOS workflow was canceled and forked onto `:f1`, which closed it
        // cleanly as `time_limit` rather than `recoverInterrupted` failing it as legacy `interrupted`!
        const [oldVerExecAfter] = await s2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regOldVer.run.id));
        expect(oldVerExecAfter?.status).toBe("failed");
        expect(oldVerExecAfter?.reason).toBe("time_limit");
        const [oldWfAfter] = await admin<{ status: string }[]>`
          select status from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid = ${routineWorkflowId(regOldVer.run.id)}
        `;
        const [forkedWfAfter] = await admin<{ status: string }[]>`
          select status from ${admin(DURABLE_SCHEMA)}.workflow_status where workflow_uuid = ${routineWorkflowId(regOldVer.run.id, 1)}
        `;
        expect(oldWfAfter?.status).toBe("CANCELLED");
        expect(forkedWfAfter?.status).toBe("SUCCESS");

        // Claimed v1 routine wrote a FILE (v1 target), NOT a channel message (v2 target)!
        const [vExecAfter] = await s2.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regVer.run.id));
        expect(vExecAfter?.summaryKey).toBe("routines.run.file");
        expect(String(vExecAfter?.summaryVars?.fileId ?? "")).toStartWith("file_");
        const chanTriggerMsgs = await s2.deps.db
          .select()
          .from(messages)
          .where(eq(messages.clientId, `routine:${regVer.run.id}`));
        expect(chanTriggerMsgs).toHaveLength(0);
        void modelCalls;
      } finally {
        await localSrv?.stop();
        await dbosSrv?.stop();
        await dbosSrv2?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "S4 expired debate-target routine enforces deadline & S5 rejected PENDING debate workflow recovers via retry and debateDeadlines sweep",
    async () => {
      const url = await testDatabaseUrl("vanr_w2e_s4_s5");
      const admin = postgres(url, { max: 2, onnotice: () => {} });
      let dbosSrv: RunningServer | null = null;
      let modelCalls = 0;

      try {
        dbosSrv = await startTestServer({
          env: { DATABASE_URL: url },
          engine: "dbos",
          modelProvider: makeDebateProvider((_agent, synth) => {
            modelCalls++;
            return synth
              ? JSON.stringify({ summary: "Recovered debate synthesis", decision: "Ship" })
              : debatePosition("Ship");
          }),
        });
        const s = dbosSrv;
        const ana = await signedIn(s, "Ana", "ana@w2e-s4s5.test");
        const { workspaceId } = await seedWorkspace(s, ana, "W2E S4 S5");
        const [agtA, agtB] = await s.deps.db
          .insert(agents)
          .values([
            {
              id: newId("agt"),
              workspaceId,
              name: "Ada",
              handle: "ada",
              role: "support",
              instructions: "",
              model: "claude-haiku-5-5",
              ownerUserId: ana.user.id,
              appearance: { color: "blue", eyes: "dot", adornment: "none" },
            },
            {
              id: newId("agt"),
              workspaceId,
              name: "Beto",
              handle: "beto",
              role: "support",
              instructions: "",
              model: "claude-haiku-5-5",
              ownerUserId: ana.user.id,
              appearance: { color: "green", eyes: "dot", adornment: "none" },
            },
          ])
          .returning();
        if (!agtA || !agtB) throw new Error("agent insert failed");

        // S4a: Expired old-version debate-target routine with NO committed debate -> MUST fail `time_limit`,
        // creating ZERO debates and making ZERO model calls!
        const debateRtn = await insertRoutine(s.deps, {
          workspaceId,
          active: true,
          createdBy: ana.user.id,
          author: { type: "person", id: ana.user.id },
          content: {
            name: "S4 Debate Routine",
            prompt: "Decide whether to ship",
            agentId: agtA.id,
            target: { kind: "debate", agentIds: [agtA.id, agtB.id], roundLimit: 1 },
            triggers: [{ kind: "webhook" }],
            policy: {
              missed: "once",
              missedWindowMin: 60,
              overlap: "skip",
              maxCostUsd: 2,
              maxSteps: 12,
              maxMinutes: 30,
              retries: 0,
              pauseAfterFailures: 3,
              alert: "dm",
              review: false,
            },
          },
        });
        const regExpired = await registerFire(s.deps, debateRtn.id, {
          trigger: "webhook",
          key: "s4-expired-1",
        });
        if (regExpired.duplicate) throw new Error("unexpected duplicate");
        const expiredStart = new Date(Date.now() - 50 * 60_000);
        const expiredDeadline = new Date(Date.now() - 20 * 60_000);
        await s.deps.db
          .update(routineExecutions)
          .set({ status: "running", startedAt: expiredStart, deadlineAt: expiredDeadline })
          .where(eq(routineExecutions.id, regExpired.run.id));
        await s.deps.db
          .update(routines)
          .set({ runningSince: expiredStart, runningUntil: expiredDeadline })
          .where(eq(routines.id, debateRtn.id));
        await admin`
          insert into ${admin(DURABLE_SCHEMA)}.workflow_status
            (workflow_uuid, status, name, class_name, config_name, authenticated_user, assumed_role, authenticated_roles, request, output, error, executor_id, created_at, updated_at, application_version, application_id)
          values
            (${routineWorkflowId(regExpired.run.id)}, 'PENDING', 'routine', '', '', '', '', '[]', '{}', null, null, 'test', ${expiredStart.getTime()}, ${expiredStart.getTime()}, 'v0-old', 'vanr-durable')
          on conflict (workflow_uuid) do nothing
        `;

        const callsBeforeS4a = modelCalls;
        await drainQueues(s.deps);
        await waitFor(async () => {
          const [exec] = await s.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regExpired.run.id));
          return exec?.status === "failed";
        });
        await s.deps.runtime.settle();

        const [s4aExec] = await s.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regExpired.run.id));
        expect(s4aExec?.status).toBe("failed");
        expect(s4aExec?.reason).toBe("time_limit");
        expect(s4aExec?.summaryKey).toBe("routines.run.time_limit");
        const s4aDebates = await s.deps.db
          .select()
          .from(debates)
          .where(eq(debates.id, `deb_${regExpired.run.id}`));
        expect(s4aDebates).toHaveLength(0);
        expect(modelCalls).toBe(callsBeforeS4a);

        // S4b: Expired old-version debate-target routine whose deterministic debate ALREADY committed ->
        // MUST recover `ok` with the existing debate instead of failing `time_limit` or duplicating!
        const regCommitted = await registerFire(s.deps, debateRtn.id, {
          trigger: "webhook",
          key: "s4-committed-1",
        });
        if (regCommitted.duplicate) throw new Error("unexpected duplicate");
        const preDebate = await openDebate(s.deps, {
          id: `deb_${regCommitted.run.id}`,
          workspaceId,
          title: "S4 Debate Routine",
          goal: "Decide whether to ship",
          agentIds: [agtA.id, agtB.id],
          roundLimit: 0,
          createdBy: { type: "agent", id: agtA.id },
          requesterUserId: ana.user.id,
          origin: { kind: "routine", agentId: agtA.id, routineId: debateRtn.id },
          deferAdvance: true,
        });
        await s.deps.db
          .update(routineExecutions)
          .set({ status: "running", startedAt: expiredStart, deadlineAt: expiredDeadline })
          .where(eq(routineExecutions.id, regCommitted.run.id));
        await s.deps.db
          .update(routines)
          .set({ runningSince: expiredStart, runningUntil: expiredDeadline })
          .where(eq(routines.id, debateRtn.id));
        await admin`
          insert into ${admin(DURABLE_SCHEMA)}.workflow_status
            (workflow_uuid, status, name, class_name, config_name, authenticated_user, assumed_role, authenticated_roles, request, output, error, executor_id, created_at, updated_at, application_version, application_id)
          values
            (${routineWorkflowId(regCommitted.run.id)}, 'PENDING', 'routine', '', '', '', '', '[]', '{}', null, null, 'test', ${expiredStart.getTime()}, ${expiredStart.getTime()}, 'v0-old', 'vanr-durable')
          on conflict (workflow_uuid) do nothing
        `;
        await drainQueues(s.deps);
        await waitFor(async () => {
          const [exec] = await s.deps.db
            .select()
            .from(routineExecutions)
            .where(eq(routineExecutions.id, regCommitted.run.id));
          const [deb] = await s.deps.db.select().from(debates).where(eq(debates.id, preDebate.id));
          return exec?.status === "ok" && deb?.status === "done";
        });
        await s.deps.runtime.settle();
        const [s4bExec] = await s.deps.db
          .select()
          .from(routineExecutions)
          .where(eq(routineExecutions.id, regCommitted.run.id));
        expect(s4bExec?.status).toBe("ok");
        expect(s4bExec?.summaryVars?.debateId).toBe(preDebate.id);

        // S5a: Open debate WITHOUT a deadline whose real `PENDING` workflow rejects while an advance is queued,
        // and stays in `ERROR` after `advanceDurable`'s bounded retry -> the VERY NEXT `debateDeadlines` sweep
        // MUST fork & conclude it!
        const s5SweepDeb = await openDebate(s.deps, {
          workspaceId,
          title: "S5 Sweep No-Deadline Debate",
          goal: "Should we enable S5 sweep recovery?",
          agentIds: [agtA.id, agtB.id],
          roundLimit: 0,
          createdBy: { type: "person", id: ana.user.id },
          requesterUserId: ana.user.id,
          origin: { kind: "manual" },
          deferAdvance: true,
        });
        expect(s5SweepDeb.deadline).toBeNull();

        const origComplete = s.deps.runtime.complete;
        const origRetrieve = DBOS.retrieveWorkflow;
        const waitEntered = new Map<string, () => void>();
        const waitForGetResult = (wfId: string, label: string) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const entered = new Promise<void>((resolve) => {
            waitEntered.set(wfId, resolve);
          });
          return Promise.race([
            entered,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`${label}: timed out waiting for getResult()`)),
                10_000,
              );
            }),
          ]).finally(() => {
            if (timer) clearTimeout(timer);
            waitEntered.delete(wfId);
          });
        };
        const awaitGateEntry = async (
          entered: Promise<void>,
          wfHandle: { getResult(): Promise<string> },
          label: string,
        ) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              entered,
              wfHandle.getResult().then(
                (v) => {
                  throw new Error(`${label}: workflow settled (${v}) before hitting fault gate`);
                },
                (err) => {
                  throw new Error(`${label}: workflow rejected before hitting fault gate: ${String(err)}`);
                },
              ),
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () => reject(new Error(`${label}: timed out waiting for fault gate`)),
                  10_000,
                );
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        };

        let sweepEntered!: () => void;
        const sweepInPending = new Promise<void>((r) => {
          sweepEntered = r;
        });
        let releaseSweepFault!: () => void;
        const sweepGate = new Promise<void>((r) => {
          releaseSweepFault = r;
        });
        let sweepFaultActive = true;
        let sweepFirstSeen = false;
        let retryEntered!: () => void;
        const retryInPending = new Promise<void>((r) => {
          retryEntered = r;
        });
        let releaseRetryFault!: () => void;
        const retryGate = new Promise<void>((r) => {
          releaseRetryFault = r;
        });
        let retryFaultActive = true;
        let retryFirstSeen = false;
        let s5RetryDebId = "";
        const oneShotFailDebateIds = new Set<string>();

        DBOS.retrieveWorkflow = ((wfId: string) => {
          const handle = origRetrieve.call(DBOS, wfId);
          const origGetResult = handle.getResult.bind(handle);
          handle.getResult = () => {
            const p = origGetResult();
            waitEntered.get(wfId)?.();
            waitEntered.delete(wfId);
            return p;
          };
          return handle;
        }) as typeof DBOS.retrieveWorkflow;

        s.deps.runtime.complete = async (req) => {
          if (req.debateId === s5SweepDeb.id && sweepFaultActive) {
            if (!sweepFirstSeen) {
              sweepFirstSeen = true;
              sweepEntered();
            }
            await sweepGate;
            throw new Error("simulated transient DBOS workflow crash (S5 sweep)");
          }
          if (req.debateId === s5RetryDebId && retryFaultActive) {
            if (!retryFirstSeen) {
              retryFirstSeen = true;
              retryEntered();
            }
            await retryGate;
            throw new Error("simulated one-shot workflow rejection (S5 retry)");
          }
          if (req.debateId && oneShotFailDebateIds.has(req.debateId)) {
            throw new Error(`simulated one-time DB error for ${req.debateId}`);
          }
          return origComplete.call(s.deps.runtime, req);
        };

        try {
          const sweepWfId = debateWorkflowId(s5SweepDeb.id);
          const sweepHandle = await DBOS.startWorkflow(registerDebateWorkflow(), {
            workflowID: sweepWfId,
          })(s5SweepDeb.id);
          await awaitGateEntry(sweepInPending, sweepHandle, "S5a sweep");
          // Queue an advance while the real DBOS workflow is `PENDING` and wait until `advanceDurable`
          // actually enters `getResult()` before releasing the fault.
          const sweepWaitEntered = waitForGetResult(sweepWfId, "S5a sweep");
          scheduleAdvance(s.deps, s5SweepDeb.id);
          scheduleAdvance(s.deps, s5SweepDeb.id);
          await sweepWaitEntered;
          releaseSweepFault();
          await sweepHandle.getResult().catch(() => {});
          await s.deps.runtime.settle();

          // Debate has no deadline, remained open, and its latest workflow is in `ERROR`.
          const [sweepBefore] = await s.deps.db.select().from(debates).where(eq(debates.id, s5SweepDeb.id));
          expect(sweepBefore?.status).toBe("open");
          expect(sweepBefore?.deadline).toBeNull();
          const sweepWfsBefore = await admin<{ workflow_uuid: string; status: string }[]>`
            select workflow_uuid, status from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid = ${sweepWfId}
               or workflow_uuid like ${`${sweepWfId}:f%`}
            order by created_at asc
          `;
          expect(sweepWfsBefore.at(-1)?.status).toBe("ERROR");

          // Clear fault and run ONE `debateDeadlines` sweep -> MUST fork & conclude `s5SweepDeb`!
          sweepFaultActive = false;
          await debateDeadlines(s.deps);
          await waitFor(async () => {
            const [row] = await s.deps.db.select().from(debates).where(eq(debates.id, s5SweepDeb.id));
            return row?.status === "done";
          });
          await s.deps.runtime.settle();
          const sweepWfsAfter = await admin<{ workflow_uuid: string; status: string }[]>`
            select workflow_uuid, status from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid = ${sweepWfId}
               or workflow_uuid like ${`${sweepWfId}:f%`}
            order by created_at asc
          `;
          expect(sweepWfsAfter.at(-1)?.status).toBe("SUCCESS");
          expect(sweepWfsAfter.length).toBeGreaterThan(sweepWfsBefore.length);

          // S5b: Single rejection on a real `PENDING` workflow while an advance is queued ->
          // `advanceDurable` rechecks `debateNeedsAction`, backs off once, forks `:f1`, and concludes it!
          const s5RetryDeb = await openDebate(s.deps, {
            workspaceId,
            title: "S5 Immediate Retry Debate",
            goal: "Should advanceDurable retry once after rejected wait?",
            agentIds: [agtA.id, agtB.id],
            roundLimit: 0,
            createdBy: { type: "person", id: ana.user.id },
            requesterUserId: ana.user.id,
            origin: { kind: "manual" },
            deferAdvance: true,
          });
          s5RetryDebId = s5RetryDeb.id;
          const retryWfId = debateWorkflowId(s5RetryDeb.id);
          const retryHandle = await DBOS.startWorkflow(registerDebateWorkflow(), {
            workflowID: retryWfId,
          })(s5RetryDeb.id);
          await awaitGateEntry(retryInPending, retryHandle, "S5b retry");
          const retryWaitEntered = waitForGetResult(retryWfId, "S5b retry");
          scheduleAdvance(s.deps, s5RetryDeb.id);
          await retryWaitEntered;
          retryFaultActive = false;
          releaseRetryFault();
          await retryHandle.getResult().catch(() => {});
          await waitFor(async () => {
            const [row] = await s.deps.db.select().from(debates).where(eq(debates.id, s5RetryDeb.id));
            return row?.status === "done";
          });
          await s.deps.runtime.settle();
          const [retryF1] = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid = ${debateWorkflowId(s5RetryDeb.id, 1)}
          `;
          expect(retryF1?.status).toBe("SUCCESS");

          // S5c: Paginated, cursor-rotating `debateDeadlines` sweep MUST NOT starve behind >=20 (or >100)
          // older parked `human_turn` debates!
          const parkedAt = new Date(Date.now() - 60 * 60_000);
          const parkedIds = Array.from(
            { length: 105 },
            (_, i) => `deb_000_parked_${String(i).padStart(3, "0")}`,
          );
          await s.deps.db.insert(debates).values(
            parkedIds.map((id, i) => ({
              id,
              workspaceId,
              title: `Parked human_turn ${i}`,
              goal: "Waiting for Ana",
              status: "open" as const,
              phase: "human_turn" as const,
              round: 0,
              roundLimit: 0,
              format: "decision" as const,
              deadline: null,
              createdBy: { type: "person" as const, id: ana.user.id },
              requesterUserId: ana.user.id,
              leadUserId: ana.user.id,
              agentIds: [],
              userIds: [ana.user.id],
              speakers: [{ type: "person" as const, id: ana.user.id }],
              leadAgentId: null,
              pendingSpeakers: [{ type: "person" as const, id: ana.user.id }],
              origin: { kind: "manual" },
              options: [],
              pseudonyms: {},
              createdAt: parkedAt,
              updatedAt: parkedAt,
            })),
          );
          const parkedWfIds = parkedIds.map((id) => debateWorkflowId(id));
          await admin`
            insert into ${admin(DURABLE_SCHEMA)}.workflow_status
              (workflow_uuid, status, name, class_name, config_name, authenticated_user, assumed_role, authenticated_roles, request, output, error, executor_id, created_at, updated_at, application_version, application_id)
            select
              wf_id, 'SUCCESS', 'debate', '', '', '', '', '[]', '{}', null, null, 'test',
              ${parkedAt.getTime()}, ${parkedAt.getTime()}, ${durableVersion()}, 'vanr-durable'
            from unnest(${parkedWfIds}::text[]) as wf_id
            on conflict (workflow_uuid) do nothing
          `;

          // Debate #1 at keyset position 27 (behind 26 older parked `human_turn` debates) -> recovered on Tick 1!
          const midDeb = await openDebate(s.deps, {
            id: "deb_000_parked_025_err",
            workspaceId,
            title: "S5 Mid Starvation Debate",
            goal: "Recover past 25 parked human_turn debates on Tick 1",
            agentIds: [agtA.id],
            roundLimit: 0,
            createdBy: { type: "person", id: ana.user.id },
            requesterUserId: ana.user.id,
            origin: { kind: "manual" },
            deferAdvance: true,
          });
          // Debate #2 at keyset position 107 (past MAX_INSPECT_PER_TICK=100 parked debates) -> recovered on Tick 2 via cursor rotation!
          const lateDeb = await openDebate(s.deps, {
            id: "deb_zzz_s5_late_err",
            workspaceId,
            title: "S5 Late Cursor Rotation Debate",
            goal: "Recover past 105 parked human_turn debates on Tick 2 via cursor rotation",
            agentIds: [agtA.id],
            roundLimit: 0,
            createdBy: { type: "person", id: ana.user.id },
            requesterUserId: ana.user.id,
            origin: { kind: "manual" },
            deferAdvance: true,
          });

          oneShotFailDebateIds.add(midDeb.id);
          oneShotFailDebateIds.add(lateDeb.id);
          const midFail = await DBOS.startWorkflow(registerDebateWorkflow(), {
            workflowID: debateWorkflowId(midDeb.id),
          })(midDeb.id);
          const lateFail = await DBOS.startWorkflow(registerDebateWorkflow(), {
            workflowID: debateWorkflowId(lateDeb.id),
          })(lateDeb.id);
          await expect(midFail.getResult()).rejects.toThrow(`simulated one-time DB error for ${midDeb.id}`);
          await expect(lateFail.getResult()).rejects.toThrow(`simulated one-time DB error for ${lateDeb.id}`);
          oneShotFailDebateIds.clear();

          // Tick 1: scans first MAX_INSPECT_PER_TICK (100) open debates -> recovers `midDeb` (past 26 older parked debates) while bounding work!
          const origListWorkflows = DBOS.listWorkflows;
          let activeTickIds: Set<string> | null = null;
          const tick1Inspected = new Set<string>();
          const tick2Inspected = new Set<string>();
          DBOS.listWorkflows = (async (input) => {
            const prefix = input.workflow_id_prefix;
            if (activeTickIds && typeof prefix === "string" && prefix.startsWith("deb:")) {
              activeTickIds.add(prefix);
            }
            return origListWorkflows.call(DBOS, input);
          }) as typeof DBOS.listWorkflows;
          try {
            activeTickIds = tick1Inspected;
            await debateDeadlines(s.deps);
            activeTickIds = null;
            expect(tick1Inspected.size).toBe(100);
            expect(tick1Inspected.has(debateWorkflowId(midDeb.id))).toBe(true);
            expect(tick1Inspected.has(debateWorkflowId(lateDeb.id))).toBe(false);
            await waitFor(async () => {
              const [row] = await s.deps.db.select().from(debates).where(eq(debates.id, midDeb.id));
              return row?.status === "done";
            });
            await s.deps.runtime.settle();
            const [lateAfterTick1] = await s.deps.db.select().from(debates).where(eq(debates.id, lateDeb.id));
            expect(lateAfterTick1?.status).toBe("open");

            // Tick 2: rotates past cursor 100 -> reaches, forks, and concludes `lateDeb`!
            activeTickIds = tick2Inspected;
            await debateDeadlines(s.deps);
            activeTickIds = null;
            expect(tick2Inspected.has(debateWorkflowId(lateDeb.id))).toBe(true);
            await waitFor(async () => {
              const [row] = await s.deps.db.select().from(debates).where(eq(debates.id, lateDeb.id));
              return row?.status === "done";
            });
            await s.deps.runtime.settle();
          } finally {
            DBOS.listWorkflows = origListWorkflows;
          }

          const [midF1] = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid = ${debateWorkflowId(midDeb.id, 1)}
          `;
          const [lateF1] = await admin<{ status: string }[]>`
            select status from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid = ${debateWorkflowId(lateDeb.id, 1)}
          `;
          expect(midF1?.status).toBe("SUCCESS");
          expect(lateF1?.status).toBe("SUCCESS");
          const parkedForks = await admin<{ workflow_uuid: string }[]>`
            select workflow_uuid from ${admin(DURABLE_SCHEMA)}.workflow_status
            where workflow_uuid like 'deb:deb_000_parked_%:f%'
              and workflow_uuid not like 'deb:deb_000_parked_025_err:%'
          `;
          expect(parkedForks).toHaveLength(0);
        } finally {
          releaseSweepFault();
          releaseRetryFault();
          DBOS.retrieveWorkflow = origRetrieve;
          s.deps.runtime.complete = origComplete;
        }
      } finally {
        await dbosSrv?.stop();
        await admin.end({ timeout: 5 });
      }
    },
    2 * SERVER_TEST_MS,
  );
});
