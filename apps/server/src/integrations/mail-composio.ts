// A mailbox connected through Composio (Gmail API or Microsoft Graph). Every request goes through Composio's
// proxy with bounded reads, validated folder membership, preserved approved recipients, and safe errors.
import { randomUUID } from "node:crypto";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import type { MailAccountRow } from "./mail";
import {
  type ComposioMessage,
  type ComposioSummary,
  gmailChanged,
  gmailDraft,
  gmailHistory,
  gmailList,
  gmailMessage,
  gmailMessageOf,
  gmailSend,
  gmailSummaryOf,
  graphChanged,
  graphList,
  graphMessage,
  graphSend,
  graphSummaryOf,
  graphToMessage,
  listFolders,
  type ResolvedFolder,
  resolveFolderTarget,
  resolveGmailFolder,
  resolveGraphFolder,
  summaryOf,
  timestampOf,
} from "./mail-composio-mappers";
import {
  assertValidAddress,
  assertValidGraphLink,
  assertValidOpaqueId,
  type ComposioAuth,
  callProxy,
  composioAuth,
  GMAIL,
  GRAPH,
  GRAPH_ATTACHMENTS_EXPAND,
  GRAPH_MESSAGE_SELECT,
  GRAPH_METADATA_SELECT,
  MAX_LIMIT,
  MAX_POLL_ITEMS,
  MAX_POLL_PAGES,
  MAX_SEEN_AT_WATERMARK,
  OPERATION_TIMEOUT_MS,
  replyToOfRaw,
  verifyRawMatchesEnvelope,
} from "./mail-composio-wire";
import { buildMail } from "./mime";

export type { ComposioMessage, ComposioSummary, ResolvedFolder };
export { listFolders, replyToOfRaw, resolveFolderTarget };

export interface ComposioCursor {
  accountId: string;
  folder: string;
  uidValidity: null;
  lastUid: number;
  watermarkMs: number;
  seenAtWatermark: string[];
  historyId?: string | null;
  deltaLink?: string | null;
}

export interface ComposioPollBatch {
  items: ComposioSummary[];
  failedIds: string[];
  truncated: boolean;
  historyId: string | null;
  deltaLink: string | null;
}

export interface ComposioListInput {
  folder?: string;
  limit?: number;
}

export interface ComposioSearchInput extends ComposioListInput {
  from?: string;
  subject?: string;
  text?: string;
  unreadOnly?: boolean;
  since?: Date | null;
}

export interface ComposioOutgoing {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
  autoSubmitted?: string | null;
  threadId?: string | null;
  date?: Date;
  messageId?: string | null;
}

// ---- cursors & incremental polling ----

export function parseComposioCursor(
  raw: Record<string, unknown> | null | undefined,
  accountId: string,
  folder: string,
): ComposioCursor | null {
  if (!raw || typeof raw !== "object" || raw.uidValidity !== null) return null;
  if ((raw.accountId ?? accountId) !== accountId || (raw.folder ?? folder) !== folder) return null;
  const watermarkMs =
    typeof raw.watermarkMs === "number" && Number.isFinite(raw.watermarkMs) && raw.watermarkMs >= 0
      ? raw.watermarkMs
      : typeof raw.lastUid === "number" && Number.isFinite(raw.lastUid) && raw.lastUid >= 0
        ? raw.lastUid
        : 0;
  const seenSource = Array.isArray(raw.seenAtWatermark)
    ? raw.seenAtWatermark
    : Array.isArray(raw.seen)
      ? raw.seen
      : [];
  const seenAtWatermark = seenSource
    .filter((id): id is string => typeof id === "string" && id.length > 0)
    .slice(-MAX_SEEN_AT_WATERMARK);
  return {
    accountId,
    folder,
    uidValidity: null,
    lastUid: watermarkMs,
    watermarkMs,
    seenAtWatermark,
    historyId: typeof raw.historyId === "string" && raw.historyId ? raw.historyId : null,
    deltaLink: typeof raw.deltaLink === "string" && raw.deltaLink ? raw.deltaLink : null,
  };
}

export function advanceComposioCursor(
  prev: ComposioCursor | null,
  accountId: string,
  folder: string,
  step: { id: string; timestampMs: number },
  meta?: { historyId?: string | null; deltaLink?: string | null },
): ComposioCursor {
  const prevWatermark = prev?.watermarkMs ?? 0;
  const prevSeen = prev?.seenAtWatermark ?? [];
  const nextWatermark = Math.max(prevWatermark, step.timestampMs);
  const seenAtWatermark =
    nextWatermark > prevWatermark
      ? [step.id]
      : [...new Set([...prevSeen, step.id])].slice(-MAX_SEEN_AT_WATERMARK);
  return {
    accountId,
    folder,
    uidValidity: null,
    lastUid: nextWatermark,
    watermarkMs: nextWatermark,
    seenAtWatermark,
    historyId: meta?.historyId ?? prev?.historyId ?? null,
    deltaLink: meta?.deltaLink ?? prev?.deltaLink ?? null,
  };
}

function isNewAfterCursor(summary: ComposioSummary, cursor: ComposioCursor | null): boolean {
  if (!cursor) return true;
  const ts = summary.timestampMs ?? timestampOf(summary.date);
  if (ts > cursor.watermarkMs) return true;
  if (ts < cursor.watermarkMs) return false;
  return !cursor.seenAtWatermark.includes(summary.id);
}

const isNewerHistoryId = (candidate: string, current: string | null) =>
  /^\d+$/.test(candidate) && (!current || !/^\d+$/.test(current) || BigInt(candidate) > BigInt(current));

/**
 * Bounded, metadata-first incremental folder poll for both Gmail and Microsoft Graph.
 * Isolates per-message metadata failures into `failedIds` so callers never skip failed items.
 */
export async function pollComposioFolder(
  deps: AppDeps,
  account: MailAccountRow,
  folder: string,
  cursor: ComposioCursor | null,
  opts: { maxItems?: number; maxPages?: number } = {},
): Promise<ComposioPollBatch> {
  const auth = composioAuth(deps, account);
  const signal = AbortSignal.timeout(OPERATION_TIMEOUT_MS);
  const maxItems = Math.min(MAX_POLL_ITEMS, Math.max(1, opts.maxItems ?? MAX_POLL_ITEMS));
  const maxPages = Math.min(MAX_POLL_PAGES, Math.max(1, opts.maxPages ?? MAX_POLL_PAGES));
  if (auth.provider === "gmail") {
    return pollGmailFolder(deps, account, folder, cursor, maxItems, maxPages, signal);
  }
  return pollGraphFolder(deps, account, folder, cursor, maxItems, maxPages, signal);
}

async function pollGmailFolder(
  deps: AppDeps,
  account: MailAccountRow,
  folder: string,
  cursor: ComposioCursor | null,
  maxItems: number,
  maxPages: number,
  signal: AbortSignal,
): Promise<ComposioPollBatch> {
  const label = await resolveGmailFolder(deps, account, folder, signal);
  const ids: string[] = [];
  let historyId: string | null = cursor?.historyId ?? null;
  let truncated = false;
  let usedHistory = false;
  if (cursor?.historyId) {
    try {
      let pageToken: string | undefined;
      for (let page = 0; page < maxPages; page++) {
        const params = new URLSearchParams({
          startHistoryId: cursor.historyId,
          labelId: label.id,
          historyTypes: "messageAdded",
          maxResults: "100",
        });
        if (pageToken) params.set("pageToken", pageToken);
        const data = await callProxy(deps, account, gmailHistory, {
          method: "GET",
          endpoint: `${GMAIL}/history?${params.toString()}`,
          signal,
        });
        usedHistory = true;
        if (data.historyId) historyId = data.historyId;
        for (const entry of data.history ?? []) {
          for (const added of entry.messagesAdded ?? []) {
            if (!ids.includes(added.message.id)) ids.push(added.message.id);
          }
        }
        if (ids.length >= maxItems) {
          truncated = Boolean(data.nextPageToken) || ids.length > maxItems;
          break;
        }
        if (!data.nextPageToken) break;
        pageToken = data.nextPageToken;
        if (page === maxPages - 1) truncated = true;
      }
    } catch (err) {
      if (!(err instanceof HttpError && err.message.includes("404"))) throw err;
      usedHistory = false;
      historyId = null;
    }
  }
  if (!usedHistory) {
    let pageToken: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const params = new URLSearchParams({ maxResults: "100" });
      params.append("labelIds", label.id);
      if (cursor && cursor.watermarkMs > 0) {
        params.set("q", `after:${Math.max(0, Math.floor(cursor.watermarkMs / 1000) - 1)}`);
      }
      if (pageToken) params.set("pageToken", pageToken);
      const listed = await callProxy(deps, account, gmailList, {
        method: "GET",
        endpoint: `${GMAIL}/messages?${params.toString()}`,
        signal,
      });
      for (const item of listed.messages ?? []) {
        if (!ids.includes(item.id)) ids.push(item.id);
      }
      if (ids.length >= maxItems) {
        truncated = Boolean(listed.nextPageToken) || ids.length > maxItems;
        break;
      }
      if (!listed.nextPageToken) break;
      pageToken = listed.nextPageToken;
      if (page === maxPages - 1) truncated = true;
    }
  }
  const items: ComposioSummary[] = [];
  const failedIds: string[] = [];
  for (const id of ids.slice(0, maxItems)) {
    try {
      const summary = await readGmailMetadata(deps, account, id, label.id, signal);
      if (summary.historyId && isNewerHistoryId(summary.historyId, historyId)) historyId = summary.historyId;
      if (isNewAfterCursor(summary, cursor)) items.push(summary);
    } catch (err) {
      if (err instanceof HttpError && err.code === "mail.not_in_folder") continue;
      failedIds.push(id);
    }
  }
  items.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0) || a.id.localeCompare(b.id));
  return { items, failedIds, truncated, historyId, deltaLink: null };
}

async function pollGraphFolder(
  deps: AppDeps,
  account: MailAccountRow,
  folder: string,
  cursor: ComposioCursor | null,
  maxItems: number,
  maxPages: number,
  signal: AbortSignal,
): Promise<ComposioPollBatch> {
  const target = await resolveGraphFolder(deps, account, folder, signal);
  const items: ComposioSummary[] = [];
  let deltaLink: string | null = cursor?.deltaLink ?? null;
  let truncated = false;
  let usedDelta = false;
  const runGraphQuery = async (initialUrl: string) => {
    let endpoint: string | null = initialUrl;
    for (let page = 0; page < maxPages && endpoint; page++) {
      const data: {
        value: Parameters<typeof graphSummaryOf>[0][];
        "@odata.nextLink"?: string;
        "@odata.deltaLink"?: string;
      } = await callProxy(deps, account, graphList, { method: "GET", endpoint, signal });
      for (const row of data.value) {
        if (row.parentFolderId !== target.id) continue;
        const summary = graphSummaryOf(row);
        if (isNewAfterCursor(summary, cursor)) items.push(summary);
      }
      if (data["@odata.deltaLink"]) deltaLink = assertValidGraphLink(data["@odata.deltaLink"]);
      if (items.length >= maxItems) {
        truncated = Boolean(data["@odata.nextLink"]) || items.length > maxItems;
        break;
      }
      endpoint = data["@odata.nextLink"] ? assertValidGraphLink(data["@odata.nextLink"]) : null;
      if (endpoint && page === maxPages - 1) truncated = true;
    }
  };
  if (cursor?.deltaLink) {
    try {
      await runGraphQuery(assertValidGraphLink(cursor.deltaLink));
      usedDelta = true;
    } catch (err) {
      if (!(err instanceof HttpError && err.message.includes("410"))) throw err;
      deltaLink = null;
      items.length = 0;
      truncated = false;
    }
  }
  if (!usedDelta) {
    const params = new URLSearchParams({ $select: GRAPH_METADATA_SELECT, $top: "100" });
    if (cursor && cursor.watermarkMs > 0) {
      const iso = new Date(Math.max(0, cursor.watermarkMs - 1000)).toISOString();
      params.set("$filter", `receivedDateTime ge ${iso}`);
      params.set("$orderby", "receivedDateTime asc");
    } else {
      params.set("$orderby", "receivedDateTime desc");
    }
    await runGraphQuery(
      `${GRAPH}/mailFolders/${encodeURIComponent(target.id)}/messages?${params.toString()}`,
    );
  }
  items.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0) || a.id.localeCompare(b.id));
  return { items: items.slice(0, maxItems), failedIds: [], truncated, historyId: null, deltaLink };
}

// ---- list and search ----

function filterMessages<T extends ComposioSummary & { text?: string }>(
  messages: T[],
  input: ComposioSearchInput,
): T[] {
  const from = input.from?.trim().toLowerCase();
  const subject = input.subject?.trim().toLowerCase();
  const text = input.text?.trim().toLowerCase();
  const since = input.since ? input.since.getTime() : null;
  return messages.filter((m) => {
    if (input.unreadOnly && !m.unread) return false;
    if (from && !m.from.toLowerCase().includes(from) && !(m.fromAddress ?? "").includes(from)) return false;
    if (subject && !m.subject.toLowerCase().includes(subject)) return false;
    if (text && !(m.text ?? "").toLowerCase().includes(text)) return false;
    if (since !== null) {
      const at = m.date ? Date.parse(m.date) : Number.NaN;
      if (Number.isNaN(at) || at < since) return false;
    }
    return true;
  });
}

export async function listMessages(
  deps: AppDeps,
  account: MailAccountRow,
  input: ComposioSearchInput = {},
): Promise<ComposioSummary[]> {
  return queryMessages(deps, account, input);
}

export async function searchMessages(
  deps: AppDeps,
  account: MailAccountRow,
  input: ComposioSearchInput = {},
): Promise<ComposioSummary[]> {
  return queryMessages(deps, account, input);
}

async function readGmailMetadata(
  deps: AppDeps,
  account: MailAccountRow,
  id: string,
  expectedLabelId: string | null,
  signal?: AbortSignal,
): Promise<ComposioSummary> {
  const safeId = assertValidOpaqueId(id, "message");
  const params = new URLSearchParams({ format: "metadata" });
  for (const h of ["From", "To", "Cc", "Subject", "Date", "Message-ID"]) {
    params.append("metadataHeaders", h);
  }
  const data = await callProxy(deps, account, gmailMessage, {
    method: "GET",
    endpoint: `${GMAIL}/messages/${encodeURIComponent(safeId)}?${params.toString()}`,
    signal,
  });
  if (data.id !== safeId) throw new HttpError(502, "mail.unreachable", "Gmail returned a different message");
  if (expectedLabelId && !data.labelIds?.includes(expectedLabelId)) {
    throw new HttpError(404, "mail.not_in_folder", "Message is not in the requested folder");
  }
  return gmailSummaryOf(data);
}

async function queryMessages(
  deps: AppDeps,
  account: MailAccountRow,
  input: ComposioSearchInput,
): Promise<ComposioSummary[]> {
  const auth = composioAuth(deps, account);
  const signal = AbortSignal.timeout(OPERATION_TIMEOUT_MS);
  const limit = Math.min(MAX_LIMIT, Math.max(1, input.limit ?? 10));
  const fetchLimit = Math.min(MAX_LIMIT, Math.max(limit * 3, 20));
  const filtered = Boolean(input.from || input.subject || input.text || input.unreadOnly || input.since);
  const needsBody = Boolean(input.text?.trim());
  if (auth.provider === "gmail") {
    const label = await resolveGmailFolder(deps, account, input.folder, signal);
    const params = new URLSearchParams({ maxResults: String(filtered ? fetchLimit : limit) });
    params.append("labelIds", label.id);
    const q: string[] = [];
    if (input.from) q.push(`from:(${input.from})`);
    if (input.subject) q.push(`subject:(${input.subject})`);
    if (input.text) q.push(input.text);
    if (input.unreadOnly) q.push("is:unread");
    if (input.since) q.push(`after:${Math.floor(input.since.getTime() / 1000)}`);
    if (q.length) params.set("q", q.join(" "));
    const listed = await callProxy(deps, account, gmailList, {
      method: "GET",
      endpoint: `${GMAIL}/messages?${params.toString()}`,
      signal,
    });
    const out: (ComposioSummary & { text?: string })[] = [];
    for (const item of (listed.messages ?? []).slice(0, filtered ? fetchLimit : limit)) {
      out.push(
        needsBody
          ? await readMessageInternal(deps, account, auth, item.id, input.folder, signal)
          : await readGmailMetadata(deps, account, item.id, label.id, signal),
      );
    }
    return filterMessages(out, input)
      .slice(0, limit)
      .map(({ text: _t, ...summary }) => summary);
  }
  const target = await resolveGraphFolder(deps, account, input.folder, signal);
  const select = needsBody ? GRAPH_MESSAGE_SELECT : GRAPH_METADATA_SELECT;
  const listed = await callProxy(deps, account, graphList, {
    method: "GET",
    endpoint: `${GRAPH}/mailFolders/${encodeURIComponent(target.id)}/messages?$select=${select}&$top=${fetchLimit}`,
    signal,
  });
  const matching = listed.value.filter((row) => row.parentFolderId === target.id);
  const out = matching.map((row) => (needsBody ? graphToMessage(row) : graphSummaryOf(row)));
  return filterMessages(out, input)
    .slice(0, limit)
    .map((m) => ("text" in m ? summaryOf(m) : m));
}

// ---- read ----

async function readMessageInternal(
  deps: AppDeps,
  account: MailAccountRow,
  auth: ComposioAuth,
  id: string,
  folder?: string,
  signal?: AbortSignal,
): Promise<ComposioMessage> {
  const safeId = assertValidOpaqueId(id, "message");
  if (auth.provider === "gmail") {
    const expected = folder !== undefined ? await resolveGmailFolder(deps, account, folder, signal) : null;
    const data = await callProxy(deps, account, gmailMessage, {
      method: "GET",
      endpoint: `${GMAIL}/messages/${encodeURIComponent(safeId)}?format=raw`,
      signal,
    });
    if (data.id !== safeId) {
      throw new HttpError(502, "mail.unreachable", "Gmail returned a different message");
    }
    if (expected && !data.labelIds?.includes(expected.id)) {
      throw new HttpError(404, "mail.not_in_folder", "Message is not in the requested folder");
    }
    return gmailMessageOf(data);
  }
  const expected = folder !== undefined ? await resolveGraphFolder(deps, account, folder, signal) : null;
  const data = await callProxy(deps, account, graphMessage, {
    method: "GET",
    endpoint: `${GRAPH}/messages/${encodeURIComponent(safeId)}?$select=${GRAPH_MESSAGE_SELECT}&$expand=${GRAPH_ATTACHMENTS_EXPAND}`,
    signal,
  });
  if (data.id !== safeId) {
    throw new HttpError(502, "mail.unreachable", "Graph returned a different message");
  }
  if (expected && data.parentFolderId !== expected.id) {
    throw new HttpError(404, "mail.not_in_folder", "Message is not in the requested folder");
  }
  return graphToMessage(data);
}

export async function readMessage(
  deps: AppDeps,
  account: MailAccountRow,
  id: string,
  opts: { folder?: string; signal?: AbortSignal } = {},
): Promise<ComposioMessage> {
  const auth = composioAuth(deps, account);
  return readMessageInternal(deps, account, auth, id, opts.folder, opts.signal);
}

// ---- send ----

async function postRawMail(
  deps: AppDeps,
  account: MailAccountRow,
  auth: ComposioAuth,
  raw: string,
  threadId: string | null,
): Promise<{ id: string | null }> {
  if (auth.provider === "gmail") {
    const safeThreadId = threadId ? assertValidOpaqueId(threadId, "thread") : null;
    const data = await callProxy(deps, account, gmailSend, {
      method: "POST",
      endpoint: `${GMAIL}/messages/send`,
      body: {
        raw: Buffer.from(raw, "utf8").toString("base64url"),
        ...(safeThreadId ? { threadId: safeThreadId } : {}),
      },
      isSend: true,
    });
    return { id: data.id };
  }
  // Graph JSON internetMessageHeaders rejects non-x-* headers; MIME /sendMail preserves In-Reply-To,
  // References, Auto-Submitted, and the exact approved recipient headers verbatim.
  const b64Mime = Buffer.from(raw, "utf8").toString("base64");
  const data = await callProxy(deps, account, graphSend, {
    method: "POST",
    endpoint: `${GRAPH}/sendMail`,
    binaryBody: {
      base64: Buffer.from(b64Mime, "ascii").toString("base64"),
      content_type: "text/plain",
    },
    isSend: true,
  });
  return { id: data && typeof data === "object" && "id" in data ? (data.id ?? null) : null };
}

export async function sendMessage(
  deps: AppDeps,
  account: MailAccountRow,
  mail: ComposioOutgoing,
): Promise<{ id: string | null }> {
  const auth = composioAuth(deps, account);
  const from = assertValidAddress("from", mail.from);
  const to = mail.to.map((a) => assertValidAddress("to", a));
  const cc = (mail.cc ?? []).map((a) => assertValidAddress("cc", a));
  if (!to.length) throw new HttpError(400, "invalid_mail_header", "The email has no recipients");
  const at = from.lastIndexOf("@");
  const messageId = mail.messageId ?? `<${randomUUID()}@${at > 0 ? from.slice(at + 1) : "vanr.local"}>`;
  const raw = buildMail({
    from,
    to,
    cc,
    subject: mail.subject,
    text: mail.text,
    date: mail.date ?? deps.now(),
    messageId,
    inReplyTo: mail.inReplyTo,
    references: mail.references,
    autoSubmitted: mail.autoSubmitted ?? null,
  });
  return postRawMail(deps, account, auth, raw, mail.threadId ?? null);
}

/** Sends a validated raw RFC 2822 message without altering approved recipients or dropping headers. */
export async function transmitComposioMail(
  deps: AppDeps,
  account: MailAccountRow,
  envelope: { from: string; to: string[] },
  raw: string,
  opts?: { threadId?: string | null },
): Promise<void> {
  const auth = composioAuth(deps, account);
  verifyRawMatchesEnvelope(raw, envelope);
  await postRawMail(deps, account, auth, raw, opts?.threadId ?? null);
}

// ---- drafts / organize / move ----

export async function saveDraft(
  deps: AppDeps,
  account: MailAccountRow,
  mail: ComposioOutgoing,
): Promise<{ id: string }> {
  const auth = composioAuth(deps, account);
  const from = assertValidAddress("from", mail.from);
  const to = mail.to.map((a) => assertValidAddress("to", a));
  const cc = (mail.cc ?? []).map((a) => assertValidAddress("cc", a));
  if (!to.length) throw new HttpError(400, "invalid_mail_header", "The email has no recipients");
  if (auth.provider === "gmail") {
    const messageId = mail.messageId ?? `<${randomUUID()}@vanr.local>`;
    const raw = buildMail({
      from,
      to,
      cc,
      subject: mail.subject,
      text: mail.text,
      date: mail.date ?? deps.now(),
      messageId,
      inReplyTo: mail.inReplyTo,
      references: mail.references,
      autoSubmitted: mail.autoSubmitted ?? null,
    });
    const data = await callProxy(deps, account, gmailDraft, {
      method: "POST",
      endpoint: `${GMAIL}/drafts`,
      body: { message: { raw: Buffer.from(raw, "utf8").toString("base64url") } },
    });
    return { id: data.message?.id ?? data.id };
  }
  const message = {
    subject: mail.subject,
    body: { contentType: "Text", content: mail.text },
    toRecipients: to.map((address) => ({ emailAddress: { address } })),
    ...(cc.length ? { ccRecipients: cc.map((address) => ({ emailAddress: { address } })) } : {}),
  };
  const data = await callProxy(deps, account, graphChanged, {
    method: "POST",
    endpoint: `${GRAPH}/messages`,
    body: message,
  });
  return { id: data.id ?? "" };
}

export async function modifyMessage(
  deps: AppDeps,
  account: MailAccountRow,
  id: string,
  patch: { markRead?: boolean; flag?: boolean },
): Promise<void> {
  const safeId = assertValidOpaqueId(id, "message");
  const auth = composioAuth(deps, account);
  if (auth.provider === "gmail") {
    const addLabelIds: string[] = [];
    const removeLabelIds: string[] = [];
    if (patch.markRead) removeLabelIds.push("UNREAD");
    if (patch.flag) addLabelIds.push("STARRED");
    if (!addLabelIds.length && !removeLabelIds.length) return;
    await callProxy(deps, account, gmailChanged, {
      method: "POST",
      endpoint: `${GMAIL}/messages/${encodeURIComponent(safeId)}/modify`,
      body: { addLabelIds, removeLabelIds },
    });
    return;
  }
  const body: Record<string, unknown> = {};
  if (patch.markRead !== undefined) body.isRead = patch.markRead;
  if (patch.flag) body.flag = { flagStatus: "flagged" };
  if (!Object.keys(body).length) return;
  await callProxy(deps, account, graphChanged, {
    method: "PATCH",
    endpoint: `${GRAPH}/messages/${encodeURIComponent(safeId)}`,
    body,
  });
}

export async function moveMessage(
  deps: AppDeps,
  account: MailAccountRow,
  id: string,
  to: string,
  opts?: { folder?: string },
): Promise<void> {
  const safeId = assertValidOpaqueId(id, "message");
  const auth = composioAuth(deps, account);
  if (opts?.folder !== undefined) {
    await readMessageInternal(deps, account, auth, safeId, opts.folder);
  }
  if (auth.provider === "gmail") {
    const target = await resolveGmailFolder(deps, account, to);
    if (target.isTrash) {
      await callProxy(deps, account, gmailChanged, {
        method: "POST",
        endpoint: `${GMAIL}/messages/${encodeURIComponent(safeId)}/trash`,
      });
      return;
    }
    await callProxy(deps, account, gmailChanged, {
      method: "POST",
      endpoint: `${GMAIL}/messages/${encodeURIComponent(safeId)}/modify`,
      body: { addLabelIds: [target.id], removeLabelIds: ["INBOX"] },
    });
    return;
  }
  const target = await resolveGraphFolder(deps, account, to);
  await callProxy(deps, account, graphChanged, {
    method: "POST",
    endpoint: `${GRAPH}/messages/${encodeURIComponent(safeId)}/move`,
    body: { destinationId: target.id },
  });
}
