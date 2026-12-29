// Structured stderr JSON logger with 3-pass redaction (query params, secret keys, secret patterns).
import { configureSync, getLogger, type LogLevel, type LogRecord } from "@logtape/logtape";
import { type RedactionPattern, redactByField, redactByPattern } from "@logtape/redaction";
import { pgCode } from "./db-errors";
import { getLogContext } from "./log-context";

const LEVELS: readonly { name: string; level: LogLevel }[] = [
  { name: "debug", level: "debug" },
  { name: "info", level: "info" },
  { name: "warn", level: "warning" },
  { name: "error", level: "error" },
];

const REDACTED = "[redacted]";

/** Strips Drizzle `params:` values from messages and stacks so user inputs never reach logs. */
const PARAMS = /(\r?\n|\\n)params:[\s\S]*$/;
export const withoutParams = (message: string) => message.replace(PARAMS, `$1params: ${REDACTED}`);

const SECRET_FIELDS = [
  /cookie/i,
  /authorization/i,
  /^(?:x[-_]?)?auth$/i,
  /pass(?:word|wd|phrase|code)/i,
  /^(?:pass|pwd|otp|jwt|bearer)$/i,
  /token/i,
  /secret/i,
  /credential/i,
  /(?:api|private|access|signing|encryption|master|service|auth)[-_ ]?key/i,
];

/** Linear-time regexes (anchored starts, no nested repetition) for credentials inside text. */
const SECRET_TEXT: RedactionPattern[] = [
  {
    pattern: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g,
    replacement: REDACTED,
  },
  {
    pattern: /((?:authorization|cookie)\\?["']?\s*[:=]\s*)[^\r\n]+/gi,
    replacement: `$1${REDACTED}`,
  },
  { pattern: /\b(Bearer\s+)[^\s"'\\,;<>)}\]]+/gi, replacement: `$1${REDACTED}` },
  { pattern: /(:\/\/[^\s:@/]{0,256}:)[^\s@/]{1,512}@/g, replacement: `$1${REDACTED}@` },
  { pattern: /sk-ant-[\w-]+/gi, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])sk-[\w-]{6,}/g, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])[srp]k_(?:live|test)_\w+/g, replacement: REDACTED },
  { pattern: /whsec_[\w+/=-]+/g, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_)\w{10,}/g, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])xox[a-z]-[\w-]{6,}/g, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])(?:AIza[\w-]{30,}|ya29\.[\w-]+)/g, replacement: REDACTED },
  { pattern: /(?<![\w-])eyJ[\w-]{5,}\.[\w-]+(?:\.[\w-]*)?/g, replacement: REDACTED },
  // Leave SQL placeholders ("token" = $1) intact while redacting literal values.
  {
    pattern:
      /((?:password|passwd|passphrase|\bpwd|secret|token|(?:api|private|access)[-_]?key)\\?["']?\s*[:=]\s*)(?!\$\d)(?:\\"(?:[^"\\]|\\[^"])*|"(?:[^"\\]|\\[\s\S])*|'[^'\r\n]*|[^\s&"']+)/gi,
    replacement: `$1${REDACTED}`,
  },
];

const MAX_DEPTH = 12;
const MAX_VALUES = 2_000;
interface Walk {
  path: Set<object>;
  left: number;
}
const UNREADABLE = "[unreadable]";
const TRUNCATED = "[truncated]";

function errorMessage(err: Error): string {
  const message = withoutParams(err.message);
  const code = "code" in err ? err.code : null;
  return typeof code === "string" && /^22[0-9A-Z]{3}$/.test(code)
    ? message.replace(/"[\s\S]*"/, `"${REDACTED}"`)
    : message;
}

/** Keeps diagnostic error fields only; drops extra properties (e.g. fetch URLs or responses). */
function plainError(err: Error, walk: Walk, depth: number) {
  const message = errorMessage(err);
  let stack = err.stack;
  if (stack && (message !== err.message || PARAMS.test(stack))) {
    const head = `${err.name}: ${err.message}`;
    // The stack starts with the message; when it doesn't, it is dropped rather than risk the values.
    const rest = stack.startsWith(head) ? stack.slice(head.length) : null;
    stack = rest === null || PARAMS.test(rest) ? undefined : `${err.name}: ${message}${rest}`;
  }
  const { status, statusCode, errno, syscall, code } = err as Error & Record<string, unknown>;
  const number = (value: unknown) => (typeof value === "number" ? value : undefined);
  // A cause can be anything; an object that isn't an error has no fields known to be safe.
  const inner = (e: unknown) =>
    e instanceof Error || typeof e !== "object" ? plain(e, walk, depth + 1) : undefined;
  return {
    name: err.name,
    message,
    stack,
    code: pgCode(err) ?? (typeof code === "string" ? code : undefined),
    status: number(status),
    statusCode: number(statusCode),
    errno: number(errno),
    syscall: typeof syscall === "string" ? syscall : undefined,
    cause: inner(err.cause),
    errors: err instanceof AggregateError ? err.errors.slice(0, MAX_VALUES).map(inner) : undefined,
  };
}

function plainFields(from: object, walk: Walk, depth: number): Record<string, unknown> {
  const read = (key: string) => {
    try {
      return plain(Reflect.get(from, key), walk, depth + 1);
    } catch {
      walk.left--;
      return UNREADABLE;
    }
  };
  let keys: string[];
  try {
    keys = Object.keys(from);
  } catch {
    return { "…": UNREADABLE };
  }
  const out: [string, unknown][] = [];
  for (const key of keys) {
    if (walk.left <= 0) {
      out.push(["…", TRUNCATED]);
      break;
    }
    out.push([key, read(key)]);
  }
  return Object.fromEntries(out);
}

function plain(value: unknown, walk: Walk, depth: number): unknown {
  if (walk.left-- <= 0) return TRUNCATED;
  if (typeof value === "string") return withoutParams(value);
  if (typeof value === "bigint") return String(value);
  // A `toJSON` left in the copy would run when the line is written, after the redaction.
  if (typeof value === "function") return undefined;
  if (typeof value !== "object" || value === null) return value;
  if (walk.path.has(value)) return "[circular]";
  if (depth > MAX_DEPTH) return TRUNCATED;
  walk.path.add(value);
  try {
    if (value instanceof Error) return plainError(value, walk, depth);
    if (ArrayBuffer.isView(value)) return `[${value.byteLength} bytes]`;
    if (Array.isArray(value)) {
      const kept = value.slice(0, Math.max(walk.left, 0)).map((v) => plain(v, walk, depth + 1));
      return kept.length < value.length ? [...kept, TRUNCATED] : kept;
    }
    if ("toJSON" in value && typeof value.toJSON === "function")
      return plain(value.toJSON(), walk, depth + 1);
    return plainFields(value, walk, depth);
  } catch {
    // A `toJSON` or a proxy that throws doesn't take down who is logging.
    return UNREADABLE;
  } finally {
    walk.path.delete(value);
  }
}

/** `plain` already cut the fields; LogTape's own limit (1,000) would drop the mark that says so. */
const LIMITS = { maxDepth: MAX_DEPTH + 2, maxProperties: MAX_VALUES + 1 };

const redactText = redactByPattern(
  (record: LogRecord) => [record.rawMessage, record.properties] as const,
  SECRET_TEXT,
  LIMITS,
);

function writeLine(record: LogRecord) {
  const [msg, fields] = redactText(record) as [string, Record<string, unknown>];
  const level = LEVELS.find((l) => l.level === record.level)?.name ?? record.level;
  const t = new Date(record.timestamp).toISOString();
  process.stderr.write(`${JSON.stringify({ t, level, msg, ...fields })}\n`);
}

configureSync({
  reset: true,
  sinks: {
    stderr: redactByField(writeLine, {
      ...LIMITS,
      fieldPatterns: SECRET_FIELDS,
      action: (value) => (value == null || typeof value === "boolean" ? value : REDACTED),
    }),
  },
  loggers: [
    {
      category: "vanr",
      lowestLevel: LEVELS.find((l) => l.name === process.env.LOG_LEVEL)?.level ?? "info",
      sinks: ["stderr"],
    },
    { category: ["logtape", "meta"], lowestLevel: "error", sinks: ["stderr"] },
  ],
});
const logger = getLogger("vanr");

const write =
  (level: "debug" | "info" | "warn" | "error") =>
  (msg: string, fields: Record<string, unknown> = {}): void => {
    const ctx = getLogContext();
    logger[level](withoutParams(msg), () => {
      if (!ctx) return plainFields(fields, { path: new Set([fields]), left: MAX_VALUES }, 0);
      const sanitizedCtx = plainFields(ctx, { path: new Set([ctx]), left: MAX_VALUES }, 0);
      const budget = Math.max(1, MAX_VALUES - Object.keys(sanitizedCtx).length);
      const sanitized = plainFields(fields, { path: new Set([fields]), left: budget }, 0);
      return { ...sanitizedCtx, ...sanitized };
    });
  };

export const log = {
  debug: write("debug"),
  info: write("info"),
  warn: write("warn"),
  error: write("error"),
};
