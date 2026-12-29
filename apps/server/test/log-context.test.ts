import { describe, expect, test } from "bun:test";
import { getLogContext, runWithLogContext, sanitizeRequestId } from "../src/log-context";
import { log } from "../src/logger";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const R = "[redacted]";

async function captureLines(
  run: () => void | Promise<void>,
): Promise<{ raw: string[]; lines: Record<string, unknown>[] }> {
  const raw: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    raw.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await run();
  } finally {
    process.stderr.write = original;
  }
  const lines = raw.map((entry) => JSON.parse(entry) as Record<string, unknown>);
  return { raw, lines };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("log-context", () => {
  test("isolates two concurrent async operations with interleaved awaits", async () => {
    const stepA = deferred();
    const stepB = deferred();
    const { lines } = await captureLines(async () => {
      const taskA = runWithLogContext(
        { requestId: "req-a", runId: "run-a", workspaceId: "ws-a" },
        async () => {
          log.info("a-start");
          stepA.resolve();
          await stepB.promise;
          log.info("a-end");
        },
      );
      const taskB = runWithLogContext(
        { requestId: "req-b", processRunId: "pr-b", workspaceId: "ws-b" },
        async () => {
          await stepA.promise;
          log.info("b-mid");
          stepB.resolve();
          await Promise.resolve();
          log.info("b-end");
        },
      );
      await Promise.all([taskA, taskB]);
    });

    expect(lines).toHaveLength(4);
    const byMsg = new Map(lines.map((line) => [line.msg, line]));
    expect(byMsg.get("a-start")).toMatchObject({ requestId: "req-a", runId: "run-a", workspaceId: "ws-a" });
    expect(byMsg.get("a-end")).toMatchObject({ requestId: "req-a", runId: "run-a", workspaceId: "ws-a" });
    expect(byMsg.get("a-end")?.processRunId).toBeUndefined();
    expect(byMsg.get("b-mid")).toMatchObject({
      requestId: "req-b",
      processRunId: "pr-b",
      workspaceId: "ws-b",
    });
    expect(byMsg.get("b-end")).toMatchObject({
      requestId: "req-b",
      processRunId: "pr-b",
      workspaceId: "ws-b",
    });
    expect(byMsg.get("b-end")?.runId).toBeUndefined();
  });

  test("merges nested scopes without mutating the outer context and ignores empty or undefined values", async () => {
    expect(getLogContext()).toBeUndefined();
    let outerRef: ReturnType<typeof getLogContext>;
    let afterInner: ReturnType<typeof getLogContext>;

    const { lines } = await captureLines(() => {
      runWithLogContext({ requestId: "req-1", workspaceId: "ws-1" }, () => {
        outerRef = getLogContext();
        log.info("outer-before");
        runWithLogContext({ runId: "run-9", requestId: "", workspaceId: undefined }, () => {
          log.info("inner");
          expect(getLogContext()).toEqual({ requestId: "req-1", workspaceId: "ws-1", runId: "run-9" });
        });
        afterInner = getLogContext();
        log.info("outer-after");
      });
    });

    expect(getLogContext()).toBeUndefined();
    expect(outerRef).toEqual({ requestId: "req-1", workspaceId: "ws-1" });
    expect(afterInner).toEqual({ requestId: "req-1", workspaceId: "ws-1" });

    expect(lines[0]).toMatchObject({ msg: "outer-before", requestId: "req-1", workspaceId: "ws-1" });
    expect(lines[0]?.runId).toBeUndefined();
    expect(lines[1]).toMatchObject({
      msg: "inner",
      requestId: "req-1",
      workspaceId: "ws-1",
      runId: "run-9",
    });
    expect(lines[2]).toMatchObject({ msg: "outer-after", requestId: "req-1", workspaceId: "ws-1" });
    expect(lines[2]?.runId).toBeUndefined();
  });

  test("keeps empty root context undefined when patch has only empty or undefined values", () => {
    runWithLogContext({ requestId: "", runId: undefined }, () => {
      expect(getLogContext()).toBeUndefined();
    });
  });

  test("explicit caller fields take precedence over active context", async () => {
    const { lines } = await captureLines(() => {
      runWithLogContext({ requestId: "ctx-req", runId: "ctx-run", workspaceId: "ctx-ws" }, () => {
        log.warn("override", { requestId: "caller-req", extra: 42 });
      });
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      msg: "override",
      requestId: "caller-req",
      runId: "ctx-run",
      workspaceId: "ctx-ws",
      extra: 42,
    });
  });

  test.each<[string, string | null | undefined, boolean]>([
    ["simple id", "req_01abc-23.4", true],
    ["max length 128", "a".repeat(128), true],
    ["uuid", "550e8400-e29b-41d4-a716-446655440000", true],
    ["undefined", undefined, false],
    ["null", null, false],
    ["empty", "", false],
    ["too long 129", "a".repeat(129), false],
    ["spaces", "req 123", false],
    ["leading space", " req-1", false],
    ["crlf injection", "req-1\r\ninjected", false],
    ["trailing newline", "req-1\n", false],
    ["unicode", "req-áéí", false],
    ["slash", "req/1", false],
    ["colon", "req:1", false],
  ])("sanitizeRequestId(%s)", (_label, input, shouldKeep) => {
    const out = sanitizeRequestId(input);
    if (shouldKeep) {
      expect(out).toBe(input as string);
    } else {
      expect(out).not.toBe(input as string);
      expect(out).toMatch(UUID_RE);
    }
  });

  test("redaction stays active on correlated log context values and fields", async () => {
    const { raw, lines } = await captureLines(() => {
      runWithLogContext({ requestId: "Bearer hunter2", runId: "sk-ant-hunter2\nparams: secretval" }, () => {
        log.error("boom", { password: "secret-password" });
      });
    });

    expect(raw.join("")).not.toContain("hunter2");
    expect(raw.join("")).not.toContain("secretval");
    expect(raw.join("")).not.toContain("secret-password");
    expect(lines[0]).toMatchObject({
      requestId: `Bearer ${R}`,
      runId: `${R}\nparams: ${R}`,
      password: R,
    });
  });

  test("defensive field traversal catches throwing getters and hostile proxies inside runWithLogContext", async () => {
    const throwingFields: Record<string, unknown> = { ok: "yes" };
    Object.defineProperty(throwingFields, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });
    let proxyReads = 0;
    const hostileProxy = new Proxy(
      {},
      {
        ownKeys() {
          return Array.from({ length: 2_500 }, (_, i) => `k${i}`);
        },
        getOwnPropertyDescriptor(_target, prop) {
          return { enumerable: true, configurable: true, value: String(prop) };
        },
        get(_target, prop) {
          proxyReads++;
          if (prop === "k0") throw new Error("proxy trap exploded");
          return `val-${String(prop)}`;
        },
      },
    ) as Record<string, unknown>;

    const { lines } = await captureLines(() => {
      runWithLogContext({ requestId: "req-safe-1", runId: "run-safe-1" }, () => {
        log.info("with_getter", throwingFields);
        log.info("with_proxy", hostileProxy);
      });
    });

    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      msg: "with_getter",
      requestId: "req-safe-1",
      runId: "run-safe-1",
      ok: "yes",
    });
    expect(lines[1]).toMatchObject({
      msg: "with_proxy",
      requestId: "req-safe-1",
      runId: "run-safe-1",
      "…": "[truncated]",
    });
    expect(proxyReads).toBeLessThan(2_100);
  });
});
