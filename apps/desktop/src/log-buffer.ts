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
const AUTH_HEADER_RE = /\b((?:proxy-)?authorization\s*[:=]\s*(?:bearer|basic|token)\s+)\S+/gi;
const AUTH_RAW_HEADER_RE = /\b((?:proxy-)?authorization\s*[:=]\s*)(?!\[REDACTED\])\S+/gi;
const BEARER_TOKEN_RE = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi;
const BASIC_TOKEN_RE = /\b(basic\s+)[A-Za-z0-9+/=-]{6,}/gi;
const API_KEY_HEADER_RE = /\b(x-api-key\s*[:=]\s*)\S+/gi;
const COOKIE_HEADER_RE = /\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi;
const JSON_SECRET_RE =
  /("(?:token|access_token|refresh_token|apiKey|api_key|secret|password|passwd|credential|deviceCode|userCode|pairingCode|verificationUrl|session|cookie|authorization|proxy-authorization)"\s*:\s*")([^"]*)(")/gi;
const JSON_SECRET_UNCLOSED_RE =
  /("(?:token|access_token|refresh_token|apiKey|api_key|secret|password|passwd|credential|deviceCode|userCode|pairingCode|verificationUrl|session|cookie|authorization|proxy-authorization)"\s*:\s*")([^"\r\n]*)$/i;
const KV_SECRET_RE =
  /\b(token|access_token|refresh_token|api_key|apikey|secret|password|passwd|credential|device_code|user_code|pairing_code|session_id|session)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,\]})]+)/gi;
const PREFIXED_TOKEN_RE = /\b(?:pair|vanr|vr|ghp|gho|pat|tok)_[A-Za-z0-9._-]{4,}\b/g;
const SK_PREFIX_TOKEN_RE = /\bsk-[A-Za-z0-9._-]{8,}\b/g;
const PEM_BEGIN_RE = /-----BEGIN\s+[A-Z0-9 _-]*(?:PRIVATE KEY|SECRET|TOKEN|KEY)[A-Z0-9 _-]*-----/i;
const PEM_END_RE = /-----END\s+[A-Z0-9 _-]+-----/i;

// Detects a secret-introducing header/key whose value may arrive on the following line(s).
const PENDING_SECRET_VALUE_RE =
  /(?:^|[\s,{])(?:"?(?:(?:proxy-)?authorization|x-api-key|(?:set-)?cookie|token|access_token|refresh_token|apikey|api_key|secret|password|passwd|credential|device_code|user_code|pairing_code|session_id|session)"?\s*[:=]\s*(?:bearer|basic|token)?|\b(?:bearer|basic))\s*$/i;
// Detects a line that introduced a header/credential whose value may fold onto indented continuation lines.
const FOLDABLE_SECRET_HEADER_RE =
  /\b(?:(?:proxy-)?authorization|x-api-key|(?:set-)?cookie|bearer|basic|token|access_token|refresh_token|api_key|apikey|secret|password|credential)\b/i;
// Detects a non-secret header or JSON/YAML key-value pair at column 0 / sibling indent.
const HEADER_OR_KV_START_RE = /^(?:[A-Za-z][A-Za-z0-9_-]*\s*[:=]|"[A-Za-z0-9_.-]+"\s*:)/;
const STRUCTURAL_CLOSE_RE = /^[}\]),;]+$/;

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
    .replace(AUTH_RAW_HEADER_RE, `$1${REDACTED}`)
    .replace(BEARER_TOKEN_RE, `$1${REDACTED}`)
    .replace(BASIC_TOKEN_RE, `$1${REDACTED}`)
    .replace(API_KEY_HEADER_RE, `$1${REDACTED}`)
    .replace(COOKIE_HEADER_RE, `$1${REDACTED}`)
    .replace(JSON_SECRET_RE, `$1${REDACTED}$3`)
    .replace(JSON_SECRET_UNCLOSED_RE, `$1${REDACTED}`)
    .replace(KV_SECRET_RE, `$1$2${REDACTED}`)
    .replace(PREFIXED_TOKEN_RE, REDACTED)
    .replace(SK_PREFIX_TOKEN_RE, REDACTED)
    .replace(PEM_BEGIN_RE, REDACTED);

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

type ContinuationState =
  | { readonly kind: "none" }
  | {
      readonly kind: "expect_value";
      readonly baseIndent: number;
      readonly allowUnindented: boolean;
      readonly isCookie: boolean;
      readonly isJsonKey: boolean;
    }
  | { readonly kind: "folded_header"; readonly baseIndent: number; readonly isCookie: boolean }
  | { readonly kind: "open_quote"; readonly quote: '"' | "'" }
  | { readonly kind: "pem_block" };

const COLON_HEADER_START_RE = /^[A-Za-z][A-Za-z0-9_-]*\s*:/;
const JSON_PROPERTY_START_RE = /^"[A-Za-z0-9_.-]+"\s*:/;
const JSON_KEY_PENDING_RE =
  /^"(?:(?:proxy-)?authorization|x-api-key|(?:set-)?cookie|token|access_token|refresh_token|apikey|api_key|secret|password|passwd|credential|device_code|user_code|pairing_code|session_id|session)"\s*:\s*$/i;
const COOKIE_CONTINUATION_LINE_RE =
  /^[A-Za-z0-9_.$-]+=[^\s;]*(?:\s*;\s*[A-Za-z0-9_.$-]+(?:=[^\s;]*)?)*\s*;?$/;
const SECRET_OPEN_QUOTE_RE =
  /(?:"(?:(?:proxy-)?authorization|x-api-key|(?:set-)?cookie|token|access_token|refresh_token|apikey|api_key|secret|password|passwd|credential|deviceCode|userCode|pairingCode|verificationUrl|session)"|\b(?:(?:proxy-)?authorization|x-api-key|(?:set-)?cookie|token|access_token|refresh_token|api_key|apikey|secret|password|passwd|credential|session_id|session))\s*[:=]\s*(['"])/gi;

function leadingIndentWidth(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charCodeAt(i);
    if (ch === 0x20) width += 1;
    else if (ch === 0x09) width += 2;
    else break;
  }
  return width;
}

function findUnescapedQuote(line: string, quote: '"' | "'"): number {
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

/**
 * Finds a secret key/header whose value opens with `"` or `'` and never closes with an unescaped
 * matching quote of the same character before end of line (so `"` inside `'...'` does not end a
 * single-quoted secret, and `'` inside `"..."` does not end a double-quoted secret).
 */
function findOpenSecretQuote(
  cleaned: string,
): { readonly quote: '"' | "'"; readonly valueStartIndex: number } | null {
  SECRET_OPEN_QUOTE_RE.lastIndex = 0;
  let match = SECRET_OPEN_QUOTE_RE.exec(cleaned);
  while (match !== null) {
    const quote = match[1] as '"' | "'" | undefined;
    if (quote) {
      const valueStartIndex = match.index + match[0].length;
      const rest = cleaned.slice(valueStartIndex);
      if (findUnescapedQuote(rest, quote) < 0) {
        return { quote, valueStartIndex };
      }
    }
    match = SECRET_OPEN_QUOTE_RE.exec(cleaned);
  }
  return null;
}

function isCompleteClosedQuotedValue(trimmed: string): boolean {
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'") return false;
  const closeIdx = findUnescapedQuote(trimmed.slice(1), quote);
  if (closeIdx < 0) return false;
  const after = trimmed.slice(closeIdx + 2).trim();
  return after === "" || /^[,;}\]]+$/.test(after);
}

function isCompleteJsonScalarValue(trimmed: string): boolean {
  return /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*,?$/.test(trimmed);
}

function startsWithSecretKey(trimmed: string): boolean {
  return (
    /^(?:"?(?:(?:proxy-)?authorization|x-api-key|(?:set-)?cookie|token|access_token|refresh_token|apikey|api_key|secret|password|passwd|credential|device_code|user_code|pairing_code|session_id|session)"?\s*[:=])/i.test(
      trimmed,
    ) || /^(?:bearer|basic)\b/i.test(trimmed)
  );
}

/**
 * Stateful line-by-line redactor for a single log stream (`stdout` or `stderr`).
 * Preserves continuation context across newline-delimited writes so folded HTTP headers,
 * multi-line JSON/YAML secret values, same-indent cookie continuations, mixed-quote multi-line
 * secrets, backslash-continued credentials, and PEM key blocks are redacted before truncation
 * without leaking continuation values or clobbering non-secret sibling fields.
 */
export class StreamLineRedactor {
  private state: ContinuationState = { kind: "none" };

  reset(): void {
    this.state = { kind: "none" };
  }

  redactLine(rawLine: string, extraSecrets?: ReadonlySet<string> | readonly string[]): string {
    const bounded =
      rawLine.length > MAX_REDACT_INPUT_CHARS ? rawLine.slice(0, MAX_REDACT_INPUT_CHARS) : rawLine;
    const cleaned = stripAnsiAndControl(bounded, false);
    const trimmed = cleaned.trim();
    const indent = leadingIndentWidth(cleaned);
    const leadingWs = cleaned.slice(0, cleaned.length - cleaned.trimStart().length);
    const wasOversized = rawLine.length > MAX_REDACT_INPUT_CHARS;

    const finalize = (value: string): string => (wasOversized ? `${value}${TRUNCATION_SUFFIX}` : value);

    // 1. PEM block continuation.
    if (this.state.kind === "pem_block") {
      if (PEM_END_RE.test(cleaned)) {
        this.state = { kind: "none" };
        return finalize(`${leadingWs}${REDACTED}`);
      }
      return finalize(trimmed.length === 0 ? cleaned : `${leadingWs}${REDACTED}`);
    }

    // 2. Unclosed quoted secret value spanning multiple lines (matches exact opening quote char).
    if (this.state.kind === "open_quote") {
      const closeIdx = findUnescapedQuote(cleaned, this.state.quote);
      if (closeIdx < 0) {
        return finalize(trimmed.length === 0 ? cleaned : `${leadingWs}${REDACTED}`);
      }
      const tail = cleaned.slice(closeIdx + 1);
      const quoteChar = this.state.quote;
      this.state = { kind: "none" };
      const safeTail = tail ? this.analyzeFreshLine(tail, extraSecrets) : "";
      return finalize(`${leadingWs}${REDACTED}${quoteChar}${safeTail}`);
    }

    // 3. Previous line introduced a secret header/key expecting its value on the next line.
    if (this.state.kind === "expect_value") {
      if (trimmed.length === 0 || STRUCTURAL_CLOSE_RE.test(trimmed)) {
        this.state = { kind: "none" };
        return finalize(cleaned);
      }

      const isNewUnrelatedHeader = this.state.isCookie
        ? indent <= this.state.baseIndent &&
          (COLON_HEADER_START_RE.test(trimmed) || JSON_PROPERTY_START_RE.test(trimmed)) &&
          !startsWithSecretKey(trimmed)
        : indent <= this.state.baseIndent &&
          HEADER_OR_KV_START_RE.test(trimmed) &&
          !startsWithSecretKey(trimmed);

      if (!isNewUnrelatedHeader && (indent > this.state.baseIndent || this.state.allowUnindented)) {
        const trailingBackslash = /\\$/.test(trimmed);
        const trailingCookieSemi = this.state.isCookie && /;\s*$/.test(trimmed);
        const openKeyQuote = findOpenSecretQuote(cleaned);
        const startsUnclosedQuote =
          (trimmed.startsWith('"') && findUnescapedQuote(trimmed.slice(1), '"') < 0) ||
          (trimmed.startsWith("'") && findUnescapedQuote(trimmed.slice(1), "'") < 0);
        const isClosedSingleValue =
          !trailingBackslash &&
          !trailingCookieSemi &&
          !openKeyQuote &&
          (isCompleteClosedQuotedValue(trimmed) ||
            (this.state.isJsonKey && isCompleteJsonScalarValue(trimmed)));

        if (openKeyQuote) {
          this.state = { kind: "open_quote", quote: openKeyQuote.quote };
        } else if (startsUnclosedQuote) {
          this.state = { kind: "open_quote", quote: trimmed[0] as '"' | "'" };
        } else if (trailingBackslash || trailingCookieSemi) {
          this.state = {
            kind: "expect_value",
            baseIndent: this.state.baseIndent,
            allowUnindented: true,
            isCookie: this.state.isCookie,
            isJsonKey: false,
          };
        } else if (isClosedSingleValue) {
          // Complete next-line JSON/quoted secret value: clear state so same-indent sibling fields survive.
          this.state = { kind: "none" };
        } else {
          this.state = {
            kind: "folded_header",
            baseIndent: this.state.baseIndent,
            isCookie: this.state.isCookie,
          };
        }
        return finalize(`${leadingWs}${REDACTED}`);
      }
      this.state = { kind: "none" };
    }

    // 4. Previous line contained a redacted secret header/cookie; redact folded/indented continuations.
    if (this.state.kind === "folded_header") {
      if (trimmed.length === 0 || STRUCTURAL_CLOSE_RE.test(trimmed)) {
        this.state = { kind: "none" };
        return finalize(cleaned);
      }
      // Keep cookie continuation active even when a continuation cookie is named `token`/`session`,
      // handing off only when a non-cookie line (such as a colon header or unclosed quoted secret) arrives.
      const isSameIndentCookiePair =
        this.state.isCookie &&
        indent >= this.state.baseIndent &&
        COOKIE_CONTINUATION_LINE_RE.test(trimmed) &&
        !COLON_HEADER_START_RE.test(trimmed) &&
        !findOpenSecretQuote(cleaned);
      if (isSameIndentCookiePair) {
        if (/\\$/.test(trimmed) || /;\s*$/.test(trimmed)) {
          this.state = {
            kind: "expect_value",
            baseIndent: this.state.baseIndent,
            allowUnindented: true,
            isCookie: true,
            isJsonKey: false,
          };
        }
        return finalize(`${leadingWs}${REDACTED}`);
      }
      // Never swallow a non-secret JSON sibling property (`"status": "ok"`), and hand off a fresh
      // same-indent secret key (`password='...`) so its own continuation state is tracked cleanly.
      if (
        (JSON_PROPERTY_START_RE.test(trimmed) && !startsWithSecretKey(trimmed)) ||
        (indent <= this.state.baseIndent && startsWithSecretKey(trimmed))
      ) {
        this.state = { kind: "none" };
        return finalize(this.analyzeFreshLine(cleaned, extraSecrets));
      }
      if (indent > this.state.baseIndent) {
        if (/\\$/.test(trimmed) || (this.state.isCookie && /;\s*$/.test(trimmed))) {
          this.state = {
            kind: "expect_value",
            baseIndent: this.state.baseIndent,
            allowUnindented: true,
            isCookie: this.state.isCookie,
            isJsonKey: false,
          };
        }
        return finalize(`${leadingWs}${REDACTED}`);
      }
      this.state = { kind: "none" };
    }

    return finalize(this.analyzeFreshLine(cleaned, extraSecrets));
  }

  private analyzeFreshLine(cleaned: string, extraSecrets?: ReadonlySet<string> | readonly string[]): string {
    const trimmed = cleaned.trim();
    const indent = leadingIndentWidth(cleaned);

    if (PEM_BEGIN_RE.test(cleaned)) {
      if (!PEM_END_RE.test(cleaned)) {
        this.state = { kind: "pem_block" };
      }
      return redactSecrets(cleaned, extraSecrets);
    }

    // Unclosed double- or single-quoted value on a secret key/JSON property (preserving exact quote char).
    const openQuote = findOpenSecretQuote(cleaned);
    if (openQuote) {
      this.state = { kind: "open_quote", quote: openQuote.quote };
      const prefix = cleaned.slice(0, openQuote.valueStartIndex);
      return `${redactSecrets(prefix, extraSecrets)}${REDACTED}`;
    }

    // Secret key/header with value deferred to the next line (e.g. `Authorization:`, `"token":`, `Cookie:`, `Bearer`).
    if (PENDING_SECRET_VALUE_RE.test(trimmed)) {
      this.state = {
        kind: "expect_value",
        baseIndent: indent,
        allowUnindented: true,
        isCookie: /(?:set-)?cookie\s*:/i.test(cleaned),
        isJsonKey: JSON_KEY_PENDING_RE.test(trimmed),
      };
      return redactSecrets(cleaned, extraSecrets);
    }

    const redacted = redactSecrets(cleaned, extraSecrets);
    if (redacted !== cleaned) {
      const isCookie = /(?:set-)?cookie\s*:/i.test(cleaned);
      // Backslash or semicolon line continuation right after a redacted credential.
      if (/\\$/.test(trimmed) || (isCookie && /;\s*$/.test(trimmed))) {
        this.state = {
          kind: "expect_value",
          baseIndent: indent,
          allowUnindented: true,
          isCookie,
          isJsonKey: false,
        };
      } else if (FOLDABLE_SECRET_HEADER_RE.test(cleaned) && !/["']\s*,?\s*$/.test(trimmed)) {
        // Non-JSON-closed secret header/line may fold onto deeper-indented (or same-indent cookie) continuation lines.
        this.state = { kind: "folded_header", baseIndent: indent, isCookie };
      }
    }
    return redacted;
  }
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

  /** Creates a stateful line pusher for one subprocess stream so continued credentials stay redacted. */
  createStreamPusher(stream: LogStream): (rawLine: string, now?: Date) => LogEntry {
    const redactor = new StreamLineRedactor();
    return (rawLine: string, now: Date = new Date()): LogEntry => {
      const redacted = redactor.redactLine(rawLine, this.extraSecrets);
      const { text, bytes } = truncateUtf8(redacted, this.maxLineLength, this.maxBytes);
      return this.appendSanitized(stream, text, bytes, now);
    };
  }

  /**
   * Sanitizes and redacts a multi-line chunk BEFORE splitting into individual log entries so
   * multi-line headers, folded continuations, or JSON secret payloads never leak across line breaks.
   */
  pushChunk(stream: LogStream, chunk: string, now: Date = new Date()): LogEntry[] {
    if (!chunk) return [];
    const bounded = chunk.length > MAX_REDACT_INPUT_CHARS ? chunk.slice(0, MAX_REDACT_INPUT_CHARS) : chunk;
    const cleanedMultiline = stripAnsiAndControl(bounded, true);
    const lines = cleanedMultiline.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    const pushLine = this.createStreamPusher(stream);
    const created: LogEntry[] = [];
    for (const line of lines) {
      created.push(pushLine(line, now));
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
