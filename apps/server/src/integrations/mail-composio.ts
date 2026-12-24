// A mailbox connected through Composio (Gmail API or Microsoft Graph). Every request goes through Composio's
// proxy with the connected account id; the provider response is validated here and mapped to the mail shapes the
// workspace already uses (`ParsedMail`, `ImapFolder`). Secrets and provider errors never leave this module raw.
import { randomUUID } from "node:crypto";
import { createSealer } from "@vanr/engine/seal";
import { z } from "zod";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import type { ImapFolder } from "./imap";
import type { MailAccountRow } from "./mail";
import { isAddress } from "./mail-rules";
import { addresses, attachmentName, buildMail, htmlToText, parseMail } from "./mime";
import { outsideText } from "./outside-text";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const GRAPH = "https://graph.microsoft.com/v1.0/me";
const TIMEOUT_MS = 15_000;
const MAX_LIMIT = 100;

type ComposioAuth = {
  apiKey: string;
  apiUrl: string;
  connectedAccountId: string;
  provider: "gmail" | "outlook";
};

const secretShape = z
  .object({ via: z.literal("composio"), connectedAccountId: z.string().nullable() })
  .strict();

function composioAuth(deps: AppDeps, account: MailAccountRow): ComposioAuth {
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

const proxyEnvelope = z.object({ status: z.number().int(), data: z.unknown() }).strict();

const proxyError = (auth: ComposioAuth, raw: unknown) =>
  new HttpError(
    502,
    "mail.unreachable",
    outsideText(raw, [auth.apiKey]) || "Composio could not reach the mailbox",
  );

/** One proxy call. Non-2xx HTTP answers and non-2xx provider statuses in the envelope are both failures. */
async function callProxy<S extends z.ZodType>(
  deps: AppDeps,
  account: MailAccountRow,
  schema: S,
  method: string,
  endpoint: string,
  body?: unknown,
): Promise<z.infer<S>> {
  const auth = composioAuth(deps, account);
  let res: Response;
  try {
    res = await deps.fetchExternal(`${auth.apiUrl}/api/v3/tools/execute/proxy`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": auth.apiKey },
      body: JSON.stringify({
        connected_account_id: auth.connectedAccountId,
        user_id: account.id,
        method,
        endpoint,
        ...(body !== undefined ? { body } : {}),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw proxyError(auth, err);
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    throw proxyError(auth, err);
  }
  if (!res.ok) throw proxyError(auth, `Composio answered HTTP ${res.status}: ${text}`);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw proxyError(auth, `Composio answered invalid JSON: ${text}`);
  }
  const envelope = proxyEnvelope.safeParse(json);
  if (!envelope.success)
    throw proxyError(auth, `Invalid Composio answer: ${z.prettifyError(envelope.error)}`);
  if (envelope.data.status < 200 || envelope.data.status >= 300) {
    const detail =
      typeof envelope.data.data === "string" ? envelope.data.data : JSON.stringify(envelope.data.data ?? "");
    throw proxyError(auth, `Composio answered ${envelope.data.status}: ${detail}`);
  }
  const parsed = schema.safeParse(envelope.data.data);
  if (!parsed.success) throw proxyError(auth, `Invalid Composio response: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

const gmailHeader = z.object({ name: z.string(), value: z.string() });
interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string };
  parts?: GmailPart[];
}
const gmailPart: z.ZodType<GmailPart> = z.lazy(() =>
  z.object({
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z.array(gmailHeader).optional(),
    body: z.object({ data: z.string().optional() }).optional(),
    parts: z.array(gmailPart).optional(),
  }),
);
const gmailMessage = z.object({
  id: z.string().min(1),
  threadId: z.string().nullable().optional(),
  labelIds: z.array(z.string()).optional(),
  raw: z.string().optional(),
  payload: gmailPart.optional(),
});
const gmailList = z.object({
  messages: z
    .array(z.object({ id: z.string().min(1), threadId: z.string().nullable().optional() }))
    .optional(),
});
const gmailLabels = z.object({
  labels: z.array(z.object({ id: z.string().min(1), name: z.string(), type: z.string().optional() })),
});
const gmailSend = z.object({ id: z.string().min(1), threadId: z.string().optional() });
const gmailDraft = z.object({
  id: z.string().min(1),
  message: z.object({ id: z.string().optional() }).optional(),
});
const gmailChanged = z.object({ id: z.string().optional() });

const graphEmail = z.object({ name: z.string().optional(), address: z.string().optional() });
const graphRecipient = z.object({ emailAddress: graphEmail.optional() });
const graphHeaders = z.object({ name: z.string(), value: z.string() });
const graphAttachment = z.object({ name: z.string().nullable().optional() });
const graphMessage = z.object({
  id: z.string().min(1),
  conversationId: z.string().nullable().optional(),
  subject: z.string().nullable().optional(),
  body: z
    .object({ contentType: z.string().optional(), content: z.string().optional() })
    .nullable()
    .optional(),
  bodyPreview: z.string().nullable().optional(),
  from: graphRecipient.nullable().optional(),
  sender: graphRecipient.nullable().optional(),
  toRecipients: z.array(graphRecipient).optional(),
  ccRecipients: z.array(graphRecipient).optional(),
  replyTo: z.array(graphRecipient).optional(),
  receivedDateTime: z.string().nullable().optional(),
  internetMessageId: z.string().nullable().optional(),
  internetMessageHeaders: z.array(graphHeaders).optional(),
  isRead: z.boolean().optional(),
  attachments: z.union([z.array(graphAttachment), z.object({ value: z.array(graphAttachment) })]).optional(),
});
const graphList = z.object({ value: z.array(graphMessage) });
const graphFolders = z.object({
  value: z.array(
    z.object({
      id: z.string().min(1),
      displayName: z.string(),
      wellKnownName: z.string().nullable().optional(),
    }),
  ),
});
const graphChanged = z.object({ id: z.string().optional() });
const graphSend = z.union([z.null(), z.literal(""), z.object({ id: z.string().optional() })]);

// ---- normalized message shape ----

export interface ComposioMessage {
  id: string;
  uid: string;
  threadId: string | null;
  from: string;
  fromAddress: string | null;
  to: string[];
  cc: string[];
  replyTo: string | null;
  subject: string;
  date: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  text: string;
  attachments: string[];
  unread: boolean;
  raw: string;
}

export type ComposioSummary = Pick<
  ComposioMessage,
  "id" | "uid" | "threadId" | "from" | "fromAddress" | "subject" | "date" | "unread"
>;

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
  date?: Date;
  messageId?: string | null;
}

const decodeB64 = (value: string) => Buffer.from(value, "base64url").toString("utf8");
const oneLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();

/** The Reply-To address when the header names one unambiguous address. */
export function replyToOfRaw(raw: string): string | null {
  const at = raw.search(/\r?\n\r?\n/);
  const head = at < 0 ? raw : raw.slice(0, at);
  const value = head.match(/^reply-to:[ \t]*(.*(?:\r?\n[ \t]+.*)*)/im)?.[1];
  if (!value) return null;
  const list = addresses(value.replace(/\r?\n[ \t]+/g, " "));
  return list.length === 1 ? (list[0]?.toLowerCase() ?? null) : null;
}

function syntheticRaw(headers: [string, string][], text: string): string {
  const lines = headers
    .filter(([name, value]) => name && value && name !== "content-type")
    .map(([name, value]) => `${oneLine(name)}: ${oneLine(value)}`);
  return `${lines.join("\r\n")}\r\n\r\n${text}`;
}

function gmailHeaders(headers: readonly { name: string; value: string }[] | undefined) {
  const map = new Map<string, string>();
  for (const h of headers ?? []) if (!map.has(h.name.toLowerCase())) map.set(h.name.toLowerCase(), h.value);
  return map;
}

function payloadContent(part: GmailPart) {
  let plain = "";
  let html = "";
  const attachments: string[] = [];
  const walk = (p: GmailPart) => {
    if (p.filename) attachments.push(attachmentName(p.filename));
    if (p.parts?.length) {
      for (const child of p.parts) walk(child);
      return;
    }
    const data = p.body?.data ? decodeB64(p.body.data) : "";
    if (!data) return;
    const mime = (p.mimeType ?? "").toLowerCase();
    if (mime === "text/html" && !p.filename) html ||= data;
    else if ((mime === "text/plain" || !mime) && !p.filename) plain ||= data;
  };
  walk(part);
  return { text: plain || (html ? htmlToText(html) : ""), attachments };
}

async function gmailToMessage(raw: string, id: string, threadId: string | null, unread: boolean) {
  const mail = await parseMail(raw);
  return {
    id,
    uid: id,
    threadId,
    from: mail.from,
    fromAddress: mail.fromAddress,
    to: mail.to,
    cc: mail.cc,
    replyTo: replyToOfRaw(raw),
    subject: mail.subject,
    date: mail.date,
    messageId: mail.messageId,
    inReplyTo: mail.inReplyTo,
    references: mail.references,
    text: mail.text,
    attachments: mail.attachments,
    unread,
    raw,
  } satisfies ComposioMessage;
}

async function gmailMessageOf(data: z.infer<typeof gmailMessage>): Promise<ComposioMessage> {
  const unread = data.labelIds?.includes("UNREAD") ?? false;
  if (data.raw) return gmailToMessage(decodeB64(data.raw), data.id, data.threadId ?? null, unread);
  if (!data.payload) throw new HttpError(502, "mail.unreachable", "Gmail returned no message content");
  const headers = gmailHeaders(data.payload.headers);
  const { text, attachments } = payloadContent(data.payload);
  const raw = syntheticRaw(
    [
      ["From", headers.get("from") ?? ""],
      ["To", headers.get("to") ?? ""],
      ["Cc", headers.get("cc") ?? ""],
      ["Subject", headers.get("subject") ?? ""],
      ["Date", headers.get("date") ?? ""],
      ["Message-ID", headers.get("message-id") ?? ""],
      ["In-Reply-To", headers.get("in-reply-to") ?? ""],
      ["References", headers.get("references") ?? ""],
      ["Reply-To", headers.get("reply-to") ?? ""],
    ],
    text,
  );
  const message = await gmailToMessage(raw, data.id, data.threadId ?? null, unread);
  return { ...message, attachments };
}

function formatAddress(name: string | undefined, address: string | undefined): string {
  const addr = address?.trim().toLowerCase() ?? "";
  const label = name?.trim() ?? "";
  return addr && label && label.toLowerCase() !== addr ? `${label} <${addr}>` : addr || label;
}

function recipientsOf(list: readonly z.infer<typeof graphRecipient>[] | undefined): string[] {
  return (list ?? [])
    .map((r) => r.emailAddress?.address?.trim().toLowerCase() ?? "")
    .filter((a) => a && isAddress(a));
}

function graphToMessage(data: z.infer<typeof graphMessage>): ComposioMessage {
  const headers = new Map<string, string>();
  for (const h of data.internetMessageHeaders ?? []) {
    const key = h.name.toLowerCase();
    if (!headers.has(key)) headers.set(key, h.value);
  }
  const fromEmail = data.from?.emailAddress ?? data.sender?.emailAddress;
  const fromAddress = fromEmail?.address?.trim().toLowerCase() ?? null;
  const from = formatAddress(fromEmail?.name, fromEmail?.address);
  const to = recipientsOf(data.toRecipients);
  const cc = recipientsOf(data.ccRecipients);
  const replyToList = recipientsOf(data.replyTo);
  const replyHeader = addresses(headers.get("reply-to") ?? "");
  const replyTo =
    replyToList.length === 1
      ? (replyToList[0] ?? null)
      : replyHeader.length === 1
        ? (replyHeader[0]?.toLowerCase() ?? null)
        : null;
  const text =
    data.body?.contentType?.toLowerCase() === "html"
      ? htmlToText(data.body?.content ?? "")
      : (data.body?.content ?? data.bodyPreview ?? "");
  const attachments = Array.isArray(data.attachments)
    ? data.attachments
        .map((a) => a.name ?? "")
        .filter(Boolean)
        .map(attachmentName)
    : (data.attachments?.value ?? [])
        .map((a) => a.name ?? "")
        .filter(Boolean)
        .map(attachmentName);
  const subject = data.subject ?? headers.get("subject") ?? "";
  const date = data.receivedDateTime ?? headers.get("date") ?? null;
  const messageId = data.internetMessageId ?? headers.get("message-id") ?? null;
  const inReplyTo = headers.get("in-reply-to") ?? null;
  const references = headers.get("references") ?? null;
  const raw = syntheticRaw(
    [
      ...(data.internetMessageHeaders ?? []).map((h) => [h.name, h.value] as [string, string]),
      ["From", from],
      ["To", to.join(", ")],
      ["Cc", cc.join(", ")],
      ["Subject", subject],
      ["Date", date ?? ""],
      ["Message-ID", messageId ?? ""],
      ["In-Reply-To", inReplyTo ?? ""],
      ["References", references ?? ""],
      ["Reply-To", replyTo ?? ""],
    ],
    text,
  );
  return {
    id: data.id,
    uid: data.id,
    threadId: data.conversationId ?? null,
    from,
    fromAddress,
    to,
    cc,
    replyTo,
    subject,
    date,
    messageId,
    inReplyTo,
    references,
    text,
    attachments,
    unread: data.isRead === false,
    raw,
  };
}

// ---- folders ----

const GMAIL_SYSTEM: Record<string, [string, string]> = {
  INBOX: ["INBOX", "inbox"],
  SENT: ["Sent", "sent"],
  DRAFT: ["Drafts", "drafts"],
  TRASH: ["Trash", "trash"],
  SPAM: ["Junk", "junk"],
  ALL: ["Archive", "archive"],
};

const GRAPH_WELL_KNOWN: Record<string, [string, string]> = {
  inbox: ["INBOX", "inbox"],
  sentitems: ["Sent", "sent"],
  drafts: ["Drafts", "drafts"],
  deleteditems: ["Trash", "trash"],
  junkemail: ["Junk", "junk"],
  archive: ["Archive", "archive"],
};

const graphSegment: Record<string, string> = {
  inbox: "inbox",
  sent: "sentitems",
  drafts: "drafts",
  trash: "deleteditems",
  junk: "junkemail",
  spam: "junkemail",
  archive: "archive",
};

function folder(role: string | null, name: string): ImapFolder {
  const special = role as ImapFolder["special"];
  const roles: ImapFolder["roles"] = role ? [role as ImapFolder["roles"][number]] : [];
  return { name, special, roles };
}

export async function listFolders(deps: AppDeps, account: MailAccountRow): Promise<ImapFolder[]> {
  const auth = composioAuth(deps, account);
  if (auth.provider === "gmail") {
    const data = await callProxy(deps, account, gmailLabels, "GET", `${GMAIL}/labels`);
    const out: ImapFolder[] = [];
    for (const label of data.labels) {
      const system = GMAIL_SYSTEM[label.id];
      if (system) {
        out.push(folder(system[1], system[0]));
        continue;
      }
      if (label.type === "system") continue;
      out.push({ name: label.name, special: null, roles: [] });
    }
    return out;
  }
  const data = await callProxy(deps, account, graphFolders, "GET", `${GRAPH}/mailFolders?$top=100`);
  return data.value.map((f) => {
    const wellKnown = GRAPH_WELL_KNOWN[(f.wellKnownName ?? "").toLowerCase()];
    return wellKnown ? folder(wellKnown[1], wellKnown[0]) : { name: f.displayName, special: null, roles: [] };
  });
}

async function gmailLabelId(deps: AppDeps, account: MailAccountRow, name?: string): Promise<string | null> {
  const wanted = (name ?? "INBOX").trim();
  const canon = wanted.toLowerCase();
  const mapped = {
    inbox: "INBOX",
    sent: "SENT",
    drafts: "DRAFT",
    trash: "TRASH",
    junk: "SPAM",
    spam: "SPAM",
  }[canon];
  if (mapped) return mapped;
  const data = await callProxy(deps, account, gmailLabels, "GET", `${GMAIL}/labels`);
  const hit = data.labels.find((l) => l.id === wanted || l.name.toLowerCase() === canon);
  return hit?.id ?? wanted;
}

async function graphFolderId(deps: AppDeps, account: MailAccountRow, name?: string): Promise<string> {
  const wanted = (name ?? "INBOX").trim();
  const mapped = graphSegment[wanted.toLowerCase()];
  if (mapped) return mapped;
  const data = await callProxy(deps, account, graphFolders, "GET", `${GRAPH}/mailFolders?$top=100`);
  const hit = data.value.find((f) => f.id === wanted || f.displayName.toLowerCase() === wanted.toLowerCase());
  return hit?.id ?? encodeURIComponent(wanted);
}

// ---- list and search ----

function filterMessages<T extends ComposioMessage>(messages: T[], input: ComposioSearchInput): T[] {
  const from = input.from?.trim().toLowerCase();
  const subject = input.subject?.trim().toLowerCase();
  const text = input.text?.trim().toLowerCase();
  const since = input.since ? input.since.getTime() : null;
  return messages.filter((m) => {
    if (input.unreadOnly && !m.unread) return false;
    if (from && !m.from.toLowerCase().includes(from) && !(m.fromAddress ?? "").includes(from)) return false;
    if (subject && !m.subject.toLowerCase().includes(subject)) return false;
    if (text && !m.text.toLowerCase().includes(text)) return false;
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
  return (await queryMessages(deps, account, input)).map(summaryOf);
}

export async function searchMessages(
  deps: AppDeps,
  account: MailAccountRow,
  input: ComposioSearchInput = {},
): Promise<ComposioSummary[]> {
  return (await queryMessages(deps, account, input)).map(summaryOf);
}

const summaryOf = (m: ComposioMessage): ComposioSummary => ({
  id: m.id,
  uid: m.uid,
  threadId: m.threadId,
  from: m.from,
  fromAddress: m.fromAddress,
  subject: m.subject,
  date: m.date,
  unread: m.unread,
});

async function queryMessages(
  deps: AppDeps,
  account: MailAccountRow,
  input: ComposioSearchInput,
): Promise<ComposioMessage[]> {
  const auth = composioAuth(deps, account);
  const limit = Math.min(MAX_LIMIT, Math.max(1, input.limit ?? 10));
  const fetchLimit = Math.min(MAX_LIMIT, Math.max(limit * 3, 20));
  const filtered = Boolean(input.from || input.subject || input.text || input.unreadOnly || input.since);
  if (auth.provider === "gmail") {
    const params = new URLSearchParams();
    params.set("maxResults", String(filtered ? fetchLimit : limit));
    const labelId = await gmailLabelId(deps, account, input.folder);
    if (labelId) params.append("labelIds", labelId);
    const q: string[] = [];
    if (input.from) q.push(`from:(${input.from})`);
    if (input.subject) q.push(`subject:(${input.subject})`);
    if (input.text) q.push(input.text);
    if (input.unreadOnly) q.push("is:unread");
    if (input.since) q.push(`after:${Math.floor(input.since.getTime() / 1000)}`);
    if (q.length) params.set("q", q.join(" "));
    const listed = await callProxy(deps, account, gmailList, "GET", `${GMAIL}/messages?${params.toString()}`);
    const out: ComposioMessage[] = [];
    for (const item of listed.messages ?? []) {
      out.push(await readMessage(deps, account, item.id, { folder: input.folder }));
    }
    return filterMessages(out, input).slice(0, limit);
  }
  const folderSegment = await graphFolderId(deps, account, input.folder);
  const listed = await callProxy(
    deps,
    account,
    graphList,
    "GET",
    `${GRAPH}/mailFolders/${encodeURIComponent(folderSegment)}/messages?$top=${fetchLimit}`,
  );
  const out = listed.value.map(graphToMessage);
  return filterMessages(out, input).slice(0, limit);
}

// ---- read ----

export async function readMessage(
  deps: AppDeps,
  account: MailAccountRow,
  id: string,
  _opts: { folder?: string } = {},
): Promise<ComposioMessage> {
  if (!id) throw new HttpError(400, "invalid_request", "A message id is required");
  const auth = composioAuth(deps, account);
  if (auth.provider === "gmail") {
    const data = await callProxy(
      deps,
      account,
      gmailMessage,
      "GET",
      `${GMAIL}/messages/${encodeURIComponent(id)}?format=raw`,
    );
    return gmailMessageOf(data);
  }
  const data = await callProxy(
    deps,
    account,
    graphMessage,
    "GET",
    `${GRAPH}/messages/${encodeURIComponent(id)}?$expand=attachments`,
  );
  return graphToMessage(data);
}

// ---- send ----

export async function sendMessage(
  deps: AppDeps,
  account: MailAccountRow,
  mail: ComposioOutgoing,
): Promise<{ id: string | null }> {
  const auth = composioAuth(deps, account);
  const to = mail.to.map((a) => a.trim().toLowerCase());
  const cc = (mail.cc ?? []).map((a) => a.trim().toLowerCase());
  if (!isAddress(mail.from) || !to.length || !to.every(isAddress) || !cc.every(isAddress))
    throw new HttpError(400, "invalid_mail_header", "The email has an invalid address", {
      field: !isAddress(mail.from) ? "from" : "to",
    });
  if (auth.provider === "gmail") {
    const at = mail.from.lastIndexOf("@");
    const messageId =
      mail.messageId ?? `<${randomUUID()}@${at > 0 ? mail.from.slice(at + 1) : "vanr.local"}>`;
    const raw = buildMail({
      from: mail.from,
      to,
      cc,
      subject: mail.subject,
      text: mail.text,
      date: mail.date ?? deps.now(),
      messageId,
      inReplyTo: mail.inReplyTo,
      references: mail.references,
    });
    const data = await callProxy(deps, account, gmailSend, "POST", `${GMAIL}/messages/send`, {
      raw: Buffer.from(raw, "utf8").toString("base64url"),
    });
    return { id: data.id };
  }
  const headers: { name: string; value: string }[] = [];
  if (mail.inReplyTo) headers.push({ name: "In-Reply-To", value: mail.inReplyTo });
  if (mail.references) headers.push({ name: "References", value: mail.references });
  const message = {
    subject: mail.subject,
    body: { contentType: "Text", content: mail.text },
    toRecipients: to.map((address) => ({ emailAddress: { address } })),
    ...(cc.length ? { ccRecipients: cc.map((address) => ({ emailAddress: { address } })) } : {}),
    ...(headers.length ? { internetMessageHeaders: headers } : {}),
  };
  const data = await callProxy(deps, account, graphSend, "POST", `${GRAPH}/sendMail`, {
    message,
    saveToSentItems: true,
  });
  return { id: data && typeof data === "object" && "id" in data ? (data.id ?? null) : null };
}

/** Sends a raw RFC 2822 message (outbox, sector mail and the Desk bridge share it). */
export async function transmitComposioMail(
  deps: AppDeps,
  account: MailAccountRow,
  envelope: { from: string; to: string[] },
  raw: string,
): Promise<void> {
  const mail = await parseMail(raw);
  const from = envelope.from || mail.fromAddress || "";
  await sendMessage(deps, account, {
    from,
    to: mail.to.length ? mail.to : envelope.to,
    cc: mail.cc,
    subject: mail.subject,
    text: mail.text,
    inReplyTo: mail.inReplyTo,
    references: mail.references,
    date: mail.date ? new Date(mail.date) : deps.now(),
    messageId: mail.messageId,
  });
}

// ---- drafts / organize / move ----

export async function saveDraft(
  deps: AppDeps,
  account: MailAccountRow,
  mail: ComposioOutgoing,
): Promise<{ id: string }> {
  const auth = composioAuth(deps, account);
  if (auth.provider === "gmail") {
    const messageId = mail.messageId ?? `<${randomUUID()}@vanr.local>`;
    const raw = buildMail({
      from: mail.from,
      to: mail.to,
      cc: mail.cc ?? [],
      subject: mail.subject,
      text: mail.text,
      date: mail.date ?? deps.now(),
      messageId,
      inReplyTo: mail.inReplyTo,
      references: mail.references,
    });
    const data = await callProxy(deps, account, gmailDraft, "POST", `${GMAIL}/drafts`, {
      message: { raw: Buffer.from(raw, "utf8").toString("base64url") },
    });
    return { id: data.message?.id ?? data.id };
  }
  const message = {
    subject: mail.subject,
    body: { contentType: "Text", content: mail.text },
    toRecipients: mail.to.map((address) => ({ emailAddress: { address } })),
    ...(mail.cc?.length ? { ccRecipients: mail.cc.map((address) => ({ emailAddress: { address } })) } : {}),
  };
  const data = await callProxy(deps, account, graphChanged, "POST", `${GRAPH}/messages`, message);
  return { id: data.id ?? "" };
}

export async function modifyMessage(
  deps: AppDeps,
  account: MailAccountRow,
  id: string,
  patch: { markRead?: boolean; flag?: boolean },
): Promise<void> {
  const auth = composioAuth(deps, account);
  if (auth.provider === "gmail") {
    const addLabelIds: string[] = [];
    const removeLabelIds: string[] = [];
    if (patch.markRead) removeLabelIds.push("UNREAD");
    if (patch.flag) addLabelIds.push("STARRED");
    if (!addLabelIds.length && !removeLabelIds.length) return;
    await callProxy(
      deps,
      account,
      gmailChanged,
      "POST",
      `${GMAIL}/messages/${encodeURIComponent(id)}/modify`,
      { addLabelIds, removeLabelIds },
    );
    return;
  }
  const body: Record<string, unknown> = {};
  if (patch.markRead !== undefined) body.isRead = patch.markRead;
  if (patch.flag) body.flag = { flagStatus: "flagged" };
  if (!Object.keys(body).length) return;
  await callProxy(deps, account, graphChanged, "PATCH", `${GRAPH}/messages/${encodeURIComponent(id)}`, body);
}

export async function moveMessage(
  deps: AppDeps,
  account: MailAccountRow,
  id: string,
  to: string,
): Promise<void> {
  const auth = composioAuth(deps, account);
  if (auth.provider === "gmail") {
    const labelId = await gmailLabelId(deps, account, to);
    if (labelId === "TRASH") {
      await callProxy(
        deps,
        account,
        gmailChanged,
        "POST",
        `${GMAIL}/messages/${encodeURIComponent(id)}/trash`,
      );
      return;
    }
    await callProxy(
      deps,
      account,
      gmailChanged,
      "POST",
      `${GMAIL}/messages/${encodeURIComponent(id)}/modify`,
      { addLabelIds: labelId ? [labelId] : [], removeLabelIds: ["INBOX"] },
    );
    return;
  }
  const destinationId = await graphFolderId(deps, account, to);
  await callProxy(deps, account, graphChanged, "POST", `${GRAPH}/messages/${encodeURIComponent(id)}/move`, {
    destinationId,
  });
}
