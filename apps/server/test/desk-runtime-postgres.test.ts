// The desk runtime scenarios (desk-runtime-scenarios.ts) on a real Postgres, where the save's fence takes row
// locks on separate connections: the bridge and the sector `FOR SHARE`, the conversation `FOR NO KEY UPDATE`.
// These run only where VANR_TEST_POSTGRES_URL points to a throwaway Postgres.
import { afterAll, beforeAll, describe } from "bun:test";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../src/integrations/desk-compiler";
import type { RunningServer } from "../src/server";
import { type ScriptedDesk, scriptedDesk } from "./desk-kit";
import { registerDeskScenarios } from "./desk-runtime-scenarios";
import { SERVER_TEST_MS, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";

const okFetch: typeof fetch = Object.assign(async () => Response.json({ ok: true }), {
  preconnect: () => {},
});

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

    registerDeskScenarios(() => ({ server, model }));
  },
);
