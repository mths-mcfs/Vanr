// Redacts known run/server secrets and credential patterns BEFORE truncation,
// IPC serialization, and persistence in `code_run`.

import type { Config } from "../../config";

const REDACTED = "[redacted]";

/** Minimum length for an explicit secret literal to avoid nuking unrelated short words. */
const MIN_SECRET_LEN = 6;

/** Credential patterns matching `apps/server/src/logger.ts`. */
const SECRET_PATTERNS: readonly { pattern: RegExp; replacement: string }[] = [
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
  {
    pattern:
      /((?:password|passwd|passphrase|\bpwd|secret|token|(?:api|private|access)[-_]?key)\\?["']?\s*[:=]\s*)(?!\$\d)(?:\\"(?:[^"\\]|\\[^"])*|"(?:[^"\\]|\\[\s\S])*|'[^'\r\n]*|[^\s&"']+)/gi,
    replacement: `$1${REDACTED}`,
  },
];

/** The forms one value travels in (plain, JSON-escaped, base64, base64url, percent-encoded, form-encoded). */
function singleSecretForms(secret: string): string[] {
  const encoded = encodeURIComponent(secret);
  return [
    secret,
    JSON.stringify(secret).slice(1, -1),
    Buffer.from(secret).toString("base64"),
    Buffer.from(secret).toString("base64").replace(/=+$/, ""),
    Buffer.from(secret).toString("base64url"),
    encoded,
    encoded.replace(/%20/g, "+"),
    new URLSearchParams([["k", secret]]).toString().slice("k=".length),
  ];
}

/**
 * All forms a secret travels in, including per-line forms for multiline secrets so line-filtering
 * steps (such as stack frame filtering) cannot isolate an unmasked line.
 */
function secretForms(secret: string): string[] {
  const forms = singleSecretForms(secret);
  if (/[\r\n]/.test(secret)) {
    const seenLines = new Set<string>();
    for (const rawLine of secret.split(/\r\n|\r|\n/)) {
      for (const candidate of [rawLine, rawLine.trim()]) {
        if (candidate.length >= MIN_SECRET_LEN && !seenLines.has(candidate)) {
          seenLines.add(candidate);
          forms.push(...singleSecretForms(candidate));
        }
      }
    }
  }
  return forms;
}

function formPattern(form: string): RegExp {
  const parts = form
    .split(/(%[0-9A-Fa-f]{2})/)
    .map((part, i) =>
      i % 2 === 1
        ? `%${[...part.slice(1)].map((d) => `[${d.toLowerCase()}${d.toUpperCase()}]`).join("")}`
        : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
  return new RegExp(parts.join(""), "g");
}

/** Collects server configuration secrets for redaction without leaking `process.env`. */
export function configSecrets(config: Config | undefined): string[] {
  if (!config) return [];
  const out: string[] = [];
  const add = (v: string | null | undefined) => {
    if (typeof v === "string" && v.length >= MIN_SECRET_LEN) out.push(v);
  };
  add(config.authSecret);
  if (config.db.kind === "postgres") add(config.db.url);
  if (config.model.provider === "anthropic") add(config.model.apiKey);
  if (config.mail.provider === "resend") add(config.mail.apiKey);
  add(config.social.github?.clientSecret);
  add(config.social.google?.clientSecret);
  add(config.push.vapid?.privateKey);
  if (config.search.embedder.kind === "voyage") add(config.search.embedder.apiKey);
  add(config.cloud?.apiKey);
  add(config.runnerSigning?.seed);
  add(config.integrations.githubApp?.privateKey);
  add(config.integrations.githubApp?.oauthClient?.clientSecret);
  add(config.integrations.composio?.apiKey);
  if (config.integrations.agentInbox?.provider === "agentmail") {
    add(config.integrations.agentInbox.apiKey);
    add(config.integrations.agentInbox.webhookSecret);
  } else if (config.integrations.agentInbox?.provider === "memory") {
    add(config.integrations.agentInbox.webhookSecret);
  }
  return out;
}

/**
 * Builds a reusable redactor for one `code_run` invocation.
 * Always run this BEFORE truncation (`cut`), IPC serialization, and persistence.
 */
export function createRedactor(secrets: ReadonlyArray<string | null | undefined>): (text: string) => string {
  const forms = new Set<string>();
  for (const s of secrets) {
    if (!s || s.length < MIN_SECRET_LEN) continue;
    for (const f of secretForms(s)) if (f.length >= MIN_SECRET_LEN) forms.add(f);
  }
  const literalPatterns = [...forms].sort((a, b) => b.length - a.length).map(formPattern);

  return (raw: string): string => {
    if (!raw) return raw;
    let text = raw;
    for (const pat of literalPatterns) text = text.replace(pat, REDACTED);
    for (const { pattern, replacement } of SECRET_PATTERNS) text = text.replace(pattern, replacement);
    return text;
  };
}
