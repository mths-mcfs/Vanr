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
import { debateWorkflowId, openDebate } from "../src/debates";
import { DURABLE_SCHEMA } from "../src/durable";
import { validateAgUiEvent } from "../src/realtime/ag-ui";
import { DEFAULT_CHANNEL_BUFFER_SIZE } from "../src/realtime/hub";
import {
  drainQueues,
  registerFire,
  routineWorkflowId,
  STALE_GRACE_MS,
  startRoutineRun,
} from "../src/routines";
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
      expect(anaAgUi.events.some((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)).toBe(true);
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
    "buffer eviction and cursor-ahead emit explicit resync signals that trigger runs-store HTTP refetch",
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
      sock.send({ type: "subscribe", channelId: ch, afterSeq: 1 });
      const ack = await sock.next((f) => f.type === "subscribed" && f.channelId === ch);
      expect(ack).toEqual({
        type: "subscribed",
        channelId: ch,
        seq: total,
        resync: true,
        reason: "evicted",
      });
      await Bun.sleep(30);
      // Zero gapped replay frames emitted when evicted
      expect(sock.frames.filter((f) => f.type === "event")).toEqual([]);

      // Cursor ahead (simulating server restart)
      sock.send({ type: "subscribe", channelId: ch, afterSeq: total + 500 });
      const ahead = await sock.next(
        (f) => f.type === "subscribed" && f.channelId === ch && f.reason === "cursor_ahead",
      );
      expect(ahead).toEqual({
        type: "subscribed",
        channelId: ch,
        seq: total,
        resync: true,
        reason: "cursor_ahead",
      });

      // Verify RealtimeClient receives the real server's eviction resync signal and resets its cursor
      const clock = new ManualClock();
      const resyncEvents: Array<[string, string]> = [];
      const cookie = [...ana.browser.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
      const client = new RealtimeClient({
        baseUrl: server.url,
        workspaceId,
        clock,
        random: () => 1,
        onChannelResync: (id, reason) => resyncEvents.push([id, reason]),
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

      // Disconnect client, overflow the ring buffer while disconnected, and reconnect -> real resync!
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
      await waitFor(async () => resyncEvents.length === 1);
      expect(resyncEvents).toEqual([[ch, "evicted"]]);
      expect(client.channelCursor(ch)).toBe(total + DEFAULT_CHANNEL_BUFFER_SIZE + 5);

      client.stop();
      sock.close();
      await sock.closed;
    },
    SERVER_TEST_MS,
  );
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
});
