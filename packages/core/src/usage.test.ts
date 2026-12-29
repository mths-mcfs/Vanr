import { describe, expect, test } from "bun:test";
import {
  type BudgetScope,
  costUsd,
  datedPriceBook,
  estimateUsd,
  memoryLedger,
  periodKey,
  periodStart,
  platformEmbedding,
  RESERVATION_TTL_MS,
  usageLines,
  utf8Bytes,
} from "./usage";

const at = new Date("2026-10-22T00:00:00Z");
const usage = (input: number, output = 1000) => ({
  inputTokens: input,
  outputTokens: output,
  cachedTokens: 0,
  cacheWriteTokens: 0,
});

const BOOK = datedPriceBook([
  {
    model: "m",
    from: "2026-01-01",
    price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2, fast: 2, usGeo: 1.1 },
  },
  {
    model: "m",
    from: "2026-11-01",
    price: { input: 2, output: 4, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  },
  {
    model: "long-m",
    from: "2026-01-01",
    price: {
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite5m: 0.125,
      cacheWrite1h: 0.2,
      longPrompt: {
        above: 100_000,
        price: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 },
      },
      usGeo: 1.1,
    },
  },
]);

describe("datedPriceBook and cost calculation", () => {
  test("each call pays the price of its day", () => {
    const u = usage(1_000_000, 0);
    expect(costUsd(BOOK, { model: "m", usage: u, at: new Date("2026-10-31T23:59:59Z") })).toBeCloseTo(1);
    expect(costUsd(BOOK, { model: "m", usage: u, at: new Date("2026-11-01T00:00:00Z") })).toBeCloseTo(2);
    expect(BOOK.at("m", new Date("2025-12-31T23:59:59Z"))).toBeNull();
    expect(BOOK.at("m", new Date("2026-11-02T00:00:00Z"))?.version).toBe("m@2026-11-01");
  });

  test("applies long-prompt tier, cache write split, batch, fast, and US geo multipliers", () => {
    expect(costUsd(BOOK, { model: "long-m", usage: usage(100_000), at })).toBeCloseTo(0.0105, 6);
    expect(costUsd(BOOK, { model: "long-m", usage: usage(100_001), at })).toBeCloseTo(0.0525, 4);
    expect(costUsd(BOOK, { model: "long-m", usage: usage(100_000), at, batch: true })).toBeCloseTo(
      0.00525,
      6,
    );
    expect(
      costUsd(BOOK, {
        model: "m",
        usage: { ...usage(0, 0), cacheWriteTokens: 1_000_000, cacheWrite1hTokens: 400_000 },
        at,
      }),
    ).toBeCloseTo(0.6 * 1.25 + 0.4 * 2, 6);
    expect(
      costUsd(BOOK, { model: "m", usage: { ...usage(1_000_000, 0), speed: "fast", inferenceGeo: "us" }, at }),
    ).toBeCloseTo(2.2, 6);
    expect(costUsd(BOOK, { model: "unknown", usage: usage(1), at, keySource: "plan" })).toBe(0);
    expect(() => costUsd(BOOK, { model: "unknown", usage: usage(1), at })).toThrow(
      "No price for the model unknown",
    );
  });

  test("UTF-8 bytes and period helpers", () => {
    expect(utf8Bytes("abc")).toBe(3);
    expect(utf8Bytes("ação")).toBe(6);
    expect(utf8Bytes("日本")).toBe(6);
    expect(utf8Bytes("👍")).toBe(4);
    expect(utf8Bytes("👍👍")).toBe(new TextEncoder().encode("👍👍").length);
    expect(periodKey({ period: "month" }, at)).toBe("2026-10");
    expect(periodKey({ period: "total" }, at)).toBe("total");
    expect(periodStart({ kind: "agent", id: "a", limitUsd: 1, period: "month" }, at)?.toISOString()).toBe(
      "2026-10-01T00:00:00.000Z",
    );
    expect(periodStart({ kind: "agent", id: "a", limitUsd: 1, period: "total" }, at)).toBeNull();
    expect(platformEmbedding({ source: "embedding", userId: "u1" })).toBe(true);
    expect(platformEmbedding({ source: "search", userId: null })).toBe(true);
    expect(platformEmbedding({ source: "search", userId: "u1" })).toBe(false);
  });

  test("usageLines splits iterations and allocates ceilingUsd once for unpriced models", () => {
    const lines = usageLines(
      BOOK,
      {
        workspaceId: "o",
        agentId: "a",
        userId: "u",
        runId: "r",
        source: "chat",
        model: "m",
        at,
        usage: {
          ...usage(100_000, 0),
          iterations: [
            { type: "message", inputTokens: 100_000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
            {
              type: "advisor_message",
              model: "unpriced",
              inputTokens: 50_000,
              cachedTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
            },
          ],
        },
      },
      0.5,
    );
    expect(lines.map((l) => [l.seq, l.source, l.costUsd])).toEqual([
      [0, "chat", 0.1],
      [1, "advisor", 0.4],
    ]);
  });
});

describe("memoryLedger", () => {
  test("monthly spend and reservations exclude later months when querying history", async () => {
    const ledger = memoryLedger(BOOK);
    const scope: BudgetScope = { kind: "agent", id: "a", period: "month", limitUsd: 5 };
    const november = new Date("2026-11-05T12:00:00Z");
    await ledger.record(
      {
        workspaceId: "o",
        agentId: "a",
        userId: null,
        runId: null,
        source: "chat",
        model: "m",
        at: november,
        usage: usage(2_000_000, 0),
      },
      [scope],
    );
    expect(await ledger.spent(scope, at)).toBe(0);
    expect(
      (await ledger.reserve({ workspaceId: "o", scopes: [scope], estimateUsd: 1, at: november })).ok,
    ).toBe(true);
    expect((await ledger.reserve({ workspaceId: "o", scopes: [scope], estimateUsd: 5, at })).ok).toBe(true);
  });

  test("reserve, settle idempotency, release, expiry and sector isolation", async () => {
    const ledger = memoryLedger(BOOK);
    const sales: BudgetScope = { kind: "sector", id: "sec_sales", limitUsd: 1, period: "month" };
    const finance: BudgetScope = { kind: "sector", id: "sec_finance", limitUsd: 1, period: "month" };

    const first = await ledger.reserve({ workspaceId: "o", scopes: [sales], estimateUsd: 0.75, at });
    expect(first.ok).toBe(true);
    expect(await ledger.reserve({ workspaceId: "o", scopes: [sales], estimateUsd: 0.5, at })).toMatchObject({
      ok: false,
      scope: sales,
      reservedUsd: 0.75,
    });
    expect((await ledger.reserve({ workspaceId: "o", scopes: [finance], estimateUsd: 0.5, at })).ok).toBe(
      true,
    );

    if (!first.ok) throw new Error("expected reservation");
    const call = {
      workspaceId: "o",
      agentId: "a",
      userId: "u",
      runId: "r",
      source: "chat" as const,
      model: "m",
      usage: usage(200_000, 0),
      at,
    };
    expect((await ledger.settle(first.reservation, call)).costUsd).toBeCloseTo(0.2, 6);
    expect((await ledger.settle(first.reservation, call)).costUsd).toBeCloseTo(0.2, 6);
    expect(await ledger.spent(sales, at)).toBeCloseTo(0.2, 6);

    const second = await ledger.reserve({ workspaceId: "o", scopes: [sales], estimateUsd: 0.8, at });
    expect(second.ok).toBe(true);
    if (second.ok) await ledger.release(second.reservation);
    const expired = await ledger.reserve({ workspaceId: "o", scopes: [sales], estimateUsd: 0.8, at });
    expect(expired.ok).toBe(true);
    const afterTtl = new Date(at.getTime() + RESERVATION_TTL_MS + 1000);
    expect(
      (await ledger.reserve({ workspaceId: "o", scopes: [sales], estimateUsd: 0.8, at: afterTtl })).ok,
    ).toBe(true);
    expect(estimateUsd(BOOK, { model: "m", promptBytes: 1_000_000, maxTokens: 500_000, at })).toBeCloseTo(
      (1.25 + 1) * 1.1,
      6,
    );
  });
});
