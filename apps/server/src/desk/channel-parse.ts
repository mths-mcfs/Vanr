import type * as T from "@vanr/contract";
import {
  type DeskMediaAttachment,
  type InboundEvent,
  type InboundParse,
  MAX_TEXT,
  rec,
  safeHttpUrl,
  str,
} from "../integrations/desk-media";
import { outsideText } from "../integrations/outside-text";

export type ChannelDeliveryStatus = "sent" | "delivered" | "read" | "failed";

export interface ChannelStatusEvent {
  providerMessageId: string;
  status: ChannelDeliveryStatus;
  error?: string | null;
  accountRef?: string | null;
  recipientId?: string | null;
}

const MAX_PROVIDER_ID_LEN = 200;

export function sanitizeProviderId(raw: unknown): string | null {
  const value = str(raw);
  if (!value) return null;
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 127) out += ch;
  }
  const trimmed = out.trim().slice(0, MAX_PROVIDER_ID_LEN);
  return trimmed || null;
}

export function extractProviderMessageId(provider: T.DeskProvider, rawBody: string): string | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const root = rec(parsed);
  if (!root) return null;

  if (provider === "whatsapp_cloud") {
    const list = Array.isArray(root.messages) ? root.messages : [];
    for (const item of list) {
      const id = sanitizeProviderId(rec(item)?.id);
      if (id) return id;
    }
    return sanitizeProviderId(root.id);
  }

  if (provider === "instagram_meta" || provider === "messenger_meta") {
    return sanitizeProviderId(root.message_id ?? root.messageId ?? root.id);
  }

  if (provider === "uazapi") {
    const data = rec(root.data);
    const msg = rec(root.message);
    return sanitizeProviderId(
      root.messageid ??
        root.messageId ??
        rec(root.key)?.id ??
        msg?.messageid ??
        msg?.messageId ??
        rec(msg?.key)?.id ??
        msg?.id ??
        data?.messageid ??
        data?.messageId ??
        rec(data?.key)?.id ??
        data?.id ??
        root.id,
    );
  }

  if (provider === "zapi") {
    const data = rec(root.data);
    return sanitizeProviderId(
      root.messageId ?? root.id ?? root.zaapId ?? data?.messageId ?? data?.id ?? data?.zaapId,
    );
  }

  if (provider === "plugin_adapter") {
    const data = rec(root.data);
    const result = rec(root.result);
    return sanitizeProviderId(
      root.providerMessageId ??
        root.provider_message_id ??
        root.messageId ??
        root.message_id ??
        data?.providerMessageId ??
        data?.messageId ??
        data?.message_id ??
        data?.id ??
        result?.messageId ??
        result?.message_id ??
        result?.id ??
        root.id,
    );
  }

  return sanitizeProviderId(root.messageId ?? root.id);
}

function normalizeStatusError(raw: unknown): string {
  if (typeof raw === "string") {
    const cleaned = outsideText(raw, []).trim();
    return cleaned.slice(0, 300) || "channel_delivery_failed";
  }
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      const obj = rec(item);
      if (!obj) continue;
      const code = str(obj.code);
      const title = str(obj.title ?? obj.message ?? rec(obj.error_data)?.details);
      if (code && title) parts.push(`${code}: ${title}`);
      else if (title) parts.push(title);
      else if (code) parts.push(`error_${code}`);
    }
    const joined = outsideText(parts.join("; "), []).trim();
    return joined.slice(0, 300) || "channel_delivery_failed";
  }
  const obj = rec(raw);
  if (obj) {
    const text = str(obj.message ?? obj.title ?? obj.error ?? obj.reason ?? obj.details);
    if (text) return outsideText(text, []).trim().slice(0, 300) || "channel_delivery_failed";
  }
  return "channel_delivery_failed";
}

function mapRawChannelStatus(raw: unknown): ChannelDeliveryStatus | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw === 0) return "failed";
    if (raw === 2) return "sent";
    if (raw === 3) return "delivered";
    if (raw === 4 || raw === 5) return "read";
    return null;
  }
  const s = str(raw).toLowerCase();
  if (!s) return null;
  if (s === "0" || s === "failed" || s === "error" || s === "undelivered" || s === "rejected") {
    return "failed";
  }
  if (s === "2" || s === "sent" || s === "server_ack" || s === "ack_server") return "sent";
  if (s === "3" || s === "delivered" || s === "delivery_ack" || s === "received" || s === "ack_device") {
    return "delivered";
  }
  if (
    s === "4" ||
    s === "5" ||
    s === "read" ||
    s === "played" ||
    s === "read_ack" ||
    s === "viewed" ||
    s === "seen"
  ) {
    return "read";
  }
  return null;
}

export function parseWhatsAppStatusEvents(
  provider: T.DeskProvider,
  p: Record<string, unknown>,
): ChannelStatusEvent[] {
  const out: ChannelStatusEvent[] = [];

  if (provider === "whatsapp_cloud") {
    if (str(p.object) !== "whatsapp_business_account" || !Array.isArray(p.entry)) return out;
    for (const e of p.entry) {
      const changes = rec(e)?.changes;
      for (const ch of Array.isArray(changes) ? changes : []) {
        const val = rec(rec(ch)?.value);
        if (!val || !Array.isArray(val.statuses)) continue;
        const phoneId = str(rec(val.metadata)?.phone_number_id) || null;
        for (const rawSt of val.statuses) {
          const st = rec(rawSt);
          if (!st) continue;
          const id = sanitizeProviderId(st.id);
          const status = mapRawChannelStatus(st.status);
          if (!id || !status) continue;
          out.push({
            providerMessageId: id,
            status,
            ...(status === "failed" ? { error: normalizeStatusError(st.errors ?? st.error) } : {}),
            accountRef: phoneId,
            recipientId: str(st.recipient_id) || null,
          });
        }
      }
    }
    return out;
  }

  if (provider === "uazapi") {
    const ev = str(p.EventType ?? p.event ?? p.type).toLowerCase();
    const isStatusEvent = [
      "messages_update",
      "messages.update",
      "message.update",
      "message_ack",
      "ack",
      "status",
      "delivery",
      "read",
    ].includes(ev);
    if (!isStatusEvent) return out;
    const accountRef = str(p.instanceId ?? p.instance_id ?? p.instance ?? p.instanceName) || null;
    const list: Record<string, unknown>[] = [];
    for (const candidate of [p.statuses, p.updates, p.data]) {
      if (Array.isArray(candidate)) {
        for (const item of candidate) {
          const obj = rec(item);
          if (obj) list.push(obj);
        }
      }
    }
    if (list.length === 0) {
      list.push(rec(p.message) ?? rec(p.data) ?? rec(p.update) ?? p);
    }
    for (const item of list) {
      const nested = rec(item.update) ?? rec(item.data) ?? item;
      const id = sanitizeProviderId(
        item.messageid ??
          item.messageId ??
          rec(item.key)?.id ??
          nested.messageid ??
          nested.messageId ??
          item.id ??
          p.messageid ??
          p.messageId ??
          p.id,
      );
      const rawStatus =
        nested.status ??
        nested.ack ??
        item.status ??
        item.ack ??
        p.status ??
        p.ack ??
        (ev === "read" ? "read" : null);
      const status = mapRawChannelStatus(rawStatus);
      if (!id || !status) continue;
      out.push({
        providerMessageId: id,
        status,
        ...(status === "failed"
          ? { error: normalizeStatusError(nested.error ?? nested.reason ?? item.error ?? p.error) }
          : {}),
        accountRef,
      });
    }
    return out;
  }

  if (provider === "zapi") {
    const zType = str(p.type);
    const accountRef = str(p.instanceId ?? p.instance_id) || null;
    if (zType === "MessageStatusCallback" || zType === "MessageStatus") {
      const status = mapRawChannelStatus(p.status);
      if (!status) return out;
      const rawIds = Array.isArray(p.ids) ? p.ids : [p.messageId ?? p.id ?? p.zaapId];
      for (const rawId of rawIds) {
        const id = sanitizeProviderId(rawId);
        if (!id) continue;
        out.push({
          providerMessageId: id,
          status,
          ...(status === "failed" ? { error: normalizeStatusError(p.error ?? p.reason) } : {}),
          accountRef,
          recipientId: str(p.phone ?? p.chatId) || null,
        });
      }
      return out;
    }
    if (zType === "DeliveryCallback") {
      const id = sanitizeProviderId(p.messageId ?? p.id ?? p.zaapId);
      if (!id) return out;
      const hasError = Boolean(p.error ?? p.errorMessage);
      out.push({
        providerMessageId: id,
        status: hasError ? "failed" : "sent",
        ...(hasError ? { error: normalizeStatusError(p.error ?? p.errorMessage) } : {}),
        accountRef,
        recipientId: str(p.phone ?? p.chatId) || null,
      });
    }
  }

  return out;
}

const AUTOMATED_BOOL_KEYS: readonly [string, string][] = [
  ["isAutoReply", "auto_reply"],
  ["autoReply", "auto_reply"],
  ["is_auto_reply", "auto_reply"],
  ["auto_reply", "auto_reply"],
  ["isBusinessAutoReply", "business_auto_reply"],
  ["is_business_auto_reply", "business_auto_reply"],
  ["isGreeting", "auto_greeting"],
  ["is_greeting", "auto_greeting"],
  ["greetingMessage", "auto_greeting"],
  ["isAwayMessage", "away_message"],
  ["is_away_message", "away_message"],
  ["awayMessage", "away_message"],
  ["fromBot", "from_bot"],
  ["from_bot", "from_bot"],
  ["isBot", "from_bot"],
  ["is_bot", "from_bot"],
  ["isAutomated", "channel_automated"],
  ["is_automated", "channel_automated"],
  ["isStatusReply", "status_reply"],
  ["is_status_reply", "status_reply"],
  ["broadcast", "broadcast"],
  ["isBroadcast", "broadcast"],
  ["is_broadcast", "broadcast"],
  ["newsletter", "newsletter"],
  ["isNewsletter", "newsletter"],
  ["is_newsletter", "newsletter"],
];

const AUTOMATED_TYPE_TOKENS = new Set([
  "auto_reply",
  "autoreply",
  "greeting",
  "auto_greeting",
  "away",
  "away_message",
  "business_auto_reply",
  "automated_greeting",
  "status_reply",
  "broadcast",
  "newsletter",
]);

export const isTruthyChannelFlag = (...values: unknown[]): boolean =>
  values.some((v) => v === true || v === 1 || v === "true" || v === "1");

export function parseTriStateChannelFlag(...values: unknown[]): boolean | undefined {
  for (const v of values) {
    if (v === undefined || v === null) continue;
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    if (typeof v === "string") {
      const s = v.trim().toLowerCase();
      if (s === "true" || s === "1" || s === "yes") return true;
      if (s === "false" || s === "0" || s === "no") return false;
    }
  }
  return undefined;
}

export function parseWhatsAppGatewayMeta(
  provider: "uazapi" | "zapi",
  m: Record<string, unknown>,
  p: Record<string, unknown>,
  zType?: string,
): {
  fromMe?: boolean;
  wasSentByApi: boolean;
  chatId: string | null;
  automatedReason: string | null;
  replyToExternalMessageId?: string;
} {
  const fromMe =
    provider === "uazapi"
      ? parseTriStateChannelFlag(m.fromMe, m.from_me, p.fromMe, p.from_me, rec(m.key)?.fromMe)
      : (parseTriStateChannelFlag(p.fromMe, p.from_me) ?? (zType === "SentCallback" ? true : undefined));
  const wasSentByApi =
    provider === "uazapi"
      ? isTruthyChannelFlag(
          m.wasSentByApi,
          m.was_sent_by_api,
          m.fromApi,
          m.from_api,
          p.wasSentByApi,
          p.was_sent_by_api,
          p.fromApi,
          p.from_api,
        )
      : isTruthyChannelFlag(p.fromApi, p.from_api, p.wasSentByApi, p.was_sent_by_api);
  const chatId =
    provider === "uazapi"
      ? str(m.chatid ?? m.chatId ?? p.chatid ?? p.chatId ?? rec(m.key)?.remoteJid) || null
      : str(p.chatId ?? p.phone ?? p.from) || null;
  const automatedReason = detectAutomatedChannelReason(provider === "uazapi" ? [m, p] : [p], chatId);
  const replyToExternalMessageId = extractWhatsAppReplyToId(provider, m, p);
  return {
    ...(fromMe !== undefined ? { fromMe } : {}),
    wasSentByApi,
    chatId,
    automatedReason,
    ...(replyToExternalMessageId ? { replyToExternalMessageId } : {}),
  };
}

export function detectAutomatedChannelReason(
  sources: readonly (Record<string, unknown> | null | undefined)[],
  chatId?: string | null,
): string | null {
  const jid = (chatId ?? "").trim().toLowerCase();
  if (jid === "status@broadcast" || jid.endsWith("@broadcast")) return "broadcast";
  if (jid.endsWith("@newsletter")) return "newsletter";

  for (const src of sources) {
    if (!src) continue;
    const nested = [src, rec(src.contextInfo), rec(src.metadata), rec(src.content)];
    for (const obj of nested) {
      if (!obj) continue;
      for (const [key, reason] of AUTOMATED_BOOL_KEYS) {
        if (isTruthyChannelFlag(obj[key])) return reason;
      }
      for (const field of ["source", "origin", "subtype", "messageSubtype", "messageType", "category"]) {
        const val = str(obj[field]).toLowerCase();
        if (val && AUTOMATED_TYPE_TOKENS.has(val)) return val;
      }
    }
  }
  return null;
}

export function normalizeComparableText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function matchesAutoGreetingPattern(
  text: string,
  patterns: readonly string[] | null | undefined,
): boolean {
  if (!patterns?.length) return false;
  const hay = normalizeComparableText(text);
  if (!hay) return false;
  for (const raw of patterns) {
    const needle = normalizeComparableText(raw);
    if (needle && hay.includes(needle)) return true;
  }
  return false;
}

export function extractWhatsAppReplyToId(
  provider: "uazapi" | "zapi",
  m: Record<string, unknown>,
  p: Record<string, unknown>,
): string | undefined {
  const candidates: unknown[] =
    provider === "zapi"
      ? (() => {
          const quoted = rec(p.quotedMessage) ?? rec(p.quotedMsg);
          return [
            p.referenceMessageId,
            p.reference_message_id,
            quoted?.messageId,
            quoted?.id,
            quoted?.stanzaId,
          ];
        })()
      : (() => {
          const quotedObj = rec(m.quoted);
          const quotedMsg = rec(m.quotedMsg) ?? rec(m.quotedMessage) ?? rec(p.quotedMsg);
          const ctx =
            rec(m.contextInfo) ??
            rec(rec(m.content)?.contextInfo) ??
            rec(rec(m.message)?.contextInfo) ??
            rec(p.contextInfo);
          return [
            quotedObj?.messageid,
            quotedObj?.messageId,
            quotedObj?.id,
            quotedObj?.stanzaId,
            typeof m.quoted === "string" ? m.quoted : undefined,
            quotedMsg?.messageid,
            quotedMsg?.messageId,
            quotedMsg?.id,
            quotedMsg?.stanzaId,
            ctx?.stanzaId,
            m.quotedMessageId,
            m.quoted_message_id,
            m.replyToMessageId,
            m.reply_to_message_id,
            p.quotedMessageId,
            p.replyToMessageId,
          ];
        })();
  for (const candidate of candidates) {
    const id = sanitizeProviderId(candidate);
    if (id) return id;
  }
  return undefined;
}

function parseMetaMessagingAttachments(raw: unknown): DeskMediaAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: DeskMediaAttachment[] = [];
  for (const item of raw) {
    const a = rec(item);
    if (!a) continue;
    const payload = rec(a.payload);
    const kind = str(a.type).slice(0, 40) || "attachment";
    const name = str(payload?.title).slice(0, 200) || undefined;
    const url = safeHttpUrl(str(payload?.url));
    out.push({ kind, ...(name ? { name } : {}), ...(url ? { url } : {}) });
    if (out.length >= 10) break;
  }
  return out;
}

export function parseMetaMessagingPayload(
  provider: "instagram_meta" | "messenger_meta",
  p: Record<string, unknown>,
): InboundParse {
  const expectedObj = provider === "instagram_meta" ? "instagram" : "page";
  if (str(p.object) !== expectedObj)
    return { kind: "invalid", message: `Unexpected Meta webhook object (expected "${expectedObj}")` };
  if (!Array.isArray(p.entry)) return { kind: "invalid", message: "Missing Meta entry array" };
  const events: InboundEvent[] = [];
  let ignoredReason: string | null = null;
  for (const e of p.entry) {
    const entry = rec(e);
    if (!entry) continue;
    const entryId = str(entry.id) || null;
    const list = Array.isArray(entry.messaging) ? entry.messaging : [];
    for (const rawItem of list) {
      const item = rec(rawItem);
      if (!item) continue;
      if (item.delivery) {
        ignoredReason ??= "delivery_receipt";
        continue;
      }
      if (item.read) {
        ignoredReason ??= "read_receipt";
        continue;
      }
      if (item.reaction) {
        ignoredReason ??= "reaction";
        continue;
      }
      const msg = rec(item.message);
      if (!msg) {
        ignoredReason ??= "non_message";
        continue;
      }
      if (msg.is_echo === true) {
        ignoredReason ??= "self_echo";
        continue;
      }
      if (msg.is_deleted === true || msg.is_unsupported === true) {
        ignoredReason ??= "non_message";
        continue;
      }
      const sender = rec(item.sender);
      const senderId = str(sender?.id);
      const recipientId = str(rec(item.recipient)?.id) || null;
      if (item.recipient !== undefined && !recipientId)
        return { kind: "invalid", message: "Invalid Meta recipient id" };
      const mid = str(msg.mid);
      if (!mid || !senderId) return { kind: "invalid", message: "Missing Meta message id or sender" };
      if (entryId && senderId === entryId) {
        ignoredReason ??= "self_echo";
        continue;
      }
      const attachments = parseMetaMessagingAttachments(msg.attachments);
      const fallback = attachments.map((a) => `[${a.kind}${a.name ? `: ${a.name}` : ""}]`).join(" ");
      const text = (str(msg.text) || fallback).slice(0, MAX_TEXT);
      if (!text) {
        ignoredReason ??= "empty_text";
        continue;
      }
      const replyToExternalMessageId = sanitizeProviderId(rec(msg.reply_to)?.mid) ?? undefined;
      events.push({
        externalMessageId: mid,
        senderId,
        senderName: str(sender?.name) || null,
        chatId: senderId,
        accountRef: entryId,
        recipientId,
        isGroup: false,
        text,
        ...(attachments.length ? { attachments } : {}),
        ...(replyToExternalMessageId ? { replyToExternalMessageId } : {}),
      });
    }
  }
  return events.length
    ? { kind: "messages", events }
    : { kind: "ignore", reason: ignoredReason ?? "no_messages" };
}
