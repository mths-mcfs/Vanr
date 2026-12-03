// Structured log, one JSON object per line, on stderr. No console.log scattered around.
//
// What goes in is redacted on the way out, in three passes: errors and other objects become plain JSON (without
// the values of a failed query), fields whose name says credential lose their value, and what looks like a
// credential inside any text is cut. LogTape carries the record; its redaction package does the last two.
import { configureSync, getLogger, type LogLevel, type LogRecord } from "@logtape/logtape";
import { type RedactionPattern, redactByField, redactByPattern } from "@logtape/redaction";
import { pgCode } from "./db-errors";

/** Our levels (in `LOG_LEVEL` and in the line) and LogTape's. */
const LEVELS: readonly { name: string; level: LogLevel }[] = [
  { name: "debug", level: "debug" },
  { name: "info", level: "info" },
  { name: "warn", level: "warning" },
  { name: "error", level: "error" },
];

const REDACTED = "[redacted]";

/**
 * A failed query's message is `Failed query: <sql>\nparams: <values>` (Drizzle): the SQL keeps its
 * placeholders, but the values are what the user typed (a password hash, a token, an email). They never reach
 * the log: everything from `params:` on is cut, in the message and in the stack that repeats it.
 */
const PARAMS = /(\r?\n|\\n)params:[\s\S]*$/;
export const withoutParams = (message: string) => message.replace(PARAMS, `$1params: ${REDACTED}`);

/** Field names that hold a credential, whatever their case and wherever they are (`headers.Cookie`, `clientSecret`). */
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

/**
 * Credentials inside a text. Each pattern starts at a fixed word or a non-word character and has no nested
 * repetition, so a long text costs linear time.
 */
const SECRET_TEXT: RedactionPattern[] = [
  // Private keys, even cut before their end.
  {
    pattern: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g,
    replacement: REDACTED,
  },
  // A header written out: to the end of the line, because a cookie may hold quotes, spaces and semicolons.
  {
    pattern: /((?:authorization|cookie)\\?["']?\s*[:=]\s*)[^\r\n]+/gi,
    replacement: `$1${REDACTED}`,
  },
  { pattern: /\b(Bearer\s+)[^\s"'\\,;<>)}\]]+/gi, replacement: `$1${REDACTED}` },
  // user:password@ in an address.
  { pattern: /(:\/\/[^\s:@/]{0,256}:)[^\s@/]{1,512}@/g, replacement: `$1${REDACTED}@` },
  // Keys known by their prefix: Anthropic, OpenAI, OpenRouter, Stripe, webhook secrets, GitHub, Slack, AWS, Google.
  { pattern: /sk-ant-[\w-]+/gi, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])sk-[\w-]{6,}/g, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])[srp]k_(?:live|test)_\w+/g, replacement: REDACTED },
  { pattern: /whsec_[\w+/=-]+/g, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_)\w{10,}/g, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])xox[a-z]-[\w-]{6,}/g, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g, replacement: REDACTED },
  { pattern: /(?<![A-Za-z0-9])(?:AIza[\w-]{30,}|ya29\.[\w-]+)/g, replacement: REDACTED },
  // A JWT.
  { pattern: /(?<![\w-])eyJ[\w-]{5,}\.[\w-]+(?:\.[\w-]*)?/g, replacement: REDACTED },
  // `password=...`, `"api_key": "..."`, `?token=...`: the whole quoted value, or up to a space or `&`. A query's
  // placeholder (`"token" = $1`) stays.
  {
    pattern:
      /((?:password|passwd|passphrase|\bpwd|secret|token|(?:api|private|access)[-_]?key)\\?["']?\s*[:=]\s*)(?!\$\d)(?:\\"(?:[^"\\]|\\[^"])*|"(?:[^"\\]|\\[\s\S])*|'[^'\r\n]*|[^\s&"']+)/gi,
    replacement: `$1${REDACTED}`,
  },
];

/**
 * A field may be a socket or a whole response: past these, what is left is dropped, so logging
 * it costs a bounded time.
 */
const MAX_DEPTH = 12;
const MAX_VALUES = 2_000;
interface Walk {
  /** The objects from the top down to this one, so a loop ends and a repeated object doesn't. */
  path: Set<object>;
  /** How many more values fit in the line. */
  left: number;
}
const UNREADABLE = "[unreadable]";
const TRUNCATED = "[truncated]";

/** The error's message without the values it repeats: a failed query's, or the input Postgres couldn't read (class 22). */
function errorMessage(err: Error): string {
  const message = withoutParams(err.message);
  const code = "code" in err ? err.code : null;
  return typeof code === "string" && /^22[0-9A-Z]{3}$/.test(code)
    ? message.replace(/"[\s\S]*"/, `"${REDACTED}"`)
    : message;
}

/**
 * An error's line has only what diagnoses it. A library hangs the rest on it too (`path` is the whole address of a
 * failed `fetch`, a device's push endpoint included; a response, a query's values), and none of that is logged.
 */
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

/** An object's own fields as plain data; one whose getter throws doesn't take the others down. */
function plainFields(from: object, walk: Walk, depth: number): Record<string, unknown> {
  const read = (key: string) => {
    try {
      return plain(Reflect.get(from, key), walk, depth + 1);
    } catch {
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

/** The value as plain JSON data. */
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
  // A second copy of this module in the process (the tests) sets the same thing again.
  reset: true,
  sinks: {
    stderr: redactByField(writeLine, {
      ...LIMITS,
      fieldPatterns: SECRET_FIELDS,
      // Whether there is one isn't a secret (`hasToken: true`, `token: null`).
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

/** One line. The fields are built only when the level is on. */
const write =
  (level: "debug" | "info" | "warn" | "error") =>
  (msg: string, fields: Record<string, unknown> = {}): void => {
    logger[level](withoutParams(msg), () =>
      plainFields(fields, { path: new Set([fields]), left: MAX_VALUES }, 0),
    );
  };

export const log = {
  debug: write("debug"),
  info: write("info"),
  warn: write("warn"),
  error: write("error"),
};
