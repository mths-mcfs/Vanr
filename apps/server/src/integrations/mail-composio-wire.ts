// Low-level Composio mail proxy wire helpers: auth sealing, bounded streaming HTTP calls, safe error generation,
// opaque ID / Graph URL / folder normalization, and strict RFC 2822 header/address verification.
import { createSealer } from "@vanr/engine/seal";
import { z } from "zod";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import type { MailAccountRow } from "./mail";
import { isAddress } from "./mail-rules";
import { senderOf } from "./mime";
import { isBareAddress, MailSendUncertainError } from "./smtp";

export const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
export const GRAPH = "https://graph.microsoft.com/v1.0/me";
export const TIMEOUT_MS = 15_000;
export const OPERATION_TIMEOUT_MS = 30_000;
export const MAX_PROXY_BYTES = 4 * 1024 * 1024;
export const MAX_LIMIT = 100;
export const MAX_POLL_PAGES = 10;
export const MAX_POLL_ITEMS = 500;
export const PAGE_SIZE = 100;
export const MAX_SEEN_AT_WATERMARK = 500;
export const MAX_RECENT_DELIVERED = 10_000;
export const MAX_PENDING_IDS = 500;

export interface ComposioCursor {
  accountId: string;
  folder: string;
  uidValidity: null;
  lastUid: number;
  watermarkMs: number;
  seenAtWatermark: string[];
  historyId?: string | null;
  historyStartId?: string | null;
  historyPageToken?: string | null;
  historyPageOffset?: number;
  historyTargetId?: string | null;
  historyPendingTargetId?: string | null;
  historyDrainOnly?: boolean;
  listPageToken?: string | null;
  listPageOffset?: number;
  listMaxHistoryId?: string | null;
  listPendingTargetId?: string | null;
  snapshotWatermarkMs?: number | null;
  snapshotSeenAtWatermark?: string[];
  recentDeliveredIds?: string[];
  deltaLink?: string | null;
  deltaPendingLink?: string | null;
  deltaNextLink?: string | null;
  deltaPageOffset?: number;
  deltaSnapshotWatermarkMs?: number | null;
  pendingIds?: string[];
  ignoredIds?: string[];
}

export interface ComposioPollBatch {
  items: {
    id: string;
    uid: string;
    threadId: string | null;
    from: string;
    fromAddress: string | null;
    subject: string;
    date: string | null;
    unread: boolean;
    timestampMs?: number;
    historyId?: string | null;
  }[];
  failedIds: string[];
  overflowIds: string[];
  truncated: boolean;
  historyId: string | null;
  historyStartId: string | null;
  historyPageToken: string | null;
  historyPageOffset: number;
  historyTargetId: string | null;
  historyPendingTargetId: string | null;
  historyDrainOnly: boolean;
  listPageToken: string | null;
  listPageOffset: number;
  listMaxHistoryId: string | null;
  listPendingTargetId: string | null;
  snapshotWatermarkMs: number | null;
  snapshotSeenAtWatermark: string[];
  recentDeliveredIds: string[];
  deltaLink: string | null;
  deltaPendingLink: string | null;
  deltaNextLink: string | null;
  deltaPageOffset: number;
  deltaSnapshotWatermarkMs: number | null;
  gmailMode: "history" | "list" | null;
}

const optIdList = (v: unknown) =>
  Array.isArray(v)
    ? [...new Set(v.filter((id): id is string => typeof id === "string" && id.length > 0))].slice(
        0,
        MAX_PENDING_IDS,
      )
    : [];

const optSeenList = (v: unknown) =>
  Array.isArray(v)
    ? [...new Set(v.filter((id): id is string => typeof id === "string" && id.length > 0))].slice(
        -MAX_SEEN_AT_WATERMARK,
      )
    : [];

// Keep the head (page 1 / newest messages from newest-first fallback enumeration) when capping.
const optRecentDeliveredList = (v: unknown) =>
  Array.isArray(v)
    ? [...new Set(v.filter((id): id is string => typeof id === "string" && id.length > 0))].slice(
        0,
        MAX_RECENT_DELIVERED,
      )
    : [];

export const optNonNegNum = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

const optNonNegInt = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);

export const isNewerHistoryId = (candidate: string, current: string | null) =>
  /^\d+$/.test(candidate) && (!current || !/^\d+$/.test(current) || BigInt(candidate) > BigInt(current));

export function isNewAfterCursor(
  summary: { id: string; date: string | null; timestampMs?: number },
  cursor: ComposioCursor | null,
  ignoredSet?: ReadonlySet<string>,
): boolean {
  if (!cursor) return true;
  if (ignoredSet?.has(summary.id)) return false;
  const parsed = summary.date ? Date.parse(summary.date) : Number.NaN;
  const ts = summary.timestampMs ?? (Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
  if (ts > cursor.watermarkMs) return true;
  if (ts < cursor.watermarkMs) return false;
  return !cursor.seenAtWatermark.includes(summary.id);
}

export function parseComposioCursor(
  raw: Record<string, unknown> | null | undefined,
  accountId: string,
  folder: string,
): ComposioCursor | null {
  if (!raw || typeof raw !== "object" || raw.uidValidity !== null) return null;
  if ((raw.accountId ?? accountId) !== accountId || (raw.folder ?? folder) !== folder) return null;
  const watermarkMs = optNonNegNum(raw.watermarkMs) ?? optNonNegNum(raw.lastUid) ?? 0;
  const seenSource = Array.isArray(raw.seenAtWatermark)
    ? raw.seenAtWatermark
    : Array.isArray(raw.seen)
      ? raw.seen
      : [];
  const seenAtWatermark = seenSource
    .filter((id): id is string => typeof id === "string" && id.length > 0)
    .slice(-MAX_SEEN_AT_WATERMARK);
  const pendingIds = optIdList(raw.pendingIds);
  const ignoredIds = optIdList(raw.ignoredIds);
  const historyPageOffset = optNonNegInt(raw.historyPageOffset);
  const listPageOffset = optNonNegInt(raw.listPageOffset);
  const deltaPageOffset = optNonNegInt(raw.deltaPageOffset);
  const snapshotWatermarkMs = optNonNegNum(raw.snapshotWatermarkMs);
  const snapshotSeenAtWatermark = optSeenList(raw.snapshotSeenAtWatermark);
  const recentDeliveredIds = optRecentDeliveredList(raw.recentDeliveredIds);
  const deltaSnapshotWatermarkMs = optNonNegNum(raw.deltaSnapshotWatermarkMs);
  const optStr = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  return {
    accountId,
    folder,
    uidValidity: null,
    lastUid: watermarkMs,
    watermarkMs,
    seenAtWatermark,
    historyId: optStr(raw.historyId),
    historyStartId: optStr(raw.historyStartId),
    historyPageToken: optStr(raw.historyPageToken),
    ...(historyPageOffset > 0 ? { historyPageOffset } : {}),
    historyTargetId: optStr(raw.historyTargetId),
    historyPendingTargetId: optStr(raw.historyPendingTargetId),
    ...(raw.historyDrainOnly === true ? { historyDrainOnly: true } : {}),
    listPageToken: optStr(raw.listPageToken),
    ...(listPageOffset > 0 ? { listPageOffset } : {}),
    listMaxHistoryId: optStr(raw.listMaxHistoryId),
    listPendingTargetId: optStr(raw.listPendingTargetId),
    ...(snapshotWatermarkMs !== null ? { snapshotWatermarkMs } : {}),
    ...(snapshotSeenAtWatermark.length ? { snapshotSeenAtWatermark } : {}),
    ...(recentDeliveredIds.length ? { recentDeliveredIds } : {}),
    deltaLink: optStr(raw.deltaLink),
    deltaPendingLink: optStr(raw.deltaPendingLink),
    deltaNextLink: optStr(raw.deltaNextLink),
    ...(deltaPageOffset > 0 ? { deltaPageOffset } : {}),
    ...(deltaSnapshotWatermarkMs !== null ? { deltaSnapshotWatermarkMs } : {}),
    ...(pendingIds.length ? { pendingIds } : {}),
    ...(ignoredIds.length ? { ignoredIds } : {}),
  };
}

export interface ComposioCursorMeta {
  historyId?: string | null;
  historyStartId?: string | null;
  historyPageToken?: string | null;
  historyPageOffset?: number;
  historyTargetId?: string | null;
  historyPendingTargetId?: string | null;
  historyDrainOnly?: boolean;
  listPageToken?: string | null;
  listPageOffset?: number;
  listMaxHistoryId?: string | null;
  listPendingTargetId?: string | null;
  snapshotWatermarkMs?: number | null;
  snapshotSeenAtWatermark?: string[];
  recentDeliveredIds?: string[];
  deltaLink?: string | null;
  deltaPendingLink?: string | null;
  deltaNextLink?: string | null;
  deltaPageOffset?: number;
  deltaSnapshotWatermarkMs?: number | null;
  pendingIds?: string[];
  ignoredIds?: string[];
  holdWatermark?: boolean;
}

export function advanceComposioCursor(
  prev: ComposioCursor | null,
  accountId: string,
  folder: string,
  step: { id: string; timestampMs: number },
  meta?: ComposioCursorMeta,
): ComposioCursor {
  const prevWatermark = prev?.watermarkMs ?? 0;
  const prevSeen = prev?.seenAtWatermark ?? [];
  const nextWatermark = meta?.holdWatermark ? prevWatermark : Math.max(prevWatermark, step.timestampMs);
  const seenAtWatermark = meta?.holdWatermark
    ? prevSeen
    : nextWatermark > prevWatermark
      ? [step.id]
      : [...new Set([...prevSeen, step.id])].slice(-MAX_SEEN_AT_WATERMARK);
  const pick = <K extends keyof ComposioCursorMeta>(key: K, fallback: string | null | undefined) =>
    meta && Object.hasOwn(meta, key) ? (meta[key] as string | null) : (fallback ?? null);
  const pickInt = <K extends keyof ComposioCursorMeta>(key: K, fallback: number | undefined) =>
    meta && Object.hasOwn(meta, key) ? optNonNegInt(meta[key]) : optNonNegInt(fallback);
  const pendingIds =
    meta && Object.hasOwn(meta, "pendingIds") ? optIdList(meta.pendingIds) : (prev?.pendingIds ?? []);
  const ignoredIds =
    meta && Object.hasOwn(meta, "ignoredIds") ? optIdList(meta.ignoredIds) : (prev?.ignoredIds ?? []);
  const historyPageOffset = pickInt("historyPageOffset", prev?.historyPageOffset);
  const historyDrainOnly =
    meta && Object.hasOwn(meta, "historyDrainOnly")
      ? meta.historyDrainOnly === true
      : prev?.historyDrainOnly === true;
  const listPageOffset = pickInt("listPageOffset", prev?.listPageOffset);
  const deltaPageOffset = pickInt("deltaPageOffset", prev?.deltaPageOffset);
  const snapshotWatermarkMs =
    meta && Object.hasOwn(meta, "snapshotWatermarkMs")
      ? optNonNegNum(meta.snapshotWatermarkMs)
      : optNonNegNum(prev?.snapshotWatermarkMs);
  const snapshotSeenAtWatermark =
    meta && Object.hasOwn(meta, "snapshotSeenAtWatermark")
      ? optSeenList(meta.snapshotSeenAtWatermark)
      : optSeenList(prev?.snapshotSeenAtWatermark);
  const recentDeliveredIds =
    meta && Object.hasOwn(meta, "recentDeliveredIds")
      ? optRecentDeliveredList(meta.recentDeliveredIds)
      : optRecentDeliveredList(prev?.recentDeliveredIds);
  const deltaSnapshotWatermarkMs =
    meta && Object.hasOwn(meta, "deltaSnapshotWatermarkMs")
      ? optNonNegNum(meta.deltaSnapshotWatermarkMs)
      : optNonNegNum(prev?.deltaSnapshotWatermarkMs);
  return {
    accountId,
    folder,
    uidValidity: null,
    lastUid: nextWatermark,
    watermarkMs: nextWatermark,
    seenAtWatermark,
    historyId: pick("historyId", prev?.historyId),
    historyStartId: pick("historyStartId", prev?.historyStartId),
    historyPageToken: pick("historyPageToken", prev?.historyPageToken),
    ...(historyPageOffset > 0 ? { historyPageOffset } : {}),
    historyTargetId: pick("historyTargetId", prev?.historyTargetId),
    historyPendingTargetId: pick("historyPendingTargetId", prev?.historyPendingTargetId),
    ...(historyDrainOnly ? { historyDrainOnly: true } : {}),
    listPageToken: pick("listPageToken", prev?.listPageToken),
    ...(listPageOffset > 0 ? { listPageOffset } : {}),
    listMaxHistoryId: pick("listMaxHistoryId", prev?.listMaxHistoryId),
    listPendingTargetId: pick("listPendingTargetId", prev?.listPendingTargetId),
    ...(snapshotWatermarkMs !== null ? { snapshotWatermarkMs } : {}),
    ...(snapshotSeenAtWatermark.length ? { snapshotSeenAtWatermark } : {}),
    ...(recentDeliveredIds.length ? { recentDeliveredIds } : {}),
    deltaLink: pick("deltaLink", prev?.deltaLink),
    deltaPendingLink: pick("deltaPendingLink", prev?.deltaPendingLink),
    deltaNextLink: pick("deltaNextLink", prev?.deltaNextLink),
    ...(deltaPageOffset > 0 ? { deltaPageOffset } : {}),
    ...(deltaSnapshotWatermarkMs !== null ? { deltaSnapshotWatermarkMs } : {}),
    ...(pendingIds.length ? { pendingIds } : {}),
    ...(ignoredIds.length ? { ignoredIds } : {}),
  };
}

/** Updates only continuation / pending metadata while holding the existing watermark. */
export function cursorWithMeta(
  prev: ComposioCursor,
  accountId: string,
  folder: string,
  meta: ComposioCursorMeta,
): ComposioCursor {
  return advanceComposioCursor(
    prev,
    accountId,
    folder,
    { id: "", timestampMs: prev.watermarkMs },
    {
      ...meta,
      holdWatermark: true,
    },
  );
}

export const GRAPH_MESSAGE_SELECT =
  "id,subject,from,toRecipients,ccRecipients,replyTo,receivedDateTime,sentDateTime,isRead,body,bodyPreview,parentFolderId,conversationId,internetMessageId,internetMessageHeaders,hasAttachments";
export const GRAPH_METADATA_SELECT =
  "id,subject,from,sender,receivedDateTime,isRead,parentFolderId,conversationId,internetMessageId,hasAttachments";
export const GRAPH_ATTACHMENTS_EXPAND = "attachments($select=id,name,contentType,size,isInline)";

export const TRASH_ALIASES = new Set(["trash", "deleteditems", "deleted items"]);

export interface ComposioAuth {
  apiKey: string;
  apiUrl: string;
  connectedAccountId: string;
  provider: "gmail" | "outlook";
}

export interface ComposioProxyCall {
  method: string;
  endpoint: string;
  body?: unknown;
  binaryBody?: { base64: string; content_type: string };
  isSend?: boolean;
  allowedStatuses?: readonly number[];
  maxBytes?: number;
  signal?: AbortSignal;
}

const secretShape = z
  .object({ via: z.literal("composio"), connectedAccountId: z.string().nullable() })
  .strict();

export function composioAuth(deps: AppDeps, account: MailAccountRow): ComposioAuth {
  if (account.via !== "composio" || account.status !== "active")
    throw new HttpError(400, "mail.unsupported", "This account is not connected by Composio");
  const cfg = deps.config.integrations.composio;
  if (!cfg) throw new HttpError(400, "mail.composio_unavailable", "Composio is not set up on this server");
  let opened: unknown;
  try {
    if (!account.secret) throw new Error("missing secret");
    opened = JSON.parse(createSealer(deps.config.authSecret, "mail").open(account.secret));
  } catch {
    throw new HttpError(400, "mail.unsupported", "This account has no Composio connection");
  }
  const secret = secretShape.safeParse(opened);
  if (!secret.success || !secret.data.connectedAccountId)
    throw new HttpError(400, "mail.unsupported", "This account has no Composio connection");
  const provider = z.enum(["gmail", "outlook"]).safeParse(account.provider);
  if (!provider.success)
    throw new HttpError(400, "mail.unsupported", "This mailbox provider is not supported by Composio");
  return {
    apiKey: cfg.apiKey,
    apiUrl: cfg.apiUrl,
    connectedAccountId: secret.data.connectedAccountId,
    provider: provider.data,
  };
}

/** Envelope allows documented proxy fields (`headers`, `binary_data`, etc.) while strictly requiring `status` + `data`. */
const proxyEnvelope = z.object({ status: z.number().int().min(100).max(599), data: z.unknown() });

const safeFailure = (message: string, uncertain: boolean) =>
  uncertain ? new MailSendUncertainError(message) : new HttpError(502, "mail.unreachable", message);

const isAmbiguousStatus = (status: number) => status === 408 || status >= 500;

/** Returns true when a provider/folder error indicates the message is terminally absent from the folder. */
export function isProviderNotFoundError(err: unknown): boolean {
  return (
    err instanceof HttpError &&
    err.status === 404 &&
    (err.code === "mail.not_in_folder" || err.code === "mail.not_found")
  );
}

/** Reads a response body as UTF-8 while enforcing a hard byte cap before allocating the full string. */
export async function readCappedResponse(res: Response, maxBytes: number): Promise<string> {
  const lengthHeader = res.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new HttpError(502, "mail.unreachable", "Composio proxy response exceeded size limit");
    }
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(502, "mail.unreachable", "Composio proxy response exceeded size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks, total));
}

function requestSignal(caller?: AbortSignal): AbortSignal {
  const perCall = AbortSignal.timeout(TIMEOUT_MS);
  return caller ? AbortSignal.any([caller, perCall]) : perCall;
}

/** One Composio proxy call. Never echoes upstream bodies, headers, credentials, or raw error messages. */
export async function callProxy<S extends z.ZodType>(
  deps: AppDeps,
  account: MailAccountRow,
  schema: S,
  call: ComposioProxyCall,
): Promise<z.infer<S>> {
  const auth = composioAuth(deps, account);
  const isSend = call.isSend === true;
  const maxBytes = call.maxBytes ?? MAX_PROXY_BYTES;
  let res: Response;
  try {
    res = await deps.fetchExternal(`${auth.apiUrl}/api/v3/tools/execute/proxy`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": auth.apiKey },
      body: JSON.stringify({
        connected_account_id: auth.connectedAccountId,
        user_id: account.id,
        method: call.method,
        endpoint: call.endpoint,
        ...(call.body !== undefined ? { body: call.body } : {}),
        ...(call.binaryBody !== undefined ? { binary_body: call.binaryBody } : {}),
      }),
      signal: requestSignal(call.signal),
    });
  } catch {
    throw safeFailure(isSend ? "Composio send outcome unknown" : "Composio proxy request failed", isSend);
  }
  let text: string;
  try {
    text = await readCappedResponse(res, maxBytes);
  } catch (err) {
    const tooBig = err instanceof HttpError && err.message.includes("size limit");
    throw safeFailure(
      isSend
        ? "Composio send outcome unknown"
        : tooBig
          ? "Composio proxy response exceeded size limit"
          : "Composio proxy response read failed",
      isSend,
    );
  }
  if (!res.ok) {
    throw safeFailure(`Composio proxy returned HTTP ${res.status}`, isSend && isAmbiguousStatus(res.status));
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw safeFailure("Composio proxy returned invalid JSON", isSend);
  }
  if (!json || typeof json !== "object" || !Object.hasOwn(json, "data")) {
    throw safeFailure("Composio proxy returned an invalid envelope", isSend);
  }
  const envelope = proxyEnvelope.safeParse(json);
  if (!envelope.success) {
    throw safeFailure("Composio proxy returned an invalid envelope", isSend);
  }
  const status = envelope.data.status;
  const in2xx = status >= 200 && status < 300;
  if (!in2xx || (call.allowedStatuses && !call.allowedStatuses.includes(status))) {
    if (!in2xx && !isSend) {
      if (status === 404) {
        throw new HttpError(404, "mail.not_found", "Composio proxy returned provider status 404");
      }
      if (status === 410) {
        throw new HttpError(410, "mail.cursor_expired", "Composio proxy returned provider status 410");
      }
    }
    throw safeFailure(
      `Composio proxy returned provider status ${status}`,
      isSend && (isAmbiguousStatus(status) || in2xx),
    );
  }
  const parsed = schema.safeParse(envelope.data.data);
  if (!parsed.success) {
    throw safeFailure("Composio proxy returned an unexpected payload", isSend);
  }
  return parsed.data;
}

const OPAQUE_ID_RE = /^[A-Za-z0-9._\-+=:]{1,1024}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control chars is intentional
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Validates an opaque provider identifier before interpolating it into any URL path or payload. */
export function assertValidOpaqueId(id: string, kind: "message" | "folder" | "thread" = "message"): string {
  if (!id || !OPAQUE_ID_RE.test(id) || id === "." || id === ".." || id.includes("..")) {
    throw new HttpError(400, "invalid_request", `Invalid ${kind} id`);
  }
  return id;
}

/** Validates a folder name before lookup; rejects traversal, separators, query/fragment markers, and controls. */
export function normalizeFolderKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export function assertValidGraphFolderInput(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    /[/\\?#%]/.test(trimmed)
  ) {
    throw new HttpError(400, "invalid_request", "Invalid folder name");
  }
  return trimmed;
}

export function assertValidGmailFolderInput(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".."
  ) {
    throw new HttpError(400, "invalid_request", "Invalid folder name");
  }
  return trimmed;
}

/** Ensures Graph pagination/delta links stay strictly on the Graph `/v1.0/me/` origin and path prefix. */
export function assertValidGraphLink(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpError(502, "mail.unreachable", "Composio proxy returned an invalid pagination link");
  }
  if (url.origin !== "https://graph.microsoft.com" || !url.pathname.startsWith("/v1.0/me/")) {
    throw new HttpError(502, "mail.unreachable", "Composio proxy returned an invalid pagination link");
  }
  return url.toString();
}

export function assertValidAddress(field: "from" | "to" | "cc", address: string): string {
  const normalized = address.trim().toLowerCase();
  if (!isBareAddress(normalized) || !isAddress(normalized)) {
    throw new HttpError(400, "invalid_mail_header", `The email has an invalid ${field} address`, { field });
  }
  return normalized;
}

// ---- strict RFC 2822 header inspection ----

export function rawHeaderSlice(raw: string): string {
  const at = raw.search(/\r?\n\r?\n/);
  return at < 0 ? raw : raw.slice(0, at);
}

/** Returns all unfolded values for `name` (case-insensitive) in header order. */
export function rawHeaderValues(raw: string, name: string): string[] {
  const head = rawHeaderSlice(raw).replace(/\r\n/g, "\n");
  const target = name.toLowerCase();
  const out: string[] = [];
  let current: number | null = null;
  for (const line of head.split("\n")) {
    if (/^[ \t]/.test(line)) {
      if (current !== null) out[current] = `${out[current]} ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === target) {
      out.push(line.slice(colon + 1).trim());
      current = out.length - 1;
    } else {
      current = null;
    }
  }
  return out;
}

/** Strictly parses one unambiguous mailbox using the same grammar as `senderOf` (fails closed on groups/lists/spoofs). */
export function singleMailboxOf(headerValue: string): string | null {
  return senderOf(`From: ${headerValue}\r\n\r\n`);
}

/** Returns the Reply-To address only when there is exactly one Reply-To header naming one unambiguous mailbox. */
export function replyToOfRaw(raw: string): string | null {
  const values = rawHeaderValues(raw, "reply-to");
  if (values.length !== 1) return null;
  return singleMailboxOf(values[0] ?? "");
}

function parseStrictRecipientHeader(field: "to" | "cc", values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (!value) continue;
    // Reject groups (`:`, `;`), comments, quotes, angle brackets, or control chars outright.
    if (/[:;<>()[\]"\\]/.test(value) || CONTROL_CHAR_RE.test(value)) {
      throw new HttpError(400, "invalid_mail_header", `The ${field} header contains an ambiguous address`, {
        field,
      });
    }
    for (const part of value.split(",")) {
      const addr = part.trim().toLowerCase();
      if (!addr || !isBareAddress(addr) || !isAddress(addr)) {
        throw new HttpError(400, "invalid_mail_header", `The ${field} header contains an invalid address`, {
          field,
        });
      }
      out.push(addr);
    }
  }
  return out;
}

/**
 * Validates that a raw RFC 2822 message matches the approved envelope exactly:
 * - single unambiguous `From` matching `envelope.from`
 * - strictly bare `To` / `Cc` addresses (no groups like `team:a@b.test`, no display-name tricks)
 * - no `Bcc` headers
 * - exact recipient set equality between headers and `envelope.to`
 */
export function verifyRawMatchesEnvelope(
  raw: string,
  envelope: { from: string; to: readonly string[] },
): { from: string; to: string[]; cc: string[] } {
  const from = assertValidAddress("from", envelope.from);
  const envTo = envelope.to.map((addr) => assertValidAddress("to", addr));
  if (envTo.length === 0) {
    throw new HttpError(400, "invalid_mail_header", "The email has no recipients", { field: "to" });
  }
  const rawFrom = senderOf(raw);
  if (!rawFrom || rawFrom !== from) {
    throw new HttpError(400, "invalid_mail_header", "The From header does not match the approved sender", {
      field: "from",
    });
  }
  const bccValues = rawHeaderValues(raw, "bcc");
  if (bccValues.some((v) => v.trim().length > 0)) {
    throw new HttpError(400, "invalid_mail_header", "Unexpected Bcc header in outgoing message", {
      field: "to",
    });
  }
  const to = parseStrictRecipientHeader("to", rawHeaderValues(raw, "to"));
  const cc = parseStrictRecipientHeader("cc", rawHeaderValues(raw, "cc"));
  const envSet = new Set(envTo);
  const headerSet = new Set([...to, ...cc]);
  if (headerSet.size === 0 || headerSet.size !== envSet.size) {
    throw new HttpError(400, "invalid_mail_header", "Message headers do not match approved recipients", {
      field: "to",
    });
  }
  for (const addr of headerSet) {
    if (!envSet.has(addr)) {
      throw new HttpError(400, "invalid_mail_header", "Message headers do not match approved recipients", {
        field: "to",
      });
    }
  }
  for (const addr of envSet) {
    if (!headerSet.has(addr)) {
      throw new HttpError(400, "invalid_mail_header", "Message headers do not match approved recipients", {
        field: "to",
      });
    }
  }
  return { from, to, cc };
}
