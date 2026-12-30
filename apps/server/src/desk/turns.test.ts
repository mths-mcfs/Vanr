import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { batchIdempotencyKey, DeskToolset, runDeskTurn } from "@vanr/desk-runtime";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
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
import { takeOpenSenderRateLimitWithCount } from "../integrations/desk-audience";
import {
  receiveDeskWebhook,
  rotateDeskBridgeSecret,
  toDeskConversation,
  toDeskMessage,
} from "../integrations/desk-bridges";
import {
  bindDeskRuntime,
  type DeskModelPort,
  GrantRevoked,
  resetDeskRuntimeForTest,
  saveDeskOutcome,
} from "../integrations/desk-compiler";
import type { RunningServer } from "../server";
import {
  finalizePendingAdmissionInTx,
  persistAndAdmitInboundMessage,
  recoverPendingAdmissions,
} from "./admission";
import { persistInboundConversationMessage } from "./delivery";
import { handleDeskTurnExecutionError, settleFencedDeskTurn } from "./turn-errors";
import { processDueDeskTurns } from "./turn-worker";
import {
  cancelClaimedDeskTurn,
  claimNextDeskTurn,
  configureDeskTurnLimitsForTest,
  countDeskTurnErrorAttempts,
  recordDeskTurnAttempt,
  renewDeskTurnLease,
  requeueDeskTurn,
} from "./turns";

const {
  deskTurnAttempts,
  deskTurns,
  domainEvents,
  externalConversations: convs,
  externalMessages: msgs,
} = schema;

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

      const snap = {
        workspaceId: world.workspaceId,
        bridgeId: bridge.id,
        version: bridge.version,
        epoch: bridge.destinationEpoch,
        sectorId: world.sectorId,
        conversationId: persisted.conv.id,
      };
      const outTarget = { sectorName: "Sales", target: phone, isGroup: false };

      const unreclaimedSave = await saveDeskOutcome(server.deps, {
        snap,
        out: outTarget,
        batch: [persisted.msg],
        result: { outcome: { kind: "replied", text: "Unreclaimed stale reply" }, leadFields: {} },
        processIds: new Map(),
        turn: {
          turnId: claimA.id,
          claimToken: claimA.claimToken,
          claimedSeq: claimA.claimedSeq ?? 1,
          automationGeneration: claimA.automationGeneration,
          quietMs: 0,
        },
      });
      expect(unreclaimedSave).toEqual({ kind: "fenced", reason: "ownership_lost" });

      const claimB = await claimNextDeskTurn(server.deps.db, {
        turnId: persisted.turn.id,
        skipPrecheck: true,
      });
      if (!claimB?.claimToken) throw new Error("expected claimB");
      expect(claimB.claimToken).not.toBe(claimA.claimToken);
      expect(claimB.attempts).toBe(2);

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

  test(
    "repeated configuration_error on compatible bridge edit stays waiting_config",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";
      const persisted = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `cfg-err-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Config Test",
          body: "Hi",
          preview: "Hi",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (persisted.kind !== "created" || !persisted.turn) throw new Error("expected turn");
      const cfgOutcome = {
        kind: "configuration_error" as const,
        state: "waiting_config" as const,
        code: "prefix_too_large" as const,
        summary: "Prefix too large",
        tokens: 20_000,
        limit: 10_000,
        text: null,
      };
      const outTarget = { sectorName: "Sales", target: phone, isGroup: false };

      const claim1 = await claimNextDeskTurn(server.deps.db, {
        turnId: persisted.turn.id,
        skipPrecheck: true,
      });
      if (!claim1?.claimToken) throw new Error("expected claim1");
      const saved1 = await saveDeskOutcome(server.deps, {
        snap: {
          workspaceId: world.workspaceId,
          bridgeId: bridge.id,
          version: bridge.version,
          epoch: bridge.destinationEpoch,
          sectorId: world.sectorId,
          conversationId: persisted.conv.id,
        },
        out: outTarget,
        batch: [persisted.msg],
        result: { outcome: cfgOutcome, leadFields: {} },
        processIds: new Map(),
        turn: {
          turnId: claim1.id,
          claimToken: claim1.claimToken,
          claimedSeq: claim1.claimedSeq ?? 1,
          automationGeneration: claim1.automationGeneration,
          quietMs: 0,
        },
      });
      expect(saved1.kind).toBe("saved");

      const hugeFaq = {
        compileExternalFaqPackage: async (inp: { workspaceId: string; sectorId: string }) => ({
          workspaceId: inp.workspaceId,
          sectorId: inp.sectorId,
          compiledAt: server.deps.now(),
          pageIds: [],
          text: `## Huge\n${"x".repeat(120_000)}`,
          hash: `huge-${world.tag}`,
        }),
      };
      bindDeskRuntime(server.deps, { model: model.port, faq: hugeFaq });
      try {
        expect((await world.patch({ label: `Updated ${world.tag}` })).status).toBe(200);
        await settle(server);
      } finally {
        bindDeskRuntime(server.deps, { model: model.port });
      }
      const updatedBridge = await world.bridgeRow();
      if (!updatedBridge) throw new Error("updated bridge missing");
      const [convSynced] = await server.deps.db.select().from(convs).where(eq(convs.id, persisted.conv.id));
      expect(convSynced?.bindingRevision).toBe(updatedBridge.version);

      const [turnAfter] = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.id, persisted.turn.id));
      expect(turnAfter?.status).toBe("waiting_config");
      expect(turnAfter?.lastErrorCode).toBe("prefix_too_large");

      expect("inboundSeq" in toDeskConversation(persisted.conv)).toBe(false);
      expect("bindingRevision" in toDeskConversation(persisted.conv)).toBe(false);
      expect("automationGeneration" in toDeskConversation(persisted.conv)).toBe(false);
      expect("inboundSeq" in toDeskMessage(persisted.msg)).toBe(false);
      expect("admissionStatus" in toDeskMessage(persisted.msg)).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "duplicate outbound with wanted_seq > claimed_seq still spawns follow-up turn",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";
      const p1 = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `dup-fu-1-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Followup",
          body: "First",
          preview: "First",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (p1.kind !== "created" || !p1.turn) throw new Error("expected turn");
      const claim1 = await claimNextDeskTurn(server.deps.db, {
        turnId: p1.turn.id,
        skipPrecheck: true,
      });
      if (!claim1?.claimToken) throw new Error("expected claim1");

      const key = batchIdempotencyKey(p1.conv.id, [p1.msg.id]);
      await server.deps.db.insert(msgs).values({
        id: newId("ems"),
        workspaceId: world.workspaceId,
        conversationId: p1.conv.id,
        bridgeId: bridge.id,
        destinationEpoch: bridge.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        body: "Already committed",
        deliveryStatus: "sent",
        runId: key,
      });

      const p2 = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `dup-fu-2-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Followup",
          body: "Second",
          preview: "Second",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (p2.kind !== "created") throw new Error("expected p2");

      const saved = await saveDeskOutcome(server.deps, {
        snap: {
          workspaceId: world.workspaceId,
          bridgeId: bridge.id,
          version: bridge.version,
          epoch: bridge.destinationEpoch,
          sectorId: world.sectorId,
          conversationId: p1.conv.id,
        },
        out: { sectorName: "Sales", target: phone, isGroup: false },
        batch: [p1.msg],
        result: { outcome: { kind: "replied", text: "Duplicate reply" }, leadFields: {} },
        processIds: new Map(),
        turn: {
          turnId: claim1.id,
          claimToken: claim1.claimToken,
          claimedSeq: claim1.claimedSeq ?? 1,
          automationGeneration: claim1.automationGeneration,
          quietMs: 0,
          attempt: {
            model: "test-model",
            status: "ok",
            latencyMs: 5,
            messageIds: [p1.msg.id],
          },
        },
      });
      expect(saved.kind).toBe("duplicate");
      expect(saved.kind === "duplicate" && typeof saved.followUpTurnId === "string").toBe(true);

      const turns = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.conversationId, p1.conv.id))
        .orderBy(asc(deskTurns.firstInboundSeq));
      expect(turns.map((t) => [t.firstInboundSeq, t.wantedSeq, t.status])).toEqual([
        [1, 2, "done"],
        [2, 2, "pending"],
      ]);
      const attempts = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, claim1.id));
      expect(attempts).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "auto_reply_deadline_at expired during execution or while waiting_config escalates",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";
      const persisted = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `dl-exec-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Deadline Exec",
          body: "Hi",
          preview: "Hi",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (persisted.kind !== "created" || !persisted.turn) throw new Error("expected turn");
      const claim = await claimNextDeskTurn(server.deps.db, {
        turnId: persisted.turn.id,
        skipPrecheck: true,
      });
      if (!claim?.claimToken) throw new Error("expected claim");

      await server.deps.db
        .update(deskTurns)
        .set({ autoReplyDeadlineAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, claim.id));

      const saved = await saveDeskOutcome(server.deps, {
        snap: {
          workspaceId: world.workspaceId,
          bridgeId: bridge.id,
          version: bridge.version,
          epoch: bridge.destinationEpoch,
          sectorId: world.sectorId,
          conversationId: persisted.conv.id,
        },
        out: { sectorName: "Sales", target: phone, isGroup: false },
        batch: [persisted.msg],
        result: { outcome: { kind: "replied", text: "Late reply" }, leadFields: {} },
        processIds: new Map(),
        turn: {
          turnId: claim.id,
          claimToken: claim.claimToken,
          claimedSeq: claim.claimedSeq ?? 1,
          automationGeneration: claim.automationGeneration,
          quietMs: 0,
        },
      });
      expect(saved).toEqual({ kind: "fenced", reason: "deadline_exceeded" });

      await settleFencedDeskTurn(server.deps, {
        turn: claim,
        claimToken: claim.claimToken,
        reason: "deadline_exceeded",
        quietMs: 0,
        hooks: { admit: async () => ({ target: phone, isGroup: false }), dispatch: async () => {} },
        credentialId: null,
        modelName: "test-model",
        inboundIds: [persisted.msg.id],
        latencyMs: 5,
        attemptPayload: { status: "ok", latencyMs: 5, messageIds: [persisted.msg.id] },
      });
      const [afterExec] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, claim.id));
      expect([afterExec?.status, afterExec?.lastErrorCode]).toEqual([
        "escalated",
        "auto_reply_deadline_exceeded",
      ]);

      const world2 = await deskWorld(server, model, { debounceMs: 0 });
      const bridge2 = await world2.bridgeRow();
      if (!bridge2) throw new Error("bridge2 missing");
      const p2 = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge: bridge2,
          externalMessageId: `dl-cfg-${world2.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Deadline Config",
          body: "Hi",
          preview: "Hi",
          attachments: [],
          meta: { source: `external:uazapi:${bridge2.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (p2.kind !== "created" || !p2.turn) throw new Error("expected p2 turn");
      await server.deps.db
        .update(deskTurns)
        .set({
          status: "waiting_config",
          autoReplyDeadlineAt: sql`clock_timestamp() - interval '1 second'`,
        })
        .where(eq(deskTurns.id, p2.turn.id));

      expect(await processDueDeskTurns(server.deps, { conversationId: p2.conv.id })).toBe(1);
      const [afterCfg] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, p2.turn.id));
      expect([afterCfg?.status, afterCfg?.lastErrorCode]).toEqual([
        "escalated",
        "auto_reply_deadline_exceeded",
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "timeout is classified as transient timeout (not bridge_config_changed) and records multi-step error telemetry",
    async () => {
      configureDeskTurnLimitsForTest({ transientBackoffBaseMs: 10, transientBackoffMaxMs: 20 });
      try {
        const world = await deskWorld(server, model, { debounceMs: 0 });
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const phone = "5511900000001";
        const persisted = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `timeout-${world.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "Timeout",
            body: "Hi",
            preview: "Hi",
            attachments: [],
            meta: { source: `external:uazapi:${bridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: server.deps.now(),
          }),
        );
        if (persisted.kind !== "created" || !persisted.turn) throw new Error("expected turn");
        const claim = await claimNextDeskTurn(server.deps.db, {
          turnId: persisted.turn.id,
          skipPrecheck: true,
        });
        if (!claim?.claimToken) throw new Error("expected claim");

        let step = 0;
        const multiStepProvider: ModelProvider = {
          kind: "anthropic",
          keySource: "workspace",
          async *stream(): AsyncIterable<ModelEvent> {
            step++;
            if (step === 1) {
              yield {
                type: "turn",
                content: [
                  {
                    type: "tool_use",
                    id: "t1",
                    name: "save_lead_field",
                    input: { field: "name", value: "Ana" },
                  },
                ],
                raw: null,
                stop: "tool_use",
                usage: BASE_USAGE,
              };
              return;
            }
            throw new ModelError("overloaded", "step 2 failed", {
              inputTokens: 40,
              cachedTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 10,
            });
          },
        };
        let thrown: unknown;
        try {
          await runDeskTurn({
            provider: multiStepProvider,
            model: "claude-haiku-5-5",
            prefix: { system: "sys", cacheTtl: "5m" } as never,
            tools: {
              specs: [],
              parse: () => ({ tool: "save_lead_field", field: "name", value: "Ana" }),
              lookup: async () => ({ content: "", isError: false }),
            } as never,
            history: [],
            batch: [{ id: persisted.msg.id, text: "Hi", at: server.deps.now() }],
            stage: "greeting",
            reserve: async () => ({ settle: async () => {}, release: async () => {} }),
            signal: new AbortController().signal,
          });
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(ModelError);

        await handleDeskTurnExecutionError(server.deps, {
          err: thrown,
          turn: claim,
          claimToken: claim.claimToken,
          claimedSeq: claim.claimedSeq ?? 1,
          quietMs: 0,
          hooks: { admit: async () => ({ target: phone, isGroup: false }), dispatch: async () => {} },
          model: { model: "claude-haiku-5-5", test: true, provider: multiStepProvider },
          credentialId: null,
          inboundIds: [persisted.msg.id],
          latencyMs: 50,
          localSignal: new AbortController().signal,
          timeoutSignal: AbortSignal.abort("timeout"),
        });

        const [after] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, claim.id));
        expect([after?.status, after?.lastErrorCode]).toEqual(["pending", "timeout"]);
        const [att] = await server.deps.db
          .select()
          .from(deskTurnAttempts)
          .where(eq(deskTurnAttempts.turnId, claim.id));
        expect(att?.errorCode).toBe("timeout");
        expect(att?.status).toBe("retryable_error");
        expect(att?.inputTokens).toBe(140);
        expect(att?.outputTokens).toBe(35);
        expect(att?.toolCallsJson).toEqual([{ tool: "save_lead_field", ok: true }]);
      } finally {
        configureDeskTurnLimitsForTest();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "auth/model_unavailable waits do not consume bad_request fatal retry and inbound during waiting_provider keeps backoff",
    async () => {
      configureDeskTurnLimitsForTest({
        fatalRetryDelayMs: 10,
        maxFatalRetries: 1,
        providerRetryDelayMs: 30_000,
      });
      try {
        const world = await deskWorld(server, model, { debounceMs: 0 });
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const phone = "5511900000001";
        const p1 = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `pw-1-${world.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "Waiter",
            body: "Msg 1",
            preview: "Msg 1",
            attachments: [],
            meta: { source: `external:uazapi:${bridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: server.deps.now(),
          }),
        );
        if (p1.kind !== "created" || !p1.turn) throw new Error("expected turn");
        await recordDeskTurnAttempt(server.deps.db, {
          workspaceId: world.workspaceId,
          turnId: p1.turn.id,
          attemptNo: 1,
          status: "retryable_error",
          errorCode: "auth",
          latencyMs: 5,
          messageIds: [p1.msg.id],
        });
        await recordDeskTurnAttempt(server.deps.db, {
          workspaceId: world.workspaceId,
          turnId: p1.turn.id,
          attemptNo: 2,
          status: "retryable_error",
          errorCode: "model_unavailable",
          latencyMs: 5,
          messageIds: [p1.msg.id],
        });
        expect(await countDeskTurnErrorAttempts(server.deps.db, p1.turn.id, "fatal")).toBe(0);

        await server.deps.db
          .update(deskTurns)
          .set({
            status: "waiting_provider",
            lastErrorCode: "auth",
            attempts: 2,
            availableAt: sql`clock_timestamp() + interval '30 seconds'`,
          })
          .where(eq(deskTurns.id, p1.turn.id));

        const p2 = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `pw-2-${world.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "Waiter",
            body: "Msg 2",
            preview: "Msg 2",
            attachments: [],
            meta: { source: `external:uazapi:${bridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: server.deps.now(),
          }),
        );
        expect(p2.kind).toBe("created");
        const [turnCheck] = await server.deps.db
          .select({
            status: deskTurns.status,
            wantedSeq: deskTurns.wantedSeq,
            remainingMs: sql<number>`extract(epoch from (${deskTurns.availableAt} - clock_timestamp())) * 1000`,
          })
          .from(deskTurns)
          .where(eq(deskTurns.id, p1.turn.id));
        expect(turnCheck?.status).toBe("waiting_provider");
        expect(turnCheck?.wantedSeq).toBe(2);
        expect(Number(turnCheck?.remainingMs)).toBeGreaterThan(20_000);

        await server.deps.db
          .update(deskTurns)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(deskTurns.id, p1.turn.id));
        const c1 = await claimNextDeskTurn(server.deps.db, { turnId: p1.turn.id, skipPrecheck: true });
        if (!c1?.claimToken) throw new Error("expected c1");
        const hooks = { admit: async () => ({ target: phone, isGroup: false }), dispatch: async () => {} };
        const fakeModel = {
          model: "claude-haiku-5-5",
          test: true,
          provider: { kind: "anthropic" as const, keySource: "workspace" as const },
        };
        await handleDeskTurnExecutionError(server.deps, {
          err: new ModelError("bad_request", "bad 1"),
          turn: c1,
          claimToken: c1.claimToken,
          claimedSeq: c1.claimedSeq ?? 2,
          quietMs: 0,
          hooks,
          model: fakeModel,
          credentialId: null,
          inboundIds: [p1.msg.id],
          latencyMs: 5,
          localSignal: new AbortController().signal,
          timeoutSignal: new AbortController().signal,
        });
        const [afterFirstBad] = await server.deps.db
          .select()
          .from(deskTurns)
          .where(eq(deskTurns.id, p1.turn.id));
        expect([afterFirstBad?.status, afterFirstBad?.lastErrorCode]).toEqual(["pending", "bad_request"]);

        await server.deps.db
          .update(deskTurns)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(deskTurns.id, p1.turn.id));
        const c2 = await claimNextDeskTurn(server.deps.db, { turnId: p1.turn.id, skipPrecheck: true });
        if (!c2?.claimToken) throw new Error("expected c2");
        await handleDeskTurnExecutionError(server.deps, {
          err: new ModelError("bad_request", "bad 2"),
          turn: c2,
          claimToken: c2.claimToken,
          claimedSeq: c2.claimedSeq ?? 2,
          quietMs: 0,
          hooks,
          model: fakeModel,
          credentialId: null,
          inboundIds: [p1.msg.id],
          latencyMs: 5,
          localSignal: new AbortController().signal,
          timeoutSignal: new AbortController().signal,
        });
        const [afterSecondBad] = await server.deps.db
          .select()
          .from(deskTurns)
          .where(eq(deskTurns.id, p1.turn.id));
        expect([afterSecondBad?.status, afterSecondBad?.lastErrorCode]).toEqual(["escalated", "bad_request"]);
      } finally {
        configureDeskTurnLimitsForTest();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "secret rotation fences stalled webhook with 403 while duplicate webhooks never burn open sender rate-limit tokens",
    async () => {
      const world = await deskWorld(server, model, {
        debounceMs: 0,
        deskConfig: {
          debounceMs: 0,
          openPolicy: { maxMessagesPerContactPerMin: 1, maxNewContactsPerDay: 50 },
        },
      });
      expect((await world.patch({ audienceMode: "open" })).status).toBe(200);
      const origStore = server.deps.rateLimitStore;
      let takeCalls = 0;
      let stall = false;
      let hitTake!: () => void;
      let releaseTake!: () => void;
      const hitP = new Promise<void>((r) => {
        hitTake = r;
      });
      const relP = new Promise<void>((r) => {
        releaseTake = r;
      });
      server.deps.rateLimitStore = {
        async check() {
          return { ok: true };
        },
        async take(key) {
          if (key.startsWith("desk:open:sender:")) {
            takeCalls++;
            if (stall) {
              stall = false;
              hitTake();
              await relP;
            }
          }
          return { ok: true };
        },
      };
      try {
        const initialSecret = `desk-hook-secret-v1-${world.tag}`;
        expect((await world.patch({ webhookSecret: initialSecret })).status).toBe(200);
        const makePayload = (id: string, text: string) =>
          new TextEncoder().encode(
            JSON.stringify({
              message: {
                messageid: id,
                chatid: "5511900000001@s.whatsapp.net",
                sender: "5511900000001",
                senderName: "Webhook Sender",
                text,
              },
            }),
          );
        const headers = {
          authorization: `Bearer ${initialSecret}`,
          clientKey: "test",
          unauthAdmitted: true,
        };
        const first = await receiveDeskWebhook(
          server.deps,
          world.bridgeId,
          headers,
          makePayload(`wh-dup-${world.tag}`, "First"),
        );
        expect(first.status).toBe(202);
        expect(takeCalls).toBe(1);

        const dup = await receiveDeskWebhook(
          server.deps,
          world.bridgeId,
          headers,
          makePayload(`wh-dup-${world.tag}`, "First"),
        );
        expect(dup.status).toBe(200);
        expect(takeCalls).toBe(1);

        stall = true;
        const rotatedId = `wh-rot-${world.tag}`;
        const stalledReq = receiveDeskWebhook(
          server.deps,
          world.bridgeId,
          headers,
          makePayload(rotatedId, "Stalled across rotation"),
        );
        await hitP;
        await rotateDeskBridgeSecret(
          server.deps,
          {
            workspaceId: world.workspaceId,
            userId: world.admin.user.id,
            role: "owner",
            handle: "ana",
          },
          world.bridgeId,
          {
            webhookSecret: "desk-hook-secret-v2-rotated",
          },
        );
        releaseTake();
        const rotatedRes = await stalledReq;
        expect(rotatedRes.status).toBe(403);
        const [fencedMsg] = await server.deps.db
          .select()
          .from(msgs)
          .where(and(eq(msgs.bridgeId, world.bridgeId), eq(msgs.externalMessageId, rotatedId)));
        expect(fencedMsg?.admissionStatus).toBe("unauthenticated");
      } finally {
        server.deps.rateLimitStore = origStore;
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "pending recovery enforces persisted webhookSecretHash, automationGeneration, plugin target, and idempotent rate limit",
    async () => {
      const world = await deskWorld(server, model, {
        debounceMs: 0,
        deskConfig: {
          debounceMs: 0,
          openPolicy: { maxMessagesPerContactPerMin: 1, maxNewContactsPerDay: 50 },
        },
      });
      expect((await world.patch({ audienceMode: "open" })).status).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";
      const oldTime = new Date(server.deps.now().getTime() - 60_000);

      const pIdem = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `rec-idem-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Idem",
          body: "Idempotent pending",
          preview: "Idempotent pending",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          deferOpenRateLimit: true,
          expectedWebhookSecretHash: bridge.webhookSecretHash,
          now: oldTime,
        }),
      );
      if (pIdem.kind !== "needs_rate_limit") throw new Error("expected needs_rate_limit");
      const firstTake = await takeOpenSenderRateLimitWithCount(server.deps, bridge, phone, {
        idempotencyKey: pIdem.msg.id,
      });
      expect(firstTake.ok).toBe(true);

      const pStaleSecret = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `rec-secret-${world.tag}`,
          externalKey: `chat:5511900000002`,
          contactHandle: "5511900000002",
          contactName: "StaleSecret",
          body: "Secret rotated",
          preview: "Secret rotated",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:5511900000002` },
          target: "5511900000002",
          isGroup: false,
          deferOpenRateLimit: true,
          expectedWebhookSecretHash: "stale-secret-hash",
          now: oldTime,
        }),
      );
      if (pStaleSecret.kind !== "needs_rate_limit") throw new Error("expected needs_rate_limit");

      const pStaleGen = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `rec-gen-${world.tag}`,
          externalKey: `chat:5511900000003`,
          contactHandle: "5511900000003",
          contactName: "StaleGen",
          body: "Gen bumped",
          preview: "Gen bumped",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:5511900000003` },
          target: "5511900000003",
          isGroup: false,
          deferOpenRateLimit: true,
          expectedWebhookSecretHash: bridge.webhookSecretHash,
          now: oldTime,
        }),
      );
      if (pStaleGen.kind !== "needs_rate_limit") throw new Error("expected needs_rate_limit");
      await server.deps.db
        .update(convs)
        .set({ automationGeneration: pStaleGen.conv.automationGeneration + 1 })
        .where(eq(convs.id, pStaleGen.conv.id));

      const [plugin] = await server.deps.db
        .insert(schema.pluginInstallations)
        .values({
          id: newId("plg"),
          workspaceId: world.workspaceId,
          slug: `desk-rec-${world.tag}`,
          name: "Desk Rec Plugin",
          version: "1.0.0",
          status: "active",
          manifestJson: {
            manifestVersion: 1,
            slug: `desk-rec-${world.tag}`,
            name: "Desk Rec Plugin",
            version: "1.0.0",
            description: "Desk recovery test plugin",
            permissions: ["desk:bridge"],
            deskAdapter: {
              platformLabel: "Recovery",
              inboundCode: "return null;",
              outboundCode: "return { url: 'https://example.com', method: 'POST', headers: {}, body: {} };",
            },
          },
          manifestHash: "hash-v1",
          grantedScopes: ["desk:bridge"],
          provisionedJson: { connectionIds: [], skillIds: [] },
        })
        .returning();
      if (!plugin) throw new Error("expected plugin");
      const [pluginBridge] = await server.deps.db
        .insert(schema.externalBridges)
        .values({
          id: newId("ebr"),
          workspaceId: world.workspaceId,
          platform: "plugin",
          provider: "plugin_adapter",
          label: "Plugin Recovery",
          pluginInstallationId: plugin.id,
          sealedSecrets: bridge.sealedSecrets,
          webhookSecretHash: bridge.webhookSecretHash,
          autoReplyEnabled: true,
          audienceMode: "allowlist",
          allowlistJson: ["Room-Case-42"],
          enabled: true,
          sectorId: world.sectorId,
          deskConfig: { debounceMs: 0 },
        })
        .returning();
      if (!pluginBridge) throw new Error("expected pluginBridge");
      const pPlugin = await server.deps.db.transaction((tx) =>
        persistInboundConversationMessage(tx as unknown as Db, {
          bridge: pluginBridge,
          externalMessageId: `rec-plg-${world.tag}`,
          externalKey: "Room-Case-42",
          contactHandle: "sender-99",
          contactName: "Plugin Sender",
          body: "Plugin fallback target",
          preview: "Plugin fallback target",
          attachments: [],
          meta: { source: `external:plugin_adapter:${pluginBridge.id}:sender-99` },
          admissionStatus: "pending",
          now: oldTime,
        }),
      );
      if (pPlugin.kind !== "created") throw new Error("expected plugin pending msg");
      const pPluginBadHash = await server.deps.db.transaction((tx) =>
        persistInboundConversationMessage(tx as unknown as Db, {
          bridge: pluginBridge,
          externalMessageId: `rec-plg-hash-${world.tag}`,
          externalKey: "Room-Case-42",
          contactHandle: "sender-99",
          contactName: "Plugin Sender",
          body: "Plugin bad manifest",
          preview: "Plugin bad manifest",
          attachments: [],
          meta: { source: `external:plugin_adapter:${pluginBridge.id}:sender-99` },
          admissionStatus: "pending",
          now: oldTime,
        }),
      );
      if (pPluginBadHash.kind !== "created") throw new Error("expected plugin bad hash pending msg");
      await server.deps.db
        .update(msgs)
        .set({
          deliveryClaimToken: newId("dac"),
          deliveryClaimedAt: oldTime,
          deliveryPayloadJson: {
            expectedVersion: pluginBridge.version,
            target: "Room-Case-42",
            pendingAdmission: {
              expectedAutomationGeneration: pPluginBadHash.conv.automationGeneration,
              expectedManifestHash: "hash-old",
            },
          },
        })
        .where(eq(msgs.id, pPluginBadHash.msg.id));

      await recoverPendingAdmissions(server.deps);

      const loadStatus = async (id: string) =>
        (await server.deps.db.select({ s: msgs.admissionStatus }).from(msgs).where(eq(msgs.id, id)))[0]?.s;
      expect(await loadStatus(pIdem.msg.id)).toBe("eligible");
      expect(await loadStatus(pStaleSecret.msg.id)).toBe("unauthenticated");
      expect(await loadStatus(pStaleGen.msg.id)).toBe("manual");
      expect(await loadStatus(pPlugin.msg.id)).toBe("eligible");
      expect(await loadStatus(pPluginBadHash.msg.id)).toBe("unauthenticated");
    },
    SERVER_TEST_MS,
  );

  test(
    "out-of-order two-phase finalization holds turn until earlier pending message settles and lowers firstInboundSeq",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";

      const m1 = await server.deps.db.transaction((tx) =>
        persistInboundConversationMessage(tx as unknown as Db, {
          bridge,
          externalMessageId: `ooo-1-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "OOO",
          body: "First message",
          preview: "First message",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          admissionStatus: "pending",
          now: server.deps.now(),
        }),
      );
      if (m1.kind !== "created") throw new Error("expected m1");

      const m2 = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `ooo-2-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "OOO",
          body: "[[reply:Combined reply]]",
          preview: "Second message",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (m2.kind !== "created" || !m2.turn) throw new Error("expected m2 turn");
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, m2.turn.id));

      expect(await claimNextDeskTurn(server.deps.db, { turnId: m2.turn.id, skipPrecheck: true })).toBeNull();

      const f1 = await server.deps.db.transaction((tx) =>
        finalizePendingAdmissionInTx(tx as unknown as Db, server.deps, {
          bridge,
          conv: m1.conv,
          msg: m1.msg,
          target: phone,
          isGroup: false,
          expectedAutomationGeneration: m1.conv.automationGeneration,
          rateVerdict: { ok: true },
          now: server.deps.now(),
        }),
      );
      expect(f1?.admissionStatus).toBe("eligible");
      const [turnAfter] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, m2.turn.id));
      expect([turnAfter?.firstInboundSeq, turnAfter?.wantedSeq]).toEqual([1, 2]);
      const claimed = await claimNextDeskTurn(server.deps.db, { turnId: m2.turn.id, skipPrecheck: true });
      expect(claimed?.id).toBe(m2.turn.id);
      expect(claimed?.firstInboundSeq).toBe(1);
      expect(claimed?.claimedSeq).toBe(2);

      const world2 = await deskWorld(server, model, { debounceMs: 0 });
      const bridge2 = await world2.bridgeRow();
      if (!bridge2) throw new Error("bridge2 missing");
      const m3 = await server.deps.db.transaction((tx) =>
        persistInboundConversationMessage(tx as unknown as Db, {
          bridge: bridge2,
          externalMessageId: `ooo-3-${world2.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "OOO2",
          body: "Rate limited first",
          preview: "Rate limited first",
          attachments: [],
          meta: { source: `external:uazapi:${bridge2.id}:${phone}` },
          admissionStatus: "pending",
          now: server.deps.now(),
        }),
      );
      if (m3.kind !== "created") throw new Error("expected m3");
      const m4 = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge: bridge2,
          externalMessageId: `ooo-4-${world2.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "OOO2",
          body: "Second waiting",
          preview: "Second waiting",
          attachments: [],
          meta: { source: `external:uazapi:${bridge2.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (m4.kind !== "created" || !m4.turn) throw new Error("expected m4 turn");
      const f3 = await server.deps.db.transaction((tx) =>
        finalizePendingAdmissionInTx(tx as unknown as Db, server.deps, {
          bridge: { ...bridge2, audienceMode: "allowlist", allowlistJson: [] },
          conv: m3.conv,
          msg: m3.msg,
          target: phone,
          isGroup: false,
          expectedAutomationGeneration: m3.conv.automationGeneration,
          now: server.deps.now(),
        }),
      );
      expect(f3?.admissionStatus).toBe("manual");
      expect(f3?.nudgeExistingTurn).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "expired unreclaimed lease rejects requeueDeskTurn and cancelClaimedDeskTurn without inserting attempts",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";
      const persisted = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `exp-rq-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Expired",
          body: "Expired lease",
          preview: "Expired lease",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (persisted.kind !== "created" || !persisted.turn) throw new Error("expected turn");
      const claim = await claimNextDeskTurn(server.deps.db, {
        turnId: persisted.turn.id,
        skipPrecheck: true,
      });
      if (!claim?.claimToken) throw new Error("expected claim");

      await server.deps.db
        .update(deskTurns)
        .set({ leaseUntil: sql`clock_timestamp() - interval '60 seconds'` })
        .where(eq(deskTurns.id, claim.id));

      const requeued = await requeueDeskTurn(server.deps.db, {
        turnId: claim.id,
        claimToken: claim.claimToken,
        status: "pending",
        delayMs: 0,
        lastErrorCode: "timeout",
        attempt: { status: "retryable_error", errorCode: "timeout", latencyMs: 10 },
      });
      const canceled = await cancelClaimedDeskTurn(server.deps.db, {
        turnId: claim.id,
        claimToken: claim.claimToken,
        reason: "bridge_paused",
        attempt: { status: "canceled", errorCode: "bridge_paused", latencyMs: 10 },
      });
      expect(requeued).toBe(false);
      expect(canceled).toBe(false);
      const attempts = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, claim.id));
      expect(attempts).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "uncooperative provider that ignores AbortSignal still hits turnTimeoutMs, stops lease renewal, and finishes drain",
    async () => {
      configureDeskTurnLimitsForTest({ turnTimeoutMs: 60, transientBackoffBaseMs: 10_000 });
      const hangingPort: DeskModelPort = {
        resolve: async () => ({
          model: "claude-haiku-5-5",
          test: true,
          provider: {
            kind: "anthropic",
            keySource: "workspace",
            async *stream() {
              await new Promise<never>(() => {});
              yield {
                type: "turn",
                content: [],
                raw: null,
                stop: "end_turn",
                usage: BASE_USAGE,
              };
            },
          },
        }),
      };
      bindDeskRuntime(server.deps, { model: hangingPort });
      try {
        const world = await deskWorld(server, model, { debounceMs: 0 });
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const phone = "5511900000001";
        const persisted = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `hang-${world.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "Hanging",
            body: "Never resolves",
            preview: "Never resolves",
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
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(deskTurns.id, persisted.turn.id));

        const hooks = { admit: async () => ({ target: phone, isGroup: false }), dispatch: async () => {} };
        const started = Date.now();
        expect(
          await processDueDeskTurns(server.deps, {
            conversationId: persisted.conv.id,
            leaseMs: 1_000,
            hooks,
          }),
        ).toBe(1);
        expect(Date.now() - started).toBeLessThan(5_000);

        const [after] = await server.deps.db
          .select()
          .from(deskTurns)
          .where(eq(deskTurns.id, persisted.turn.id));
        expect(after?.status).toBe("pending");
        expect(after?.lastErrorCode).toBe("timeout");
        expect(after?.claimToken).toBeNull();
        expect(after?.leaseUntil).toBeNull();

        await Bun.sleep(650);
        const [later] = await server.deps.db
          .select()
          .from(deskTurns)
          .where(eq(deskTurns.id, persisted.turn.id));
        expect(later?.leaseUntil).toBeNull();
      } finally {
        configureDeskTurnLimitsForTest();
        bindDeskRuntime(server.deps, { model: model.port });
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "inbound history filters out non-eligible admissions and includes prior frozen batch outbound reply saved later",
    async () => {
      const captured: ModelRequest[] = [];
      const capturePort: DeskModelPort = {
        resolve: async () => ({
          model: "claude-haiku-5-5",
          test: true,
          provider: {
            kind: "anthropic",
            keySource: "workspace",
            async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
              captured.push(req);
              yield {
                type: "turn",
                content: [{ type: "text", text: "Captured" }],
                raw: null,
                stop: "end_turn",
                usage: BASE_USAGE,
              };
            },
          },
        }),
      };
      bindDeskRuntime(server.deps, { model: capturePort });
      try {
        const world = await deskWorld(server, model, { debounceMs: 0 });
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const phone = "5511900000001";
        const baseMs = server.deps.now().getTime();

        const deniedStatuses = ["unauthenticated", "blocked", "rate_limited", "pending"] as const;
        let convId = "";
        for (let i = 0; i < deniedStatuses.length; i++) {
          const st = deniedStatuses[i] as (typeof deniedStatuses)[number];
          const r = await server.deps.db.transaction((tx) =>
            persistInboundConversationMessage(tx as unknown as Db, {
              bridge,
              externalMessageId: `hist-deny-${st}-${world.tag}`,
              externalKey: `chat:${phone}`,
              contactHandle: phone,
              contactName: "Hist",
              body: `SECRET_${st.toUpperCase()}_${world.tag}`,
              preview: st,
              attachments: [],
              meta: { source: `external:uazapi:${bridge.id}:${phone}` },
              admissionStatus: st,
              now: new Date(baseMs - 10_000 + i * 100),
            }),
          );
          if (r.kind !== "created") throw new Error("expected denied msg");
          convId = r.conv.id;
        }

        const followUp = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `hist-ok-${world.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "Hist",
            body: "Follow-up question",
            preview: "Follow-up question",
            attachments: [],
            meta: { source: `external:uazapi:${bridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: new Date(baseMs - 3_000),
          }),
        );
        if (followUp.kind !== "created" || !followUp.turn) throw new Error("expected followUp turn");

        await server.deps.db.insert(msgs).values({
          id: newId("ems"),
          workspaceId: world.workspaceId,
          conversationId: convId,
          bridgeId: bridge.id,
          destinationEpoch: bridge.destinationEpoch,
          direction: "outbound",
          senderType: "agent",
          body: `PRIOR_BATCH_REPLY_${world.tag}`,
          deliveryStatus: "sent",
          createdAt: new Date(baseMs),
          updatedAt: new Date(baseMs),
        });
        await server.deps.db
          .update(msgs)
          .set({ admissionStatus: "manual" })
          .where(and(eq(msgs.conversationId, convId), eq(msgs.admissionStatus, "pending")));
        await server.deps.db
          .update(deskTurns)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(deskTurns.id, followUp.turn.id));

        const hooks = { admit: async () => ({ target: phone, isGroup: false }), dispatch: async () => {} };
        expect(await processDueDeskTurns(server.deps, { conversationId: convId, hooks })).toBe(1);
        expect(captured.length).toBeGreaterThanOrEqual(1);
        const promptText = JSON.stringify(captured[0]);
        expect(promptText).toContain(`PRIOR_BATCH_REPLY_${world.tag}`);
        for (const st of deniedStatuses) {
          expect(promptText).not.toContain(`SECRET_${st.toUpperCase()}_${world.tag}`);
        }
      } finally {
        bindDeskRuntime(server.deps, { model: model.port });
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "model handoff after max_wait_at expands messageIds for non-budget handoff and spawns follow-up for budget handoff",
    async () => {
      const runCase = async (reason: "customer_request" | "budget") => {
        const world = await deskWorld(server, model, { debounceMs: 0 });
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const phone = "5511900000001";
        const m1 = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `ho-1-${reason}-${world.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "HO",
            body: "First",
            preview: "First",
            attachments: [],
            meta: { source: `external:uazapi:${bridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: server.deps.now(),
          }),
        );
        if (m1.kind !== "created" || !m1.turn) throw new Error("expected m1");
        const claim = await claimNextDeskTurn(server.deps.db, { turnId: m1.turn.id, skipPrecheck: true });
        if (!claim?.claimToken) throw new Error("expected claim");
        await server.deps.db
          .update(deskTurns)
          .set({ maxWaitAt: sql`clock_timestamp() - interval '5 seconds'` })
          .where(eq(deskTurns.id, claim.id));
        const m2 = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `ho-2-${reason}-${world.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "HO",
            body: "Second",
            preview: "Second",
            attachments: [],
            meta: { source: `external:uazapi:${bridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: server.deps.now(),
          }),
        );
        if (m2.kind !== "created") throw new Error("expected m2");
        const saved = await saveDeskOutcome(server.deps, {
          snap: {
            workspaceId: world.workspaceId,
            bridgeId: bridge.id,
            version: bridge.version,
            epoch: bridge.destinationEpoch,
            sectorId: world.sectorId,
            conversationId: m1.conv.id,
          },
          out: { sectorName: "Sales", target: phone, isGroup: false },
          batch: [m1.msg],
          result: {
            outcome: { kind: "handoff", reason, summary: `Handoff ${reason}`, text: null },
            leadFields: {},
          },
          processIds: new Map(),
          turn: {
            turnId: claim.id,
            claimToken: claim.claimToken,
            claimedSeq: claim.claimedSeq ?? 1,
            automationGeneration: claim.automationGeneration,
            quietMs: 0,
          },
        });
        const [ev] = await server.deps.db
          .select()
          .from(domainEvents)
          .where(
            and(
              eq(domainEvents.workspaceId, world.workspaceId),
              eq(domainEvents.type, "desk.handoff_requested"),
              eq(domainEvents.subjectId, m1.conv.id),
            ),
          );
        return { saved, ev, m1, m2 };
      };

      const nonBudget = await runCase("customer_request");
      expect(nonBudget.saved.kind).toBe("saved");
      if (nonBudget.saved.kind === "saved") expect(nonBudget.saved.followUpTurnId).toBeUndefined();
      expect((nonBudget.ev?.payload as { messageIds?: string[] })?.messageIds).toEqual([
        nonBudget.m1.msg.id,
        nonBudget.m2.msg.id,
      ]);

      const budget = await runCase("budget");
      expect(budget.saved.kind).toBe("saved");
      if (budget.saved.kind === "saved") {
        expect(budget.saved.followUpTurnId).toBeDefined();
        const [follow] = await server.deps.db
          .select()
          .from(deskTurns)
          .where(eq(deskTurns.id, budget.saved.followUpTurnId ?? ""));
        expect([follow?.status, follow?.firstInboundSeq, follow?.wantedSeq]).toEqual(["pending", 2, 2]);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "cumulative multi-step telemetry is preserved on grant-revocation and local-abort fenced attempts",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";
      const fakeModel = {
        model: "claude-haiku-5-5",
        test: true,
        provider: { kind: "anthropic" as const, keySource: "workspace" as const },
      };
      const hooks = { admit: async () => ({ target: phone, isGroup: false }), dispatch: async () => {} };

      const runMultiStepError = async (onSecondStep: () => never, localSignal: AbortSignal) => {
        let step = 0;
        const provider: ModelProvider = {
          kind: "anthropic",
          keySource: "workspace",
          async *stream(): AsyncIterable<ModelEvent> {
            step++;
            if (step === 1) {
              yield {
                type: "turn",
                content: [
                  {
                    type: "tool_use",
                    id: "tu_1",
                    name: "save_lead_field",
                    input: { field: "name", value: "Ana" },
                  },
                ],
                raw: null,
                stop: "tool_use",
                usage: BASE_USAGE,
              };
              return;
            }
            onSecondStep();
          },
        };
        try {
          await runDeskTurn({
            provider,
            model: "claude-haiku-5-5",
            prefix: { system: "sys", tokens: 10, cacheTtl: "1h" },
            tools: new DeskToolset({
              ports: {},
              leadFields: ["name"],
              processes: [],
            }),
            history: [],
            batch: [{ id: "m1", text: "Hi", at: new Date() }],
            stage: "greeting",
            known: {},
            turnContext: {
              nowIso: "2026-12-29T20:00:00.000Z",
              localDateTime: "2026-12-29 17:00",
              weekday: "Tuesday",
              timezone: "America/Sao_Paulo",
            },
            reserve: async () => ({ settle: async () => {}, release: async () => {} }),
            signal: localSignal,
          });
          throw new Error("expected runDeskTurn to throw");
        } catch (err) {
          return err;
        }
      };

      const p1 = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `tel-grant-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Tel",
          body: "Hi 1",
          preview: "Hi 1",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (p1.kind !== "created" || !p1.turn) throw new Error("expected p1");
      const c1 = await claimNextDeskTurn(server.deps.db, { turnId: p1.turn.id, skipPrecheck: true });
      if (!c1?.claimToken) throw new Error("expected c1");
      const grantErr = await runMultiStepError(() => {
        throw new GrantRevoked();
      }, new AbortController().signal);
      await handleDeskTurnExecutionError(server.deps, {
        err: grantErr,
        turn: c1,
        claimToken: c1.claimToken,
        claimedSeq: c1.claimedSeq ?? 1,
        quietMs: 0,
        hooks,
        model: fakeModel,
        credentialId: null,
        inboundIds: [p1.msg.id],
        latencyMs: 50,
        localSignal: new AbortController().signal,
        timeoutSignal: new AbortController().signal,
      });
      const [a1] = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, c1.id));
      expect(a1?.status).toBe("fenced");
      expect(a1?.errorCode).toBe("bridge_config_changed");
      expect(a1?.inputTokens).toBe(BASE_USAGE.inputTokens);
      expect(a1?.outputTokens).toBe(BASE_USAGE.outputTokens);

      const world2 = await deskWorld(server, model, { debounceMs: 0 });
      const bridge2 = await world2.bridgeRow();
      if (!bridge2) throw new Error("bridge2 missing");
      const p2 = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge: bridge2,
          externalMessageId: `tel-abort-${world2.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Tel2",
          body: "Hi 2",
          preview: "Hi 2",
          attachments: [],
          meta: { source: `external:uazapi:${bridge2.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (p2.kind !== "created" || !p2.turn) throw new Error("expected p2");
      const c2 = await claimNextDeskTurn(server.deps.db, { turnId: p2.turn.id, skipPrecheck: true });
      if (!c2?.claimToken) throw new Error("expected c2");
      await server.deps.db
        .update(deskTurns)
        .set({ wantedSeq: 2, maxWaitAt: sql`clock_timestamp() + interval '30 seconds'` })
        .where(eq(deskTurns.id, c2.id));
      const abortCtrl = new AbortController();
      const abortErr = await runMultiStepError(() => {
        abortCtrl.abort("superseded");
        throw new Error("aborted");
      }, abortCtrl.signal);
      await handleDeskTurnExecutionError(server.deps, {
        err: abortErr,
        turn: c2,
        claimToken: c2.claimToken,
        claimedSeq: 1,
        quietMs: 0,
        hooks,
        model: fakeModel,
        credentialId: null,
        inboundIds: [p2.msg.id],
        latencyMs: 60,
        localSignal: abortCtrl.signal,
        timeoutSignal: new AbortController().signal,
      });
      const [a2] = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, c2.id));
      expect(a2?.status).toBe("fenced");
      expect(a2?.errorCode).toBe("superseded");
      expect(a2?.inputTokens).toBe(BASE_USAGE.inputTokens);
      expect(a2?.outputTokens).toBe(BASE_USAGE.outputTokens);
    },
    SERVER_TEST_MS,
  );

  test(
    "expired lease takeover holds until earlier pending sequence settles and renewDeskTurnLease rejects expired lease",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const phone = "5511900000001";

      const m1 = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `takeover-1-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Takeover",
          body: "Part 1",
          preview: "Part 1",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (m1.kind !== "created" || !m1.turn) throw new Error("expected m1 turn");
      const claim1 = await claimNextDeskTurn(server.deps.db, {
        turnId: m1.turn.id,
        skipPrecheck: true,
      });
      if (!claim1?.claimToken) throw new Error("expected claim1");

      const m2 = await server.deps.db.transaction((tx) =>
        persistInboundConversationMessage(tx as unknown as Db, {
          bridge,
          externalMessageId: `takeover-2-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Takeover",
          body: "Part 2 middle",
          preview: "Part 2 middle",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          admissionStatus: "pending",
          now: server.deps.now(),
        }),
      );
      if (m2.kind !== "created") throw new Error("expected m2");

      const m3 = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge,
          externalMessageId: `takeover-3-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "Takeover",
          body: "[[reply:All three seen]]",
          preview: "Part 3",
          attachments: [],
          meta: { source: `external:uazapi:${bridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          now: server.deps.now(),
        }),
      );
      if (m3.kind !== "created") throw new Error("expected m3");

      await server.deps.db
        .update(deskTurns)
        .set({ leaseUntil: sql`clock_timestamp() - interval '60 seconds'` })
        .where(eq(deskTurns.id, claim1.id));

      expect(await renewDeskTurnLease(server.deps.db, claim1.id, claim1.claimToken, 60_000)).toBe(false);
      expect(await claimNextDeskTurn(server.deps.db, { turnId: claim1.id, skipPrecheck: true })).toBeNull();

      await server.deps.db.transaction((tx) =>
        finalizePendingAdmissionInTx(tx as unknown as Db, server.deps, {
          bridge,
          conv: m2.conv,
          msg: m2.msg,
          target: phone,
          isGroup: false,
          expectedAutomationGeneration: m2.conv.automationGeneration,
          rateVerdict: { ok: true },
          now: server.deps.now(),
        }),
      );

      const reclaimed = await claimNextDeskTurn(server.deps.db, {
        turnId: claim1.id,
        skipPrecheck: true,
      });
      expect(reclaimed?.id).toBe(claim1.id);
      expect([reclaimed?.firstInboundSeq, reclaimed?.claimedSeq, reclaimed?.wantedSeq]).toEqual([1, 3, 3]);
    },
    SERVER_TEST_MS,
  );

  test(
    "pending recovery schedules inbound media ingestion for manual conversations",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      await server.deps.db
        .update(schema.externalBridges)
        .set({ audienceMode: "open", autoReplyEnabled: false })
        .where(eq(schema.externalBridges.id, bridge.id));
      const manualBridge = (await world.bridgeRow()) as NonNullable<typeof bridge>;
      const phone = "5511900000001";
      const oldAt = new Date(server.deps.now().getTime() - 60_000);
      const persisted = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge: manualBridge,
          externalMessageId: `rec-manual-media-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "ManualMedia",
          body: "",
          preview: "photo.jpg",
          attachments: [
            {
              id: "att_1",
              kind: "image",
              name: "photo.jpg",
              mimeType: "image/jpeg",
              url: "https://media.test/photo.jpg",
              mediaStatus: "pending",
            },
          ],
          meta: { source: `external:uazapi:${manualBridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          deferOpenRateLimit: true,
          expectedWebhookSecretHash: manualBridge.webhookSecretHash,
          now: oldAt,
        }),
      );
      if (persisted.kind !== "needs_rate_limit") throw new Error("expected needs_rate_limit");

      const ingested: string[] = [];
      const recovered = await recoverPendingAdmissions(server.deps, {
        hooks: {
          admit: async () => ({ target: phone, isGroup: false }),
          dispatch: async () => {},
          ingestMedia: async (_b, _c, messageId) => {
            ingested.push(messageId);
          },
        },
      });
      await settle(server);
      expect(recovered).toBeGreaterThanOrEqual(1);
      expect(ingested).toContain(persisted.msg.id);
      const [msgRow] = await server.deps.db.select().from(msgs).where(eq(msgs.id, persisted.msg.id));
      expect(msgRow?.admissionStatus).toBe("manual");
    },
    SERVER_TEST_MS,
  );

  test(
    "pending recovery anchors auto_reply_deadline_at to original message createdAt and escalates stale post-outage inbound",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      await server.deps.db
        .update(schema.externalBridges)
        .set({ audienceMode: "open" })
        .where(eq(schema.externalBridges.id, bridge.id));
      const openBridge = (await world.bridgeRow()) as NonNullable<typeof bridge>;
      const phone = "5511900000001";
      const oneHourAgo = new Date(server.deps.now().getTime() - 60 * 60_000);
      const persisted = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge: openBridge,
          externalMessageId: `rec-stale-deadline-${world.tag}`,
          externalKey: `chat:${phone}`,
          contactHandle: phone,
          contactName: "StaleOutage",
          body: "[[reply:Should never auto-reply an hour late]]",
          preview: "Stale message",
          attachments: [],
          meta: { source: `external:uazapi:${openBridge.id}:${phone}` },
          target: phone,
          isGroup: false,
          deferOpenRateLimit: true,
          expectedWebhookSecretHash: openBridge.webhookSecretHash,
          now: oneHourAgo,
        }),
      );
      if (persisted.kind !== "needs_rate_limit") throw new Error("expected needs_rate_limit");

      await processDueDeskTurns(server.deps, {
        hooks: {
          admit: async () => ({ target: phone, isGroup: false }),
          dispatch: async () => {},
        },
      });
      await settle(server);

      expect(await world.outbound(persisted.conv.id)).toHaveLength(0);
      const [turn] = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.conversationId, persisted.conv.id));
      expect(turn?.status).toBe("escalated");
      expect(turn?.lastErrorCode).toBe("auto_reply_deadline_exceeded");
      const [attempt] = turn
        ? await server.deps.db.select().from(deskTurnAttempts).where(eq(deskTurnAttempts.turnId, turn.id))
        : [];
      expect(attempt?.model).toBeNull();
      const handoffs = await world.events("desk.handoff_requested");
      expect(handoffs.some((e) => e.payload.errorCode === "auto_reply_deadline_exceeded")).toBe(true);
    },
    SERVER_TEST_MS,
  );
});
