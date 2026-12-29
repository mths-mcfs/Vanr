import type { WikiGitConflict } from "@vanr/contract";
import { HttpError } from "../../http";
import { checkServerUrl, type NetPolicy } from "../../integrations/net";
import { outsideText } from "../../integrations/outside-text";
import {
  DEFAULT_GIT_NET_POLICY,
  type StoredWikiGitSecret,
  WIKI_GIT_LIMITS,
  type WikiGitLimits,
} from "./types";

export function tokenPreviewOf(token: string | null): string | null {
  if (!token) return null;
  return token.length >= 8 ? `…${token.slice(-4)}` : "••••";
}

export function secretsOf(secret: Pick<StoredWikiGitSecret, "token" | "username">): string[] {
  return [
    secret.token,
    secret.token && secret.username ? `${secret.username}:${secret.token}` : null,
    secret.token ? `x-access-token:${secret.token}` : null,
  ].filter((s): s is string => !!s);
}

function secretForms(secret: string): string[] {
  const encoded = encodeURIComponent(secret);
  return [
    secret,
    Buffer.from(secret).toString("base64"),
    Buffer.from(secret).toString("base64").replace(/=+$/, ""),
    Buffer.from(secret).toString("base64url"),
    encoded,
    encoded.replace(/%20/g, "+"),
    new URLSearchParams([["k", secret]]).toString().slice("k=".length),
  ];
}

function secretPattern(form: string): RegExp {
  const parts = form
    .split(/(%[0-9A-Fa-f]{2})/)
    .map((part, i) =>
      i % 2 === 1
        ? `%${[...part.slice(1)].map((d) => `[${d.toLowerCase()}${d.toUpperCase()}]`).join("")}`
        : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
  return new RegExp(parts.join(""), "g");
}

function scrubGitSecrets(raw: string, secrets: ReadonlyArray<string | null | undefined>): string {
  let text = raw
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1[redacted]@")
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  const all = new Set<string>();
  for (const s of secrets) if (s) for (const f of secretForms(s)) if (f) all.add(f);
  for (const f of [...all].sort((a, b) => b.length - a.length)) {
    text = text.replace(secretPattern(f), "[redacted]");
  }
  return text;
}

export function redactGitText(raw: unknown, secrets: ReadonlyArray<string | null | undefined>): string {
  const msg = raw instanceof Error ? raw.message : String(raw);
  const scrubbed = msg
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1[redacted]@")
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  return outsideText(scrubbed, secrets);
}

export function redactGitPreview(
  raw: string,
  secrets: ReadonlyArray<string | null | undefined>,
  maxChars: number,
): string {
  const scrubbed = scrubGitSecrets(raw, secrets);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are intentionally stripped
  const cleaned = scrubbed.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]+/g, " ");
  return capConflictText(cleaned, maxChars) ?? "";
}

export function redactConflict(
  conflict: WikiGitConflict,
  secrets: ReadonlyArray<string | null | undefined>,
  maxChars: number,
): WikiGitConflict {
  const redactPreviewOpt = (value: string | null | undefined): string | null =>
    value === null || value === undefined ? null : redactGitPreview(value, secrets, maxChars);
  const redactDetailOpt = (value: string | null | undefined): string | null =>
    value === null || value === undefined ? null : redactGitPreview(value, secrets, Math.min(maxChars, 1024));
  return {
    ...conflict,
    path: redactGitText(conflict.path, secrets),
    slug: conflict.slug === null ? null : redactGitText(conflict.slug, secrets),
    title: redactGitText(conflict.title, secrets),
    localContent: redactPreviewOpt(conflict.localContent),
    remoteContent: redactPreviewOpt(conflict.remoteContent),
    ...(conflict.detail !== undefined ? { detail: redactDetailOpt(conflict.detail) } : {}),
  };
}

export function validateGitBranch(raw: string | undefined): string {
  const branch = (raw ?? "main").trim();
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(branch) ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock")
  ) {
    throw new HttpError(400, "wiki.git.invalid_branch", "Invalid Git branch name");
  }
  return branch;
}

export function validateCanonicalGitPath(
  rawPath: string,
  limits: Pick<WikiGitLimits, "maxPathLength" | "maxDepth"> = WIKI_GIT_LIMITS,
): string | null {
  if (!rawPath || rawPath.length > limits.maxPathLength) return null;
  if (rawPath.includes("\\") || rawPath.includes("\0")) return null;
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  if (rawPath.startsWith("/") || rawPath.endsWith("/") || /^[A-Za-z]:/.test(rawPath)) return null;
  const parts = rawPath.split("/");
  if (parts.length === 0 || parts.length > limits.maxDepth) return null;
  for (const part of parts) {
    if (!part || part === "." || part === "..") return null;
    if (part.startsWith(".")) return null;
    if (part.toLowerCase() === ".git") return null;
  }
  return parts.join("/");
}

export function validateGitBaseDir(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  const checked = validateCanonicalGitPath(`${trimmed}/probe.md`, {
    maxPathLength: 160,
    maxDepth: 6,
  });
  if (!checked) {
    throw new HttpError(400, "wiki.git.invalid_base_dir", "Invalid repository folder path");
  }
  return checked.slice(0, -"/probe.md".length);
}

export async function validateGitRemoteUrl(
  raw: string,
  policy: NetPolicy = DEFAULT_GIT_NET_POLICY,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000) {
    throw new HttpError(400, "invalid_url", "That is not a valid address");
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new HttpError(400, "invalid_url", "That is not a valid address");
    }
  }
  const checkPromise = checkServerUrl(trimmed, policy.allowPrivate, policy.resolve, policy.allowPlaintext);
  let url: URL;
  if (signal) {
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline"));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      url = await Promise.race([checkPromise, abortPromise]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      checkPromise.catch(() => {});
    }
  } else {
    url = await checkPromise;
  }
  if (url.username || url.password) {
    throw new HttpError(400, "invalid_url", "Git remote URL cannot contain embedded credentials");
  }
  if (url.search && url.search !== "?") {
    throw new HttpError(400, "invalid_url", "Git remote URL cannot contain query parameters");
  }
  url.search = "";
  url.hash = "";
  return url.toString();
}

function capConflictText(text: string | null, maxChars: number): string | null {
  if (text === null) return null;
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}
