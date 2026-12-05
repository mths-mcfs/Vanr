import { describe, expect, test } from "bun:test";
import type { ToolSpec } from "@vanr/engine/models/types";
import { RUNNER_CODE_MODE_TOOL } from "../runners/agent-tools";
import { CODE_RUN_TOOL } from "./code-mode/tool";
import { DEFAULT_PINNED, DEFER_FROM_TOKENS, withLoading } from "./tool-loading";

function dummySpec(name: string, padChars = 500): ToolSpec {
  return {
    name,
    description: `${name}: ${"d".repeat(padChars)}`,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
  };
}

describe("tool-loading", () => {
  test("includes code_run in DEFAULT_PINNED and keeps code_run and runner_code_mode pinned above 3,000 tokens", async () => {
    expect(DEFAULT_PINNED).toContain(CODE_RUN_TOOL);

    // Build enough tools to exceed DEFER_FROM_TOKENS (3,000 tokens).
    const specs: ToolSpec[] = [
      dummySpec("search"),
      dummySpec(CODE_RUN_TOOL),
      dummySpec(RUNNER_CODE_MODE_TOOL),
      dummySpec("ask_user"),
      ...Array.from({ length: 30 }, (_, i) => dummySpec(`tool_${i}`, 600)),
    ];

    // Even when the agent's 30-day history fills all pinned slots with other tools, code_run and runner_code_mode stay pinned.
    const loaded = await withLoading(
      specs,
      ["tool_0", "tool_1", "tool_2", "tool_3", "tool_4", "tool_5", "tool_6"],
      DEFER_FROM_TOKENS,
    );

    const codeRun = loaded.find((s) => s.name === CODE_RUN_TOOL);
    const runnerCodeMode = loaded.find((s) => s.name === RUNNER_CODE_MODE_TOOL);
    const deferred = loaded.filter((s) => s.deferLoading);
    expect(codeRun?.deferLoading).toBeUndefined();
    expect(runnerCodeMode?.deferLoading).toBeUndefined();
    expect(deferred.length).toBeGreaterThan(15);
  });
});
