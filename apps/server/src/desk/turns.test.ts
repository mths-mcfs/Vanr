import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Db, schema } from "@vanr/engine/db";
import {
  ModelError,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
  type Usage,
} from "@vanr/engine/models/types";
import { and, asc, eq, sql } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk } from "../../test/desk-kit";
import { deskWorld } from "../../test/desk-runtime-scenarios";
import { SERVER_TEST_MS, settle, startTestServer } from "../../test/harness";
import {
  bindDeskRuntime,
  type DeskModelPort,
  resetDeskRuntimeForTest,
  saveDeskOutcome,
} from "../integrations/desk-compiler";
import type { RunningServer } from "../server";
import { persistAndAdmitInboundMessage } from "./admission";
import { processDueDeskTurns } from "./turn-worker";
import { claimNextDeskTurn, configureDeskTurnLimitsForTest } from "./turns";

const { deskTurnAttempts, deskTurns, domainEvents, externalConversations: convs } = schema;

const sent: string[] = [];
const okFetch: typeof fetch = Object.assign(
  async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return Response.json({ ok: true });
  },
  { preconnect: () => {} },
);

const BASE_USAGE: Usage = {
  inputTokens: 100,
  cachedTokens: 20,
  cacheWriteTokens: 10,
  cacheWrite1hTokens: 10,
  outputTokens: 25,
};

function failingPort(
  plan: Array<"ok" | { code: ModelError["code"]; msg: string }>,
  replyText = "Recovered reply",
): { port: DeskModelPort; calls: () => number } {
  let calls = 0;
  const provider: ModelProvider = {
    kind: "anthropic",
    keySource: "workspace",
    async *stream(_req: ModelRequest): AsyncIterable<ModelEvent> {
      const step = plan[Math.min(calls, plan.length - 1)] ?? "ok";
      calls++;
      if (step !== "ok") {
        throw new ModelError(step.code, step.msg);
      }
      yield {
        type: "turn",
        content: [{ type: "text", text: replyText }],
        raw: null,
        stop: "end_turn",
        usage: BASE_USAGE,
      };
    },
  };
  return {
    port: {
      resolve: async () => ({ provider, model: "claude-haiku-5-5", test: true }),
    },
    calls: () => calls,
  };
}

describe("durable desk_turns & desk_turn_attempts", () => {
  let server: RunningServer;
  let model: ScriptedDesk;

  beforeAll(async () => {
    server = await startTestServer({
      fetchExternal: okFetch,
      env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
    });
    model = scriptedDesk();
    bindDeskRuntime(server.deps, { model: model.port });
  }, SERVER_TEST_MS);

  afterAll(async () => {
    configureDeskTurnLimitsForTest();
    resetDeskRuntimeForTest(server.deps);
    await server?.stop();
  }, SERVER_TEST_MS);

  test(
    "recovers a committed inbound turn cold via processDueDeskTurns after a simulated post-commit crash",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";
      const persisted = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `crash-msg-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Crash Victim",
          body: `[[lead:name=Carlos]] [[reply:Recovered after crash ${world.tag}]]`,
          preview: "Crash recovery",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      expect(persisted.kind).toBe("created");
      if (persisted.kind !== "created") throw new Error("expected created");
      expect(persisted.admissionStatus).toBe("eligible");
      expect(persisted.msg.inboundSeq).toBe(1);
      expect(persisted.turn?.status).toBe("pending");

      const processed = await processDueDeskTurns(server.deps, {
        conversationId: persisted.conv.id,
      });
      await settle(server);
      expect(processed).toBe(1);

      const out = await world.outbound(persisted.conv.id);
      expect(out.map((m) => m.body)).toEqual([`Recovered after crash ${world.tag}`]);

      const turnId = persisted.turn?.id;
      if (!turnId) throw new Error("expected turn id");
      const [turn] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, turnId));
      expect(turn?.status).toBe("done");
      expect(turn?.outcomeKind).toBe("replied");
      expect(turn?.claimToken).toBeNull();

      const attempts = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, turnId));
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.status).toBe("ok");
      expect(attempts[0]?.inputTokens).toBeGreaterThan(0);
      expect(attempts[0]?.outputTokens).toBeGreaterThan(0);
      expect(attempts[0]?.messageIdsJson).toEqual([persisted.msg.id]);
      expect(attempts[0]?.toolCallsJson).toEqual([{ tool: "save_lead_field", ok: true }]);
      expect(JSON.stringify(attempts[0])).not.toContain("Recovered after crash");
    },
    SERVER_TEST_MS,
  );

  test(
    "46-photo rate-limited burst does not increment wanted_seq or fence the admitted turn",
    async () => {
      const world = await deskWorld(server, model, {
        debounceMs: 250,
        deskConfig: {
          debounceMs: 250,
          openPolicy: { maxMessagesPerContactPerMin: 5, maxNewContactsPerDay: 50 },
        },
      });
      expect((await world.patch({ audienceMode: "open" })).status).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = `551188${world.tag.slice(-6).replace(/\D/g, "1")}01`;

      let cid = "";
      for (let i = 1; i <= 46; i++) {
        const res = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `album-${world.tag}-${i}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "Album Sender",
            body: i === 5 ? `[[reply:One reply for the album ${world.tag}]]` : `Photo ${i}`,
            preview: `Photo ${i}`,
            attachments: [],
            meta: { source: `external:uazapi:${bridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: server.deps.now(),
          }),
        );
        expect(res.kind).toBe("created");
        if (res.kind !== "created") throw new Error("expected created");
        cid = res.conv.id;
        expect(res.msg.inboundSeq).toBe(i);
        expect(res.admissionStatus).toBe(i <= 5 ? "eligible" : "rate_limited");
      }

      const [turnBefore] = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.conversationId, cid));
      if (!turnBefore) throw new Error("expected turnBefore");
      expect(turnBefore.firstInboundSeq).toBe(1);
      expect(turnBefore.wantedSeq).toBe(5);

      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, turnBefore.id));

      const processed = await processDueDeskTurns(server.deps, { conversationId: cid });
      await settle(server);
      expect(processed).toBe(1);

      const out = await world.outbound(cid);
      expect(out.map((m) => m.body)).toEqual([`One reply for the album ${world.tag}`]);

      const [turnAfter] = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.id, turnBefore.id));
      expect(turnAfter?.status).toBe("done");
      expect(turnAfter?.claimedSeq).toBe(5);

      const [attempt] = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, turnBefore.id));
      expect(attempt?.messageIdsJson).toHaveLength(5);
    },
    SERVER_TEST_MS,
  );

  test(
    "anti-starvation freezes the running batch past max_wait_at and opens a follow-up turn for newer messages",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const hold = `anti-starve-${world.tag}`;
      const first = await world.post(`[[hold:${hold}]] [[reply:First frozen batch]]`);
      await model.held(hold);
      const cid = first.body.conversationId as string;

      await server.deps.db
        .update(deskTurns)
        .set({ maxWaitAt: sql`clock_timestamp() - interval '5 seconds'` })
        .where(eq(deskTurns.conversationId, cid));

      const second = await world.post("[[reply:Follow up batch]]");
      expect(second.status).toBe(202);

      model.release(hold);
      await settle(server);

      const out = await world.outbound(cid);
      expect(out.map((m) => m.body)).toEqual(["First frozen batch", "Follow up batch"]);

      const turns = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.conversationId, cid))
        .orderBy(asc(deskTurns.firstInboundSeq));
      expect(turns).toHaveLength(2);
      expect(turns.map((t) => [t.firstInboundSeq, t.claimedSeq, t.status])).toEqual([
        [1, 1, "done"],
        [2, 2, "done"],
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "retries transient overloaded errors with bounded backoff and escalates bad_request after 1 retry",
    async () => {
      configureDeskTurnLimitsForTest({
        transientBackoffBaseMs: 10,
        transientBackoffMaxMs: 20,
        fatalRetryDelayMs: 10,
        maxFatalRetries: 1,
      });
      try {
        const transient = failingPort(
          [{ code: "overloaded", msg: "busy" }, "ok"],
          "Succeeded after transient retry",
        );
        bindDeskRuntime(server.deps, { model: transient.port });
        const w1 = await deskWorld(server, model, { debounceMs: 0 });
        const r1 = await w1.post("Hello transient");
        await settle(server);
        expect(transient.calls()).toBe(2);
        expect((await w1.outbound(r1.body.conversationId as string)).map((m) => m.body)).toEqual([
          "Succeeded after transient retry",
        ]);
        const [t1] = await server.deps.db
          .select()
          .from(deskTurns)
          .where(eq(deskTurns.conversationId, r1.body.conversationId as string));
        if (!t1) throw new Error("expected t1");
        expect(t1.status).toBe("done");
        const a1 = await server.deps.db
          .select()
          .from(deskTurnAttempts)
          .where(eq(deskTurnAttempts.turnId, t1.id))
          .orderBy(asc(deskTurnAttempts.attemptNo));
        expect(a1.map((a) => [a.status, a.errorCode])).toEqual([
          ["retryable_error", "overloaded"],
          ["ok", null],
        ]);

        const fatal = failingPort([
          { code: "bad_request", msg: "bad payload 1" },
          { code: "bad_request", msg: "bad payload 2" },
        ]);
        bindDeskRuntime(server.deps, { model: fatal.port });
        const w2 = await deskWorld(server, model, { debounceMs: 0 });
        const r2 = await w2.post("Hello bad request");
        await settle(server);
        expect(fatal.calls()).toBe(2);
        const cid2 = r2.body.conversationId as string;
        const [t2] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.conversationId, cid2));
        if (!t2) throw new Error("expected t2");
        expect(t2.status).toBe("escalated");
        expect(t2.lastErrorCode).toBe("bad_request");
        const a2 = await server.deps.db
          .select()
          .from(deskTurnAttempts)
          .where(eq(deskTurnAttempts.turnId, t2.id))
          .orderBy(asc(deskTurnAttempts.attemptNo));
        expect(a2.map((a) => [a.status, a.errorCode])).toEqual([
          ["retryable_error", "bad_request"],
          ["fatal_error", "bad_request"],
        ]);
        const handoffs = await server.deps.db
          .select()
          .from(domainEvents)
          .where(
            and(
              eq(domainEvents.workspaceId, w2.workspaceId),
              eq(domainEvents.type, "desk.handoff_requested"),
              eq(domainEvents.subjectId, cid2),
            ),
          );
        expect(handoffs).toHaveLength(1);
        const [conv2] = await server.deps.db.select().from(convs).where(eq(convs.id, cid2));
        expect([conv2?.status, conv2?.autoReplyOverride]).toEqual(["pending", "inherit"]);
      } finally {
        configureDeskTurnLimitsForTest();
        bindDeskRuntime(server.deps, { model: model.port });
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "escalates expired auto_reply_deadline_at turns instead of replying or silently dropping",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";
      const persisted = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `deadline-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Outage Contact",
          body: "[[reply:Too late]]",
          preview: "Too late",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (persisted.kind !== "created" || !persisted.turn) throw new Error("expected turn");

      await server.deps.db
        .update(deskTurns)
        .set({
          availableAt: sql`clock_timestamp() - interval '1 second'`,
          autoReplyDeadlineAt: sql`clock_timestamp() - interval '1 second'`,
        })
        .where(eq(deskTurns.id, persisted.turn.id));

      await processDueDeskTurns(server.deps, { conversationId: persisted.conv.id });
      await settle(server);

      expect(await world.outbound(persisted.conv.id)).toHaveLength(0);
      const [turn] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, persisted.turn.id));
      expect(turn?.status).toBe("escalated");
      expect(turn?.lastErrorCode).toBe("auto_reply_deadline_exceeded");
      const handoffs = await world.events("desk.handoff_requested");
      expect(handoffs).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "persists admission_status for unauthenticated email and blocked senders without creating turns",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      expect((await world.patch({ audienceMode: "open", blocklist: ["5511999998888"] })).status).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");

      const unauth = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `unauth-${world.tag}`,
          externalKey: `email-unauth:${world.tag}`,
          contactHandle: "spoof@example.com",
          contactName: "Spoof",
          body: "Reset password",
          preview: "Reset password",
          attachments: [],
          meta: { source: `external:email_imap:${bridge.id}:spoof@example.com` },
          target: "spoof@example.com",
          isGroup: false,
          requireSenderAuth: true,
          senderAuthenticated: false,
          now: server.deps.now(),
        }),
      );
      expect(unauth.kind).toBe("created");
      if (unauth.kind !== "created") throw new Error("expected created");
      expect(unauth.admissionStatus).toBe("unauthenticated");
      expect(unauth.turn).toBeNull();

      const blocked = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `blocked-${world.tag}`,
          externalKey: "chat:5511999998888",
          contactHandle: "5511999998888",
          contactName: "Blocked",
          body: "Spam",
          preview: "Spam",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:5511999998888` },
          target: "5511999998888",
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      expect(blocked.kind).toBe("created");
      if (blocked.kind !== "created") throw new Error("expected created");
      expect(blocked.admissionStatus).toBe("blocked");
      expect(blocked.turn).toBeNull();

      const turns = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.bridgeId, bridge.id));
      expect(turns).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "expired lease fences stale worker commit while fresh claim commits once",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";
      const persisted = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `lease-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Lease Test",
          body: "Hello",
          preview: "Hello",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (persisted.kind !== "created" || !persisted.turn) throw new Error("expected turn");

      const claimA = await claimNextDeskTurn(server.deps.db, {
        turnId: persisted.turn.id,
        skipPrecheck: true,
      });
      if (!claimA?.claimToken) throw new Error("expected claimA");

      await server.deps.db
        .update(deskTurns)
        .set({ leaseUntil: sql`clock_timestamp() - interval '60 seconds'` })
        .where(eq(deskTurns.id, claimA.id));

      const claimB = await claimNextDeskTurn(server.deps.db, {
        turnId: persisted.turn.id,
        skipPrecheck: true,
      });
      if (!claimB?.claimToken) throw new Error("expected claimB");
      expect(claimB.claimToken).not.toBe(claimA.claimToken);
      expect(claimB.attempts).toBe(2);

      const snap = {
        workspaceId: world.workspaceId,
        bridgeId: bridge.id,
        version: bridge.version,
        epoch: bridge.destinationEpoch,
        sectorId: world.sectorId,
        conversationId: persisted.conv.id,
      };
      const outTarget = { sectorName: "Sales", target: phone, isGroup: false };

      const staleSave = await saveDeskOutcome(server.deps, {
        snap,
        out: outTarget,
        batch: [persisted.msg],
        result: { outcome: { kind: "replied", text: "Stale worker reply" }, leadFields: {} },
        processIds: new Map(),
        turn: {
          turnId: claimA.id,
          claimToken: claimA.claimToken,
          claimedSeq: claimA.claimedSeq ?? 1,
          automationGeneration: claimA.automationGeneration,
          quietMs: 0,
        },
      });
      expect(staleSave).toEqual({ kind: "fenced", reason: "ownership_lost" });

      const freshSave = await saveDeskOutcome(server.deps, {
        snap,
        out: outTarget,
        batch: [persisted.msg],
        result: { outcome: { kind: "replied", text: "Fresh worker reply" }, leadFields: {} },
        processIds: new Map(),
        turn: {
          turnId: claimB.id,
          claimToken: claimB.claimToken,
          claimedSeq: claimB.claimedSeq ?? 1,
          automationGeneration: claimB.automationGeneration,
          quietMs: 0,
        },
      });
      expect(freshSave.kind).toBe("saved");
      expect((await world.outbound(persisted.conv.id)).map((m) => m.body)).toEqual(["Fresh worker reply"]);
    },
    SERVER_TEST_MS,
  );
});
