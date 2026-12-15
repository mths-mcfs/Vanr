import { describe, expect, test } from "bun:test";
import { act, render, screen } from "@testing-library/react";
import { ManualClock } from "@vanr/client/testing";
import { type ComponentType, createElement, type ReactNode } from "react";
import { clockTime } from "../areas/chat/Message.tsx";
import { formatEditable } from "../areas/files/bases/cells.tsx";
import { formatDay, formatNumber } from "../areas/files/bases/model.ts";
import { ClockProvider } from "../platform/clock.tsx";
import { memoryStore } from "../platform/storage.ts";
import {
  collator,
  dateTimeFormat,
  formatMessage,
  INTL_CACHE_LIMIT,
  numberFormat,
  pluralRules,
  relativeTimeFormat,
} from "./format.ts";
import type { Locale } from "./locales.ts";
import { LocaleProvider } from "./react.tsx";
import { relativeTime, useRelativeTime } from "./relative-time.tsx";

const LOCALES: readonly Locale[] = ["en", "pt-BR"];

describe("bounded Intl caches", () => {
  test("reuses instances for identical locale and options regardless of key order", () => {
    const a = numberFormat("en", { style: "currency", currency: "USD" });
    const b = numberFormat("en", { currency: "USD", style: "currency" });
    const c = numberFormat("en", { style: "currency", currency: "USD", notation: undefined });
    expect(a).toBe(b);
    expect(a).toBe(c);

    expect(numberFormat("pt-BR", { style: "currency", currency: "USD" })).not.toBe(a);
    expect(numberFormat("en", { style: "currency", currency: "BRL" })).not.toBe(a);

    const d1 = dateTimeFormat("pt-BR", { day: "numeric", month: "short", year: "numeric" });
    const d2 = dateTimeFormat("pt-BR", { year: "numeric", day: "numeric", month: "short" });
    expect(d1).toBe(d2);
    expect(dateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" })).not.toBe(d1);

    const r1 = relativeTimeFormat("en", { numeric: "auto" });
    const r2 = relativeTimeFormat("en", { numeric: "auto" });
    expect(r1).toBe(r2);
    expect(relativeTimeFormat("pt-BR", { numeric: "auto" })).not.toBe(r1);

    const c1 = collator("pt-BR");
    const c2 = collator("pt-BR", {});
    expect(c1).toBe(c2);
    expect(collator("en")).not.toBe(c1);

    const p1 = pluralRules("en");
    const p2 = pluralRules("en");
    expect(p1).toBe(p2);
    expect(pluralRules("pt-BR")).not.toBe(p1);
  });

  test("evicts oldest entries when cache exceeds INTL_CACHE_LIMIT", () => {
    const first = numberFormat("en", { minimumIntegerDigits: 1, maximumFractionDigits: 1 });
    // Fill past INTL_CACHE_LIMIT with distinct option combinations so the earliest entry is evicted.
    for (let i = 0; i <= INTL_CACHE_LIMIT + 5; i += 1) {
      const minInt = (i % 15) + 1;
      const maxFrac = Math.floor(i / 15) + 2;
      numberFormat("en", { minimumIntegerDigits: minInt, maximumFractionDigits: maxFrac });
    }
    const afterEviction = numberFormat("en", { minimumIntegerDigits: 1, maximumFractionDigits: 1 });
    expect(afterEviction).not.toBe(first);
    expect(afterEviction.format(42.5)).toBe(first.format(42.5));
  });

  test("matches uncached Intl output identically across en and pt-BR", () => {
    const sampleDay = "2026-11-01";
    const sampleIso = "2026-11-01T14:35:00Z";
    const now = Date.parse("2026-11-01T17:35:00Z");

    for (const locale of LOCALES) {
      expect(formatNumber(1234.56, "plain", locale)).toBe(
        new Intl.NumberFormat(locale, { maximumFractionDigits: 10 }).format(1234.56),
      );
      expect(formatNumber(0.425, "percent", locale)).toBe(
        new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 }).format(0.425),
      );
      expect(formatNumber(9876.5, "currency_brl", locale)).toBe(
        new Intl.NumberFormat(locale, { style: "currency", currency: "BRL" }).format(9876.5),
      );
      expect(formatNumber(9876.5, "currency_usd", locale)).toBe(
        new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(9876.5),
      );
      expect(formatEditable(1200.25, locale)).toBe(
        new Intl.NumberFormat(locale, { useGrouping: false, maximumFractionDigits: 20 }).format(1200.25),
      );
      expect(formatDay(sampleDay, locale)).toBe(
        new Intl.DateTimeFormat(locale, {
          day: "numeric",
          month: "short",
          year: "numeric",
          timeZone: "UTC",
        }).format(new Date(`${sampleDay}T12:00:00Z`)),
      );
      expect(formatDay(sampleIso, locale, true)).toBe(
        new Intl.DateTimeFormat(locale, {
          day: "numeric",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(sampleIso)),
      );
      expect(clockTime(sampleIso, locale)).toBe(
        new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(new Date(sampleIso)),
      );
      expect(relativeTime(sampleIso, now, locale)).toBe(
        new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-3, "hour"),
      );
      expect(formatMessage({ one: "{count} item", other: "{count} items" }, { count: 1200 }, locale)).toBe(
        `${new Intl.NumberFormat(locale).format(1200)} items`,
      );
    }
  });
});

describe("useRelativeTime shared clock ticker", () => {
  function RelativeLabel({ iso, id }: { iso: string; id: string }) {
    const when = useRelativeTime();
    return createElement("span", { "data-testid": id }, when(iso));
  }

  test("shares one timer across many subscribers, advances under ManualClock, and stops on last unmount", () => {
    const clock = new ManualClock();
    const start = Date.parse("2026-11-01T12:00:00Z");
    clock.advance(start);
    const created = new Date(start - 60_000).toISOString();

    const store = memoryStore();
    const ClockHost = ClockProvider as ComponentType<{ clock: typeof clock; children?: ReactNode }>;
    const LocaleHost = LocaleProvider as ComponentType<{
      initial: Locale;
      store: typeof store;
      children?: ReactNode;
    }>;
    const tree = (count: number, initial: Locale = "en") =>
      createElement(
        ClockHost,
        { clock },
        createElement(
          LocaleHost,
          { initial, store },
          ...Array.from({ length: count }, (_, i) =>
            createElement(RelativeLabel, { key: i, id: `rel-${i}`, iso: created }),
          ),
        ),
      );

    const { rerender, unmount } = render(tree(50));

    expect(clock.pending()).toEqual([60_000]);
    expect(screen.getByTestId("rel-0").textContent).toBe("1 minute ago");
    expect(screen.getByTestId("rel-49").textContent).toBe("1 minute ago");

    act(() => {
      clock.advance(60_000);
    });

    expect(clock.pending()).toEqual([60_000]);
    expect(screen.getByTestId("rel-0").textContent).toBe("2 minutes ago");
    expect(screen.getByTestId("rel-49").textContent).toBe("2 minutes ago");

    // Reducing to 1 subscriber keeps the single timer active.
    rerender(tree(1));
    expect(clock.pending()).toEqual([60_000]);

    act(() => {
      clock.advance(60_000);
    });
    expect(screen.getByTestId("rel-0").textContent).toBe("3 minutes ago");

    // Unmounting the final subscriber cancels the timer cleanly.
    unmount();
    expect(clock.pending()).toEqual([]);

    // Re-mounting on the same clock restarts cleanly.
    const remount = render(tree(1, "pt-BR"));
    expect(clock.pending()).toEqual([60_000]);
    expect(screen.getByTestId("rel-0").textContent).toBe("há 3 minutos");
    act(() => {
      clock.advance(60_000);
    });
    expect(screen.getByTestId("rel-0").textContent).toBe("há 4 minutos");
    remount.unmount();
    expect(clock.pending()).toEqual([]);
  });
});
