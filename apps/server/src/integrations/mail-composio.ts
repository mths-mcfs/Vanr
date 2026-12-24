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
  graphChanged,
  graphList,
  graphMessage,
  graphSend,
  graphSummaryOf,
  graphToMessage,
  listFolders,
  type ResolvedFolder,
  readGmailMetadata,
  readGraphMetadata,
  resolveFolderTarget,
  resolveGmailFolder,
  resolveGraphFolder,
  summaryOf,
} from "./mail-composio-mappers";
import {
  advanceComposioCursor,
  assertValidAddress,
  assertValidGraphLink,
  assertValidOpaqueId,
  type ComposioAuth,
  type ComposioCursor,
  type ComposioCursorMeta,
  type ComposioPollBatch,
  callProxy,
  composioAuth,
  cursorWithMeta,
  GMAIL,
  GRAPH,
  GRAPH_ATTACHMENTS_EXPAND,
  GRAPH_MESSAGE_SELECT,
  GRAPH_METADATA_SELECT,
  isNewAfterCursor,
  isNewerHistoryId,
  MAX_LIMIT,
  MAX_PENDING_IDS,
  MAX_POLL_ITEMS,
  MAX_POLL_PAGES,
  OPERATION_TIMEOUT_MS,
  PAGE_SIZE,
  parseComposioCursor,
  replyToOfRaw,
  verifyRawMatchesEnvelope,
} from "./mail-composio-wire";
import { buildMail } from "./mime";

export type {
  ComposioCursor,
  ComposioCursorMeta,
  ComposioMessage,
  ComposioPollBatch,
  ComposioSummary,
  ResolvedFolder,
};
export {
  advanceComposioCursor,
  cursorWithMeta,
  listFolders,
  MAX_PENDING_IDS,
  parseComposioCursor,
  replyToOfRaw,
  resolveFolderTarget,
};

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

/**
 * Bounded, metadata-first incremental folder poll for both Gmail and Microsoft Graph.
 * Isolates per-message metadata failures into `failedIds` and retains continuation/overflow state.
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
  const ignoredSet = new Set(cursor?.ignoredIds ?? []);
  const prevPending = (cursor?.pendingIds ?? []).filter((id) => !ignoredSet.has(id));
  const pendingSet = new Set(prevPending);
  const ids: string[] = [...prevPending];
  const seenIds = new Set(ids);
  const pushId = (id: string) => {
    if (!seenIds.has(id) && !ignoredSet.has(id)) {
      seenIds.add(id);
      ids.push(id);
    }
  };
  let historyId: string | null = cursor?.historyId ?? null;
  let historyStartId: string | null = cursor?.historyStartId ?? null;
  let historyPageToken: string | null = cursor?.historyPageToken ?? null;
  let historyTargetId: string | null = cursor?.historyTargetId ?? null;
  let truncated = false;
  let usedHistory = false;
  const startId = cursor?.historyStartId ?? cursor?.historyId ?? null;
  if (startId) {
    try {
      let pageToken: string | undefined = cursor?.historyStartId
        ? (cursor.historyPageToken ?? undefined)
        : undefined;
      for (let page = 0; page < maxPages; page++) {
        // Stop before fetching a page whose additions could overflow the durable pendingIds cap.
        if (ids.length > 0 && ids.length + PAGE_SIZE > MAX_PENDING_IDS) {
          usedHistory = true;
          historyStartId = startId;
          historyPageToken = pageToken ?? null;
          truncated = true;
          break;
        }
        const params = new URLSearchParams({
          startHistoryId: startId,
          labelId: label.id,
          historyTypes: "messageAdded",
          maxResults: String(PAGE_SIZE),
        });
        if (pageToken) params.set("pageToken", pageToken);
        const data = await callProxy(deps, account, gmailHistory, {
          method: "GET",
          endpoint: `${GMAIL}/history?${params.toString()}`,
          signal,
        });
        usedHistory = true;
        const beforeCount = ids.length;
        const prevTargetId = historyTargetId;
        if (data.historyId && isNewerHistoryId(data.historyId, historyTargetId)) {
          historyTargetId = data.historyId;
        }
        for (const entry of data.history ?? []) {
          for (const added of entry.messagesAdded ?? []) pushId(added.message.id);
        }
        if (ids.length > MAX_PENDING_IDS && beforeCount > 0) {
          for (const rolled of ids.splice(beforeCount)) seenIds.delete(rolled);
          historyStartId = startId;
          historyPageToken = pageToken ?? null;
          historyTargetId = prevTargetId;
          truncated = true;
          break;
        }
        const nextToken = data.nextPageToken || undefined;
        if (!nextToken) {
          if (ids.length > MAX_PENDING_IDS) {
            historyStartId = startId;
            historyPageToken = pageToken ?? null;
            truncated = true;
          } else {
            historyId = historyTargetId ?? historyId;
            historyStartId = null;
            historyPageToken = null;
            historyTargetId = null;
            truncated = ids.length > maxItems;
          }
          break;
        }
        if (ids.length >= maxItems || page === maxPages - 1) {
          historyStartId = startId;
          historyPageToken = nextToken;
          truncated = true;
          break;
        }
        pageToken = nextToken;
      }
    } catch (err) {
      if (!(err instanceof HttpError && err.message.includes("404"))) throw err;
      usedHistory = false;
      historyId = null;
      historyStartId = null;
      historyPageToken = null;
      historyTargetId = null;
    }
  }
  if (!usedHistory) {
    let pageToken: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      if (ids.length > 0 && ids.length + PAGE_SIZE > MAX_PENDING_IDS) {
        truncated = true;
        break;
      }
      const params = new URLSearchParams({ maxResults: String(PAGE_SIZE) });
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
      const beforeCount = ids.length;
      for (const item of listed.messages ?? []) pushId(item.id);
      if (ids.length > MAX_PENDING_IDS && beforeCount > 0) {
        for (const rolled of ids.splice(beforeCount)) seenIds.delete(rolled);
        truncated = true;
        break;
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
  const polledIds = ids.slice(0, maxItems);
  const overflowIds = ids.slice(maxItems);
  const items: ComposioSummary[] = [];
  const failedIds: string[] = [];
  let maxListHistoryId: string | null = null;
  for (const id of polledIds) {
    try {
      const summary = await readGmailMetadata(deps, account, id, label.id, signal);
      if (!usedHistory && summary.historyId && isNewerHistoryId(summary.historyId, maxListHistoryId)) {
        maxListHistoryId = summary.historyId;
      }
      if (isNewAfterCursor(summary, cursor, pendingSet, ignoredSet)) items.push(summary);
    } catch (err) {
      if (err instanceof HttpError && err.code === "mail.not_in_folder") continue;
      failedIds.push(id);
    }
  }
  // Never advance historyId from an arbitrary message during history mode or when pages/items remain unread.
  if (!usedHistory && !truncated && failedIds.length === 0 && overflowIds.length === 0 && maxListHistoryId) {
    historyId = maxListHistoryId;
  }
  items.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0) || a.id.localeCompare(b.id));
  return {
    items,
    failedIds,
    overflowIds,
    truncated,
    historyId,
    historyStartId,
    historyPageToken,
    historyTargetId,
    deltaLink: null,
    deltaNextLink: null,
    deltaSnapshotWatermarkMs: null,
  };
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
  const ignoredSet = new Set(cursor?.ignoredIds ?? []);
  const prevPending = (cursor?.pendingIds ?? []).filter((id) => !ignoredSet.has(id));
  const pendingSet = new Set(prevPending);
  const items: ComposioSummary[] = [];
  const seenIds = new Set<string>();
  const failedIds: string[] = [];
  const overflowIds: string[] = prevPending.slice(maxItems);
  let deltaLink: string | null = cursor?.deltaLink ?? null;
  let deltaNextLink: string | null = cursor?.deltaNextLink ?? null;
  const snapshotWatermarkMs = cursor?.deltaNextLink
    ? (cursor.deltaSnapshotWatermarkMs ?? cursor.watermarkMs)
    : (cursor?.watermarkMs ?? 0);
  let deltaSnapshotWatermarkMs: number | null = cursor?.deltaNextLink ? snapshotWatermarkMs : null;
  const filterCursor: ComposioCursor | null = cursor
    ? {
        ...cursor,
        watermarkMs: snapshotWatermarkMs,
        seenAtWatermark: snapshotWatermarkMs === cursor.watermarkMs ? cursor.seenAtWatermark : [],
      }
    : null;
  let truncated = false;
  for (const id of prevPending.slice(0, maxItems)) {
    try {
      const summary = await readGraphMetadata(deps, account, id, target.id, signal);
      if (isNewAfterCursor(summary, filterCursor, pendingSet, ignoredSet) && !seenIds.has(summary.id)) {
        seenIds.add(summary.id);
        items.push(summary);
      }
    } catch (err) {
      if (err instanceof HttpError && err.code === "mail.not_in_folder") continue;
      failedIds.push(id);
    }
  }
  const drainedCount = items.length;
  const bootstrapUrl = `${GRAPH}/mailFolders/${encodeURIComponent(target.id)}/messages/delta?$select=${encodeURIComponent(GRAPH_METADATA_SELECT)}&$top=${PAGE_SIZE}`;
  const pauseAt = (url: string) => {
    if (url !== bootstrapUrl && url !== cursor?.deltaLink) deltaNextLink = url;
    deltaSnapshotWatermarkMs = deltaNextLink ? snapshotWatermarkMs : null;
    truncated = true;
  };
  const runGraphQuery = async (initialUrl: string) => {
    let endpoint: string | null = initialUrl;
    for (let page = 0; page < maxPages && endpoint; page++) {
      if (items.length > 0 && items.length + PAGE_SIZE > MAX_PENDING_IDS) {
        pauseAt(endpoint);
        break;
      }
      const data: {
        value: Parameters<typeof graphSummaryOf>[0][];
        "@odata.nextLink"?: string;
        "@odata.deltaLink"?: string;
      } = await callProxy(deps, account, graphList, { method: "GET", endpoint, signal });
      const beforeLen = items.length;
      const added: string[] = [];
      for (const row of data.value) {
        if (row.parentFolderId !== target.id) continue;
        const summary = graphSummaryOf(row);
        if (seenIds.has(summary.id) || !isNewAfterCursor(summary, filterCursor, pendingSet, ignoredSet))
          continue;
        seenIds.add(summary.id);
        added.push(summary.id);
        items.push(summary);
      }
      if (beforeLen > 0 && items.length > MAX_PENDING_IDS) {
        items.length = beforeLen;
        for (const id of added) seenIds.delete(id);
        pauseAt(endpoint);
        break;
      }
      const nextLink = data["@odata.nextLink"] ? assertValidGraphLink(data["@odata.nextLink"]) : null;
      if (nextLink) {
        if (items.length >= maxItems || page === maxPages - 1) {
          deltaNextLink = nextLink;
          deltaSnapshotWatermarkMs = snapshotWatermarkMs;
          truncated = true;
          break;
        }
        endpoint = nextLink;
        continue;
      }
      deltaNextLink = null;
      deltaSnapshotWatermarkMs = null;
      if (data["@odata.deltaLink"]) deltaLink = assertValidGraphLink(data["@odata.deltaLink"]);
      endpoint = null;
    }
  };
  if (overflowIds.length === 0 && failedIds.length === 0 && items.length < maxItems) {
    if (cursor?.deltaNextLink || cursor?.deltaLink) {
      try {
        await runGraphQuery(assertValidGraphLink((cursor.deltaNextLink ?? cursor.deltaLink) as string));
      } catch (err) {
        if (!(err instanceof HttpError && err.message.includes("410"))) throw err;
        deltaLink = null;
        deltaNextLink = null;
        deltaSnapshotWatermarkMs = null;
        for (const item of items.slice(drainedCount)) seenIds.delete(item.id);
        items.length = drainedCount;
        truncated = false;
        await runGraphQuery(bootstrapUrl);
      }
    } else {
      await runGraphQuery(bootstrapUrl);
    }
  } else {
    truncated = true;
  }
  items.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0) || a.id.localeCompare(b.id));
  const overflowed = items.length > maxItems;
  if (overflowed) overflowIds.push(...items.slice(maxItems).map((i) => i.id));
  if ((overflowed || failedIds.length > 0) && !deltaNextLink) deltaLink = cursor?.deltaLink ?? null;
  return {
    items: items.slice(0, maxItems),
    failedIds,
    overflowIds,
    truncated: truncated || overflowed,
    historyId: null,
    historyStartId: null,
    historyPageToken: null,
    historyTargetId: null,
    deltaLink,
    deltaNextLink,
    deltaSnapshotWatermarkMs,
  };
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
      try {
        out.push(
          needsBody
            ? await readMessageInternal(deps, account, auth, item.id, label, signal)
            : await readGmailMetadata(deps, account, item.id, label.id, signal),
        );
      } catch (err) {
        if (err instanceof HttpError && err.code === "mail.not_in_folder") continue;
        throw err;
      }
    }
    return filterMessages(out, input)
      .slice(0, limit)
      .map((m) => ("raw" in m ? summaryOf(m as ComposioMessage) : m));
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
  folder?: string | ResolvedFolder,
  signal?: AbortSignal,
): Promise<ComposioMessage> {
  const safeId = assertValidOpaqueId(id, "message");
  if (auth.provider === "gmail") {
    const expected =
      folder === undefined
        ? null
        : typeof folder === "string"
          ? await resolveGmailFolder(deps, account, folder, signal)
          : folder;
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
  const expected =
    folder === undefined
      ? null
      : typeof folder === "string"
        ? await resolveGraphFolder(deps, account, folder, signal)
        : folder;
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
  await callProxy(deps, account, graphSend, {
    method: "POST",
    endpoint: `${GRAPH}/sendMail`,
    binaryBody: {
      base64: Buffer.from(b64Mime, "ascii").toString("base64"),
      content_type: "text/plain",
    },
    isSend: true,
    allowedStatuses: [200, 202, 204],
  });
  return { id: null };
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
  if (auth.provider === "gmail") {
    const source = opts?.folder !== undefined ? await resolveGmailFolder(deps, account, opts.folder) : null;
    if (source) await readMessageInternal(deps, account, auth, safeId, source);
    const target = await resolveGmailFolder(deps, account, to);
    if (source && source.id === target.id) return;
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
      body: { addLabelIds: [target.id], removeLabelIds: source ? [source.id] : [] },
    });
    return;
  }
  const source = opts?.folder !== undefined ? await resolveGraphFolder(deps, account, opts.folder) : null;
  if (source) await readMessageInternal(deps, account, auth, safeId, source);
  const target = await resolveGraphFolder(deps, account, to);
  if (source && source.id === target.id) return;
  await callProxy(deps, account, graphChanged, {
    method: "POST",
    endpoint: `${GRAPH}/messages/${encodeURIComponent(safeId)}/move`,
    body: { destinationId: target.id },
  });
}
