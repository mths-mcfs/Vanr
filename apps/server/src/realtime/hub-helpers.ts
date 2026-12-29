import { log } from "../logger";
import type { BrowserSocket } from "./hub";

export interface ReplayBudgetOptions {
  windowMs?: number;
  maxRequests?: number;
  maxEvents?: number;
  maxBytes?: number;
  maxSessionRequests?: number;
  maxSessionEvents?: number;
  maxSessionBytes?: number;
}

export interface ReplayCharge {
  at: number;
  events: number;
  bytes: number;
}

export interface ReplayLedger {
  entries: ReplayCharge[];
  events: number;
  bytes: number;
  lastAt: number;
}

export interface ResolvedReplayBudget {
  windowMs: number;
  maxRequests: number;
  maxEvents: number;
  maxBytes: number;
  maxSessionRequests: number;
  maxSessionEvents: number;
  maxSessionBytes: number;
}

export function pruneLedger(ledger: ReplayLedger, cutoff: number): void {
  let drop = 0;
  while (drop < ledger.entries.length && (ledger.entries[drop]?.at ?? 0) <= cutoff) {
    const entry = ledger.entries[drop];
    if (entry) {
      ledger.events -= entry.events;
      ledger.bytes -= entry.bytes;
    }
    drop++;
  }
  if (drop > 0) ledger.entries.splice(0, drop);
}

export function recordLedger(ledger: ReplayLedger, at: number, events: number, bytes: number): void {
  ledger.entries.push({ at, events, bytes });
  ledger.events += events;
  ledger.bytes += bytes;
  if (at > ledger.lastAt) ledger.lastAt = at;
}

export function makeMonotonicClock(customNow?: () => number): () => number {
  if (!customNow) return () => performance.now();
  let lastRaw = customNow();
  let lastMono = performance.now();
  let logical = lastRaw;
  return () => {
    const raw = customNow();
    const mono = performance.now();
    const monoDelta = Math.max(0, mono - lastMono);
    lastMono = mono;
    if (raw >= lastRaw) {
      logical += raw - lastRaw;
    } else {
      logical += monoDelta;
    }
    lastRaw = raw;
    return logical;
  };
}

export function addToMapSet<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

export function removeFromMapSet<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) map.delete(key);
}

export function sendFrame(ws: BrowserSocket, frame: string): void {
  try {
    ws.send(frame);
  } catch (err) {
    log.warn("ws.send_failed", { err });
  }
}
