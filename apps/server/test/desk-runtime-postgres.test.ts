// Save fence locks sector/bridge FOR SHARE and conversation FOR NO KEY UPDATE.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import {
  claimPendingDelivery,
  fencedDeliveryLaunch,
  persistInboundConversationMessage,
  recoverStaleSendingDeliveries,
  settleOutboundDelivery,
} from "../src/desk/delivery";
import { recoverPendingDeskDeliveries } from "../src/integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest, saveDeskOutcome } from "../src/integrations/desk-compiler";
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
import { forcedPair, instrumented, outcome } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";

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
  },
);
