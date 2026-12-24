// Outbound provider media requests and inbound WhatsApp media parsing for Desk bridges.
// Attachment URLs come from outside: only https (unless the installation allows plaintext), never
// credentials or a private host, are accepted before a provider request is built. Inbound media blocks
// become structured attachments and are accepted even without a caption.
import type * as T from "@vanr/contract";
import { badRequest, HttpError } from "../http";
import { checkServerUrl, type NetPolicy } from "./net";

export const MAX_TEXT = 16_000;
const MAX_ATTACHMENTS = 10;

export const rec = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
export const str = (v: unknown) =>
  typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
export const safeHttpUrl = (raw: string) => (/^https?:\/\//i.test(raw) ? raw.slice(0, 2000) : undefined);

export interface DeskMediaAttachment extends T.DeskAttachment {
  id?: string;
}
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
}
export type InboundParse =
  | { kind: "messages"; events: InboundEvent[] }
  | { kind: "ignore"; reason: string }
  | { kind: "invalid"; message: string };

export type OutboundProvider = Exclude<T.DeskProvider, "email_imap">;
export interface OutboundRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

type MediaKind = "image" | "audio" | "video" | "document";
const normalizeKind = (raw: string): MediaKind => {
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
  return out.trim().slice(0, 200) || undefined;
};

/** Fail closed on an outbound attachment URL: control characters, non-https or an internal host are rejected. */
export async function validateAttachmentUrl(raw: string | undefined, policy: NetPolicy): Promise<string> {
  if (typeof raw !== "string")
    throw new HttpError(400, "invalid_url", "Attachment URL is required", { field: "attachments" });
  const value = raw.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is rejected
  if (!value || /[\u0000-\u001f\u007f]/.test(value))
    throw new HttpError(400, "invalid_url", "That is not a valid address", { field: "attachments" });
  const url = await checkServerUrl(value, policy.allowPrivate, policy.resolve, policy.allowPlaintext);
  if (url.protocol !== "https:" && !(policy.allowPlaintext && url.protocol === "http:"))
    throw new HttpError(400, "invalid_url", "Use an https:// address", { field: "attachments" });
  url.hash = "";
  return url.toString();
}

function extensionOf(name: string | undefined, mimeType: string | undefined, url: string): string {
  const ext = (value: string | undefined) =>
    value && /^[A-Za-z0-9]{1,12}$/.test(value) ? value.toLowerCase() : "";
  const fromName = ext(name?.match(/\.([A-Za-z0-9]{1,12})$/)?.[1]);
  if (fromName) return fromName;
  const fromUrl = ext(new URL(url).pathname.match(/\.([A-Za-z0-9]{1,12})$/)?.[1]);
  if (fromUrl) return fromUrl;
  const fromMime = ext(
    mimeType
      ?.split("/")[1]
      ?.split(";")[0]
      ?.replace(/[^A-Za-z0-9]/g, ""),
  );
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
}

/** Builds every HTTP request for one outbound Desk message (caption/text and each attachment in order). */
export async function buildProviderSendRequests(input: ProviderSendInput): Promise<OutboundRequest[]> {
  const text = input.text.trim();
  const rawAttachments = input.attachments ?? [];
  if (!text && rawAttachments.length === 0) throw badRequest("Empty message");
  const media: Array<{ kind: MediaKind; url: string; name?: string; mimeType?: string }> = [];
  for (const a of rawAttachments) {
    const name = cleanName(a.name);
    media.push({
      kind: normalizeKind(a.kind),
      url: await validateAttachmentUrl(a.url, input.policy),
      ...(name ? { name } : {}),
      ...(a.mimeType?.trim() ? { mimeType: a.mimeType.trim().slice(0, 120) } : {}),
    });
  }
  const base = (input.baseUrl ?? "").replace(/\/+$/, "");
  const headers: Record<string, string> = { accept: "application/json" };
  const target = input.target;

  if (input.provider === "whatsapp_cloud") {
    headers.authorization = `Bearer ${input.apiToken}`;
    const url = `${base}/${encodeURIComponent(input.accountRef ?? "")}/messages`;
    if (media.length === 0)
      return [
        {
          url,
          headers,
          body: {
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: target,
            type: "text",
            text: { body: text },
          },
        },
      ];
    return media.map((m, i) => {
      const payload: Record<string, unknown> = { link: m.url };
      if (i === 0 && text) payload.caption = text;
      if (m.name) payload.filename = m.name;
      return {
        url,
        headers,
        body: {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: target,
          type: m.kind,
          [m.kind]: payload,
        },
      };
    });
  }

  if (input.provider === "messenger_meta" || input.provider === "instagram_meta") {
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
    return media.map((m, i) => ({
      url: `${base}/send/media`,
      headers,
      body: {
        number: target,
        type: m.kind,
        file: m.url,
        ...(i === 0 && text ? { text } : {}),
      },
    }));
  }

  if (!input.accountRef || !input.apiToken)
    throw badRequest("Z-API bridge is missing accountRef or apiToken");
  headers["client-token"] = input.clientToken || input.apiToken;
  const z = `${base}/instances/${encodeURIComponent(input.accountRef)}/token/${encodeURIComponent(input.apiToken)}`;
  if (media.length === 0) return [{ url: `${z}/send-text`, headers, body: { phone: target, message: text } }];
  return media.map((m, i) => {
    const caption = i === 0 && text ? { caption: text } : {};
    if (m.kind === "image")
      return {
        url: `${z}/send-image`,
        headers,
        body: { phone: target, image: m.url, ...caption },
      };
    if (m.kind === "audio")
      return {
        url: `${z}/send-audio`,
        headers,
        body: { phone: target, audio: m.url, ...caption },
      };
    if (m.kind === "video")
      return {
        url: `${z}/send-video`,
        headers,
        body: { phone: target, video: m.url, ...caption },
      };
    const ext = extensionOf(m.name, m.mimeType, m.url);
    return {
      url: `${z}/send-document/${ext}`,
      headers,
      body: {
        phone: target,
        document: m.url,
        ...(m.name ? { fileName: m.name } : {}),
        ...caption,
      },
    };
  });
}

function numberField(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function mediaAttachment(
  kind: string,
  block: Record<string, unknown>,
): { attachment: DeskMediaAttachment; caption: string } | null {
  const id = str(
    block.id ?? block.mediaId ?? block.media_id ?? block.fileId ?? block.file_id ?? block[`${kind}Id`],
  );
  const url = safeHttpUrl(
    str(
      block.url ??
        block.link ??
        block.mediaUrl ??
        block.media_url ??
        block.fileUrl ??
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
  const mimeType = rawMime.includes("/")
    ? rawMime.slice(0, 120)
    : typeField.includes("/")
      ? typeField.slice(0, 120)
      : undefined;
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
const kindFromHint = (hint: string, mime: string): string => {
  const value = `${hint} ${mime}`.toLowerCase();
  if (value.includes("sticker")) return "sticker";
  if (value.includes("image") || value.includes("photo")) return "image";
  if (value.includes("audio") || value.includes("voice")) return "audio";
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
        const hint = str(source.mediaType ?? source.messageType ?? source.kind ?? source.type);
        return { attachments: [{ kind: kindFromHint(hint, ""), url }], caption: "" };
      }
    }
    const media = rec(rawMedia);
    if (media) {
      const hint = str(media.kind ?? media.type ?? source.mediaType ?? source.messageType ?? source.kind);
      const mime = str(media.mimeType ?? media.mimetype ?? media.mime_type ?? source.mimeType);
      const parsed = mediaAttachment(kindFromHint(hint, mime), media);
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
    let sawStatus = false;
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
          const block = rec(msg[t]);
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
          events.push({
            externalMessageId: id,
            senderId: from,
            senderName: names.get(from) ?? null,
            chatId: from,
            accountRef: phoneId,
            isGroup: false,
            text,
            ...(attachments.length ? { attachments } : {}),
          });
        }
      }
    }
    return events.length
      ? { kind: "messages", events }
      : { kind: "ignore", reason: sawStatus ? "status_callback" : "no_messages" };
  }

  if (provider === "uazapi") {
    const m = rec(p.message) ?? rec(p.data) ?? p;
    if (m.fromMe || m.from_me || m.wasSentByApi || p.fromMe || p.wasSentByApi)
      return { kind: "ignore", reason: "self_echo" };
    const ev = str(p.EventType ?? p.event ?? p.type).toLowerCase();
    if (ev && !["messages", "message", "messages.upsert", "message_received", "received"].includes(ev))
      return { kind: "ignore", reason: "unsupported_event" };
    const id = str(m.messageid ?? m.messageId ?? m.id ?? p.id);
    if (!id) return { kind: "invalid", message: "Missing UAZAPI message id" };
    const media = collectMedia([m, p]);
    const text = (str(m.text ?? m.content ?? m.body ?? p.text ?? p.body) || media.caption).slice(0, MAX_TEXT);
    if (!text && media.attachments.length === 0) return { kind: "ignore", reason: "empty_text" };
    const chatId = str(m.chatid ?? m.chatId ?? p.chatid ?? p.chatId) || null;
    const senderId = str(m.sender ?? m.participant ?? m.phone ?? p.phone ?? p.from ?? chatId);
    if (!senderId) return { kind: "invalid", message: "Missing UAZAPI sender" };
    const isGroup = Boolean(
      m.isGroup || m.is_group || p.isGroup || /@g\.us$/i.test(chatId ?? "") || /@g\.us$/i.test(senderId),
    );
    return {
      kind: "messages",
      events: [
        {
          externalMessageId: id,
          senderId,
          senderName: str(m.senderName ?? m.pushName ?? p.senderName) || null,
          chatId,
          accountRef: null,
          isGroup,
          text,
          ...(media.attachments.length ? { attachments: media.attachments } : {}),
        },
      ],
    };
  }

  if (provider !== "zapi") return { kind: "invalid", message: "Unsupported WhatsApp webhook provider" };
  if (p.fromMe || p.fromApi || p.isStatusReply) return { kind: "ignore", reason: "self_echo" };
  const zType = str(p.type);
  if (zType && zType !== "ReceivedCallback") return { kind: "ignore", reason: "unsupported_event" };
  const id = str(p.messageId ?? p.zaapId ?? p.id);
  if (!id) return { kind: "invalid", message: "Missing Z-API message id" };
  const media = collectMedia([p]);
  const text = (str(rec(p.text)?.message ?? p.text ?? p.body) || media.caption).slice(0, MAX_TEXT);
  if (!text && media.attachments.length === 0) return { kind: "ignore", reason: "empty_text" };
  const chatId = str(p.chatId ?? p.phone ?? p.from) || null;
  const isGroup = Boolean(
    p.isGroup || /(?:@g\.us|-group)$/i.test(chatId ?? "") || /(?:@g\.us|-group)$/i.test(str(p.phone)),
  );
  const senderId = str(
    isGroup ? (p.participantPhone ?? p.senderPhone ?? p.phone) : (p.phone ?? p.participantPhone ?? p.from),
  );
  if (!senderId) return { kind: "invalid", message: "Missing Z-API sender" };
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
      },
    ],
  };
}
