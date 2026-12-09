// The `deterministic_code` executor on the real QuickJS sandbox: a JSON source stays a template, JavaScript reads the
// run's data and returns the step's output, and nothing gets out of the sandbox (no tool, no host, no environment).
import { describe, expect, test } from "bun:test";
import { QuickJsSandbox } from "../runtime/code-mode/quickjs-sandbox";
import { CODE_DATA_MAX_BYTES, quickJsCodeExecutor } from "./code-executor";
import type { StepContext } from "./motor";
import { MAX_STEP_OUTPUT_BYTES } from "./simulate";

const SANDBOX_MS = 30_000;

function ctx(source: string, over: Partial<StepContext> = {}): StepContext & { source: string } {
  return {
    workspaceId: "ws_1",
    sectorId: "sec_1",
    processId: "proc_1",
    runId: `prun_${crypto.randomUUID()}`,
    version: 1,
    stepId: "calc",
    attempt: 1,
    input: { amount: 120, items: [1, 2, 3] },
    steps: { fetch: { total: 7 } },
    trigger: "manual",
    actor: { type: "person", id: "u_1" },
    untrusted: false,
    risk: { flags: [], reasons: [] },
    signal: new AbortController().signal,
    ...over,
    source,
  };
}

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err as { code: string; message: string; retryable: boolean };
  }
  throw new Error("expected the step to fail");
};

describe("quickJsCodeExecutor", () => {
  const exec = quickJsCodeExecutor({ timeoutMs: 3_000 });

  test("a JSON source is still a template", async () => {
    const out = await exec.run(ctx('{"total":"$.steps.fetch.total","outcome":"ok"}'));
    expect(out.output).toEqual({ total: 7, outcome: "ok" });
  });

  test("a bad template fails as code_error, without running JavaScript", async () => {
    expect((await failure(exec.run(ctx("[1,2]")))).code).toBe("process.code_error");
  });

  test(
    "JavaScript reads input and steps and returns the output",
    async () => {
      const source = `
        const sum = input.items.reduce((a, b) => a + b, 0);
        return { sum, doubled: input.amount * 2, fetched: steps.fetch.total, outcome: sum > 5 ? "big" : "small" };
      `;
      const out = await exec.run(ctx(source));
      expect(out.output).toEqual({ sum: 6, doubled: 240, fetched: 7, outcome: "big" });
    },
    SANDBOX_MS,
  );

  test(
    "code may name its own input and steps",
    async () => {
      const out = await exec.run(ctx("const input = 1; let steps = 2; return { v: input + steps };"));
      expect(out.output).toEqual({ v: 3 });
    },
    SANDBOX_MS,
  );

  test(
    "code reaches nothing outside: call() is refused and there is no host or environment",
    async () => {
      const source = `
        let called = "no error";
        try { await call("workspace.issue.create", { title: "x" }); } catch (e) { called = e.name + ":" + e.code; }
        return {
          called,
          process: typeof process,
          require: typeof require,
          fetch: typeof fetch,
          bun: typeof Bun,
          tools: (await listTools()).length,
        };
      `;
      const out = await exec.run(ctx(source));
      expect(out.output).toEqual({
        called: "PermissionDenied:no-tools",
        process: "undefined",
        require: "undefined",
        fetch: "undefined",
        bun: "undefined",
        tools: 0,
      });
    },
    SANDBOX_MS,
  );

  test(
    "a value that isn't one JSON object fails the step",
    async () => {
      for (const source of ["return [1, 2];", "return 42;", "const x = 1;"]) {
        const err = await failure(exec.run(ctx(source)));
        expect(err.code).toBe("process.code_error");
      }
    },
    SANDBOX_MS,
  );

  test(
    "a thrown error and a syntax error fail as code_error with the message",
    async () => {
      const thrown = await failure(exec.run(ctx('throw new Error("refund over limit");')));
      expect(thrown).toMatchObject({ code: "process.code_error", retryable: false });
      expect(thrown.message).toContain("refund over limit");
      expect((await failure(exec.run(ctx("return {")))).code).toBe("process.code_error");
    },
    SANDBOX_MS,
  );

  test(
    "a loop that never ends is stopped at the time limit",
    async () => {
      const quick = quickJsCodeExecutor({ timeoutMs: 300 });
      const err = await failure(quick.run(ctx("while (true) {}")));
      expect(err.code).toBe("process.code_timeout");
    },
    SANDBOX_MS,
  );

  test(
    "a memory bomb runs out of memory",
    async () => {
      const source = "const a = []; while (true) a.push(new Array(1e6).fill(1)); return {};";
      const err = await failure(exec.run(ctx(source)));
      expect(["process.code_memory", "process.code_error"]).toContain(err.code);
    },
    SANDBOX_MS,
  );

  test(
    "an output past the cap fails the step",
    async () => {
      const source = `return { big: "x".repeat(${MAX_STEP_OUTPUT_BYTES} + 10) };`;
      expect((await failure(exec.run(ctx(source)))).code).toBe("process.output_too_large");
    },
    SANDBOX_MS,
  );

  test("data past the cap fails before the sandbox starts", async () => {
    const big = { blob: "y".repeat(CODE_DATA_MAX_BYTES + 1) };
    expect((await failure(exec.run(ctx("return {};", { input: big })))).code).toBe(
      "process.code_data_too_large",
    );
  });

  test("data under the cap that escapes past the sandbox's start message fails cleanly, with no child started", async () => {
    let spawned = 0;
    const counted = quickJsCodeExecutor({ sandbox: new QuickJsSandbox({ onSpawn: () => spawned++ }) });
    const input = { q: '"'.repeat(131_050) };
    expect(Buffer.byteLength(JSON.stringify({ input, steps: {} }))).toBeLessThanOrEqual(CODE_DATA_MAX_BYTES);
    const err = await failure(counted.run(ctx("return { n: input.q.length };", { input, steps: {} })));
    expect(err.code).toBe("process.code_data_too_large");
    expect(spawned).toBe(0);
  });
});
