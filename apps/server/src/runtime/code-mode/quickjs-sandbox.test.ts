// Adapted and extended from agent-code-mode's QuickJsSandbox attack & lifecycle test suite (Apache-2.0)
// for Vanr's Bun QuickJS-ng WASM subprocess transport.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { CallReply, LogLevel, SandboxOutcome, ToolSummary } from "./protocol";
import { MAX_ERROR_CHARS, OMITTED_ERROR_SENTINEL, OMITTED_LOG_SENTINEL } from "./protocol";
import { CodeRunAdmission, childEnv, QuickJsSandbox, type QuickJsSandboxOptions } from "./quickjs-sandbox";
import { createRedactor } from "./redact";
import { createCodeRunTool } from "./tool";

interface Recorded {
  readonly outcome: SandboxOutcome;
  readonly calls: { tool: string; args: unknown }[];
  readonly logs: { level: LogLevel; text: string }[];
  readonly elapsedMs: number;
}

type OnCall = (tool: string, args: unknown, signal: AbortSignal, index: number) => Promise<CallReply>;

const echo: OnCall = async (tool, args) => {
  await new Promise((resolve) => setTimeout(resolve, 1));
  return { ok: true, value: { tool, args } };
};

async function runSandbox(
  code: string,
  options: {
    onCall?: OnCall;
    onDescribe?: (tool: string) => CallReply;
    tools?: readonly ToolSummary[];
    timeoutMs?: number;
    memoryBytes?: number;
    signal?: AbortSignal;
    runId?: string;
    sandbox?: QuickJsSandboxOptions;
  } = {},
): Promise<Recorded> {
  const sandbox = new QuickJsSandbox(options.sandbox);
  const calls: Recorded["calls"] = [];
  const logs: Recorded["logs"] = [];
  const onCall = options.onCall ?? echo;
  const started = Date.now();
  const outcome = await sandbox.run(code, {
    runId: options.runId,
    timeoutMs: options.timeoutMs ?? 10_000,
    memoryBytes: options.memoryBytes ?? 64 * 1024 * 1024,
    signal: options.signal ?? new AbortController().signal,
    tools: options.tools ?? [{ name: "search", description: "Search workspace" }],
    onDescribe: options.onDescribe,
    onCall: (tool, args, signal) => {
      calls.push({ tool, args });
      return onCall(tool, args, signal, calls.length - 1);
    },
    onLog: (level, text) => logs.push({ level, text }),
  });
  return { outcome, calls, logs, elapsedMs: Date.now() - started };
}

function okValue(outcome: SandboxOutcome): unknown {
  if (!outcome.ok)
    throw new Error(`expected ok, got ${outcome.kind}: ${outcome.error.name}: ${outcome.error.message}`);
  return outcome.value;
}

function failOutcome(outcome: SandboxOutcome): Extract<SandboxOutcome, { ok: false }> {
  if (outcome.ok) throw new Error(`expected failure, got ${JSON.stringify(outcome.value)}`);
  return outcome;
}

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe("QuickJsSandbox: async bindings, discovery & FIFO serialization", () => {
  test("runs async JS, exposes listTools/describeTool/call, and formats console logs", async () => {
    const { outcome, logs, calls } = await runSandbox(
      `
      const listed = await listTools();
      const schema = await describeTool("search");
      console.log("listed", listed.length);
      console.warn("careful");
      const res = await call("search", { query: "roadmap" });
      return { listed, schema, res };
      `,
      {
        tools: [{ name: "search", description: "Search workspace content" }],
        onDescribe: (name) =>
          name === "search"
            ? { ok: true, value: { name, inputSchema: { type: "object", required: ["query"] } } }
            : { ok: false, error: { name: "ToolError", code: "unknown-tool", message: "unknown" } },
      },
    );
    expect(okValue(outcome)).toEqual({
      listed: [{ name: "search", description: "Search workspace content" }],
      schema: { name: "search", inputSchema: { type: "object", required: ["query"] } },
      res: { tool: "search", args: { query: "roadmap" } },
    });
    expect(calls).toEqual([{ tool: "search", args: { query: "roadmap" } }]);
    expect(logs).toEqual([
      { level: "log", text: "listed 1" },
      { level: "warn", text: "careful" },
    ]);
  });

  test("Promise.all composes multiple bindings while host executes them strictly FIFO", async () => {
    const events: string[] = [];
    const { outcome } = await runSandbox(
      `
      return await Promise.all([
        call("search", { id: 1 }),
        call("search", { id: 2 }),
        call("search", { id: 3 }),
      ]);
      `,
      {
        onCall: async (_tool, args) => {
          const id = (args as { id: number }).id;
          events.push(`start:${id}`);
          await new Promise((resolve) => setTimeout(resolve, id === 1 ? 35 : 5));
          events.push(`end:${id}`);
          return { ok: true, value: { id } };
        },
      },
    );
    expect(okValue(outcome)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    // Strict FIFO: call 2 never starts before call 1 ends, and call 3 never starts before call 2 ends.
    expect(events).toEqual(["start:1", "end:1", "start:2", "end:2", "start:3", "end:3"]);
  });

  test("handles both awaited and unawaited promise rejections cleanly without hanging or crashing", async () => {
    const unawaited = await runSandbox(
      `
      void Promise.reject(new Error("unhandled-bg"));
      return "survived";
      `,
    );
    expect(okValue(unawaited.outcome)).toBe("survived");

    const awaited = await runSandbox(
      `
      await Promise.reject(new TypeError("boom"));
      `,
    );
    const f = failOutcome(awaited.outcome);
    expect(f.kind).toBe("error");
    expect(f.error.name).toBe("TypeError");
    expect(f.error.message).toBe("boom");
  });

  test("counts every call attempt against maxCalls before enqueueing, including invalid/refused calls", async () => {
    const { outcome, calls } = await runSandbox(
      `
      const results = [];
      // 1st attempt: circular non-JSON argument (refused before IPC, still counted!)
      const cyclic = {}; cyclic.self = cyclic;
      try { await call("search", cyclic); } catch (e) { results.push("c1:" + e.code); }
      // 2nd attempt: valid call
      results.push("c2:" + (await call("search", { n: 2 })).args.n);
      // 3rd attempt: exceeds maxCalls=2
      try { await call("search", { n: 3 }); } catch (e) { results.push("c3:" + e.code + ":" + e.message); }
      return results;
      `,
      { sandbox: { maxCalls: 2 } },
    );
    expect(okValue(outcome)).toEqual([
      "c1:invalid-args",
      "c2:2",
      expect.stringContaining("c3:tool-error:binding call limit reached: a run may make at most 2 calls"),
    ]);
    expect(calls).toEqual([{ tool: "search", args: { n: 2 } }]);
  });
});

describe("QuickJsSandbox: ambient authority & environment secret isolation", () => {
  test("exposes no host globals, timers, or dynamic imports", async () => {
    const { outcome, calls } = await runSandbox(`
      const forbidden = [
        "require", "process", "fetch", "Deno", "Bun", "std", "os", "module", "exports", "Buffer",
        "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "performance", "WebSocket",
      ];
      const types = Object.fromEntries(forbidden.map((k) => [k, typeof globalThis[k]]));
      let fsImport = "loaded";
      try { await import("node:fs"); } catch { fsImport = "rejected"; }
      return { types, fsImport };
    `);
    expect(okValue(outcome)).toEqual({
      types: Object.fromEntries(
        [
          "require",
          "process",
          "fetch",
          "Deno",
          "Bun",
          "std",
          "os",
          "module",
          "exports",
          "Buffer",
          "setTimeout",
          "setInterval",
          "setImmediate",
          "queueMicrotask",
          "performance",
          "WebSocket",
        ].map((k) => [k, "undefined"]),
      ),
      fsImport: "rejected",
    });
    expect(calls).toEqual([]);
  });

  test("strips process.env secrets from the spawned Bun child process", async () => {
    const canary = `canary-secret-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const dbUrl = `postgres://admin:${canary}@db.internal:5432/vanr`;
    const prevCanary = process.env.CODE_MODE_TEST_CANARY;
    const prevDb = process.env.CODE_MODE_TEST_DATABASE_URL;
    process.env.CODE_MODE_TEST_CANARY = canary;
    process.env.CODE_MODE_TEST_DATABASE_URL = dbUrl;
    let childEnviron = "";
    let childPid = 0;
    try {
      expect(childEnv({ CODE_MODE_TEST_CANARY: canary, DATABASE_URL: dbUrl }, "linux")).toEqual({
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
      });
      const recorded = await runSandbox(`return await call("search", { q: "probe" });`, {
        sandbox: { onSpawn: (p) => (childPid = p) },
        onCall: async () => {
          if (process.platform === "linux" && childPid > 0) {
            childEnviron = readFileSync(`/proc/${childPid}/environ`, "utf8");
          }
          return { ok: true, value: { ok: true } };
        },
      });
      expect(recorded.outcome.ok).toBe(true);
      if (process.platform === "linux") {
        expect(childEnviron.length).toBeGreaterThan(0);
        expect(childEnviron).not.toContain(canary);
        expect(childEnviron).not.toContain("CODE_MODE_TEST_CANARY");
        expect(childEnviron).not.toContain("CODE_MODE_TEST_DATABASE_URL");
      }
    } finally {
      if (prevCanary === undefined) delete process.env.CODE_MODE_TEST_CANARY;
      else process.env.CODE_MODE_TEST_CANARY = prevCanary;
      if (prevDb === undefined) delete process.env.CODE_MODE_TEST_DATABASE_URL;
      else process.env.CODE_MODE_TEST_DATABASE_URL = prevDb;
    }
  });
});

describe("QuickJsSandbox: prototype pollution & resource abuse", () => {
  test("keeps host prototypes intact and keeps bindings working after intrinsic overrides", async () => {
    const { outcome } = await runSandbox(`
      Object.prototype.polluted = 1;
      Array.prototype.map = function () { return "hijacked"; };
      JSON.stringify = () => '"hijacked"';
      JSON.parse = () => "hijacked";
      Promise.prototype.then = function () { throw new Error("hijacked then"); };
      const viaParse = { ["__proto__"]: { injected: true }, ok: true };
      const called = await call("search", { q: "safe" });
      return { viaParse, called };
    `);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect([1].map((x) => x + 1)).toEqual([2]);
    expect(Object.prototype).not.toHaveProperty("injected");
    const res = okValue(outcome) as { viaParse: Record<string, unknown>; called: unknown };
    expect(Object.getPrototypeOf(res.viaParse)).toBe(Object.prototype);
    expect((res.viaParse as { injected?: unknown }).injected).toBeUndefined();
    expect(res.called).toEqual({ tool: "search", args: { q: "safe" } });
  });

  test("turns stack overflow into a script RangeError without crashing", async () => {
    const uncaught = failOutcome(
      (await runSandbox("function f(n) { return f(n + 1) + 1; } return f(0);")).outcome,
    );
    expect(uncaught.kind).toBe("error");
    expect(uncaught.error.name).toBe("RangeError");

    const caught = await runSandbox("function f() { f(); } try { f(); } catch (e) { return e.name; }");
    expect(okValue(caught.outcome)).toBe("RangeError");
  });

  test("stops WASM OOM fatally so catch/finally blocks never run", async () => {
    const bomb = `
      let a = [];
      try {
        for (;;) a.push({ a: 1, b: [1, 2, 3] });
      } catch (e) {
        a = null;
        console.log("catch ran");
        await call("search", { q: "after-oom" });
      } finally {
        console.log("finally ran");
      }
      return "recovered";
    `;
    const { outcome, logs, calls } = await runSandbox(bomb, { memoryBytes: 32 * 1024 * 1024 });
    expect(failOutcome(outcome).kind).toBe("oom");
    expect(logs).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("terminates an infinite loop on timeout and reaps the child", async () => {
    let pid = 0;
    const { outcome, elapsedMs } = await runSandbox("for (;;) { try { for (;;) {} } catch {} }", {
      timeoutMs: 600,
      sandbox: { onSpawn: (p) => (pid = p) },
    });
    expect(failOutcome(outcome).kind).toBe("timeout");
    expect(elapsedMs).toBeLessThan(2_500);
    expect(pid).toBeGreaterThan(0);
    expect(processGone(pid)).toBe(true);
  });

  test("stops busy-loop reply flood with ReplyBufferFull (oom)", async () => {
    const cap = 2 * 1024 * 1024;
    const big = "x".repeat(512 * 1024);
    const { outcome, elapsedMs } = await runSandbox(
      'for (let i = 0; i < 40; i++) call("search", { i }); while (true) {}',
      {
        timeoutMs: 10_000,
        onCall: async () => ({ ok: true, value: { text: big } }),
        sandbox: { maxPendingReplyBytes: cap, maxCalls: 100 },
      },
    );
    const f = failOutcome(outcome);
    expect(f.kind).toBe("oom");
    expect(f.error.name).toBe("ReplyBufferFull");
    expect(elapsedMs).toBeLessThan(5_000);
  });
});

describe("QuickJsSandbox: lifecycle, cancellation, missing artifacts & admission", () => {
  test("early return stops queued calls and awaits cancellation/settlement of in-flight call", async () => {
    const started: string[] = [];
    let inFlightSettled = false;
    let inFlightAborted = false;
    let pid = 0;

    const { outcome } = await runSandbox(
      `
      void call("search", { id: "first" });
      void call("search", { id: "second" });
      return "early-done";
      `,
      {
        sandbox: { onSpawn: (p) => (pid = p) },
        onCall: async (_tool, args, signal) => {
          const id = (args as { id: string }).id;
          started.push(id);
          await new Promise<void>((resolve) => {
            const done = () => {
              inFlightAborted = signal.aborted;
              setTimeout(() => {
                inFlightSettled = true;
                resolve();
              }, 20);
            };
            if (signal.aborted) return done();
            signal.addEventListener("abort", done, { once: true });
          });
          return { ok: true, value: { id } };
        },
      },
    );

    expect(okValue(outcome)).toBe("early-done");
    // By the time run() returns, the child is already reaped, the queued 2nd call never started,
    // and any started in-flight call has aborted and fully settled.
    expect(processGone(pid)).toBe(true);
    expect(started).not.toContain("second");
    if (started.includes("first")) {
      expect(inFlightAborted).toBe(true);
      expect(inFlightSettled).toBe(true);
    }
  });

  test("AbortSignal sends SIGKILL, reaps child PID completely, and forwards no later calls", async () => {
    const controller = new AbortController();
    let pid = 0;
    let callSettled = false;

    const { outcome, calls } = await runSandbox(
      'await call("search", { step: 1 }); await call("search", { step: 2 }); return "done";',
      {
        signal: controller.signal,
        sandbox: { onSpawn: (p) => (pid = p) },
        onCall: async (_tool, _args, signal) => {
          setTimeout(() => controller.abort(), 15);
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              callSettled = true;
              return resolve();
            }
            signal.addEventListener(
              "abort",
              () => {
                setTimeout(() => {
                  callSettled = true;
                  resolve();
                }, 15);
              },
              { once: true },
            );
          });
          return { ok: true, value: {} };
        },
      },
    );

    expect(failOutcome(outcome).kind).toBe("killed");
    expect(pid).toBeGreaterThan(0);
    // Child PID is already completely reaped and in-flight call settled before run() resolved.
    expect(processGone(pid)).toBe(true);
    expect(callSettled).toBe(true);
    expect(calls).toEqual([{ tool: "search", args: { step: 1 } }]);
  });

  test("fails closed with SandboxUnavailable when WASM artifact or child entry is missing", async () => {
    const missingWasm = await runSandbox("return 1;", {
      sandbox: { wasmPath: "/nonexistent/path/emscripten-module.wasm" },
    });
    expect(failOutcome(missingWasm.outcome)).toMatchObject({
      kind: "killed",
      error: { name: "SandboxUnavailable", message: expect.stringContaining("WASM artifact not found") },
    });

    const missingEntry = await runSandbox("return 1;", {
      sandbox: { childEntry: "/nonexistent/path/child.ts" },
    });
    expect(failOutcome(missingEntry.outcome)).toMatchObject({
      kind: "killed",
      error: { name: "SandboxUnavailable", message: expect.stringContaining("child entry not found") },
    });
  });

  test("resolves WASM lazily inside run() so missing WASM never throws during construction or module init", async () => {
    let resolveCalls = 0;
    const throwingResolver = () => {
      resolveCalls++;
      const err = new Error("Cannot find module '@jitl/quickjs-ng-wasmfile-release-sync/wasm'");
      (err as NodeJS.ErrnoException).code = "MODULE_NOT_FOUND";
      throw err;
    };

    // Constructing both QuickJsSandbox and createCodeRunTool must NOT invoke WASM resolution or throw.
    const sandbox = new QuickJsSandbox({ resolveWasmPath: throwingResolver });
    const tool = createCodeRunTool({ sandbox: { resolveWasmPath: throwingResolver } });
    expect(tool.name).toBe("code_run");
    expect(resolveCalls).toBe(0);

    // Calling run() resolves lazily and fails closed with SandboxUnavailable.
    const outcome = await sandbox.run("return 1;", {
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      onCall: async () => ({ ok: true, value: null }),
      onLog: () => {},
    });
    expect(resolveCalls).toBe(1);
    expect(failOutcome(outcome)).toMatchObject({
      kind: "killed",
      error: {
        name: "SandboxUnavailable",
        message: expect.stringContaining("QuickJS WASM artifact could not be resolved"),
      },
    });
  });

  test("enforces per-run and global admission concurrency caps and releases slots after reap", async () => {
    const admission = new CodeRunAdmission({ maxGlobal: 2, maxPerRun: 1 });
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let unblockFirst!: () => void;
    const holdFirst = new Promise<void>((resolve) => {
      unblockFirst = resolve;
    });

    const p1 = runSandbox('return await call("search", { id: 1 });', {
      runId: "run_a",
      sandbox: { admission },
      onCall: async () => {
        releaseFirst();
        await holdFirst;
        return { ok: true, value: { ok: 1 } };
      },
    });
    await firstEntered;

    // Same runId blocked by per-run cap (1).
    const sameRunBlocked = await runSandbox("return 2;", {
      runId: "run_a",
      sandbox: { admission },
    });
    expect(failOutcome(sameRunBlocked.outcome)).toMatchObject({
      kind: "killed",
      error: { name: "SandboxBusy", message: expect.stringContaining("already has") },
    });

    // Different runId acquires 2nd global slot; a 3rd run hits global cap (2).
    let releaseSecond!: () => void;
    const secondEntered = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let unblockSecond!: () => void;
    const holdSecond = new Promise<void>((resolve) => {
      unblockSecond = resolve;
    });
    const p2 = runSandbox('return await call("search", { id: 2 });', {
      runId: "run_b",
      sandbox: { admission },
      onCall: async () => {
        releaseSecond();
        await holdSecond;
        return { ok: true, value: { ok: 2 } };
      },
    });
    await secondEntered;

    const globalBlocked = await runSandbox("return 3;", {
      runId: "run_c",
      sandbox: { admission },
    });
    expect(failOutcome(globalBlocked.outcome)).toMatchObject({
      kind: "killed",
      error: { name: "SandboxBusy", message: expect.stringContaining("concurrently") },
    });

    unblockFirst();
    unblockSecond();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.outcome.ok).toBe(true);
    expect(r2.outcome.ok).toBe(true);
    expect(admission.activeGlobal).toBe(0);
    expect(admission.activeForRun("run_a")).toBe(0);
    expect(admission.activeForRun("run_b")).toBe(0);
  });

  test("never reuses a child process across runs", async () => {
    const pids: number[] = [];
    const sandbox = { onSpawn: (p: number) => pids.push(p) };
    await runSandbox("globalThis.leaked = 99; return 1;", { sandbox });
    const second = await runSandbox("return typeof globalThis.leaked;", { sandbox });
    expect(okValue(second.outcome)).toBe("undefined");
    expect(pids).toHaveLength(2);
    expect(pids[0]).not.toBe(pids[1]);
  });

  test("delivers long script error frames (> 67,120 bytes serialized) even when args/result/log limits are tiny", async () => {
    // Each \u0001 escapes to 6 ASCII bytes in JSON, so 12,000 chars serializes to > 72,000 bytes (> 67,120).
    const { outcome } = await runSandbox('throw new Error("\\u0001".repeat(12_000));', {
      sandbox: { maxArgsChars: 64, maxResultChars: 64, maxLogLineChars: 64 },
    });
    const f = failOutcome(outcome);
    expect(f.kind).toBe("error");
    expect(f.error.name).toBe("Error");
    expect(f.error.message).toBe("\u0001".repeat(MAX_ERROR_CHARS));
  });

  test("redacts console logs and errors on the parent BEFORE display truncation and replaces wire-cap overflows with sentinels", async () => {
    const marker = ["SYNTH", "REDACT", "VALUE", "01"].join("-");
    const redact = createRedactor([marker]);
    const sandbox = new QuickJsSandbox({ maxLogLineChars: 120 });

    const runWithRedact = async (code: string) => {
      const logs: { level: LogLevel; text: string }[] = [];
      const outcome = await sandbox.run(code, {
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        redact,
        onCall: async () => ({ ok: true, value: null }),
        onLog: (level, text) => logs.push({ level, text }),
      });
      return { outcome, logs };
    };

    // 1. Marker straddling maxLogLineChars (120) and hard wire cap (65,536) in console.log
    // Marker length is 21, so starting at 108 straddles 120 (108..129); after replacing with "[redacted]" (10 chars),
    // the full "[redacted]" fits before 120 and ZERO fragments of the marker survive.
    const logRes = await runWithRedact(`
      console.log("L".repeat(108) + ${JSON.stringify(marker)} + "TAIL");
      console.log("W".repeat(65_528) + ${JSON.stringify(marker)} + "TAIL");
      return "ok";
    `);
    expect(okValue(logRes.outcome)).toBe("ok");
    expect(logRes.logs).toHaveLength(2);
    expect(logRes.logs[0]?.text).toContain("[redacted]");
    expect(logRes.logs[0]?.text).toContain("... [truncated]");
    expect(logRes.logs[1]?.text).toBe(OMITTED_LOG_SENTINEL);
    for (const part of ["SYNTH", "REDACT", "VALUE", "01"]) {
      expect(logRes.logs.map((l) => l.text).join("\n")).not.toContain(part);
    }

    // 2. Marker straddling MAX_ERROR_CHARS (10,000) in thrown error
    const errRes = await runWithRedact(
      `throw new Error("E".repeat(${MAX_ERROR_CHARS - 12}) + ${JSON.stringify(marker)} + "TAIL");`,
    );
    const errFail = failOutcome(errRes.outcome);
    expect(errFail.kind).toBe("error");
    expect(errFail.error.message).toContain("[redacted]");
    for (const part of ["SYNTH", "REDACT", "VALUE", "01"]) {
      expect(errFail.error.message).not.toContain(part);
    }

    // 3. Marker straddling hard wire cap (65,536) in thrown error -> fixed sentinel, zero fragments
    const wireErrRes = await runWithRedact(
      `throw new Error("X".repeat(65_528) + ${JSON.stringify(marker)} + "TAIL");`,
    );
    const wireErrFail = failOutcome(wireErrRes.outcome);
    expect(wireErrFail.kind).toBe("error");
    expect(wireErrFail.error.message).toBe(OMITTED_ERROR_SENTINEL);
    for (const part of ["SYNTH", "REDACT", "VALUE", "01"]) {
      expect(wireErrFail.error.message).not.toContain(part);
    }
  });

  test("R2 #1: masks isolated line of a multiline configured value after trimStack filters non-script lines", async () => {
    const lineOneParts = ["SYNTH", "STACK", "LINE", "ALPHA"];
    const lineTwoParts = ["SYNTH", "STACK", "LINE", "BETA"];
    const lineOne = lineOneParts.join("-");
    const lineTwo = `at leaked (script.js:1:1) ${lineTwoParts.join("-")}`;
    const multiline = `${lineOne}\n${lineTwo}`;
    const redact = createRedactor([multiline]);
    const sandbox = new QuickJsSandbox();

    const outcome = await sandbox.run(
      `
        const err = new Error("boom");
        err.stack = ${JSON.stringify(multiline)};
        throw err;
      `,
      {
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        redact,
        onCall: async () => ({ ok: true, value: null }),
        onLog: () => {},
      },
    );
    const failed = failOutcome(outcome);
    expect(failed.kind).toBe("error");
    expect(failed.error.stack).toContain("[redacted]");
    const blob = [failed.error.name, failed.error.message, failed.error.stack ?? ""].join("\n");
    for (const frag of [...lineOneParts, ...lineTwoParts]) {
      expect(blob).not.toContain(frag);
    }
  });
});
