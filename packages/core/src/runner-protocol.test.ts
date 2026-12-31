import { describe, expect, test } from "bun:test";
import {
  BROWSER_HEADED_FEATURE,
  HARNESS_MODEL_ID_RE,
  INFERENCE_DURABLE_FEATURE,
  opArgs,
  RUNNER_ERROR_CODES,
  type RunnerErrorCode,
  runnerFrame,
  SECTOR_BROWSER_FEATURE,
  SECTOR_HARNESS_FEATURE,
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
