// Bounded, secret-redacting log ring buffer for the desktop app and embedded runner.
// Enforces max entry count, max total UTF-8 bytes, and per-line length caps, stripping ANSI/control
// chars and redacting credentials across the full input BEFORE fragmenting or truncating so
// split/continued/oversized lines never leak unredacted credential suffixes.

export type LogStream = "stdout" | "stderr" | "system";

export interface LogEntry {
  readonly seq: number;
  readonly timestamp: string;
  readonly stream: LogStream;
  readonly message: string;
  readonly bytes: number;
}

export interface LogRingBufferOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxLineLength?: number;
}

export const DEFAULT_MAX_LOG_ENTRIES = 500;
export const DEFAULT_MAX_LOG_BYTES = 256 * 1024;
export const DEFAULT_MAX_LINE_LENGTH = 4_096;

const MAX_REDACT_INPUT_CHARS = 256 * 1024;
const REDACTED = "[REDACTED]";
const TRUNCATION_SUFFIX = "… [truncated]";
const encoder = new TextEncoder();

// Secret patterns applied across full sanitized text before truncating or splitting into entries.
const URL_CREDENTIAL_RE = /\b(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi;
const AUTH_HEADER_RE = /\b(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)\S+/gi;
const BEARER_TOKEN_RE = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi;
const API_KEY_HEADER_RE = /\b(x-api-key\s*[:=]\s*)\S+/gi;
const COOKIE_HEADER_RE = /\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi;
const JSON_SECRET_RE =
  /("(?:token|access_token|refresh_token|apiKey|api_key|secret|password|passwd|credential|deviceCode|userCode|pairingCode|verificationUrl|session|cookie|authorization)"\s*:\s*")([^"]*)(")/gi;
const KV_SECRET_RE =
  /\b(token|access_token|refresh_token|api_key|apikey|secret|password|passwd|credential|device_code|user_code|pairing_code|session_id|session)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,\]})]+)/gi;
const PREFIXED_TOKEN_RE = /\b(?:pair|vanr|vr|ghp|gho|pat|tok)_[A-Za-z0-9._-]{4,}\b/g;
const SK_PREFIX_TOKEN_RE = /\bsk-[A-Za-z0-9._-]{8,}\b/g;

/** Strips ANSI escape codes (CSI, OSC, ESC) and C0/C1 control characters in linear time. */
export function stripAnsiAndControl(input: string, preserveNewlines = false): string {
  let out = "";
  let i = 0;
  let pendingSpace = false;

  while (i < input.length) {
    const code = input.charCodeAt(i);

    if (code === 0x1b) {
      const next = input.charCodeAt(i + 1);
      if (next === 0x5b) {
        i += 2;
        while (i < input.length) {
          const c = input.charCodeAt(i);
          i++;
          if (c >= 0x40 && c <= 0x7e) break;
        }
        continue;
      }
      if (next === 0x5d) {
        i += 2;
        while (i < input.length) {
          const c = input.charCodeAt(i);
          if (c === 0x07) {
            i++;
            break;
          }
          if (c === 0x1b && input.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i++;
        }
        continue;
      }
      if (next >= 0x40 && next <= 0x5f) {
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    if (preserveNewlines && (code === 0x0a || code === 0x0d)) {
      pendingSpace = false;
      if (code === 0x0d && input.charCodeAt(i + 1) === 0x0a) {
        i += 2;
      } else {
        i++;
      }
      out += "\n";
      continue;
    }

    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      if (!pendingSpace) {
        out += " ";
        pendingSpace = true;
      }
      i++;
      continue;
    }

    pendingSpace = false;

    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      i++;
      continue;
    }

    out += input[i];
    i++;
  }

  return out;
}

/** Redacts credentials, tokens, pairing codes, headers, and registered secrets from sanitized text. */
export function redactSecrets(input: string, extraSecrets?: ReadonlySet<string> | readonly string[]): string {
  let out = input
    .replace(URL_CREDENTIAL_RE, `$1${REDACTED}:${REDACTED}@`)
    .replace(AUTH_HEADER_RE, `$1${REDACTED}`)
    .replace(BEARER_TOKEN_RE, `$1${REDACTED}`)
    .replace(API_KEY_HEADER_RE, `$1${REDACTED}`)
    .replace(COOKIE_HEADER_RE, `$1${REDACTED}`)
    .replace(JSON_SECRET_RE, `$1${REDACTED}$3`)
    .replace(KV_SECRET_RE, `$1$2${REDACTED}`)
    .replace(PREFIXED_TOKEN_RE, REDACTED)
    .replace(SK_PREFIX_TOKEN_RE, REDACTED);

  if (extraSecrets) {
    const sorted = [...extraSecrets].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (out.includes(secret)) {
        out = out.split(secret).join(REDACTED);
      }
    }
  }
  return out;
}

/** Truncates a string to fit within both character and UTF-8 byte limits on clean Unicode code-point boundaries. */
export function truncateUtf8(
  input: string,
  maxChars: number,
  maxBytes: number,
): { text: string; bytes: number } {
  const fullBytes = encoder.encode(input).byteLength;
  if (input.length <= maxChars && fullBytes <= maxBytes) {
    return { text: input, bytes: fullBytes };
  }

  const suffixBytes = encoder.encode(TRUNCATION_SUFFIX).byteLength;
  if (maxBytes <= suffixBytes) {
    let out = "";
    let usedBytes = 0;
    for (const ch of input) {
      const chBytes = encoder.encode(ch).byteLength;
      if (out.length + ch.length > maxChars || usedBytes + chBytes > maxBytes) break;
      out += ch;
      usedBytes += chBytes;
    }
    return { text: out, bytes: usedBytes };
  }

  const charBudget = Math.max(0, maxChars - TRUNCATION_SUFFIX.length);
  const byteBudget = Math.max(0, maxBytes - suffixBytes);
  let out = "";
  let usedBytes = 0;
  for (const ch of input) {
    const chBytes = encoder.encode(ch).byteLength;
    if (out.length + ch.length > charBudget || usedBytes + chBytes > byteBudget) break;
    out += ch;
    usedBytes += chBytes;
  }
  const text = `${out}${TRUNCATION_SUFFIX}`;
  return { text, bytes: usedBytes + suffixBytes };
}

/**
 * Sanitizes and redacts a complete log line BEFORE truncating to `maxLineLength` / `maxBytes`.
 * When an input exceeds `MAX_REDACT_INPUT_CHARS`, its redacted prefix is kept and the remainder
 * is dropped rather than emitted as an uncontexted fragment.
 */
export function sanitizeLogLine(
  line: string,
  options?: {
    readonly maxLineLength?: number;
    readonly maxBytes?: number;
    readonly extraSecrets?: ReadonlySet<string> | readonly string[];
  },
): { text: string; bytes: number } {
  const maxLineLength = options?.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
  const maxBytes = options?.maxBytes ?? maxLineLength * 4;
  const cleaned = stripAnsiAndControl(
    line.length > MAX_REDACT_INPUT_CHARS ? line.slice(0, MAX_REDACT_INPUT_CHARS) : line,
    false,
  );
  const redacted = redactSecrets(cleaned, options?.extraSecrets);
  const finalSource = line.length > MAX_REDACT_INPUT_CHARS ? `${redacted}${TRUNCATION_SUFFIX}` : redacted;
  return truncateUtf8(finalSource, maxLineLength, maxBytes);
}

export class LogRingBuffer {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxLineLength: number;

  private items: (LogEntry | undefined)[] = [];
  private head = 0;
  private count = 0;
  private totalBytes = 0;
  private nextSeq = 1;
  private dropped = 0;
  private readonly extraSecrets = new Set<string>();

  constructor(options: LogRingBufferOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_LOG_ENTRIES;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
    const maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;

    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("maxEntries must be a positive integer");
    }
    if (!Number.isInteger(maxBytes) || maxBytes < 16) {
      throw new RangeError("maxBytes must be an integer >= 16");
    }
    if (!Number.isInteger(maxLineLength) || maxLineLength < 16) {
      throw new RangeError("maxLineLength must be an integer >= 16");
    }

    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.maxLineLength = maxLineLength;
  }

  get size(): number {
    return this.count;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  /** Registers an additional runtime secret value (minimum length 4) that will always be redacted. */
  registerSecret(secret: string): void {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      this.extraSecrets.add(trimmed);
    }
  }

  push(stream: LogStream, line: string, now: Date = new Date()): LogEntry {
    const { text, bytes } = sanitizeLogLine(line, {
      maxLineLength: this.maxLineLength,
      maxBytes: this.maxBytes,
      extraSecrets: this.extraSecrets,
    });
    return this.appendSanitized(stream, text, bytes, now);
  }

  /**
   * Sanitizes and redacts a multi-line chunk BEFORE splitting into individual log entries so
   * multi-line headers or JSON secret payloads never leak fragments across line breaks.
   */
  pushChunk(stream: LogStream, chunk: string, now: Date = new Date()): LogEntry[] {
    if (!chunk) return [];
    const bounded = chunk.length > MAX_REDACT_INPUT_CHARS ? chunk.slice(0, MAX_REDACT_INPUT_CHARS) : chunk;
    const cleanedMultiline = stripAnsiAndControl(bounded, true);
    const redactedWhole = redactSecrets(cleanedMultiline, this.extraSecrets);

    const lines = redactedWhole.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    const created: LogEntry[] = [];
    for (const line of lines) {
      const { text, bytes } = sanitizeLogLine(line, {
        maxLineLength: this.maxLineLength,
        maxBytes: this.maxBytes,
        extraSecrets: this.extraSecrets,
      });
      created.push(this.appendSanitized(stream, text, bytes, now));
    }
    return created;
  }

  /** Returns stored entries oldest-to-newest, optionally limited to the most recent `limit` entries. */
  entries(limit?: number): LogEntry[] {
    if (this.count === 0) return [];
    const take = limit === undefined ? this.count : Math.max(0, Math.min(this.count, Math.floor(limit)));
    if (take === 0) return [];
    const start = this.items.length - take;
    const result: LogEntry[] = [];
    for (let i = start; i < this.items.length; i++) {
      const entry = this.items[i];
      if (entry) result.push({ ...entry });
    }
    return result;
  }

  clear(): void {
    this.items = [];
    this.head = 0;
    this.count = 0;
    this.totalBytes = 0;
  }

  private appendSanitized(stream: LogStream, text: string, bytes: number, now: Date): LogEntry {
    while (this.count >= this.maxEntries || (this.count > 0 && this.totalBytes + bytes > this.maxBytes)) {
      this.evictOldest();
    }

    const entry: LogEntry = {
      seq: this.nextSeq++,
      timestamp: now.toISOString(),
      stream,
      message: text,
      bytes,
    };

    this.items.push(entry);
    this.count++;
    this.totalBytes += bytes;
    this.compactIfNeeded();
    return entry;
  }

  private evictOldest(): void {
    if (this.count === 0) return;
    const oldest = this.items[this.head];
    this.items[this.head] = undefined;
    this.head++;
    this.count--;
    this.dropped++;
    if (oldest) {
      this.totalBytes = Math.max(0, this.totalBytes - oldest.bytes);
    }
  }

  private compactIfNeeded(): void {
    if (this.head > 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }
}
