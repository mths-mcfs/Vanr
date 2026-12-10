import { describe, expect, test } from "bun:test";
import { MAX_STEP_OUTPUT_BYTES, outputTooLarge, sizeWithin } from "./simulate";
import {
  boundFanOutOutput,
  FAN_OUT_OUTPUT_TARGET_BYTES,
  type FanOutItemResult,
  isInterruptedPaidStep,
  parseOrchestratePlan,
  resolveItemsPath,
  trimToUtf8Bytes,
} from "./worker-loop";

describe("worker-loop pure helpers", () => {
  test("resolveItemsPath resolves $.input, input, and $.steps paths safely without prototype traversal", () => {
    const scope = {
      input: { items: [{ id: "a" }, { id: "b" }], nested: { list: [1, 2, 3] } },
      steps: { fetch: { rows: [{ id: "r1" }] } },
    };
    expect(resolveItemsPath(scope, "$.input.items")).toEqual([{ id: "a" }, { id: "b" }]);
    expect(resolveItemsPath(scope, "input.nested.list")).toEqual([1, 2, 3]);
    expect(resolveItemsPath(scope, "$.steps.fetch.rows")).toEqual([{ id: "r1" }]);
    expect(resolveItemsPath(scope, "steps.fetch.rows.0.id")).toBe("r1");
    expect(resolveItemsPath(scope, "$.input.missing")).toBeUndefined();
    expect(resolveItemsPath(scope, "$.input.constructor")).toBeUndefined();
    expect(resolveItemsPath(scope, "$.input.__proto__")).toBeUndefined();
  });

  test("parseOrchestratePlan validates JSON / fenced JSON, caps maxItems, rejects duplicates, and filters skills", () => {
    const fenced =
      '```json\n[{"id":"t1","role":"Analyst","instructions":"Check margins","skills":["finance","rogue"]},{"id":"t2","role":"Reviewer","instructions":"Check policy","input":{"id":2}}]\n```';
    const ok = parseOrchestratePlan(fenced, 5, ["finance"]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.subtasks).toEqual([
        { id: "t1", role: "Analyst", instructions: "Check margins", skills: ["finance"] },
        { id: "t2", role: "Reviewer", instructions: "Check policy", input: { id: 2 } },
      ]);
    }
    // Fail-closed D1: omitted allowedSkills drops all planner-requested skills instead of widening.
    const noSkills = parseOrchestratePlan(fenced, 5);
    expect(noSkills.ok && noSkills.subtasks[0]?.skills).toBeUndefined();
    expect(parseOrchestratePlan("not json", 5).ok).toBe(false);
    expect(parseOrchestratePlan("[]", 5).ok).toBe(false);
    expect(
      parseOrchestratePlan(
        JSON.stringify([
          { id: "dup", role: "A", instructions: "x" },
          { id: "dup", role: "B", instructions: "y" },
        ]),
        5,
      ).ok,
    ).toBe(false);
    expect(
      parseOrchestratePlan(
        JSON.stringify([
          { id: "1", role: "A", instructions: "x" },
          { id: "2", role: "B", instructions: "y" },
          { id: "3", role: "C", instructions: "z" },
        ]),
        2,
      ).ok,
    ).toBe(false);
  });

  test("boundFanOutOutput keeps 50 and 100 items of 1,400 chars plus summary safely below 64 KiB (S11)", () => {
    for (const count of [50, 100]) {
      const items: FanOutItemResult[] = Array.from({ length: count }, (_, i) => ({
        id: `item-${i}`,
        status: i === 0 ? "failed" : "succeeded",
        ...(i === 0
          ? { error: `Error detail: ${"E".repeat(1400)}` }
          : { output: `Result ${i}: ${"A".repeat(1400)}` }),
        turns: 2,
        costUsd: 0.001,
      }));
      const summary = `Consolidated summary: ${"S".repeat(3000)}`;
      const bounded = boundFanOutOutput({ mode: "map", items, costUsd: count * 0.001, summary });
      expect(outputTooLarge(bounded)).toBe(false);
      expect(sizeWithin(bounded, MAX_STEP_OUTPUT_BYTES)).toBeLessThanOrEqual(FAN_OUT_OUTPUT_TARGET_BYTES);
      // Even after adding server-owned `_risk` metadata, it still stays well below 64 KiB.
      const withRisk = {
        ...bounded,
        _risk: { readExternal: true, readPrivate: true, sources: ["crm.list_accounts"] },
      };
      expect(outputTooLarge(withRisk)).toBe(false);
      expect(bounded.total).toBe(count);
      expect(bounded.succeeded).toBe(count - 1);
      expect(bounded.failed).toBe(1);
      expect(bounded.items).toHaveLength(count);
      expect(bounded.items.map((x) => x.id)).toEqual(items.map((x) => x.id));
      expect(bounded.items[0]?.status).toBe("failed");
      expect(bounded.summary).toBe(summary);
      expect(bounded.truncated).toBe(true);
    }
  });

  test("trimToUtf8Bytes never exceeds byte budget or splits surrogate pairs", () => {
    const emoji = "🚀".repeat(50); // 4 bytes each = 200 bytes
    const trimmed = trimToUtf8Bytes(emoji, 30);
    expect(Buffer.byteLength(trimmed)).toBeLessThanOrEqual(30);
    // Ensure valid UTF-16 (no lone surrogate).
    expect(/[\uD800-\uDFFF]/.test(trimmed.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))).toBe(false);
  });

  test("isInterruptedPaidStep detects persisted inFlight flag (S10)", () => {
    expect(isInterruptedPaidStep(null)).toBe(false);
    expect(isInterruptedPaidStep({})).toBe(false);
    expect(isInterruptedPaidStep({ _progress: { inFlight: false } })).toBe(false);
    expect(isInterruptedPaidStep({ _progress: { inFlight: true } })).toBe(true);
  });
});
