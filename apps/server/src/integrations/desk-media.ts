import type * as T from "@vanr/contract";
import {
  type ChannelStatusEvent,
  detectAutomatedChannelReason,
  extractWhatsAppReplyToId,
  isTruthyChannelFlag,
  parseWhatsAppStatusEvents,
} from "../desk/channel-parse";
import { badRequest, HttpError } from "../http";
import { checkServerUrl, type NetPolicy, raceSignal } from "./net";

export const MAX_TEXT = 16_000;
const MAX_ATTACHMENTS = 10;
const MIME_TOKEN = /^[A-Za-z0-9!#$&^_.+-]+$/;

const hasControlChars = (value: string): boolean => {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
};
const stripControlChars = (value: string): string => {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 127) out += ch;
  }
  return out;
};

export const rec = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
export const str = (v: unknown) =>
  typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
const firstStr = (...values: unknown[]): string => {
  for (const value of values) {
    const text = str(value);
    if (text) return text;
  }
  return "";
};
export const safeHttpUrl = (raw: string): string | undefined => {
  const value = raw.trim();
  if (!value || value.length > 2000 || hasControlChars(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  url.hash = "";
  const out = url.toString();
  return out.length <= 2000 ? out : undefined;
};

export type DeskMediaAttachment = T.DeskAttachment;
export interface InboundEvent {
  externalMessageId: string;
  senderId: string;
  senderName: string | null;
  chatId: string | null;
  accountRef: string | null;
  recipientId?: string | null;
  isGroup: boolean;
  text: string;
  attachments?: DeskMediaAttachment[];
  fromMe?: boolean;
  wasSentByApi?: boolean;
  replyToExternalMessageId?: string;
  automatedReason?: string | null;
}
export type InboundParse =
  | { kind: "messages"; events: InboundEvent[]; statuses?: ChannelStatusEvent[] }
  | { kind: "statuses"; statuses: ChannelStatusEvent[] }
  | { kind: "ignore"; reason: string }
  | { kind: "invalid"; message: string };

export type OutboundProvider = Exclude<T.DeskProvider, "email_imap">;
export interface OutboundRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

export type MediaKind = "image" | "audio" | "video" | "document";
export const normalizeKind = (raw: string): MediaKind => {
  const k = raw.trim().toLowerCase();
  if (k === "image" || k === "photo" || k === "picture" || k === "sticker") return "image";
  if (k === "audio" || k === "voice") return "audio";
  if (k === "video") return "video";
  return "document";
};
const cleanName = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined;
  let out = "";
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    out += code < 32 || code === 127 ? " " : ch;
  }
  const base = out.split(/[/\\]/).pop()?.trim() ?? "";
  if (!base || base === "." || base === "..") return undefined;
  return base.slice(0, 200) || undefined;
};
const cleanId = (raw: string): string | undefined => {
  const clean = stripControlChars(raw).trim().slice(0, 200);
  return clean || undefined;
};
const cleanMimeType = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined;
  const clean = stripControlChars(raw).trim();
  const base = clean.split(";")[0]?.trim() ?? "";
  const [type, subtype, ...rest] = base.split("/");
  if (rest.length !== 0 || !type || !subtype) return undefined;
  if (type.length > 127 || subtype.length > 127) return undefined;
  if (!MIME_TOKEN.test(type) || !MIME_TOKEN.test(subtype)) return undefined;
  const out = `${type}/${subtype}`;
  return out.length <= 120 ? out : undefined;
};

export function attachmentSummary(attachments: readonly T.DeskAttachment[] | null | undefined): string {
  return (attachments ?? []).map((a) => (a.name ? `[${a.kind}: ${a.name}]` : `[${a.kind}]`)).join(" ");
}

export async function validateAttachmentUrl(
  raw: string | undefined,
  policy: NetPolicy,
  signal?: AbortSignal,
): Promise<string> {
  if (typeof raw !== "string")
    throw new HttpError(400, "invalid_url", "Attachment URL is required", { field: "attachments" });
  const value = raw.trim();
  if (!value || hasControlChars(value))
    throw new HttpError(400, "invalid_url", "That is not a valid address", { field: "attachments" });
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const url = await raceSignal(
    checkServerUrl(value, policy.allowPrivate, policy.resolve, policy.allowPlaintext),
    signal,
  );
  if (url.protocol !== "https:" && !(policy.allowPlaintext && url.protocol === "http:"))
    throw new HttpError(400, "invalid_url", "Use an https:// address", { field: "attachments" });
  url.hash = "";
  return url.toString();
}

const MIME_EXT: Record<string, string> = { plain: "txt", jpeg: "jpg" };
function extensionOf(name: string | undefined, mimeType: string | undefined, url: string): string {
  const ext = (value: string | undefined) =>
    value && /^[A-Za-z0-9]{1,12}$/.test(value) ? value.toLowerCase() : "";
  const fromName = ext(name?.match(/\.([A-Za-z0-9]{1,12})$/)?.[1]);
  if (fromName) return fromName;
  const fromUrl = ext(new URL(url).pathname.match(/\.([A-Za-z0-9]{1,12})$/)?.[1]);
  if (fromUrl) return fromUrl;
  const rawMime = mimeType
    ?.split("/")[1]
    ?.split(";")[0]
    ?.replace(/[^A-Za-z0-9]/g, "")
    .toLowerCase();
  const fromMime = ext(rawMime ? (MIME_EXT[rawMime] ?? rawMime) : undefined);
  return fromMime || "bin";
}

export interface ProviderSendInput {
  provider: OutboundProvider;
  baseUrl: string | null;
  accountRef: string | null;
  apiToken: string;
  clientToken?: string;
  target: string;
  text: string;
  attachments?: readonly T.DeskAttachment[];
  policy: NetPolicy;
  signal?: AbortSignal;
}

export async function buildProviderSendRequests(input: ProviderSendInput): Promise<OutboundRequest[]> {
  const text = input.text.trim();
  const rawAttachments = input.attachments ?? [];
  if (!text && rawAttachments.length === 0) throw badRequest("Empty message");
  if (rawAttachments.length > MAX_ATTACHMENTS)
    throw badRequest("Too many attachments", { field: "attachments" });
  const media: Array<{ kind: MediaKind; url: string; name?: string; mimeType?: string }> = [];
  for (const a of rawAttachments) {
    const name = cleanName(a.name);
    const mimeType = cleanMimeType(a.mimeType);
    media.push({
      kind: normalizeKind(a.kind),
      url: await validateAttachmentUrl(a.url, input.policy, input.signal),
      ...(name ? { name } : {}),
      ...(mimeType ? { mimeType } : {}),
    });
  }
  const base = (input.baseUrl ?? "").replace(/\/+$/, "");
  const headers: Record<string, string> = { accept: "application/json" };
  const target = input.target;

  if (input.provider === "whatsapp_cloud") {
    headers.authorization = `Bearer ${input.apiToken}`;
    const url = `${base}/${encodeURIComponent(input.accountRef ?? "")}/messages`;
    const textPayload = {
      url,
      headers,
      body: {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: target,
        type: "text",
        text: { body: text },
      },
    };
    if (media.length === 0) return [textPayload];
    const canCaption = Boolean(text) && media[0]?.kind !== "audio" && text.length <= 1024;
    const out: OutboundRequest[] = text && !canCaption ? [textPayload] : [];
    for (const [i, m] of media.entries()) {
      const payload: Record<string, unknown> = { link: m.url };
      if (i === 0 && canCaption) payload.caption = text;
      if (m.kind === "document" && m.name) payload.filename = m.name;
      out.push({
        url,
        headers,
        body: {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: target,
          type: m.kind,
          [m.kind]: payload,
        },
      });
    }
    return out;
  }

  if (input.provider === "messenger_meta" || input.provider === "instagram_meta") {
    if (input.provider === "instagram_meta" && media.some((m) => m.kind === "document"))
      throw badRequest("Instagram attachments must be image, audio or video", { field: "attachments" });
    headers.authorization = `Bearer ${input.apiToken}`;
    const url = `${base}/${encodeURIComponent(input.accountRef ?? "")}/messages`;
    const wrap = (message: unknown) => ({
      ...(input.provider === "messenger_meta" ? { messaging_type: "RESPONSE" } : {}),
      recipient: { id: target },
      message,
    });
    const out: OutboundRequest[] = [];
    if (text) out.push({ url, headers, body: wrap({ text }) });
    for (const m of media) {
      out.push({
        url,
        headers,
        body: wrap({
          attachment: {
            type: m.kind === "document" ? "file" : m.kind,
            payload: { url: m.url, is_reusable: true },
          },
        }),
      });
    }
    return out;
  }

  if (input.provider === "uazapi") {
    headers.token = input.apiToken;
    if (media.length === 0) return [{ url: `${base}/send/text`, headers, body: { number: target, text } }];
    const canCaption = Boolean(text) && media[0]?.kind !== "audio" && text.length <= 1024;
    const out: OutboundRequest[] =
      text && !canCaption ? [{ url: `${base}/send/text`, headers, body: { number: target, text } }] : [];
    for (const [i, m] of media.entries()) {
      out.push({
        url: `${base}/send/media`,
        headers,
        body: {
          number: target,
          type: m.kind,
          file: m.url,
          ...(m.kind === "document" && m.name ? { docName: m.name } : {}),
          ...(i === 0 && canCaption ? { text } : {}),
        },
      });
    }
    return out;
  }

  if (!input.accountRef || !input.apiToken)
    throw badRequest("Z-API bridge is missing accountRef or apiToken");
  headers["client-token"] = input.clientToken || input.apiToken;
  const z = `${base}/instances/${encodeURIComponent(input.accountRef)}/token/${encodeURIComponent(input.apiToken)}`;
  if (media.length === 0) return [{ url: `${z}/send-text`, headers, body: { phone: target, message: text } }];
  const canCaption = Boolean(text) && media[0]?.kind !== "audio" && text.length <= 1024;
  const zOut: OutboundRequest[] =
    text && !canCaption ? [{ url: `${z}/send-text`, headers, body: { phone: target, message: text } }] : [];
  for (const [i, m] of media.entries()) {
    const caption = i === 0 && canCaption ? { caption: text } : {};
    if (m.kind === "image")
      zOut.push({
        url: `${z}/send-image`,
        headers,
        body: { phone: target, image: m.url, ...caption },
      });
    else if (m.kind === "audio")
      zOut.push({
        url: `${z}/send-audio`,
        headers,
        body: { phone: target, audio: m.url, ...caption },
      });
    else if (m.kind === "video")
      zOut.push({
        url: `${z}/send-video`,
        headers,
        body: { phone: target, video: m.url, ...caption },
      });
    else {
      const ext = extensionOf(m.name, m.mimeType, m.url);
      zOut.push({
        url: `${z}/send-document/${ext}`,
        headers,
        body: {
          phone: target,
          document: m.url,
          ...(m.name ? { fileName: m.name } : {}),
          ...caption,
        },
      });
    }
  }
  return zOut;
}

function numberField(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function mediaAttachment(
  kind: string,
  block: Record<string, unknown>,
): { attachment: DeskMediaAttachment; caption: string } | null {
  const id = cleanId(
    str(block.id ?? block.mediaId ?? block.media_id ?? block.fileId ?? block.file_id ?? block[`${kind}Id`]),
  );
  const url = safeHttpUrl(
    str(
      block.url ??
        block.URL ??
        block.link ??
        block.mediaUrl ??
        block.media_url ??
        block.fileUrl ??
        block.fileURL ??
        block.file_url ??
        block.downloadUrl ??
        block.download_url ??
        block[`${kind}Url`] ??
        block[`${kind}_url`] ??
        block.file,
    ),
  );
  const name = cleanName(
    str(block.filename ?? block.fileName ?? block.file_name ?? block.name ?? block.title),
  );
  const typeField = str(block.type);
  const rawMime = str(
    block.mimeType ?? block.mimetype ?? block.mime_type ?? block.contentType ?? block.content_type,
  );
  const mimeType = cleanMimeType(rawMime) ?? cleanMimeType(typeField);
  const size = numberField(block.size ?? block.fileSize ?? block.file_size ?? block.fileLength);
  const caption = str(block.caption ?? block.text ?? block.message).slice(0, MAX_TEXT);
  if (!id && !url && !name && !mimeType) return null;
  const attachment: DeskMediaAttachment = {
    kind,
    ...(name ? { name } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(url ? { url } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(id ? { id } : {}),
  };
  return { attachment, caption };
}

const MEDIA_KINDS = ["image", "audio", "voice", "document", "video", "sticker"] as const;
const MEDIA_MESSAGE_TYPE = /image|photo|audio|voice|ptt|video|document|sticker/i;
const mediaUrlOf = (block: Record<string, unknown>): string | undefined => {
  const values: unknown[] = [
    block.url,
    block.URL,
    block.link,
    block.mediaUrl,
    block.media_url,
    block.fileUrl,
    block.fileURL,
    block.file_url,
    block.downloadUrl,
    block.download_url,
    block.file,
  ];
  for (const kind of MEDIA_KINDS) values.push(block[`${kind}Url`], block[`${kind}_url`]);
  return safeHttpUrl(firstStr(...values));
};
const kindFromHint = (hint: string, mime: string): string => {
  const value = `${hint} ${mime}`.toLowerCase();
  if (value.includes("sticker")) return "sticker";
  if (value.includes("image") || value.includes("photo")) return "image";
  if (value.includes("audio") || value.includes("voice") || value.includes("ptt")) return "audio";
  if (value.includes("video")) return "video";
  return "document";
};

function collectMedia(sources: Record<string, unknown>[]): {
  attachments: DeskMediaAttachment[];
  caption: string;
} {
  for (const source of sources) {
    const attachments: DeskMediaAttachment[] = [];
    let caption = "";
    for (const kind of MEDIA_KINDS) {
      const raw = source[kind];
      const block = typeof raw === "string" ? { url: raw } : rec(raw);
      if (!block) continue;
      const parsed = mediaAttachment(kind, block);
      if (!parsed) continue;
      if (!caption && parsed.caption) caption = parsed.caption;
      attachments.push(parsed.attachment);
      if (attachments.length >= MAX_ATTACHMENTS) break;
    }
    if (attachments.length) return { attachments, caption };
    const rawMedia = source.media;
    if (typeof rawMedia === "string" && rawMedia.trim()) {
      const url = safeHttpUrl(rawMedia.trim());
      if (url) {
        const hint = firstStr(source.mediaType, source.messageType, source.kind, source.type);
        return { attachments: [{ kind: kindFromHint(hint, ""), url }], caption: "" };
      }
    }
    const media = rec(rawMedia);
    if (media) {
      const hint = firstStr(media.kind, media.type, source.mediaType, source.messageType, source.kind);
      const mime = firstStr(media.mimeType, media.mimetype, media.mime_type, source.mimeType);
      const parsed = mediaAttachment(kindFromHint(hint, mime), media);
      if (parsed) return { attachments: [parsed.attachment], caption: parsed.caption };
    }
    const content = rec(source.content);
    if (content) {
      const hint = firstStr(source.mediaType, source.messageType, content.mediaType, content.kind);
      const mime = firstStr(content.mimeType, content.mimetype, content.mime_type, source.mimeType);
      const mediaType = firstStr(source.mediaType, content.mediaType);
      const messageType = firstStr(source.messageType, content.messageType);
      const hasMediaSignal =
        Boolean(mediaUrlOf(content)) ||
        Boolean(cleanMimeType(mime)) ||
        Boolean(mediaType) ||
        MEDIA_MESSAGE_TYPE.test(messageType);
      if (hasMediaSignal) {
        const parsed = mediaAttachment(kindFromHint(hint, mime), content);
        if (parsed) return { attachments: [parsed.attachment], caption: parsed.caption };
      }
    }
    const flatUrl = safeHttpUrl(firstStr(source.fileURL, source.fileUrl, source.mediaUrl));
    if (flatUrl) {
      const hint = firstStr(source.mediaType, source.messageType, source.kind, source.type);
      const mime = firstStr(
        source.mimeType,
        source.mimetype,
        source.mime_type,
        source.contentType,
        source.content_type,
      );
      const parsed = mediaAttachment(kindFromHint(hint, mime), { ...source, url: flatUrl });
      if (parsed) return { attachments: [parsed.attachment], caption: parsed.caption };
    }
  }
  return { attachments: [], caption: "" };
}

export function parseWhatsAppPayload(provider: T.DeskProvider, p: Record<string, unknown>): InboundParse {
  if (provider === "whatsapp_cloud") {
    if (str(p.object) !== "whatsapp_business_account")
      return {
        kind: "invalid",
        message: 'Unexpected Meta webhook object (expected "whatsapp_business_account")',
      };
    if (!Array.isArray(p.entry)) return { kind: "invalid", message: "Missing Meta entry array" };
    const events: InboundEvent[] = [];
    const statuses = parseWhatsAppStatusEvents("whatsapp_cloud", p);
    let sawStatus = statuses.length > 0;
    for (const e of p.entry) {
      const chs = rec(e)?.changes;
      for (const ch of Array.isArray(chs) ? chs : []) {
        const val = rec(rec(ch)?.value);
        if (!val) continue;
        if (Array.isArray(val.statuses) && val.statuses.length) sawStatus = true;
        const phoneId = str(rec(val.metadata)?.phone_number_id) || null;
        const names = new Map<string, string>();
        for (const c of Array.isArray(val.contacts) ? val.contacts : []) {
          const waId = str(rec(c)?.wa_id);
          const nm = str(rec(rec(c)?.profile)?.name);
          if (waId && nm) names.set(waId, nm);
        }
        for (const m of Array.isArray(val.messages) ? val.messages : []) {
          const msg = rec(m);
          if (!msg) continue;
          const id = str(msg.id);
          const from = str(msg.from);
          const t = str(msg.type) || "text";
          const block = Object.hasOwn(msg, t) ? rec(msg[t]) : null;
          let attachments: DeskMediaAttachment[] = [];
          let mediaCaption = "";
          if ((MEDIA_KINDS as readonly string[]).includes(t) && block) {
            const parsed = mediaAttachment(t, block);
            if (parsed) {
              attachments = [parsed.attachment];
              mediaCaption = parsed.caption;
            }
          }
          const text = str(
            t === "text" ? block?.body : mediaCaption || block?.caption || rec(msg.button)?.text,
          ).slice(0, MAX_TEXT);
          if (!id || !from)
            return { kind: "invalid", message: "Missing WhatsApp Cloud message id or sender" };
          if (!text && attachments.length === 0) continue;
          const replyToExternalMessageId = cleanId(str(rec(msg.context)?.id));
          events.push({
            externalMessageId: id,
            senderId: from,
            senderName: names.get(from) ?? null,
            chatId: from,
            accountRef: phoneId,
            isGroup: false,
            text,
            ...(attachments.length ? { attachments } : {}),
            ...(replyToExternalMessageId ? { replyToExternalMessageId } : {}),
          });
        }
      }
    }
    if (events.length) {
      return { kind: "messages", events, ...(statuses.length ? { statuses } : {}) };
    }
    if (statuses.length) {
      return { kind: "statuses", statuses };
    }
    return { kind: "ignore", reason: sawStatus ? "status_callback" : "no_messages" };
  }

  if (provider === "uazapi") {
    const statusEvents = parseWhatsAppStatusEvents("uazapi", p);
    if (statusEvents.length > 0) return { kind: "statuses", statuses: statusEvents };
    const m = rec(p.message) ?? rec(p.data) ?? p;
    const ev = str(p.EventType ?? p.event ?? p.type).toLowerCase();
    if (
      ev &&
      ![
        "messages",
        "message",
        "messages.upsert",
        "message_received",
        "received",
        "message_sent",
        "sent",
      ].includes(ev)
    ) {
      return { kind: "ignore", reason: "unsupported_event" };
    }
    const fromMe = isTruthyChannelFlag(m.fromMe, m.from_me, p.fromMe, p.from_me, rec(m.key)?.fromMe);
    const wasSentByApi = isTruthyChannelFlag(
      m.wasSentByApi,
      m.was_sent_by_api,
      m.fromApi,
      m.from_api,
      p.wasSentByApi,
      p.was_sent_by_api,
      p.fromApi,
      p.from_api,
    );
    const chatId = str(m.chatid ?? m.chatId ?? p.chatid ?? p.chatId ?? rec(m.key)?.remoteJid) || null;
    const automatedReason = detectAutomatedChannelReason([m, p], chatId);
    if (automatedReason && !wasSentByApi) return { kind: "ignore", reason: automatedReason };
    const id = str(m.messageid ?? m.messageId ?? rec(m.key)?.id ?? m.id ?? p.id);
    if (!id) return { kind: "invalid", message: "Missing UAZAPI message id" };
    const media = collectMedia([m, p]);
    const text = (firstStr(m.text, m.content, m.body, p.text, p.body) || media.caption).slice(0, MAX_TEXT);
    if (!text && media.attachments.length === 0) return { kind: "ignore", reason: "empty_text" };
    const senderId = str(
      fromMe
        ? (chatId ?? m.recipient ?? m.phone ?? p.phone ?? m.sender ?? p.from)
        : (m.sender ?? m.participant ?? m.phone ?? p.phone ?? p.from ?? chatId),
    );
    if (!senderId) return { kind: "invalid", message: "Missing UAZAPI sender" };
    const isGroup = Boolean(
      m.isGroup || m.is_group || p.isGroup || /@g\.us$/i.test(chatId ?? "") || /@g\.us$/i.test(senderId),
    );
    const replyToExternalMessageId = extractWhatsAppReplyToId("uazapi", m, p);
    return {
      kind: "messages",
      events: [
        {
          externalMessageId: id,
          senderId,
          senderName: str(m.senderName ?? m.pushName ?? p.senderName) || null,
          chatId,
          accountRef: str(p.instanceId ?? p.instance_id) || null,
          isGroup,
          text,
          ...(media.attachments.length ? { attachments: media.attachments } : {}),
          ...(fromMe || wasSentByApi ? { fromMe: true } : {}),
          ...(wasSentByApi ? { wasSentByApi: true } : {}),
          ...(replyToExternalMessageId ? { replyToExternalMessageId } : {}),
          ...(automatedReason ? { automatedReason } : {}),
        },
      ],
    };
  }

  if (provider !== "zapi") return { kind: "invalid", message: "Unsupported WhatsApp webhook provider" };
  const zStatuses = parseWhatsAppStatusEvents("zapi", p);
  if (zStatuses.length > 0) return { kind: "statuses", statuses: zStatuses };
  const zType = str(p.type);
  if (zType && zType !== "ReceivedCallback" && zType !== "SentCallback")
    return { kind: "ignore", reason: "unsupported_event" };
  const fromMe = isTruthyChannelFlag(p.fromMe, p.from_me) || zType === "SentCallback";
  const wasSentByApi = isTruthyChannelFlag(p.fromApi, p.from_api, p.wasSentByApi, p.was_sent_by_api);
  const chatId = str(p.chatId ?? p.phone ?? p.from) || null;
  const automatedReason = detectAutomatedChannelReason([p], chatId);
  if (automatedReason && !wasSentByApi) return { kind: "ignore", reason: automatedReason };
  const id = str(p.messageId ?? p.zaapId ?? p.id);
  if (!id) return { kind: "invalid", message: "Missing Z-API message id" };
  const media = collectMedia([p]);
  const text = (str(rec(p.text)?.message ?? p.text ?? p.body) || media.caption).slice(0, MAX_TEXT);
  if (!text && media.attachments.length === 0) return { kind: "ignore", reason: "empty_text" };
  const isGroup = Boolean(
    p.isGroup || /(?:@g\.us|-group)$/i.test(chatId ?? "") || /(?:@g\.us|-group)$/i.test(str(p.phone)),
  );
  const senderId = str(
    isGroup ? (p.participantPhone ?? p.senderPhone ?? p.phone) : (p.phone ?? p.participantPhone ?? p.from),
  );
  if (!senderId) return { kind: "invalid", message: "Missing Z-API sender" };
  const replyToExternalMessageId = extractWhatsAppReplyToId("zapi", p, p);
  return {
    kind: "messages",
    events: [
      {
        externalMessageId: id,
        senderId,
        senderName: str(p.senderName ?? p.chatName) || null,
        chatId,
        accountRef: str(p.instanceId ?? p.instance_id) || null,
        isGroup,
        text,
        ...(media.attachments.length ? { attachments: media.attachments } : {}),
        ...(fromMe || wasSentByApi ? { fromMe: true } : {}),
        ...(wasSentByApi ? { wasSentByApi: true } : {}),
        ...(replyToExternalMessageId ? { replyToExternalMessageId } : {}),
        ...(automatedReason ? { automatedReason } : {}),
      },
    ],
  };
}
