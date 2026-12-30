import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ModelEvent, ModelProvider, ModelRequest } from "@vanr/engine/models/types";
import { type ReplayEnv, type ReplayModelTurn, runA4imovReplaySuite } from "../../test/desk-eval/eval";
import { SERVER_TEST_MS, startTestServer } from "../../test/harness";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import type { RunningServer } from "../server";
import { configureDeskCredentialHealthForTest } from "./health";
import { configureDeskTurnLimitsForTest } from "./turns";

type ModelHandler = (req: ModelRequest, step: number) => Promise<ReplayModelTurn> | ReplayModelTurn;
type FetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response;

let server: RunningServer;
let modelHandler: ModelHandler = () => ({
  type: "turn",
  content: [{ type: "text", text: "default" }],
  raw: null,
  stop: "end_turn",
  usage: { inputTokens: 10, cachedTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 5 },
});
let fetchHandler: FetchHandler = () => Response.json({ ok: true, messageid: "wamid-default" });

const provider: ModelProvider = {
  kind: "anthropic",
  keySource: "workspace",
  async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
    const step = req.messages.filter((m) => m.role === "assistant").length;
    yield await modelHandler(req, step);
  },
};

const fakeFetch: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return fetchHandler(url, init);
  },
  { preconnect: () => {} },
);

const env: ReplayEnv = {
  get server() {
    return server;
  },
  setModelHandler(fn) {
    modelHandler = fn;
  },
  setFetchHandler(fn) {
    fetchHandler = fn;
  },
};

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: fakeFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  bindDeskRuntime(server.deps, {
    model: {
      resolve: async () => ({ provider, model: "claude-haiku-5-5", test: true }),
    },
  });
}, SERVER_TEST_MS);

beforeEach(() => {
  configureDeskCredentialHealthForTest();
  configureDeskTurnLimitsForTest();
  modelHandler = () => ({
    type: "turn",
    content: [{ type: "text", text: "default" }],
    raw: null,
    stop: "end_turn",
    usage: { inputTokens: 10, cachedTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, outputTokens: 5 },
  });
  fetchHandler = () => Response.json({ ok: true, messageid: "wamid-default" });
});

afterAll(async () => {
  configureDeskCredentialHealthForTest();
  configureDeskTurnLimitsForTest();
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

describe("A4IMOV continuous replay evaluation suite", () => {
  test(
    "passes all 6 real production incident scenarios deterministically",
    async () => {
      const report = await runA4imovReplaySuite(env);
      const failures = report.scenarios
        .filter((s) => !s.passed)
        .map((s) => ({
          id: s.id,
          failed: s.assertions.filter((a) => !a.passed),
        }));
      expect(failures).toEqual([]);
      expect(report.total).toBe(6);
      expect(report.passed).toBe(6);
      expect(report.allPassed).toBe(true);
      expect(report.scenarios.map((s) => s.id)).toEqual([
        "auth_401_outage",
        "album_46_burst",
        "cleides_from_me",
        "catalog_normalize_and_drift",
        "process_intent_and_effects_k2",
        "anti_repetition_consult_no_reply",
      ]);
    },
    SERVER_TEST_MS,
  );
});
