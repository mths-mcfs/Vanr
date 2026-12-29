import { describe, expect, test } from "bun:test";
import {
  acquireWithRetry,
  DurableVersionMismatch,
  durableVersionAppName,
  executorLockKey,
  INSTANCE_LOCK,
  InstanceLocked,
} from "../src/instance-lock";

describe("instance-lock", () => {
  test("preserves INSTANCE_LOCK key and InstanceLocked error messages", () => {
    expect(INSTANCE_LOCK).toBe(7_310_012);
    const defaultErr = new InstanceLocked();
    expect(defaultErr.name).toBe("InstanceLocked");
    expect(defaultErr.message).toContain("A server instance already runs");
    expect(defaultErr.message).toContain(String(INSTANCE_LOCK));

    const customErr = new InstanceLocked(7_310_013);
    expect(customErr.name).toBe("InstanceLocked");
    expect(customErr.message).toContain("7310013");
  });

  test("acquireWithRetry fails fast when waitMs is omitted, zero, negative, or NaN", async () => {
    for (const waitMs of [undefined, 0, -100, Number.NaN]) {
      let attempts = 0;
      let waitingCalls = 0;
      let sleepCalls = 0;
      const ok = await acquireWithRetry(
        async () => {
          attempts++;
          return false;
        },
        {
          waitMs,
          onWaiting: () => {
            waitingCalls++;
          },
          sleep: async () => {
            sleepCalls++;
          },
        },
      );
      expect(ok).toBe(false);
      expect(attempts).toBe(1);
      expect(waitingCalls).toBe(0);
      expect(sleepCalls).toBe(0);
    }
  });

  test("acquireWithRetry retries until lock becomes available and reports waiting progress", async () => {
    let clock = 1_000;
    let attempts = 0;
    const waited: { elapsedMs: number; attempt: number }[] = [];
    const sleeps: number[] = [];

    const ok = await acquireWithRetry(
      async () => {
        attempts++;
        return attempts === 3;
      },
      {
        waitMs: 500,
        pollMs: 120,
        now: () => clock,
        onWaiting: (info) => waited.push(info),
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );

    expect(ok).toBe(true);
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([120, 120]);
    expect(waited).toEqual([
      { elapsedMs: 0, attempt: 1 },
      { elapsedMs: 120, attempt: 2 },
    ]);
  });

  test("acquireWithRetry clamps pollMs minimum to 10ms and caps final sleep at deadline", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    let attempts = 0;

    const ok = await acquireWithRetry(
      async () => {
        attempts++;
        return false;
      },
      {
        waitMs: 25,
        pollMs: 1,
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );

    expect(ok).toBe(false);
    expect(attempts).toBe(4);
    expect(sleeps).toEqual([10, 10, 5]);
  });

  test("acquireWithRetry honors pre-aborted signal, abort during onWaiting, and abort during sleep", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let called = 0;
    await expect(
      acquireWithRetry(
        async () => {
          called++;
          return true;
        },
        { waitMs: 500, signal: preAborted.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(called).toBe(0);

    const onWaitAbort = new AbortController();
    let slept = false;
    await expect(
      acquireWithRetry(async () => false, {
        waitMs: 500,
        onWaiting: () => onWaitAbort.abort("cancelled"),
        signal: onWaitAbort.signal,
        sleep: async () => {
          slept = true;
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(slept).toBe(false);

    const sleepAbort = new AbortController();
    setTimeout(() => sleepAbort.abort(), 15);
    const startedAt = Date.now();
    await expect(
      acquireWithRetry(async () => false, {
        waitMs: 5_000,
        pollMs: 2_000,
        signal: sleepAbort.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  test("acquireWithRetry rejects when aborted while tryLock is in flight and resolves true", async () => {
    const controller = new AbortController();
    let resolveTryLock!: (value: boolean) => void;
    const pending = acquireWithRetry(
      () =>
        new Promise<boolean>((resolve) => {
          resolveTryLock = resolve;
        }),
      { waitMs: 500, signal: controller.signal },
    );

    controller.abort();
    resolveTryLock(true);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  test("executorLockKey derives deterministic distinct non-reserved 63-bit keys", () => {
    const a1 = executorLockKey("replica-a");
    const a2 = executorLockKey("replica-a");
    const b = executorLockKey("replica-b");
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).toBeGreaterThan(0n);
    expect(a1).toBeLessThanOrEqual(0x7fff_ffff_ffff_ffffn);
    expect(a1).not.toBe(BigInt(INSTANCE_LOCK));
  });

  test("durableVersionAppName fits Postgres 63-byte application_name limit and DurableVersionMismatch identifies version", () => {
    const v1 = durableVersionAppName("1");
    const v2 = durableVersionAppName("2");
    const longV = durableVersionAppName("v".repeat(64));
    expect(v1).toBe(durableVersionAppName("1"));
    expect(v1).not.toBe(v2);
    expect(v1.startsWith("vanr_v:")).toBe(true);
    expect(Buffer.byteLength(longV, "utf8")).toBeLessThanOrEqual(63);

    const err = new DurableVersionMismatch("2");
    expect(err.name).toBe("DurableVersionMismatch");
    expect(err.message).toContain("DURABLE_VERSION=2");
  });
});
