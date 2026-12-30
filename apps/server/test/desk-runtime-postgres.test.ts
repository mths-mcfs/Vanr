// Save fence locks sector/bridge FOR SHARE and conversation FOR NO KEY UPDATE.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { ModelError } from "@vanr/engine/models/types";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { persistAndAdmitInboundMessage } from "../src/desk/admission";
import {
  claimPendingDelivery,
  cleanupAbandonedDelivery,
  fencedDeliveryLaunch,
  InboundDuplicateRollbackError,
  persistInboundConversationMessage,
  recoverStaleSendingDeliveries,
  settleOutboundDelivery,
} from "../src/desk/delivery";
import {
  acquireCredentialExecution,
  computeCredentialFingerprint,
  recordCredentialFailure,
} from "../src/desk/health";
import { processDueDeskTurns } from "../src/desk/turn-worker";
import { claimNextDeskTurn } from "../src/desk/turns";
import { recoverPendingDeskDeliveries } from "../src/integrations/desk-bridges";
import {
  bindDeskRuntime,
  type DeskModelPort,
  resetDeskRuntimeForTest,
  saveDeskOutcome,
} from "../src/integrations/desk-compiler";
import type { RunningServer } from "../src/server";
import { type ScriptedDesk, scriptedDesk } from "./desk-kit";
import {
  deskWorld,
  messageRow,
  pendingReply,
  rawConversation,
  registerDeskScenarios,
} from "./desk-runtime-scenarios";
import { SERVER_TEST_MS, settle, startTestServer } from "./harness";
import { forcedPair, instrumented, outcome, wrapQuery } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { call } from "./route-calls";

const sent: string[] = [];
const okFetch: typeof fetch = Object.assign(
  async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return Response.json({ ok: true });
  },
  { preconnect: () => {} },
);

describe.skipIf(!TEST_POSTGRES_URL)(
  TEST_POSTGRES_URL ? "desk runtime on Postgres" : `desk runtime on Postgres (skipped: ${NO_POSTGRES})`,
  () => {
    let server: RunningServer;
    let model: ScriptedDesk;
    let admin: postgres.Sql;
    beforeAll(async () => {
      const url = await testDatabaseUrl("desk_rt");
      admin = postgres(url, { max: 1, onnotice: () => {} });
      server = await startTestServer({
        fetchExternal: okFetch,
        env: {
          DATABASE_URL: url,
          ALLOW_PRIVATE_NETWORKS: "true",
          ALLOW_PLAINTEXT_INTEGRATIONS: "true",
        },
      });
      model = scriptedDesk();
      bindDeskRuntime(server.deps, { model: model.port });
    }, SERVER_TEST_MS);
    afterAll(async () => {
      resetDeskRuntimeForTest(server.deps);
      await server?.stop();
      await admin?.end({ timeout: 5 });
    }, SERVER_TEST_MS);

    registerDeskScenarios(() => ({ server, model, sent }));

    async function waitForSectorLockWait() {
      for (let i = 0; i < 400; i++) {
        const rows = await server.deps.db.execute(
          sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike '%"sectors"%'`,
        );
        if (Array.isArray(rows) && rows.length > 0) return;
        await Bun.sleep(25);
      }
      throw new Error("nothing ever waited on the sector's lock");
    }

    async function heldDelete(sectorId: string) {
      let go!: () => void;
      let locked!: () => void;
      const proceed = new Promise<void>((r) => {
        go = r;
      });
      const holding = new Promise<void>((r) => {
        locked = r;
      });
      const done = server.deps.db.transaction(async (tx) => {
        await tx
          .select({ id: schema.sectors.id })
          .from(schema.sectors)
          .where(eq(schema.sectors.id, sectorId))
          .for("update");
        locked();
        await proceed;
        await tx.delete(schema.sectors).where(eq(schema.sectors.id, sectorId));
      });
      await holding;
      return { go, done };
    }

    test(
      "a desk save and a desk send lock the sector before the bridge, as a sector's delete does: no deadlock",
      async () => {
        const save = await deskWorld(server, model);
        const raw = await rawConversation(server, save, ["Hi"]);
        const del = await heldDelete(save.sectorId);
        const saving = saveDeskOutcome(server.deps, {
          snap: raw.snap,
          out: raw.out,
          batch: raw.rows,
          result: { outcome: { kind: "replied", text: "Hello" }, leadFields: {} },
          processIds: new Map(),
        });
        await waitForSectorLockWait();
        del.go();
        await del.done;
        expect(await saving).toEqual({ kind: "fenced", reason: "bridge_config_changed" });

        const send = await deskWorld(server, model);
        const pending = await pendingReply(server, send, `Locked ${send.tag}`);
        const del2 = await heldDelete(send.sectorId);
        await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
        await waitForSectorLockWait();
        del2.go();
        await del2.done;
        await settle(server);
        const row = await messageRow(server, pending.messageId);
        expect([row?.deliveryStatus, row?.deliveryError]).toEqual(["revoked", "bridge_unbound"]);
        expect(sent.some((b) => b.includes(`Locked ${send.tag}`))).toBe(false);
      },
      SERVER_TEST_MS,
    );

    test(
      "forced: concurrent duplicate inbound webhooks increment unreadCount once on Postgres",
      async () => {
        const world = await deskWorld(server, model);
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const convId = newId("ecv");
        const key = `chat:pg-dup-${world.tag}`;
        await server.deps.db.insert(schema.externalConversations).values({
          id: convId,
          workspaceId: world.workspaceId,
          bridgeId: bridge.id,
          platform: bridge.platform,
          destinationEpoch: bridge.destinationEpoch,
          externalKey: key,
          contactHandle: `55119${world.tag.slice(-6)}`,
          unreadCount: 0,
        });

        const extMsgId = `pg-dup-msg-${world.tag}`;
        const run = await forcedPair(
          admin,
          "desk-inbound-dup",
          "select",
          (_side, hooks) => {
            const db = instrumented(server.deps.db, hooks);
            return db.transaction((tx) =>
              persistInboundConversationMessage(tx as unknown as Db, {
                bridge,
                externalMessageId: extMsgId,
                externalKey: key,
                contactHandle: `55119${world.tag.slice(-6)}`,
                contactName: "Dup",
                body: "Hello duplicate",
                preview: "Hello duplicate",
                attachments: [],
                meta: { source: `external:uazapi:${bridge.id}:dup` },
                now: new Date(),
              }),
            );
          },
          { match: "external_conversations" },
        );

        const [conv] = await server.deps.db
          .select()
          .from(schema.externalConversations)
          .where(eq(schema.externalConversations.id, convId));
        const rows = await server.deps.db
          .select()
          .from(schema.externalMessages)
          .where(
            and(
              eq(schema.externalMessages.bridgeId, bridge.id),
              eq(schema.externalMessages.externalMessageId, extMsgId),
            ),
          );
        outcome(
          "desk-inbound-dup",
          {
            kinds: [run.a.kind, run.b.kind].sort(),
            unreadCount: conv?.unreadCount ?? -1,
            messageCount: rows.length,
          },
          {
            kinds: ["created", "duplicate"],
            unreadCount: 1,
            messageCount: 1,
          },
        );
      },
      SERVER_TEST_MS,
    );

    test(
      "forced: stale outbound claim cannot launch after lease takeover and Emenda E3 promotes late post-launch acceptance",
      async () => {
        const world = await deskWorld(server, model);
        const pending = await pendingReply(server, world, `Fence ${world.tag}`);
        const claimA = await claimPendingDelivery(server.deps.db, pending.messageId, { leaseMs: 60_000 });
        if (!claimA) throw new Error("expected claimA");

        await server.deps.db
          .update(schema.externalMessages)
          .set({ deliveryClaimedAt: sql`now() - interval '120 seconds'` })
          .where(eq(schema.externalMessages.id, pending.messageId));

        const claimB = await claimPendingDelivery(server.deps.db, pending.messageId, { leaseMs: 60_000 });
        if (!claimB) throw new Error("expected claimB");

        let launchedA = 0;
        let launchedB = 0;
        const staleRes = await fencedDeliveryLaunch({
          db: server.deps.db,
          ownership: claimA.ownership,
          leaseMs: 60_000,
          prevAttempts: 0,
          alreadySending: false,
          signal: new AbortController().signal,
          abortReason: () => "aborted",
          checkGate: async () => ({ ok: true }),
          launch: async () => {
            launchedA++;
            return "a";
          },
          onSending: () => {},
        });
        const freshRes = await fencedDeliveryLaunch({
          db: server.deps.db,
          ownership: claimB.ownership,
          leaseMs: 60_000,
          prevAttempts: 0,
          alreadySending: false,
          signal: new AbortController().signal,
          abortReason: () => "aborted",
          checkGate: async () => ({ ok: true }),
          launch: async () => {
            launchedB++;
            return "b";
          },
          onSending: () => {},
        });

        await server.deps.db
          .update(schema.externalMessages)
          .set({ deliveryClaimedAt: sql`now() - interval '120 seconds'` })
          .where(eq(schema.externalMessages.id, pending.messageId));
        const staleRecovered = await recoverStaleSendingDeliveries(server.deps.db, {
          leaseMs: 1_000,
          limit: 50,
        });
        expect(staleRecovered.map((r) => r.id)).toContain(pending.messageId);
        expect((await messageRow(server, pending.messageId))?.deliveryStatus).toBe("ambiguous");

        const promoted = await settleOutboundDelivery(server.deps.db, claimB.ownership, {
          status: "sent",
          attempts: 1,
          error: null,
          httpStatus: 200,
          launched: true,
          leaseMs: 1_000,
          recordedAt: new Date().toISOString(),
        });
        const finalRow = await messageRow(server, pending.messageId);
        outcome(
          "desk-delivery-fence",
          {
            staleKind: staleRes.kind,
            freshKind: freshRes.kind,
            launchedA,
            launchedB,
            promotedFromAmbiguous: promoted.promotedFromAmbiguous,
            finalStatus: finalRow?.deliveryStatus ?? null,
          },
          {
            staleKind: "ownership_lost",
            freshKind: "response",
            launchedA: 0,
            launchedB: 1,
            promotedFromAmbiguous: true,
            finalStatus: "sent",
          },
        );
      },
      SERVER_TEST_MS,
    );

    test(
      "forced: gate lock held across lease expiry aborts launch via clock_timestamp on Postgres",
      async () => {
        const world = await deskWorld(server, model);
        const pending = await pendingReply(server, world, `LockExp ${world.tag}`);
        const claim = await claimPendingDelivery(server.deps.db, pending.messageId, { leaseMs: 150 });
        if (!claim) throw new Error("expected claim");

        let lockedBridge!: () => void;
        let releaseBridge!: () => void;
        const bridgeHeld = new Promise<void>((r) => {
          lockedBridge = r;
        });
        const bridgeGo = new Promise<void>((r) => {
          releaseBridge = r;
        });
        const holder = server.deps.db.transaction(async (tx) => {
          await tx
            .select({ id: schema.externalBridges.id })
            .from(schema.externalBridges)
            .where(eq(schema.externalBridges.id, world.bridgeId))
            .for("update");
          lockedBridge();
          await bridgeGo;
        });
        await bridgeHeld;

        let launched = 0;
        const launchRun = fencedDeliveryLaunch({
          db: server.deps.db,
          ownership: claim.ownership,
          leaseMs: 150,
          prevAttempts: 0,
          alreadySending: false,
          signal: new AbortController().signal,
          abortReason: () => "aborted",
          checkGate: async (tx) => {
            await tx
              .select({ id: schema.externalBridges.id })
              .from(schema.externalBridges)
              .where(eq(schema.externalBridges.id, world.bridgeId))
              .for("share");
            return { ok: true };
          },
          launch: async () => {
            launched++;
            return "ok";
          },
          onSending: () => {},
        });

        await Bun.sleep(250);
        releaseBridge();
        await holder;

        const res = await launchRun;
        const row = await messageRow(server, pending.messageId);
        expect([res.kind, launched, row?.deliveryStatus]).toEqual(["ownership_lost", 0, "pending"]);
      },
      SERVER_TEST_MS,
    );

    test(
      "forced: concurrent cross-key duplicate inbound rolls back orphan conversation on Postgres",
      async () => {
        const world = await deskWorld(server, model);
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const extMsgId = `pg-cross-key-${world.tag}`;
        const keyA = `chat:cross-a-${world.tag}`;
        const keyB = `chat:cross-b-${world.tag}`;
        const now = new Date();

        let arrived = 0;
        let openBarrier!: () => void;
        const barrier = new Promise<void>((r) => {
          openBarrier = r;
        });
        const runCrossKey = async (externalKey: string, handle: string) => {
          try {
            return await server.deps.db.transaction(async (tx) => {
              let heldOnce = false;
              const wrapped = new Proxy(tx, {
                get(target, prop) {
                  if (prop === "select") {
                    return (...args: unknown[]) =>
                      wrapQuery((target.select as (...a: unknown[]) => unknown)(...args), async (q) => {
                        const sqlStr = typeof q?.toSQL === "function" ? q.toSQL().sql : "";
                        if (!heldOnce && sqlStr.includes("external_messages")) {
                          heldOnce = true;
                          arrived++;
                          if (arrived === 2) openBarrier();
                          await barrier;
                        }
                      });
                  }
                  const value = Reflect.get(target, prop, target);
                  return typeof value === "function" ? value.bind(target) : value;
                },
              });
              return await persistInboundConversationMessage(wrapped as unknown as Db, {
                bridge,
                externalMessageId: extMsgId,
                externalKey,
                contactHandle: handle,
                contactName: "Cross",
                body: "Same external id",
                preview: "Same external id",
                attachments: [],
                meta: { source: `external:uazapi:${bridge.id}:${handle}` },
                now,
              });
            });
          } catch (err) {
            if (err instanceof InboundDuplicateRollbackError) return { kind: "rollback" as const };
            throw err;
          }
        };

        const [resA, resB] = await Promise.all([
          runCrossKey(keyA, `55117${world.tag.slice(-6)}`),
          runCrossKey(keyB, `55116${world.tag.slice(-6)}`),
        ]);
        const convs = await server.deps.db
          .select()
          .from(schema.externalConversations)
          .where(eq(schema.externalConversations.bridgeId, bridge.id));
        const msgs = await server.deps.db
          .select()
          .from(schema.externalMessages)
          .where(
            and(
              eq(schema.externalMessages.bridgeId, bridge.id),
              eq(schema.externalMessages.externalMessageId, extMsgId),
            ),
          );
        expect([resA.kind, resB.kind].sort()).toEqual(["created", "rollback"]);
        expect(convs).toHaveLength(1);
        expect(convs[0]?.unreadCount).toBe(1);
        expect(msgs).toHaveLength(1);
      },
      SERVER_TEST_MS,
    );

    test(
      "forced: abandoned pending cleanup evaluates live lease after acquiring message lock on Postgres",
      async () => {
        const world = await deskWorld(server, model);
        const pending = await pendingReply(server, world, `CleanExp ${world.tag}`);
        const claim = await claimPendingDelivery(server.deps.db, pending.messageId, { leaseMs: 150 });
        if (!claim) throw new Error("expected claim");

        let lockedMsg!: () => void;
        let releaseMsg!: () => void;
        const msgHeld = new Promise<void>((r) => {
          lockedMsg = r;
        });
        const msgGo = new Promise<void>((r) => {
          releaseMsg = r;
        });
        const holder = server.deps.db.transaction(async (tx) => {
          await tx
            .select({ id: schema.externalMessages.id })
            .from(schema.externalMessages)
            .where(eq(schema.externalMessages.id, pending.messageId))
            .for("update");
          lockedMsg();
          await msgGo;
        });
        await msgHeld;

        const cleanupRun = cleanupAbandonedDelivery(server.deps.db, claim.ownership, false, 150);
        await Bun.sleep(250);
        releaseMsg();
        await holder;
        await cleanupRun;

        const row = await messageRow(server, pending.messageId);
        expect(row?.deliveryClaimToken).toBe(claim.ownership.claimToken);
        expect(row?.deliveryClaimedAt).not.toBeNull();
      },
      SERVER_TEST_MS,
    );

    test(
      "forced: two workers contending for the same due desk turn yield exactly one winner on Postgres",
      async () => {
        const world = await deskWorld(server, model, { debounceMs: 0 });
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const phone = "5511900000001";
        const persisted = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `pg-turn-claim-${world.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "Contender",
            body: "Hello cluster",
            preview: "Hello cluster",
            attachments: [],
            meta: { source: `external:uazapi:${bridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: server.deps.now(),
          }),
        );
        if (persisted.kind !== "created" || !persisted.turn) throw new Error("expected turn");
        const turnId = persisted.turn.id;

        const run = await forcedPair(
          admin,
          "desk-turn-claim",
          "select",
          (_side, hooks) => {
            const db = instrumented(server.deps.db, hooks);
            return claimNextDeskTurn(db, { turnId, skipPrecheck: true });
          },
          { match: "desk_turns" },
        );

        const winners = [run.a, run.b].filter((r) => r !== null);
        const [finalTurn] = await server.deps.db
          .select()
          .from(schema.deskTurns)
          .where(eq(schema.deskTurns.id, turnId));
        outcome(
          "desk-turn-claim",
          {
            claimedCount: winners.length,
            attempts: finalTurn?.attempts ?? -1,
            status: finalTurn?.status ?? null,
          },
          {
            claimedCount: 1,
            attempts: 1,
            status: "running",
          },
        );
      },
      SERVER_TEST_MS,
    );

    test(
      "forced: expired desk turn lease prevents stale worker from committing while fresh owner commits once on Postgres",
      async () => {
        const world = await deskWorld(server, model, { debounceMs: 0 });
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const phone = "5511900000001";
        const persisted = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `pg-turn-lease-${world.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "Lease",
            body: "Check lease fence",
            preview: "Check lease fence",
            attachments: [],
            meta: { source: `external:uazapi:${bridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: server.deps.now(),
          }),
        );
        if (persisted.kind !== "created" || !persisted.turn) throw new Error("expected turn");
        const turnId = persisted.turn.id;

        const claimA = await claimNextDeskTurn(server.deps.db, { turnId, skipPrecheck: true });
        if (!claimA?.claimToken) throw new Error("expected claimA");

        await server.deps.db
          .update(schema.deskTurns)
          .set({ leaseUntil: sql`clock_timestamp() - interval '60 seconds'` })
          .where(eq(schema.deskTurns.id, turnId));

        const snap = {
          workspaceId: world.workspaceId,
          bridgeId: bridge.id,
          version: bridge.version,
          epoch: bridge.destinationEpoch,
          sectorId: world.sectorId,
          conversationId: persisted.conv.id,
        };
        const outTarget = { sectorName: "Sales", target: phone, isGroup: false };

        const unreclaimed = await saveDeskOutcome(server.deps, {
          snap,
          out: outTarget,
          batch: [persisted.msg],
          result: { outcome: { kind: "replied", text: "Unreclaimed Postgres reply" }, leadFields: {} },
          processIds: new Map(),
          turn: {
            turnId,
            claimToken: claimA.claimToken,
            claimedSeq: claimA.claimedSeq ?? 1,
            automationGeneration: claimA.automationGeneration,
            quietMs: 0,
          },
        });

        const claimB = await claimNextDeskTurn(server.deps.db, { turnId, skipPrecheck: true });
        const stale = claimB?.claimToken
          ? await saveDeskOutcome(server.deps, {
              snap,
              out: outTarget,
              batch: [persisted.msg],
              result: { outcome: { kind: "replied", text: "Stale Postgres reply" }, leadFields: {} },
              processIds: new Map(),
              turn: {
                turnId,
                claimToken: claimA.claimToken,
                claimedSeq: claimA.claimedSeq ?? 1,
                automationGeneration: claimA.automationGeneration,
                quietMs: 0,
              },
            })
          : null;
        const fresh = claimB?.claimToken
          ? await saveDeskOutcome(server.deps, {
              snap,
              out: outTarget,
              batch: [persisted.msg],
              result: { outcome: { kind: "replied", text: "Fresh Postgres reply" }, leadFields: {} },
              processIds: new Map(),
              turn: {
                turnId,
                claimToken: claimB.claimToken,
                claimedSeq: claimB.claimedSeq ?? 1,
                automationGeneration: claimB.automationGeneration,
                quietMs: 0,
              },
            })
          : null;
        const outMsgs = await world.outbound(persisted.conv.id);
        outcome(
          "desk-turn-lease-fence",
          {
            unreclaimedKind: unreclaimed.kind,
            unreclaimedReason: unreclaimed.kind === "fenced" ? unreclaimed.reason : null,
            reclaimed: Boolean(claimB?.claimToken),
            staleKind: stale?.kind ?? null,
            staleReason: stale?.kind === "fenced" ? stale.reason : null,
            freshKind: fresh?.kind ?? null,
            outboundBodies: outMsgs.map((m) => m.body),
          },
          {
            unreclaimedKind: "fenced",
            unreclaimedReason: "ownership_lost",
            reclaimed: true,
            staleKind: "fenced",
            staleReason: "ownership_lost",
            freshKind: "saved",
            outboundBodies: ["Fresh Postgres reply"],
          },
        );
      },
      SERVER_TEST_MS,
    );

    test(
      "forced: desk turn row lock held across lease expiry fences saveDeskOutcome via clock_timestamp on Postgres",
      async () => {
        const world = await deskWorld(server, model, { debounceMs: 0 });
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const phone = "5511900000001";
        const persisted = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge,
            externalMessageId: `pg-turn-lockexp-${world.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "LockExp",
            body: "Check post-lock clock",
            preview: "Check post-lock clock",
            attachments: [],
            meta: { source: `external:uazapi:${bridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: server.deps.now(),
          }),
        );
        if (persisted.kind !== "created" || !persisted.turn) throw new Error("expected turn");
        const turnId = persisted.turn.id;
        const claim = await claimNextDeskTurn(server.deps.db, {
          turnId,
          skipPrecheck: true,
          leaseMs: 150,
        });
        if (!claim?.claimToken) throw new Error("expected claim");

        let lockedTurn!: () => void;
        let releaseTurn!: () => void;
        const turnHeld = new Promise<void>((r) => {
          lockedTurn = r;
        });
        const turnGo = new Promise<void>((r) => {
          releaseTurn = r;
        });
        const holder = server.deps.db.transaction(async (tx) => {
          await tx
            .select({ id: schema.deskTurns.id })
            .from(schema.deskTurns)
            .where(eq(schema.deskTurns.id, turnId))
            .for("update");
          lockedTurn();
          await turnGo;
        });
        await turnHeld;

        const saveRun = saveDeskOutcome(server.deps, {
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
          result: { outcome: { kind: "replied", text: "Late after lock" }, leadFields: {} },
          processIds: new Map(),
          turn: {
            turnId,
            claimToken: claim.claimToken,
            claimedSeq: claim.claimedSeq ?? 1,
            automationGeneration: claim.automationGeneration,
            quietMs: 0,
          },
        });

        await Bun.sleep(250);
        releaseTurn();
        await holder;

        const res = await saveRun;
        expect(res).toEqual({ kind: "fenced", reason: "ownership_lost" });
        expect(await world.outbound(persisted.conv.id)).toHaveLength(0);
      },
      SERVER_TEST_MS,
    );

    test(
      "durable desk_turns recover after post-commit crash, survive 46-photo rate-limit burst, enforce anti-starvation and replan compatible bridge edits on Postgres",
      async () => {
        const crashWorld = await deskWorld(server, model, { debounceMs: 0 });
        const crashBridge = await crashWorld.bridgeRow();
        if (!crashBridge) throw new Error("bridge missing");
        const phone = "5511900000001";
        const crashPersisted = await server.deps.db.transaction((tx) =>
          persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
            bridge: crashBridge,
            externalMessageId: `pg-crash-${crashWorld.tag}`,
            externalKey: `chat:${phone}`,
            contactHandle: phone,
            contactName: "Crash PG",
            body: `[[reply:Recovered on Postgres ${crashWorld.tag}]]`,
            preview: "Crash PG",
            attachments: [],
            meta: { source: `external:uazapi:${crashBridge.id}:${phone}` },
            target: phone,
            isGroup: false,
            now: server.deps.now(),
          }),
        );
        if (crashPersisted.kind !== "created" || !crashPersisted.turn) throw new Error("expected turn");
        expect(await processDueDeskTurns(server.deps, { conversationId: crashPersisted.conv.id })).toBe(1);
        await settle(server);
        expect((await crashWorld.outbound(crashPersisted.conv.id)).map((m) => m.body)).toEqual([
          `Recovered on Postgres ${crashWorld.tag}`,
        ]);

        const burstWorld = await deskWorld(server, model, {
          debounceMs: 250,
          deskConfig: {
            debounceMs: 250,
            openPolicy: { maxMessagesPerContactPerMin: 5, maxNewContactsPerDay: 50 },
          },
        });
        expect((await burstWorld.patch({ audienceMode: "open" })).status).toBe(200);
        const burstBridge = await burstWorld.bridgeRow();
        if (!burstBridge) throw new Error("bridge missing");
        const burstPhone = `551177${burstWorld.tag.slice(-6).replace(/\D/g, "2")}01`;
        let burstCid = "";
        for (let i = 1; i <= 46; i++) {
          const r = await server.deps.db.transaction((tx) =>
            persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
              bridge: burstBridge,
              externalMessageId: `pg-burst-${burstWorld.tag}-${i}`,
              externalKey: `chat:${burstPhone}`,
              contactHandle: burstPhone,
              contactName: "Album PG",
              body: i === 5 ? `[[reply:PG album reply ${burstWorld.tag}]]` : `Photo ${i}`,
              preview: `Photo ${i}`,
              attachments: [],
              meta: { source: `external:uazapi:${burstBridge.id}:${burstPhone}` },
              target: burstPhone,
              isGroup: false,
              now: server.deps.now(),
            }),
          );
          if (r.kind !== "created") throw new Error("expected created");
          burstCid = r.conv.id;
        }
        await server.deps.db
          .update(schema.deskTurns)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(schema.deskTurns.conversationId, burstCid));
        expect(await processDueDeskTurns(server.deps, { conversationId: burstCid })).toBe(1);
        await settle(server);
        expect((await burstWorld.outbound(burstCid)).map((m) => m.body)).toEqual([
          `PG album reply ${burstWorld.tag}`,
        ]);

        const starveWorld = await deskWorld(server, model, { debounceMs: 0 });
        const holdTag = `pg-starve-${starveWorld.tag}`;
        const first = await starveWorld.post(`[[hold:${holdTag}]] [[reply:PG frozen 1]]`);
        await model.held(holdTag);
        const starveCid = first.body.conversationId as string;
        await server.deps.db
          .update(schema.deskTurns)
          .set({ maxWaitAt: sql`clock_timestamp() - interval '5 seconds'` })
          .where(eq(schema.deskTurns.conversationId, starveCid));
        await starveWorld.post("[[reply:PG followup 2]]");
        model.release(holdTag);
        await settle(server);
        expect((await starveWorld.outbound(starveCid)).map((m) => m.body)).toEqual([
          "PG frozen 1",
          "PG followup 2",
        ]);
      },
      SERVER_TEST_MS,
    );

    test(
      "forced: two workers contending for an expired open credential grant exactly one half_open probe on Postgres",
      async () => {
        const world = await deskWorld(server, model, { debounceMs: 0 });
        const created = await call(world.admin, "POST", `${world.w}/credentials`, {
          label: `PG Probe ${world.tag}`,
          provider: "anthropic",
          apiKey: `sk-ant-pg-probe-${world.tag}`,
        });
        expect(created.status).toBe(201);
        const credId = created.body.id as string;
        const [credRow] = await server.deps.db
          .select()
          .from(schema.credentials)
          .where(eq(schema.credentials.id, credId));
        if (!credRow) throw new Error("credential missing");
        const credentialKey = `cred:${credId}`;
        const identity = {
          workspaceId: world.workspaceId,
          credentialKey,
          credentialId: credId,
          credentialFingerprint: computeCredentialFingerprint({ kind: "credential", row: credRow }),
        };
        const opened = await recordCredentialFailure(server.deps.db, {
          ...identity,
          errorCode: "auth",
          errorStatus: 401,
          immediateOpen: true,
          probeToken: null,
        });
        expect(opened.opened).toBe(true);
        await server.deps.db
          .update(schema.deskCredentialHealth)
          .set({ cooldownUntil: sql`clock_timestamp() - interval '1 second'` })
          .where(
            and(
              eq(schema.deskCredentialHealth.workspaceId, world.workspaceId),
              eq(schema.deskCredentialHealth.credentialKey, credentialKey),
            ),
          );

        const run = await forcedPair(
          admin,
          "desk-health-probe",
          "select",
          (_side, hooks) => acquireCredentialExecution(instrumented(server.deps.db, hooks), identity),
          { match: "desk_credential_health" },
        );
        const results = [run.a, run.b];
        const probes = results.filter((r) => r.kind === "proceed" && r.mode === "half_open_probe");
        const blocked = results.filter((r) => r.kind === "blocked" && r.state === "half_open");
        const tokensValid = probes.every((r) => r.kind === "proceed" && Boolean(r.probeToken));
        outcome(
          "desk-health-probe",
          {
            probes: probes.length,
            blocked: blocked.length,
            tokensValid,
          },
          {
            probes: 1,
            blocked: 1,
            tokensValid: true,
          },
        );
      },
      SERVER_TEST_MS,
    );

    test(
      "credential rotation resets open health, wakes waiting_provider turns, and expired deadlines escalate without zombie replies on Postgres",
      async () => {
        const world = await deskWorld(server, model, { debounceMs: 0 });
        expect((await world.patch({ audienceMode: "open" })).status).toBe(200);
        const created = await call(world.admin, "POST", `${world.w}/credentials`, {
          label: "PG Desk Cred",
          provider: "anthropic",
          apiKey: "sk-ant-pg-old-0001",
        });
        expect(created.status).toBe(201);
        const credId = created.body.id as string;
        await server.deps.db.insert(schema.sectorGrants).values({
          id: newId("sgr"),
          workspaceId: world.workspaceId,
          sectorId: world.sectorId,
          resourceKind: "credential",
          resourceId: credId,
          mode: "use",
        });
        const [sec] = await server.deps.db
          .select()
          .from(schema.sectors)
          .where(eq(schema.sectors.id, world.sectorId));
        if (!sec) throw new Error("sector missing");
        await server.deps.db
          .update(schema.sectors)
          .set({ executionProfile: { ...sec.executionProfile, credentialId: credId } })
          .where(eq(schema.sectors.id, world.sectorId));
        const [credBefore] = await server.deps.db
          .select()
          .from(schema.credentials)
          .where(eq(schema.credentials.id, credId));
        if (!credBefore) throw new Error("cred missing");
        const beforeFp = computeCredentialFingerprint({ kind: "credential", row: credBefore });
        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");

        let failAuth = true;
        const port: DeskModelPort = {
          resolve: async () => ({
            provider: {
              kind: "anthropic",
              keySource: "workspace",
              async *stream() {
                if (failAuth) {
                  throw new ModelError("auth", "401 PG Outage", undefined, undefined, 401);
                }
                yield {
                  type: "turn",
                  content: [{ type: "text", text: "PG recovered after rotation" }],
                  raw: null,
                  stop: "end_turn",
                  usage: {
                    inputTokens: 10,
                    cachedTokens: 0,
                    cacheWriteTokens: 0,
                    cacheWrite1hTokens: 0,
                    outputTokens: 5,
                  },
                };
              },
            },
            model: "claude-haiku-5-5",
            test: true,
          }),
        };
        bindDeskRuntime(server.deps, { model: port });
        try {
          const freshIn = await server.deps.db.transaction((tx) =>
            persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
              bridge,
              externalMessageId: `pg-rot-fresh-${world.tag}`,
              externalKey: "chat:5511955000001",
              contactHandle: "5511955000001",
              contactName: "Fresh PG",
              body: "Fresh during outage",
              preview: "Fresh during outage",
              attachments: [],
              meta: { source: `external:uazapi:${bridge.id}:5511955000001` },
              target: "5511955000001",
              isGroup: false,
              now: server.deps.now(),
            }),
          );
          const staleIn = await server.deps.db.transaction((tx) =>
            persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
              bridge,
              externalMessageId: `pg-rot-stale-${world.tag}`,
              externalKey: "chat:5511955000002",
              contactHandle: "5511955000002",
              contactName: "Stale PG",
              body: "Expired during outage",
              preview: "Expired during outage",
              attachments: [],
              meta: { source: `external:uazapi:${bridge.id}:5511955000002` },
              target: "5511955000002",
              isGroup: false,
              now: server.deps.now(),
            }),
          );
          if (freshIn.kind !== "created" || !freshIn.turn || staleIn.kind !== "created" || !staleIn.turn) {
            throw new Error("expected created turns");
          }
          await server.deps.db
            .update(schema.deskTurns)
            .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
            .where(eq(schema.deskTurns.id, freshIn.turn.id));
          await processDueDeskTurns(server.deps, { conversationId: freshIn.conv.id });
          await settle(server);

          const [healthBefore] = await server.deps.db
            .select()
            .from(schema.deskCredentialHealth)
            .where(
              and(
                eq(schema.deskCredentialHealth.workspaceId, world.workspaceId),
                eq(schema.deskCredentialHealth.credentialKey, `cred:${credId}`),
              ),
            );
          expect(healthBefore?.state).toBe("open");

          await server.deps.db
            .update(schema.deskTurns)
            .set({
              status: "waiting_provider",
              autoReplyDeadlineAt: sql`clock_timestamp() - interval '1 second'`,
              availableAt: sql`clock_timestamp() + interval '10 minutes'`,
            })
            .where(eq(schema.deskTurns.id, staleIn.turn.id));

          failAuth = false;
          const rotated = await call(world.admin, "POST", `${world.w}/credentials/${credId}/rotate`, {
            apiKey: "sk-ant-pg-new-0002",
          });
          expect(rotated.status).toBe(200);
          await settle(server);
          await processDueDeskTurns(server.deps, { conversationId: staleIn.conv.id });
          await settle(server);

          const [healthAfter] = await server.deps.db
            .select()
            .from(schema.deskCredentialHealth)
            .where(
              and(
                eq(schema.deskCredentialHealth.workspaceId, world.workspaceId),
                eq(schema.deskCredentialHealth.credentialKey, `cred:${credId}`),
              ),
            );
          expect(healthAfter?.state).toBe("healthy");
          expect(healthAfter?.credentialFingerprint).not.toBe(beforeFp);
          expect((await world.outbound(freshIn.conv.id)).map((m) => m.body)).toEqual([
            "PG recovered after rotation",
          ]);
          expect(await world.outbound(staleIn.conv.id)).toHaveLength(0);
          const [staleTurn] = await server.deps.db
            .select()
            .from(schema.deskTurns)
            .where(eq(schema.deskTurns.id, staleIn.turn.id));
          expect(staleTurn?.status).toBe("escalated");
          expect(staleTurn?.outcomeKind).toBe("deadline_expired");
          expect(staleTurn?.lastErrorCode).toBe("auto_reply_deadline_exceeded");
        } finally {
          bindDeskRuntime(server.deps, { model: model.port });
        }
      },
      SERVER_TEST_MS,
    );
  },
);
