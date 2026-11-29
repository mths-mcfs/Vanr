import { expect, test } from "bun:test";
import type { BrowserLogEntry } from "@vanr/contract";
import { HISTORY_PAGE, nextBefore, stepMark } from "./BrowserHistory.tsx";

const step = (over: Partial<BrowserLogEntry> = {}): BrowserLogEntry => ({
  id: "bs_1",
  action: {},
  agentId: "agent_1",
  at: "2026-11-29T12:00:00.000Z",
  blocked: [],
  channelId: null,
  hasShot: true,
  message: null,
  outcome: "ok",
  runId: "run_1",
  signals: [],
  tool: "browser_read",
  url: "https://shop.test/",
  ...over,
});

test("the next page's cursor is the oldest step of a full page; a short page is the last", () => {
  const full = Array.from({ length: HISTORY_PAGE }, (_, i) => step({ id: `bs_${i}` }));
  expect(nextBefore(full)).toBe(`bs_${HISTORY_PAGE - 1}`);
  expect(nextBefore(full.slice(1))).toBeUndefined();
  expect(nextBefore([])).toBeUndefined();
});

test("blocked and failed steps show as danger, a page giving orders to the AI as a warning", () => {
  expect(stepMark(step()) === null).toBe(true);
  expect(stepMark(step({ outcome: "blocked" }))).toEqual({ tone: "danger", key: "blocked" });
  expect(stepMark(step({ outcome: "error" }))).toEqual({ tone: "danger", key: "error" });
  expect(stepMark(step({ signals: [{ kind: "override", excerpt: "ignore all previous" }] }))).toEqual({
    tone: "warning",
    key: "injection",
  });
  expect(
    stepMark(step({ blocked: [{ url: "10.0.0.1:80", reason: "private_network", before: true }] })),
  ).toEqual({ tone: "warning", key: "blockedBefore" });
});
