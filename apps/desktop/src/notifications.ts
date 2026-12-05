// Native OS notification bridge with text sanitization, length/byte caps, per-key deduplication,
// and sliding-window rate limiting.
import { stripAnsiAndControl, truncateUtf8 } from "./log-buffer.ts";

export interface NotificationPayload {
  readonly title: string;
  readonly subtitle?: string;
  readonly body: string;
}

export interface NotificationBackend {
  show(payload: NotificationPayload): void;
}

export interface NotificationRequest {
  readonly title: string;
  readonly subtitle?: string;
  readonly body?: string;
  readonly dedupeKey?: string;
}

export type NotificationResult =
  | { readonly delivered: true; readonly payload: NotificationPayload }
  | { readonly delivered: false; readonly reason: "disabled" | "invalid" | "deduplicated" | "rate_limited" };

export interface NotificationBridgeOptions {
  readonly enabled?: boolean;
  readonly dedupeWindowMs?: number;
  readonly rateWindowMs?: number;
  readonly maxPerWindow?: number;
  readonly maxDedupeKeys?: number;
  readonly now?: () => number;
}

export const TITLE_MAX_CHARS = 100;
export const TITLE_MAX_BYTES = 256;
export const SUBTITLE_MAX_CHARS = 120;
export const SUBTITLE_MAX_BYTES = 256;
export const BODY_MAX_CHARS = 300;
export const BODY_MAX_BYTES = 1_024;

/** Sanitizes notification text by stripping ANSI/control chars, normalizing whitespace, and capping length & UTF-8 bytes. */
export function sanitizeNotificationText(input: string, maxChars: number, maxBytes: number): string {
  const cleaned = stripAnsiAndControl(input).replace(/\s+/g, " ").trim();
  return truncateUtf8(cleaned, maxChars, maxBytes).text;
}

export class NotificationBridge {
  private enabled: boolean;
  private readonly dedupeWindowMs: number;
  private readonly rateWindowMs: number;
  private readonly maxPerWindow: number;
  private readonly maxDedupeKeys: number;
  private readonly now: () => number;
  private readonly recentByKey = new Map<string, number>();
  private readonly sentTimestamps: number[] = [];

  constructor(
    private readonly backend: NotificationBackend,
    options: NotificationBridgeOptions = {},
  ) {
    this.enabled = options.enabled ?? true;
    this.dedupeWindowMs = Math.max(0, options.dedupeWindowMs ?? 5_000);
    this.rateWindowMs = Math.max(100, options.rateWindowMs ?? 10_000);
    this.maxPerWindow = Math.max(1, options.maxPerWindow ?? 5);
    this.maxDedupeKeys = Math.max(16, options.maxDedupeKeys ?? 500);
    this.now = options.now ?? (() => Date.now());
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  notify(request: NotificationRequest): NotificationResult {
    if (!this.enabled) {
      return { delivered: false, reason: "disabled" };
    }
    if (typeof request.title !== "string") {
      return { delivered: false, reason: "invalid" };
    }

    const title = sanitizeNotificationText(request.title, TITLE_MAX_CHARS, TITLE_MAX_BYTES);
    if (title.length === 0) {
      return { delivered: false, reason: "invalid" };
    }

    const subtitle =
      typeof request.subtitle === "string"
        ? sanitizeNotificationText(request.subtitle, SUBTITLE_MAX_CHARS, SUBTITLE_MAX_BYTES)
        : undefined;
    const body =
      typeof request.body === "string"
        ? sanitizeNotificationText(request.body, BODY_MAX_CHARS, BODY_MAX_BYTES)
        : "";

    const ts = this.now();
    this.pruneState(ts);

    const rawKey =
      typeof request.dedupeKey === "string" && request.dedupeKey.trim().length > 0
        ? sanitizeNotificationText(request.dedupeKey, 160, 256)
        : `${title}\0${subtitle ?? ""}\0${body}`;

    if (this.dedupeWindowMs > 0) {
      const lastSeen = this.recentByKey.get(rawKey);
      if (lastSeen !== undefined && ts - lastSeen < this.dedupeWindowMs) {
        return { delivered: false, reason: "deduplicated" };
      }
    }

    if (this.sentTimestamps.length >= this.maxPerWindow) {
      return { delivered: false, reason: "rate_limited" };
    }

    const payload: NotificationPayload = {
      title,
      ...(subtitle ? { subtitle } : {}),
      body,
    };

    this.backend.show(payload);
    this.sentTimestamps.push(ts);
    if (this.dedupeWindowMs > 0) {
      this.recentByKey.delete(rawKey);
      this.recentByKey.set(rawKey, ts);
      while (this.recentByKey.size > this.maxDedupeKeys) {
        const oldestKey = this.recentByKey.keys().next().value;
        if (oldestKey === undefined) break;
        this.recentByKey.delete(oldestKey);
      }
    }

    return { delivered: true, payload };
  }

  reset(): void {
    this.recentByKey.clear();
    this.sentTimestamps.length = 0;
  }

  private pruneState(ts: number): void {
    const rateCutoff = ts - this.rateWindowMs;
    while (this.sentTimestamps.length > 0 && (this.sentTimestamps[0] ?? 0) <= rateCutoff) {
      this.sentTimestamps.shift();
    }

    if (this.dedupeWindowMs > 0) {
      const dedupeCutoff = ts - this.dedupeWindowMs;
      for (const [key, seenAt] of this.recentByKey) {
        if (seenAt <= dedupeCutoff) {
          this.recentByKey.delete(key);
        }
      }
    }
  }
}
