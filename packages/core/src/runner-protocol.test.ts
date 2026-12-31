import { describe, expect, test } from "bun:test";
import {
  BROWSER_HEADED_FEATURE,
  featureFor,
  HARNESS_MODEL_ID_RE,
  INFERENCE_DURABLE_FEATURE,
  opArgs,
  RUNNER_ERROR_CODES,
  type RunnerErrorCode,
  runnerFrame,
  SECTOR_BROWSER_FEATURE,
  SECTOR_HARNESS_FEATURE,
  SECTOR_PRINCIPAL_OPS,
  serverFrame,
} from "./runner-protocol";

describe("HARNESS_MODEL_ID_RE and harness.turn model validation", () => {
  const validModels = [
    "a",
    "opus",
    "claude-sonnet-4",
    "opencode-go/deepseek-v4.1-flash",
    "anthropic/claude-sonnet-4@20250514",
    "openai:gpt-5.4",
    "google/gemini-2.5-pro@latest",
    `m${"a".repeat(119)}`,
  ];

  const invalidModels = [
    "",
    "-m",
    "--evil",
    "/leading-slash",
    "@leading-at",
    ".leading-dot",
    "gpt 5",
    "model;rm -rf /",
    "model$HOME",
    "model\nnewline",
    `m${"a".repeat(120)}`,
  ];

  test.each(validModels)("accepts valid model id: %s", (model) => {
    expect(HARNESS_MODEL_ID_RE.test(model)).toBe(true);
    const parsed = opArgs["harness.turn"].safeParse({
      runId: "run_12345678",
      executor: "opencode",
      model,
      system: "system",
      prompt: "hello",
      tools: [],
    });
    expect(parsed.success).toBe(true);
  });

  test.each(invalidModels)("rejects invalid model id: %s", (model) => {
    expect(HARNESS_MODEL_ID_RE.test(model)).toBe(false);
    const parsed = opArgs["harness.turn"].safeParse({
      runId: "run_12345678",
      executor: "opencode",
      model,
      system: "system",
      prompt: "hello",
      tools: [],
    });
    expect(parsed.success).toBe(false);
  });
});

describe("Wave 0 runner capability constants and no_slot error code", () => {
  test("exports expected capability constants accepted in hello frames", () => {
    const features = [
      SECTOR_HARNESS_FEATURE,
      SECTOR_BROWSER_FEATURE,
      INFERENCE_DURABLE_FEATURE,
      BROWSER_HEADED_FEATURE,
    ];
    expect(features).toEqual([
      "sector.harness.1",
      "sector.browser.1",
      "inference.durable.1",
      "browser.headed.1",
    ]);

    const parsed = runnerFrame.safeParse({
      type: "hello",
      version: "0.3.0",
      protocol: 2,
      os: "linux",
      arch: "x64",
      hostname: "runner-1",
      workDir: null,
      paused: false,
      access: {
        folders: [],
        tools: { claude: true, codex: true, commands: false, browser: true },
      },
      browser: true,
      executors: ["claude_code"],
      jobs: [],
      features,
    });
    expect(parsed.success).toBe(true);
  });

  test("includes no_slot in typed error codes and validates result error frames", () => {
    const code: RunnerErrorCode = "no_slot";
    expect(RUNNER_ERROR_CODES).toContain(code);

    const okFrame = runnerFrame.safeParse({
      type: "result",
      id: "req_1",
      ok: false,
      error: { code: "no_slot", message: "runner inference pool full" },
    });
    expect(okFrame.success).toBe(true);

    const badFrame = runnerFrame.safeParse({
      type: "result",
      id: "req_1",
      ok: false,
      error: { code: "unknown_error_code", message: "nope" },
    });
    expect(badFrame.success).toBe(false);
  });
});

describe("durable inference and sector harness protocol", () => {
  test("includes harness.turn, inference, and sector browser ops in SECTOR_PRINCIPAL_OPS", () => {
    expect(SECTOR_PRINCIPAL_OPS).toContain("harness.turn");
    expect(SECTOR_PRINCIPAL_OPS).toContain("inference.start");
    expect(SECTOR_PRINCIPAL_OPS).toContain("inference.status");
    expect(SECTOR_PRINCIPAL_OPS).toContain("inference.cancel");
    expect(SECTOR_PRINCIPAL_OPS).toContain("browser.open");
    expect(SECTOR_PRINCIPAL_OPS).toContain("browser.act");
    expect(SECTOR_PRINCIPAL_OPS).toContain("browser.inspect");
    expect(SECTOR_PRINCIPAL_OPS).toContain("browser.close");
  });

  test("maps feature gates for harness.turn, durable inference, and sector browser ops", () => {
    expect(featureFor("harness.turn")).toBeNull();
    expect(featureFor("harness.turn", { sector: true })).toBe(SECTOR_HARNESS_FEATURE);
    expect(featureFor("inference.start")).toBe(INFERENCE_DURABLE_FEATURE);
    expect(featureFor("inference.status")).toBe(INFERENCE_DURABLE_FEATURE);
    expect(featureFor("inference.cancel")).toBe(INFERENCE_DURABLE_FEATURE);
    expect(featureFor("browser.open")).toBeNull();
    expect(featureFor("browser.open", { sector: true })).toBeNull();
    expect(featureFor("browser.open", { sector: true, sectorPrincipal: true })).toBe(SECTOR_BROWSER_FEATURE);
    expect(featureFor("browser.act", { sector: true, sectorPrincipal: true })).toBe(SECTOR_BROWSER_FEATURE);
    expect(featureFor("browser.inspect", { sector: true, sectorPrincipal: true })).toBe(
      SECTOR_BROWSER_FEATURE,
    );
    expect(featureFor("browser.close", { sector: true, sectorPrincipal: true })).toBe(SECTOR_BROWSER_FEATURE);
  });

  test("preserves sector browser session and launch fields in browser opArgs", () => {
    const policy = { driver: "agent" as const, level: "free" as const, sites: [], privateRanges: [] };
    const openParsed = opArgs["browser.open"].safeParse({
      url: "https://portal.example.com",
      policy,
      profileId: "crm_portal",
      leaseOwner: "bsl_12345",
      headless: false,
      humanWaitTimeoutMs: 120_000,
    });
    expect(openParsed.success).toBe(true);
    if (openParsed.success) {
      expect(openParsed.data).toMatchObject({
        profileId: "crm_portal",
        leaseOwner: "bsl_12345",
        headless: false,
        humanWaitTimeoutMs: 120_000,
      });
    }

    const closeParsed = opArgs["browser.close"].safeParse({
      profileId: "crm_portal",
      leaseOwner: "bsl_12345",
    });
    expect(closeParsed.success).toBe(true);
    if (closeParsed.success) {
      expect(closeParsed.data).toEqual({ profileId: "crm_portal", leaseOwner: "bsl_12345" });
    }

    expect(
      opArgs["browser.open"].safeParse({ url: "https://portal.example.com", policy, profileId: "../bad" })
        .success,
    ).toBe(false);
    expect(
      opArgs["browser.open"].safeParse({
        url: "https://portal.example.com",
        policy,
        humanWaitTimeoutMs: 0,
      }).success,
    ).toBe(false);
  });

  test("validates inference opArgs and enforces hasTools when tools are non-empty", () => {
    const validNoTools = opArgs["inference.start"].safeParse({
      requestId: "inf_req_1234",
      attemptId: "inf_att_1234",
      executor: "claude_code",
      model: "claude-sonnet-4",
      system: "system",
      prompt: "hello",
      tools: [],
      hasTools: false,
      reconnectWindowMs: 1000,
    });
    expect(validNoTools.success).toBe(true);

    const validWithTools = opArgs["inference.start"].safeParse({
      requestId: "inf_req_5678",
      executor: "codex",
      system: "system",
      prompt: "hello",
      tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
      hasTools: true,
    });
    expect(validWithTools.success).toBe(true);

    const mismatchTools = opArgs["inference.start"].safeParse({
      requestId: "inf_req_9999",
      executor: "claude_code",
      system: "system",
      prompt: "hello",
      tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
      hasTools: false,
    });
    expect(mismatchTools.success).toBe(false);

    expect(opArgs["inference.status"].safeParse({ requestId: "inf_req_1234" }).success).toBe(true);
    expect(opArgs["inference.status"].safeParse({ requestId: "bad" }).success).toBe(false);
    expect(opArgs["inference.cancel"].safeParse({ requestId: "inf_req_1234" }).success).toBe(true);
    expect(opArgs["inference.cancel"].safeParse({ requestId: "bad" }).success).toBe(false);
  });

  test("validates inference.done/inference.ack and rejects empty callId frames", () => {
    expect(
      runnerFrame.safeParse({
        type: "inference.done",
        requestId: "inf_req_1234",
        attemptId: "inf_att_1234",
        status: "completed",
        result: {
          text: "ok",
          usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 },
          model: "claude-sonnet-4",
        },
        error: null,
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:01.000Z",
      }).success,
    ).toBe(true);

    expect(
      runnerFrame.safeParse({
        type: "harness.tool",
        id: "req_1",
        callId: "",
        name: "search",
        input: {},
      }).success,
    ).toBe(false);

    expect(
      serverFrame.safeParse({
        type: "inference.ack",
        requestId: "inf_req_1234",
      }).success,
    ).toBe(true);

    expect(
      serverFrame.safeParse({
        type: "harness.tool_result",
        id: "req_1",
        callId: "",
        content: "ok",
        isError: false,
      }).success,
    ).toBe(false);

    const sampleTurnResult = {
      text: "ok",
      usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 },
      model: "claude-sonnet-4",
    };

    expect(
      runnerFrame.safeParse({
        type: "inference.done",
        requestId: "inf_req_1234",
        status: "completed",
      }).success,
    ).toBe(false);

    expect(
      runnerFrame.safeParse({
        type: "inference.done",
        requestId: "inf_req_1234",
        status: "completed",
        result: null,
      }).success,
    ).toBe(false);

    expect(
      runnerFrame.safeParse({
        type: "inference.done",
        requestId: "inf_req_1234",
        status: "failed",
        result: sampleTurnResult,
      }).success,
    ).toBe(false);

    expect(
      runnerFrame.safeParse({
        type: "inference.done",
        requestId: "inf_req_1234",
        status: "failed",
        result: null,
        error: { code: "harness_failed", message: "boom", failureClass: "unknown" },
      }).success,
    ).toBe(true);
  });
});
