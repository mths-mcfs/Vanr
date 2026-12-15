// Relative dates in the interface language ("3 hours ago", "in 2 days"), kept current with the app's
// clock. Every area that shows when something happened uses these.
import { useSyncExternalStore } from "react";
import { type Clock, useClock } from "../platform/clock.tsx";
import { relativeTimeFormat } from "./format.ts";
import { useLocale } from "./react.tsx";

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 86_400_000],
  ["month", 30 * 86_400_000],
  ["week", 7 * 86_400_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

const RELATIVE_OPTIONS: Intl.RelativeTimeFormatOptions = { numeric: "auto" };

/** "3 hours ago", "in 2 days": the distance from now in the largest unit that fits. */
export function relativeTime(iso: string, now: number, locale: string): string {
  const delta = Date.parse(iso) - now;
  const format = relativeTimeFormat(locale, RELATIVE_OPTIONS);
  for (const [unit, ms] of UNITS) {
    if (Math.abs(delta) >= ms) return format.format(Math.round(delta / ms), unit);
  }
  return format.format(0, "minute");
}

/** How often relative times are worked out again: their smallest unit is the minute. */
const RELATIVE_TICK_MS = 60_000;

type Ticker = {
  tick: number;
  listeners: Set<() => void>;
  cancel: (() => void) | null;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
};

const tickers = new WeakMap<Clock, Ticker>();

/** One shared 60s ticker per Clock: starts on first subscriber, stops when the last unmounts. */
function tickerFor(clock: Clock): Ticker {
  const existing = tickers.get(clock);
  if (existing !== undefined) return existing;

  const ticker: Ticker = {
    tick: 0,
    listeners: new Set(),
    cancel: null,
    subscribe: (listener) => {
      ticker.listeners.add(listener);
      if (ticker.cancel === null) schedule();
      return () => {
        ticker.listeners.delete(listener);
        if (ticker.listeners.size === 0 && ticker.cancel !== null) {
          ticker.cancel();
          ticker.cancel = null;
        }
      };
    },
    getSnapshot: () => ticker.tick,
  };

  const schedule = () => {
    ticker.cancel = clock.setTimer(() => {
      ticker.cancel = null;
      if (ticker.listeners.size === 0) return;
      ticker.tick += 1;
      schedule();
      for (const notify of [...ticker.listeners]) notify();
    }, RELATIVE_TICK_MS);
  };

  tickers.set(clock, ticker);
  return ticker;
}

/** The relative time of a date, kept current with the app's clock. */
export function useRelativeTime(): (iso: string) => string {
  const { locale } = useLocale();
  const clock = useClock();
  const ticker = tickerFor(clock);
  useSyncExternalStore(ticker.subscribe, ticker.getSnapshot, ticker.getSnapshot);
  return (iso) => relativeTime(iso, clock.now(), locale);
}
