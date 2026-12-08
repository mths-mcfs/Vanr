// The server's stop with desk turns in flight (S2): a turn already past the generation fence saves and sends before
// the database closes, and a turn still waiting in the debounce never reaches the model.
import { describe, expect, test } from "bun:test";
import { bindDeskRuntime } from "../src/integrations/desk-compiler";
import type { RealtimeEvent } from "../src/realtime/hub";
import { scriptedDesk } from "./desk-kit";
import { deskWorld } from "./desk-runtime-scenarios";
import { SERVER_TEST_MS, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";

const okFetch: typeof fetch = Object.assign(async () => Response.json({ ok: true }), {
  preconnect: () => {},
});

const TARGETS = [
  { name: "PGlite", postgres: false },
  { name: "Postgres", postgres: true },
] as const;

for (const target of TARGETS) {
  const skip = target.postgres && !TEST_POSTGRES_URL;
  describe.skipIf(skip)(skip ? `${target.name} (skipped: ${NO_POSTGRES})` : target.name, () => {
    test(
      "the stop waits for a fenced save, and a queued turn never calls the model",
      async () => {
        const server = await startTestServer({
          fetchExternal: okFetch,
          env: {
            ALLOW_PRIVATE_NETWORKS: "true",
            ALLOW_PLAINTEXT_INTEGRATIONS: "true",
            ...(target.postgres ? { DATABASE_URL: await testDatabaseUrl("desk_stop") } : {}),
          },
        });
        const published: RealtimeEvent[] = [];
        server.deps.hub.onPublish((_to, event) => published.push(event));
        const model = scriptedDesk();
        bindDeskRuntime(server.deps, { model: model.port });
        const now = await deskWorld(server, model, { debounceMs: 0 });
        const later = await deskWorld(server, model, { debounceMs: 60_000 });

        // Holds the save's transaction: the turn is past its fence there.
        const { db } = server.deps;
        const transaction = db.transaction.bind(db);
        const failures: unknown[] = [];
        let atSave!: () => void;
        const reached = new Promise<void>((r) => {
          atSave = r;
        });
        let release!: () => void;
        const released = new Promise<void>((r) => {
          release = r;
        });
        db.transaction = (async (...args: Parameters<typeof transaction>) => {
          if (!new Error().stack?.includes("saveDeskOutcome")) return transaction(...args);
          atSave();
          await released;
          try {
            return await transaction(...args);
          } catch (err) {
            failures.push(err);
            throw err;
          }
        }) as typeof db.transaction;

        let stopped = false;
        let stopping: Promise<void> | null = null;
        try {
          expect((await later.post("[[reply:Later]]")).status).toBe(202);
          expect((await now.post("[[reply:Hello]]")).status).toBe(202);
          await reached;
          stopping = server.stop().then(() => {
            stopped = true;
          });
          await Bun.sleep(300);
          expect(stopped).toBe(false);
        } finally {
          release();
          await (stopping ?? server.stop());
        }
        expect(failures).toEqual([]);
        expect(published.some((e) => e.type === "desk.message_created")).toBe(true);
        expect(now.asked()).toHaveLength(1);
        expect(later.asked()).toHaveLength(0);
      },
      SERVER_TEST_MS,
    );
  });
}
