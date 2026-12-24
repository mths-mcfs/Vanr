// Gmail and Microsoft Graph schemas, normalized message mappers, and canonical folder resolution for Composio.
import { z } from "zod";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import type { ImapFolder } from "./imap";
import type { MailAccountRow } from "./mail";
import {
  assertValidGmailFolderInput,
  assertValidGraphFolderInput,
  assertValidGraphLink,
  assertValidOpaqueId,
  callProxy,
  composioAuth,
  GMAIL,
  GRAPH,
  GRAPH_METADATA_SELECT,
  MAX_POLL_ITEMS,
  MAX_POLL_PAGES,
  normalizeFolderKey,
  replyToOfRaw,
  singleMailboxOf,
  TRASH_ALIASES,
} from "./mail-composio-wire";
import { isAddress } from "./mail-rules";
import { attachmentName, htmlToText, parseMail } from "./mime";
import { isBareAddress } from "./smtp";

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
export const gmailMessage = z.object({
  id: z.string().min(1),
  threadId: z.string().nullable().optional(),
  labelIds: z.array(z.string()).optional(),
  historyId: z.string().optional(),
  internalDate: z.string().optional(),
  raw: z.string().optional(),
  payload: gmailPart.optional(),
});
export const gmailList = z.object({
  messages: z
    .array(z.object({ id: z.string().min(1), threadId: z.string().nullable().optional() }))
    .optional(),
  nextPageToken: z.string().optional(),
});
export const gmailHistory = z.object({
  history: z
    .array(
      z.object({
        messagesAdded: z
          .array(
            z.object({
              message: z.object({
                id: z.string().min(1),
                threadId: z.string().nullable().optional(),
                labelIds: z.array(z.string()).optional(),
              }),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
  nextPageToken: z.string().optional(),
  historyId: z.string().optional(),
});
export const gmailLabels = z.object({
  labels: z.array(z.object({ id: z.string().min(1), name: z.string(), type: z.string().optional() })),
});
export const gmailProfile = z.object({ historyId: z.string().min(1) });
export const gmailSend = z.object({ id: z.string().min(1), threadId: z.string().optional() });
export const gmailDraft = z.object({
  id: z.string().min(1),
  message: z.object({ id: z.string().optional() }).optional(),
});
export const gmailChanged = z.object({ id: z.string().optional() });

const graphEmail = z.object({ name: z.string().optional(), address: z.string().optional() });
const graphRecipient = z.object({ emailAddress: graphEmail.optional() });
const graphHeaders = z.object({ name: z.string(), value: z.string() });
const graphAttachment = z.object({
  id: z.string().optional(),
  name: z.string().nullable().optional(),
  contentType: z.string().nullable().optional(),
  size: z.number().optional(),
  isInline: z.boolean().optional(),
});
export const graphMessage = z.object({
  id: z.string().min(1),
  conversationId: z.string().nullable().optional(),
  parentFolderId: z.string().nullable().optional(),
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
  sentDateTime: z.string().nullable().optional(),
  internetMessageId: z.string().nullable().optional(),
  internetMessageHeaders: z.array(graphHeaders).optional(),
  isRead: z.boolean().optional(),
  hasAttachments: z.boolean().optional(),
  attachments: z.union([z.array(graphAttachment), z.object({ value: z.array(graphAttachment) })]).optional(),
});
export const graphList = z.object({
  value: z.array(graphMessage),
  "@odata.nextLink": z.string().optional(),
  "@odata.deltaLink": z.string().optional(),
});
export const graphFolder = z.object({
  id: z.string().min(1),
  displayName: z.string(),
  wellKnownName: z.string().nullable().optional(),
});
export const graphFolders = z.object({
  value: z.array(graphFolder),
  "@odata.nextLink": z.string().optional(),
});
export const graphChanged = z.object({ id: z.string().optional() });
const isPlainEmptyObject = (v: unknown) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return (proto === Object.prototype || proto === null) && Object.keys(v).length === 0;
};
export const graphSend = z
  .unknown()
  .refine((v) => v === null || v === undefined || v === "" || isPlainEmptyObject(v), {
    message: "Graph sendMail returned an unexpected non-empty body",
  });

// ---- normalized message shapes ----

export interface ComposioMessage {
  id: string;
  uid: string;
  threadId: string | null;
  parentFolderId?: string | null;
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
> & {
  timestampMs?: number;
  historyId?: string | null;
};

export interface ResolvedFolder {
  id: string;
  isTrash: boolean;
  canonicalName: string;
}

export const summaryOf = (m: ComposioMessage): ComposioSummary => ({
  id: m.id,
  uid: m.uid,
  threadId: m.threadId,
  from: m.from,
  fromAddress: m.fromAddress,
  subject: m.subject,
  date: m.date,
  unread: m.unread,
});

const decodeB64 = (value: string) => Buffer.from(value, "base64url").toString("utf8");
const oneLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();

export function timestampOf(date: string | null | undefined, internalDate?: string): number {
  if (internalDate) {
    const ms = Number(internalDate);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const parsed = date ? Date.parse(date) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function syntheticRaw(headers: [string, string][], text: string): string {
  const lines = headers
    .filter(([name, value]) => name && value && name.toLowerCase() !== "content-type")
    .map(([name, value]) => `${oneLine(name)}: ${oneLine(value)}`);
  return `${lines.join("\r\n")}\r\n\r\n${text}`;
}

function gmailHeaderEntries(headers: readonly { name: string; value: string }[] | undefined) {
  const map = new Map<string, string[]>();
  for (const h of headers ?? []) {
    const key = h.name.toLowerCase();
    const list = map.get(key) ?? [];
    list.push(h.value);
    map.set(key, list);
  }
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

export async function gmailMessageOf(data: z.infer<typeof gmailMessage>): Promise<ComposioMessage> {
  const unread = data.labelIds?.includes("UNREAD") ?? false;
  if (data.raw) return gmailToMessage(decodeB64(data.raw), data.id, data.threadId ?? null, unread);
  if (!data.payload) throw new HttpError(502, "mail.unreachable", "Gmail returned no message content");
  const rawHeaders = data.payload.headers ?? [];
  const all = gmailHeaderEntries(rawHeaders);
  const first = (key: string) => all.get(key)?.[0] ?? "";
  const { text, attachments } = payloadContent(data.payload);
  const headers: [string, string][] = [];
  // Preserve Received and Authentication-Results in their original wire order for sender auth checks.
  for (const h of rawHeaders) {
    const lower = h.name.toLowerCase();
    if (lower === "received" || lower === "authentication-results") headers.push([h.name, h.value]);
  }
  // Preserve every From and Reply-To occurrence so ambiguous/duplicate headers fail closed.
  for (const v of all.get("from") ?? []) headers.push(["From", v]);
  for (const v of all.get("reply-to") ?? []) headers.push(["Reply-To", v]);
  headers.push(
    ["To", first("to")],
    ["Cc", first("cc")],
    ["Subject", first("subject")],
    ["Date", first("date")],
    ["Message-ID", first("message-id")],
    ["In-Reply-To", first("in-reply-to")],
    ["References", first("references")],
  );
  const message = await gmailToMessage(syntheticRaw(headers, text), data.id, data.threadId ?? null, unread);
  return { ...message, attachments };
}

export async function gmailSummaryOf(data: z.infer<typeof gmailMessage>): Promise<ComposioSummary> {
  if (data.raw) {
    const msg = await gmailToMessage(
      decodeB64(data.raw),
      data.id,
      data.threadId ?? null,
      data.labelIds?.includes("UNREAD") ?? false,
    );
    return {
      ...summaryOf(msg),
      timestampMs: timestampOf(msg.date, data.internalDate),
      historyId: data.historyId ?? null,
    };
  }
  const all = gmailHeaderEntries(data.payload?.headers);
  const rawHeaders: [string, string][] = [];
  for (const v of all.get("from") ?? []) rawHeaders.push(["From", v]);
  rawHeaders.push(
    ["Subject", all.get("subject")?.[0] ?? ""],
    ["Date", all.get("date")?.[0] ?? ""],
    ["Message-ID", all.get("message-id")?.[0] ?? ""],
  );
  const parsed = await parseMail(syntheticRaw(rawHeaders, ""));
  return {
    id: data.id,
    uid: data.id,
    threadId: data.threadId ?? null,
    from: parsed.from,
    fromAddress: parsed.fromAddress,
    subject: parsed.subject,
    date: parsed.date,
    unread: data.labelIds?.includes("UNREAD") ?? false,
    timestampMs: timestampOf(parsed.date, data.internalDate),
    historyId: data.historyId ?? null,
  };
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

/** Resolves Graph Reply-To strictly: rejects multiple headers, invalid entries, or conflicting values. */
function strictGraphReplyTo(data: z.infer<typeof graphMessage>): string | null {
  const replyHeaders = (data.internetMessageHeaders ?? [])
    .filter((h) => h.name.toLowerCase() === "reply-to")
    .map((h) => h.value);
  let headerAddr: string | null = null;
  if (replyHeaders.length > 1) return null;
  if (replyHeaders.length === 1) {
    headerAddr = singleMailboxOf(replyHeaders[0] ?? "");
    if (!headerAddr) return null;
  }
  const structured = data.replyTo ?? [];
  let structuredAddr: string | null = null;
  if (structured.length > 1) return null;
  if (structured.length === 1) {
    const raw = structured[0]?.emailAddress?.address?.trim().toLowerCase() ?? "";
    if (!raw || !isBareAddress(raw) || !isAddress(raw)) return null;
    structuredAddr = raw;
  }
  if (headerAddr && structuredAddr && headerAddr !== structuredAddr) return null;
  return structuredAddr ?? headerAddr;
}

export function graphToMessage(data: z.infer<typeof graphMessage>): ComposioMessage {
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
  const replyTo = strictGraphReplyTo(data);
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
  const date = data.receivedDateTime ?? data.sentDateTime ?? headers.get("date") ?? null;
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
      ...(replyTo ? [["Reply-To", replyTo] as [string, string]] : []),
    ],
    text,
  );
  return {
    id: data.id,
    uid: data.id,
    threadId: data.conversationId ?? null,
    parentFolderId: data.parentFolderId ?? null,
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

export function graphSummaryOf(data: z.infer<typeof graphMessage>): ComposioSummary {
  const fromEmail = data.from?.emailAddress ?? data.sender?.emailAddress;
  const fromAddress = fromEmail?.address?.trim().toLowerCase() ?? null;
  const from = formatAddress(fromEmail?.name, fromEmail?.address);
  const date = data.receivedDateTime ?? data.sentDateTime ?? null;
  return {
    id: data.id,
    uid: data.id,
    threadId: data.conversationId ?? null,
    from,
    fromAddress: fromAddress && isAddress(fromAddress) ? fromAddress : null,
    subject: data.subject ?? "",
    date,
    unread: data.isRead === false,
    timestampMs: timestampOf(date),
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

const GMAIL_ALIASES: Record<string, string> = {
  inbox: "INBOX",
  sent: "SENT",
  drafts: "DRAFT",
  draft: "DRAFT",
  trash: "TRASH",
  deleteditems: "TRASH",
  "deleted items": "TRASH",
  junk: "SPAM",
  spam: "SPAM",
  junkemail: "SPAM",
};

const GRAPH_ALIASES: Record<string, string> = {
  inbox: "inbox",
  sent: "sentitems",
  sentitems: "sentitems",
  drafts: "drafts",
  draft: "drafts",
  trash: "deleteditems",
  deleteditems: "deleteditems",
  "deleted items": "deleteditems",
  junk: "junkemail",
  spam: "junkemail",
  junkemail: "junkemail",
  archive: "archive",
};

function folderEntry(role: string | null, name: string): ImapFolder {
  const special = role as ImapFolder["special"];
  const roles: ImapFolder["roles"] = role ? [role as ImapFolder["roles"][number]] : [];
  return { name, special, roles };
}

async function listGraphFoldersRaw(deps: AppDeps, account: MailAccountRow, signal?: AbortSignal) {
  const folders: z.infer<typeof graphFolders>["value"] = [];
  let endpoint: string | null = `${GRAPH}/mailFolders?$top=100`;
  for (let page = 0; page < MAX_POLL_PAGES && endpoint; page++) {
    const data: z.infer<typeof graphFolders> = await callProxy(deps, account, graphFolders, {
      method: "GET",
      endpoint,
      signal,
    });
    folders.push(...data.value);
    if (folders.length >= MAX_POLL_ITEMS) break;
    endpoint = data["@odata.nextLink"] ? assertValidGraphLink(data["@odata.nextLink"]) : null;
  }
  return folders.slice(0, MAX_POLL_ITEMS);
}

async function fetchGraphWellKnown(
  deps: AppDeps,
  account: MailAccountRow,
  wellKnown: string,
  signal?: AbortSignal,
): Promise<{ id: string; displayName: string; wellKnownName?: string | null } | null> {
  try {
    const data = await callProxy(deps, account, graphFolder, {
      method: "GET",
      endpoint: `${GRAPH}/mailFolders/${encodeURIComponent(wellKnown)}`,
      signal,
    });
    return { ...data, id: assertValidOpaqueId(data.id, "folder") };
  } catch (err) {
    if (err instanceof HttpError && err.message.includes("provider status 404")) return null;
    throw err;
  }
}

async function graphWellKnownIdMap(
  deps: AppDeps,
  account: MailAccountRow,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const byId = new Map<string, string>();
  // Fail closed if `deleteditems` cannot be resolved so localized Trash is never treated as a regular folder.
  const [deletedId, ...entries] = await Promise.all([
    requireDeletedItemsId(deps, account, signal),
    ...Object.keys(GRAPH_WELL_KNOWN)
      .filter((wk) => wk !== "deleteditems")
      .map(async (wk) => {
        const folder = await fetchGraphWellKnown(deps, account, wk, signal);
        return folder ? ([folder.id, wk] as const) : null;
      }),
  ]);
  byId.set(deletedId, "deleteditems");
  for (const entry of entries) {
    if (entry) byId.set(entry[0], entry[1]);
  }
  return byId;
}

export async function listFolders(deps: AppDeps, account: MailAccountRow): Promise<ImapFolder[]> {
  const auth = composioAuth(deps, account);
  if (auth.provider === "gmail") {
    const data = await callProxy(deps, account, gmailLabels, { method: "GET", endpoint: `${GMAIL}/labels` });
    const out: ImapFolder[] = [];
    for (const label of data.labels) {
      const system = GMAIL_SYSTEM[label.id];
      if (system) {
        out.push(folderEntry(system[1], system[0]));
        continue;
      }
      if (label.type === "system") continue;
      out.push({ name: label.name, special: null, roles: [] });
    }
    return out;
  }
  const [items, wellKnownIds] = await Promise.all([
    listGraphFoldersRaw(deps, account),
    graphWellKnownIdMap(deps, account),
  ]);
  return items.map((f) => {
    const wk = wellKnownIds.get(f.id) ?? (f.wellKnownName ?? "").toLowerCase();
    const wellKnown = GRAPH_WELL_KNOWN[wk];
    return wellKnown
      ? folderEntry(wellKnown[1], wellKnown[0])
      : { name: f.displayName, special: null, roles: [] };
  });
}

export async function resolveGmailFolder(
  deps: AppDeps,
  account: MailAccountRow,
  name?: string,
  signal?: AbortSignal,
): Promise<ResolvedFolder> {
  const trimmed = assertValidGmailFolderInput(name ?? "INBOX");
  const key = normalizeFolderKey(trimmed);
  const aliased = GMAIL_ALIASES[key];
  if (aliased) {
    const sys = GMAIL_SYSTEM[aliased];
    return { id: aliased, isTrash: aliased === "TRASH", canonicalName: sys?.[0] ?? aliased };
  }
  const data = await callProxy(deps, account, gmailLabels, {
    method: "GET",
    endpoint: `${GMAIL}/labels`,
    signal,
  });
  const hit = data.labels.find((l) => l.id === trimmed || normalizeFolderKey(l.name) === key);
  if (!hit) throw new HttpError(400, "mail.folder_not_found", "Folder not found");
  const sys = GMAIL_SYSTEM[hit.id];
  return {
    id: hit.id,
    isTrash: hit.id.toUpperCase() === "TRASH" || TRASH_ALIASES.has(normalizeFolderKey(hit.name)),
    canonicalName: sys?.[0] ?? hit.name,
  };
}

async function requireDeletedItemsId(
  deps: AppDeps,
  account: MailAccountRow,
  signal?: AbortSignal,
): Promise<string> {
  const deleted = await fetchGraphWellKnown(deps, account, "deleteditems", signal);
  if (!deleted) {
    throw new HttpError(502, "mail.unreachable", "Could not resolve Graph deleteditems folder");
  }
  return deleted.id;
}

export async function resolveGraphFolder(
  deps: AppDeps,
  account: MailAccountRow,
  name?: string,
  signal?: AbortSignal,
): Promise<ResolvedFolder> {
  const trimmed = assertValidGraphFolderInput(name ?? "INBOX");
  const key = normalizeFolderKey(trimmed);
  const wellKnown = GRAPH_ALIASES[key];
  if (wellKnown) {
    if (wellKnown === "deleteditems") {
      const deletedId = await requireDeletedItemsId(deps, account, signal);
      return { id: deletedId, isTrash: true, canonicalName: GRAPH_WELL_KNOWN.deleteditems?.[0] ?? "Trash" };
    }
    const [target, deletedId] = await Promise.all([
      fetchGraphWellKnown(deps, account, wellKnown, signal),
      requireDeletedItemsId(deps, account, signal),
    ]);
    if (target) {
      const isTrash =
        target.id === deletedId ||
        (target.wellKnownName ?? "").toLowerCase() === "deleteditems" ||
        TRASH_ALIASES.has(key) ||
        TRASH_ALIASES.has(normalizeFolderKey(target.displayName));
      const sys = GRAPH_WELL_KNOWN[wellKnown];
      return {
        id: target.id,
        isTrash,
        canonicalName: isTrash ? "Trash" : (sys?.[0] ?? target.displayName),
      };
    }
  }
  const [folders, deletedId] = await Promise.all([
    listGraphFoldersRaw(deps, account, signal),
    requireDeletedItemsId(deps, account, signal),
  ]);
  const hit =
    folders.find((f) => f.id === trimmed) ??
    (wellKnown ? folders.find((f) => (f.wellKnownName ?? "").toLowerCase() === wellKnown) : undefined) ??
    folders.find((f) => normalizeFolderKey(f.displayName) === key);
  if (!hit) throw new HttpError(400, "mail.folder_not_found", "Folder not found");
  const safeId = assertValidOpaqueId(hit.id, "folder");
  const wk = (hit.wellKnownName ?? "").toLowerCase();
  const isTrash =
    safeId === deletedId ||
    wk === "deleteditems" ||
    TRASH_ALIASES.has(key) ||
    TRASH_ALIASES.has(normalizeFolderKey(hit.displayName));
  if (isTrash) return { id: safeId, isTrash: true, canonicalName: "Trash" };
  const sys = GRAPH_WELL_KNOWN[wk];
  return {
    id: safeId,
    isTrash: false,
    canonicalName: sys?.[0] ?? hit.displayName,
  };
}

/** Resolves a mailbox folder name/alias/id canonically and reports whether it designates Trash. */
export async function resolveFolderTarget(
  deps: AppDeps,
  account: MailAccountRow,
  name: string,
): Promise<ResolvedFolder> {
  const auth = composioAuth(deps, account);
  return auth.provider === "gmail"
    ? resolveGmailFolder(deps, account, name)
    : resolveGraphFolder(deps, account, name);
}

export async function readGmailMetadata(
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

export async function readGraphMetadata(
  deps: AppDeps,
  account: MailAccountRow,
  id: string,
  expectedFolderId: string,
  signal?: AbortSignal,
): Promise<ComposioSummary> {
  const safeId = assertValidOpaqueId(id, "message");
  const data = await callProxy(deps, account, graphMessage, {
    method: "GET",
    endpoint: `${GRAPH}/messages/${encodeURIComponent(safeId)}?$select=${encodeURIComponent(GRAPH_METADATA_SELECT)}`,
    signal,
  });
  if (data.id !== safeId) throw new HttpError(502, "mail.unreachable", "Graph returned a different message");
  if (data.parentFolderId !== expectedFolderId) {
    throw new HttpError(404, "mail.not_in_folder", "Message is not in the requested folder");
  }
  return graphSummaryOf(data);
}
