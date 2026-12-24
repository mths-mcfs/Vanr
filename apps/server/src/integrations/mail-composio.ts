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
  resolveFolderTarget,
  resolveGmailFolder,
  resolveGraphFolder,
  summaryOf,
} from "./mail-composio-mappers";
import {
  type ComposioContinuationPlan,
  EMPTY_CONTINUATION_META,
  planComposioContinuation,
  pollComposioFolder,
} from "./mail-composio-poll";
import {
  advanceComposioCursor,
  assertValidAddress,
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
  isProviderNotFoundError,
  MAX_LIMIT,
  MAX_PENDING_IDS,
  OPERATION_TIMEOUT_MS,
  parseComposioCursor,
  replyToOfRaw,
  verifyRawMatchesEnvelope,
} from "./mail-composio-wire";
import { buildMail } from "./mime";

export type {
  ComposioContinuationPlan,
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
  EMPTY_CONTINUATION_META,
  isProviderNotFoundError,
  listFolders,
  MAX_PENDING_IDS,
  parseComposioCursor,
  planComposioContinuation,
  pollComposioFolder,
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
