import { describe, expect, test } from "bun:test";
import { createHeadlessDesktopRuntime } from "./electrobun-adapter.ts";
import {
  BODY_MAX_CHARS,
  NotificationBridge,
  sanitizeNotificationText,
  TITLE_MAX_CHARS,
} from "./notifications.ts";

describe("native notification bridge", () => {
  test("sanitizes control chars, ANSI escapes, and enforces char and byte caps", () => {
    const runtime = createHeadlessDesktopRuntime();
    const bridge = new NotificationBridge(runtime.notifications);

    const res = bridge.notify({
      title: "\u001b[32mAda\u001b[0m \u0007finished\r\n   work",
      subtitle: "\u0000Vanr\tDesktop",
      body: "a".repeat(500),
    });

    expect(res.delivered).toBe(true);
    if (res.delivered) {
      expect(res.payload.title).toBe("Ada finished work");
      expect(res.payload.subtitle).toBe("Vanr Desktop");
      expect(res.payload.body.length).toBeLessThanOrEqual(BODY_MAX_CHARS);
    }
    expect(runtime.notificationsShown).toHaveLength(1);

    const cappedTitle = sanitizeNotificationText("🔔".repeat(200), TITLE_MAX_CHARS, 256);
    expect(cappedTitle.length).toBeLessThanOrEqual(TITLE_MAX_CHARS);
    expect(Buffer.byteLength(cappedTitle, "utf8")).toBeLessThanOrEqual(256);
  });

  test("rejects empty or control-only titles and respects notificationsEnabled", () => {
    const runtime = createHeadlessDesktopRuntime();
    const bridge = new NotificationBridge(runtime.notifications, { enabled: true });

    expect(bridge.notify({ title: "   \u0000\u001b[31m\u001b[0m  ", body: "hi" })).toEqual({
      delivered: false,
      reason: "invalid",
    });

    bridge.setEnabled(false);
    expect(bridge.isEnabled()).toBe(false);
    expect(bridge.notify({ title: "Hello", body: "World" })).toEqual({
      delivered: false,
      reason: "disabled",
    });
    expect(runtime.notificationsShown).toHaveLength(0);
  });

  test("deduplicates by key within window and enforces sliding-window rate limit", () => {
    let clock = 10_000;
    const runtime = createHeadlessDesktopRuntime();
    const bridge = new NotificationBridge(runtime.notifications, {
      dedupeWindowMs: 5_000,
      rateWindowMs: 10_000,
      maxPerWindow: 3,
      now: () => clock,
    });

    // Deduplication within 5s window.
    expect(bridge.notify({ title: "Agent 1 done", dedupeKey: "k1" }).delivered).toBe(true);
    clock += 1_000;
    expect(bridge.notify({ title: "Agent 1 done", dedupeKey: "k1" })).toEqual({
      delivered: false,
      reason: "deduplicated",
    });

    // Different keys succeed up to rate limit (3 per 10s).
    expect(bridge.notify({ title: "Agent 2 done", dedupeKey: "k2" }).delivered).toBe(true);
    expect(bridge.notify({ title: "Agent 3 done", dedupeKey: "k3" }).delivered).toBe(true);
    expect(bridge.notify({ title: "Agent 4 done", dedupeKey: "k4" })).toEqual({
      delivered: false,
      reason: "rate_limited",
    });

    // After dedupe window (5s) expires, rate limit still blocks until 10s passes.
    clock += 4_500; // clock = 15_500 (still within 10s of 10_000)
    expect(bridge.notify({ title: "Agent 1 done", dedupeKey: "k1" })).toEqual({
      delivered: false,
      reason: "rate_limited",
    });

    // Advance past 10s from the first notification (clock = 20_001).
    clock = 20_001;
    expect(bridge.notify({ title: "Agent 1 done", dedupeKey: "k1" }).delivered).toBe(true);
    expect(runtime.notificationsShown).toHaveLength(4);
  });
});
