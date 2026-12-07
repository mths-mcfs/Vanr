// The desk runtime scenarios (desk-runtime-scenarios.ts) on a real Postgres, where the save's fence takes row
// locks on separate connections: the sector and the bridge `FOR SHARE`, the conversation `FOR NO KEY UPDATE`, in the
// order a sector's delete takes them. These run only where VANR_TEST_POSTGRES_URL points to a throwaway Postgres.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { eq, sql } from "drizzle-orm";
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
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";

/** The bodies sent to the provider, in order. */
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
    beforeAll(async () => {
      server = await startTestServer({
        fetchExternal: okFetch,
        env: {
          DATABASE_URL: await testDatabaseUrl("desk_rt"),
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
    }, SERVER_TEST_MS);

    registerDeskScenarios(() => ({ server, model, sent }));

    /** Waits until a backend of the test database waits on a lock over `sectors` (the signal, not a timer). */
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

    /** A sector's delete held between its two steps: the row locked `FOR UPDATE`, then the delete (bridges SET NULL). */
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
  },
);
