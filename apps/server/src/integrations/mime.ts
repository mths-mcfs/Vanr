// Email parsing/building (RFC 5322 + MIME): sender and filename checks read raw headers to fail closed where postal-mime does not.
import { randomBytes } from "node:crypto";
import { storableText } from "@vanr/core/props";
import PostalMime, { decodeWords } from "postal-mime";
import { HttpError } from "../http";

export interface ParsedMail {
  messageId: string | null;
  /** The From header as people read it (encoded words decoded). Never a sender's address: see `fromAddress`. */
  from: string;
  fromAddress: string | null;
  to: string[];
  cc: string[];
  subject: string;
  date: string | null;
  inReplyTo: string | null;
  references: string | null;
  text: string;
  attachments: string[];
}

export interface MailInboundAttachment {
  index?: number;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  size: number;
}

export interface ParsedMailWithAttachments extends ParsedMail {
  attachmentBlobs: MailInboundAttachment[];
}

const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_ATTACHMENTS = 5;
const MIME_TOKEN = /^[A-Za-z0-9!#$&^_.+-]+$/;

function truncateUtf16(raw: string, max: number): string {
  const clean = storableText(raw);
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function normalizeInboundMimeType(raw: string | undefined): string {
  if (!raw || storableText(raw) !== raw) return "application/octet-stream";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) return "application/octet-stream";
  }
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  const slash = base.indexOf("/");
  if (slash <= 0 || slash !== base.lastIndexOf("/") || base.length > 120) {
    return "application/octet-stream";
  }
  const type = base.slice(0, slash);
  const subtype = base.slice(slash + 1);
  if (!type || !subtype || type.length > 127 || subtype.length > 127) {
    return "application/octet-stream";
  }
  if (!MIME_TOKEN.test(type) || !MIME_TOKEN.test(subtype)) return "application/octet-stream";
  if (type === "multipart" || type === "message") return "application/octet-stream";
  return base;
}

function headersOf(raw: string): Map<string, string> {
  const norm = raw.replace(/\r\n/g, "\n");
  const at = norm.indexOf("\n\n");
  const head = at === -1 ? norm : norm.slice(0, at);
  const headers = new Map<string, string>();
  let last = "";
  for (const line of head.split("\n")) {
    if (/^[ \t]/.test(line) && last) {
      headers.set(last, `${headers.get(last) ?? ""} ${line.trim()}`);
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      last = "";
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    // The first header of a name wins; a repeated one is ignored with its folded lines.
    if (headers.has(name)) {
      last = "";
      continue;
    }
    last = name;
    headers.set(name, line.slice(colon + 1).trim());
  }
  return headers;
}

function headerValues(raw: string, name: string): string[] {
  const norm = raw.replace(/\r\n/g, "\n");
  const at = norm.indexOf("\n\n");
  const head = at === -1 ? norm : norm.slice(0, at);
  const out: string[] = [];
  let current: number | null = null;
  for (const line of head.split("\n")) {
    if (/^[ \t]/.test(line)) {
      if (current !== null) out[current] = `${out[current]} ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === name) {
      out.push(line.slice(colon + 1).trim());
      current = out.length - 1;
    } else current = null;
  }
  return out;
}

type AddressToken = { kind: "atom" | "quoted"; text: string } | { kind: "special"; text: string };

/** RFC 5322 §3.2 address tokenizer; returns null on unclosed comment/quote, domain literal, or invalid char. */
function addressTokens(value: string): AddressToken[] | null {
  const tokens: AddressToken[] = [];
  let i = 0;
  while (i < value.length) {
    const ch = value[i] as string;
    if (ch === " " || ch === "\t") {
      i++;
    } else if (ch === "(") {
      let depth = 0;
      for (; i < value.length; i++) {
        const c = value[i];
        if (c === "\\") i++;
        else if (c === "(") depth++;
        else if (c === ")" && --depth === 0) break;
      }
      if (depth !== 0) return null;
      i++;
    } else if (ch === '"') {
      let text = "";
      let closed = false;
      for (i++; i < value.length; i++) {
        const c = value[i] as string;
        if (c === "\\") {
          i++;
          text += value[i] ?? "";
        } else if (c === '"') {
          closed = true;
          break;
        } else text += c;
      }
      if (!closed) return null;
      i++;
      tokens.push({ kind: "quoted", text });
    } else if ("<>:;@,.".includes(ch)) {
      tokens.push({ kind: "special", text: ch });
      i++;
    } else if (ATEXT.test(ch)) {
      let text = "";
      while (i < value.length && ATEXT.test(value[i] as string)) text += value[i++];
      tokens.push({ kind: "atom", text });
    } else return null;
  }
  return tokens;
}

const ATEXT = /[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~\u0080-\uffff]/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

function addrSpec(tokens: AddressToken[]): string | null {
  const at = tokens.findIndex((t) => t.kind === "special" && t.text === "@");
  if (at <= 0) return null;
  const local = tokens.slice(0, at);
  const domain = tokens.slice(at + 1);
  let localText: string;
  const [only] = local;
  if (local.length === 1 && only?.kind === "quoted") {
    localText = `"${only.text.replace(/(["\\])/g, "\\$1")}"`;
  } else {
    if (local.length % 2 === 0) return null;
    const parts: string[] = [];
    for (const [i, t] of local.entries()) {
      if (i % 2 === 0 ? t.kind !== "atom" : t.kind !== "special" || t.text !== ".") return null;
      if (i % 2 === 0) parts.push(t.text);
    }
    localText = parts.join(".");
    // An encoded word never belongs in an address (RFC 2047 §5): one there is a display name in disguise.
    if (localText.startsWith("=?")) return null;
  }
  if (domain.length === 0 || domain.length % 2 === 0) return null;
  const labels: string[] = [];
  for (const [i, t] of domain.entries()) {
    if (i % 2 === 0) {
      if (t.kind !== "atom" || !DOMAIN_LABEL.test(t.text)) return null;
      labels.push(t.text.toLowerCase());
    } else if (t.kind !== "special" || t.text !== ".") return null;
  }
  if (labels.length < 2) return null;
  return `${localText.toLowerCase()}@${labels.join(".")}`;
}

/** Returns the single unambiguous From address, or null (fail closed on multiple From headers, lists, groups, or malformed syntax). */
export function senderOf(raw: string): string | null {
  const values = headerValues(raw, "from");
  if (values.length !== 1) return null;
  const tokens = addressTokens(values[0] as string);
  if (!tokens || tokens.length === 0) return null;
  const open = tokens.findIndex((t) => t.kind === "special" && t.text === "<");
  if (open === -1) return addrSpec(tokens);
  const close = tokens.length - 1;
  if (tokens[close]?.kind !== "special" || tokens[close]?.text !== ">") return null;
  const name = tokens.slice(0, open);
  if (!name.every((t) => t.kind !== "special" || t.text === ".")) return null;
  const inner = tokens.slice(open + 1, close);
  if (inner.some((t) => t.kind === "special" && (t.text === "<" || t.text === ">"))) return null;
  return addrSpec(inner);
}

const BREAK = /^(br\s*\/?|\/(p|div|li|tr|h\d))$/i;
const RAW = ["script", "style"] as const;

/** Single-pass HTML-to-text (linear time); unclosed comment/script/style consume the remainder. */
export function htmlToText(html: string): string {
  // ASCII only, so the indexes stay those of `html`.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  let out = "";
  let i = 0;
  for (;;) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.startsWith("<!--", lt)) {
      const close = html.indexOf("-->", lt + 2);
      if (close === -1) break;
      i = close + 3;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) {
      out += html.slice(lt);
      break;
    }
    const raw = RAW.find(
      (name) => lower.startsWith(name, lt + 1) && /[\s/>]/.test(html[lt + 1 + name.length] ?? ""),
    );
    if (raw) {
      const close = lower.indexOf(`</${raw}`, gt);
      const end = close === -1 ? -1 : html.indexOf(">", close);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (BREAK.test(html.slice(lt + 1, gt))) out += "\n";
    i = gt + 1;
  }
  return out
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Strips path traversal and control characters from untrusted attachment names. */
export function attachmentName(raw: string | null | undefined): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
  const decoded = storableText(decodeWords(raw ?? "")).replace(/[\u0000-\u001f\u007f]/g, "");
  const base = decoded.split(/[/\\]/).pop()?.trim() ?? "";
  return base && base !== "." && base !== ".." ? base : "anexo";
}

/**
 * Only the addresses of a From/To/Cc header, one per mailbox. A display name (quoted or not) or a comment is text,
 * not a mailbox: in `"ana@ok.test" <eve@bad.test>` or `ana@ok.test <eve@bad.test>` the address is eve's.
 */
export function addresses(value: string | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  // Preserve angle-bracketed addresses while ignoring commas inside quotes and comments.
  const bare = value.replace(/<[^>]*>|"(?:[^"\\]|\\.)*"|\([^()]*\)/g, (m) => (m.startsWith("<") ? m : " "));
  for (const mailbox of bare.split(",")) {
    // In `name <addr>` the address ends the mailbox: a display name can't add one after it.
    const angle = [...mailbox.matchAll(/<([^>]*)>/g)].at(-1);
    const addr = (angle ? angle[1] : mailbox.match(/[^\s,;:<>"]+@[^\s,;:<>"]+/)?.[0])?.trim().toLowerCase();
    if (addr) out.push(addr);
  }
  return out;
}

interface MimePart {
  childNodes: MimePart[];
  contentType: MimeHeader & { multipart: string | false };
  contentDisposition: MimeHeader;
  content: ArrayBuffer | Uint8Array | string | null;
  getTextContent(): string;
  parseStructuredHeader(value: string): MimeHeader["parsed"];
}
interface MimeHeader {
  value: string;
  parsed: { value: string; params: Record<string, string> };
}

const leaves = (part: MimePart): MimePart[] =>
  part.contentType.multipart ? part.childNodes.flatMap(leaves) : [part];

interface RawHeaderParam {
  key: string;
  value: string;
}

function rawHeaderParams(raw: string): RawHeaderParam[] {
  const out: RawHeaderParam[] = [];
  let i = 0;
  while (i < raw.length && raw[i] !== ";") i++;
  while (i < raw.length) {
    i++;
    while (i < raw.length && /\s/.test(raw[i] as string)) i++;
    let key = "";
    while (i < raw.length && raw[i] !== "=" && raw[i] !== ";") key += raw[i++];
    key = key.trim().toLowerCase();
    if (raw[i] !== "=") {
      if (raw[i] === ";") continue;
      break;
    }
    i++;
    while (i < raw.length && /\s/.test(raw[i] as string)) i++;
    let value = "";
    if (raw[i] === '"') {
      i++;
      while (i < raw.length) {
        const ch = raw[i++] as string;
        if (ch === "\\" && i < raw.length) value += raw[i++];
        else if (ch === '"') break;
        else value += ch;
      }
      while (i < raw.length && raw[i] !== ";") i++;
    } else {
      const start = i;
      while (i < raw.length && raw[i] !== ";") i++;
      value = raw.slice(start, i).trim();
    }
    if (key) out.push({ key, value });
  }
  return out;
}

function decodeRfc2231Percent(value: string, charset: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string;
    if (ch === "%" && i + 2 < value.length && /^[0-9a-fA-F]{2}$/.test(value.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(value.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      for (const b of new TextEncoder().encode(ch)) bytes.push(b);
    }
  }
  try {
    return new TextDecoder(charset as ConstructorParameters<typeof TextDecoder>[0]).decode(
      new Uint8Array(bytes),
    );
  } catch {
    return new TextDecoder().decode(new Uint8Array(bytes));
  }
}

function rfc2231Param(raw: string, base: string): string | undefined {
  const parts: { nr: number; encoded: boolean; value: string }[] = [];
  for (const param of rawHeaderParams(raw)) {
    if (param.key === `${base}*`) {
      parts.push({ nr: 0, encoded: true, value: param.value });
      continue;
    }
    if (!param.key.startsWith(`${base}*`)) continue;
    const match = /^(\d+)(\*)?$/.exec(param.key.slice(base.length + 1));
    if (!match) continue;
    parts.push({ nr: Number(match[1]), encoded: Boolean(match[2]), value: param.value });
  }
  if (parts.length === 0) return undefined;
  parts.sort((a, b) => a.nr - b.nr);
  let charset = "utf-8";
  let result = "";
  let pending = "";
  const flush = () => {
    if (!pending) return;
    result += decodeRfc2231Percent(pending, charset);
    pending = "";
  };
  for (const part of parts) {
    let value = part.value;
    if (part.nr === 0 && part.encoded) {
      const lead = /^([^']*)'[^']*'(.*)$/.exec(value);
      if (lead) {
        charset = lead[1] || "utf-8";
        value = lead[2] ?? "";
      }
    }
    if (part.encoded) pending += value;
    else {
      flush();
      result += value;
    }
  }
  flush();
  return result;
}

/**
 * The name a part was sent with. Senders write a Windows path as it is and postal-mime reads `\` as an escape
 * (`..\win.ini` would become `..win.ini`, its folders glued to the name), so a lone one is doubled first.
 * RFC 2231 star parameters are preferred over the plain fallback (postal-mime drops the star when both exist).
 */
function fileName(part: MimePart): string | undefined {
  const params = ({ value }: MimeHeader) =>
    part.parseStructuredHeader(
      value.replace(/\\(.)/g, (pair, next) => (/["\\]/.test(next) ? pair : `\\${pair}`)),
    ).params;
  return (
    rfc2231Param(part.contentDisposition.value, "filename") ||
    rfc2231Param(part.contentType.value, "name") ||
    params(part.contentDisposition).filename ||
    params(part.contentType).name
  );
}

function normalizeContentBytes(
  content: ArrayBuffer | Uint8Array | string | null | undefined,
): Uint8Array | null {
  if (content === null || content === undefined) return null;
  if (content instanceof Uint8Array) return content;
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  if (typeof content === "string") return new TextEncoder().encode(content);
  return null;
}

async function bodyOf(
  raw: string | Buffer,
  blobOpts?: { maxAttachmentBytes: number; maxTotalBytes: number; maxAttachments: number },
): Promise<{ text: string; attachments: string[]; attachmentBlobs: MailInboundAttachment[] }> {
  const parser = new PostalMime({ forceRfc822Attachments: true });
  try {
    await parser.parse(raw);
  } catch {
    return { text: "", attachments: [], attachmentBlobs: [] };
  }
  const parts = leaves((parser as unknown as { root: MimePart }).root).map((part) => {
    const type = part.contentType.parsed.value;
    const name = fileName(part);
    const rank = (name ? 3 : 0) + (type === "text/plain" ? 0 : type === "text/html" ? 1 : 2);
    return { part, type, name, rank, attached: part.contentDisposition.parsed.value === "attachment" };
  });
  const candidates = parts.filter(({ type, attached }) => !attached && type.startsWith("text"));
  let text = "";
  let body: (typeof parts)[number] | undefined;
  for (const candidate of candidates.sort((a, b) => a.rank - b.rank)) {
    const content = candidate.part.getTextContent();
    text = candidate.type === "text/html" ? htmlToText(content) : content.trim();
    if (text) {
      body = candidate;
      break;
    }
  }
  const files = parts.filter((part) => part !== body && (part.attached || part.name));
  const attachments = files.map(({ name }) => attachmentName(name));
  const attachmentBlobs: MailInboundAttachment[] = [];
  if (blobOpts) {
    let totalBytes = 0;
    for (const [i, file] of files.entries()) {
      if (attachmentBlobs.length >= blobOpts.maxAttachments) break;
      const bytes = normalizeContentBytes(file.part.content);
      if (!bytes) continue;
      if (bytes.byteLength > blobOpts.maxAttachmentBytes) continue;
      if (totalBytes + bytes.byteLength > blobOpts.maxTotalBytes) continue;
      totalBytes += bytes.byteLength;
      attachmentBlobs.push({
        index: i,
        filename: attachments[i] ?? "anexo",
        mimeType: normalizeInboundMimeType(file.type),
        bytes,
        size: bytes.byteLength,
      });
    }
  }
  return { text, attachments, attachmentBlobs };
}

function mailHeaders(source: string) {
  const headers = headersOf(source);
  return {
    messageId: headers.get("message-id") ?? null,
    from: decodeWords(headers.get("from") ?? ""),
    fromAddress: senderOf(source),
    to: addresses(headers.get("to")),
    cc: addresses(headers.get("cc")),
    subject: decodeWords(headers.get("subject") ?? ""),
    date: headers.get("date") ?? null,
    inReplyTo: headers.get("in-reply-to") ?? null,
    references: headers.get("references") ?? null,
  };
}

export async function parseMail(raw: string | Buffer): Promise<ParsedMail> {
  const { text, attachments } = await bodyOf(raw);
  return { ...mailHeaders(raw.toString()), text, attachments };
}

export async function parseMailWithAttachments(
  raw: string | Buffer,
  opts?: { maxAttachmentBytes?: number; maxTotalBytes?: number; maxAttachments?: number },
): Promise<ParsedMailWithAttachments> {
  const body = await bodyOf(raw, {
    maxAttachmentBytes: opts?.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
    maxTotalBytes: opts?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    maxAttachments: opts?.maxAttachments ?? DEFAULT_MAX_ATTACHMENTS,
  });
  return { ...mailHeaders(raw.toString()), ...body };
}

export function alignMailAttachments(mail: ParsedMail | ParsedMailWithAttachments): {
  attachments: { kind: string; name: string; mimeType?: string; size?: number }[];
  inlineBlobs?: (Uint8Array | null)[];
} {
  const blobs = "attachmentBlobs" in mail ? mail.attachmentBlobs : undefined;
  const useIndex = Boolean(blobs?.some((blob) => blob.index !== undefined));
  const byIndex = new Map<number, MailInboundAttachment>();
  if (useIndex && blobs) {
    for (const blob of blobs) {
      if (blob.index !== undefined && !byIndex.has(blob.index)) byIndex.set(blob.index, blob);
    }
  }
  const attachments: { kind: string; name: string; mimeType?: string; size?: number }[] = [];
  const inlineBlobs: (Uint8Array | null)[] = [];
  let cursor = 0;
  for (const [i, rawName] of mail.attachments.slice(0, 10).entries()) {
    let matched: MailInboundAttachment | null = null;
    if (useIndex) {
      matched = byIndex.get(i) ?? null;
    } else {
      const candidate = blobs?.[cursor];
      if (candidate && candidate.filename === rawName) {
        matched = candidate;
        cursor++;
      }
    }
    const mime = matched ? normalizeInboundMimeType(matched.mimeType) : undefined;
    const kind = mime?.startsWith("image/") ? "image" : mime?.startsWith("audio/") ? "audio" : "file";
    attachments.push({
      kind,
      name: truncateUtf16(rawName, 200),
      ...(mime ? { mimeType: mime } : {}),
      ...(matched ? { size: matched.size } : {}),
    });
    inlineBlobs.push(matched ? matched.bytes : null);
  }
  return { attachments, ...(blobs ? { inlineBlobs } : {}) };
}

/**
 * A header value can't carry CR, LF or NUL: a line break starts a header of its own (a hidden Bcc), so the
 * value is rejected, not cleaned: whoever sent it has a bug or is attacking.
 */
export function assertHeaderValue(field: string, value: string) {
  if (/[\r\n]/.test(value) || value.includes("\0"))
    throw new HttpError(400, "invalid_mail_header", `The ${field} field has a line break`, { field });
}

const encodeWord = (s: string) =>
  /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;

export interface MailAttachment {
  filename: string;
  contentType: string;
  content: Uint8Array | string;
}

const safeAttachmentFilename = (raw: string): string => {
  assertHeaderValue("filename", raw);
  const last = raw.split(/[/\\]/).pop() ?? "";
  const clean = last
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
    .replace(/[\u0000-\u001f\u007f"]/g, "_")
    .trim();
  const limited = Array.from(clean).slice(0, 200).join("");
  return limited && limited !== "." && limited !== ".." ? limited : "attachment";
};

const asciiFilenameFallback = (name: string): string => {
  const out = Array.from(name)
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code <= 0x7e ? ch : "_";
    })
    .join("");
  return out || "attachment";
};

const rfc2231Filename = (name: string): string =>
  `UTF-8''${encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;

const safeAttachmentContentType = (raw: string): string => {
  assertHeaderValue("content-type", raw);
  const base = raw.split(";")[0]?.trim() ?? "";
  const slash = base.indexOf("/");
  if (slash <= 0 || slash !== base.lastIndexOf("/")) return "application/octet-stream";
  const type = base.slice(0, slash);
  const subtype = base.slice(slash + 1);
  if (!type || !subtype || type.length > 127 || subtype.length > 127) return "application/octet-stream";
  if (!MIME_TOKEN.test(type) || !MIME_TOKEN.test(subtype)) return "application/octet-stream";
  const lower = base.toLowerCase();
  if (lower.startsWith("multipart/") || lower.startsWith("message/")) return "application/octet-stream";
  return base;
};

const wrapBase64 = (buf: Buffer): string =>
  buf
    .toString("base64")
    .replace(/.{1,76}/g, "$&\r\n")
    .replace(/\r\n$/, "");

export function buildMail(input: {
  from: string;
  to: readonly string[];
  cc?: readonly string[];
  subject: string;
  text: string;
  date: Date;
  messageId: string;
  inReplyTo?: string | null;
  references?: string | null;
  autoSubmitted?: string | null;
  attachments?: readonly MailAttachment[];
}): string {
  assertHeaderValue("from", input.from);
  for (const a of input.to) assertHeaderValue("to", a);
  for (const a of input.cc ?? []) assertHeaderValue("cc", a);
  assertHeaderValue("subject", input.subject);
  assertHeaderValue("message-id", input.messageId);
  if (input.inReplyTo) assertHeaderValue("in-reply-to", input.inReplyTo);
  if (input.references) assertHeaderValue("references", input.references);
  if (input.autoSubmitted) assertHeaderValue("auto-submitted", input.autoSubmitted);
  const headers = [
    `From: ${input.from}`,
    `To: ${input.to.join(", ")}`,
    ...(input.cc?.length ? [`Cc: ${input.cc.join(", ")}`] : []),
    `Subject: ${encodeWord(input.subject)}`,
    `Date: ${input.date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${input.messageId}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references ? [`References: ${input.references}`] : []),
    ...(input.autoSubmitted ? [`Auto-Submitted: ${input.autoSubmitted}`] : []),
    "MIME-Version: 1.0",
  ];
  if (!input.attachments?.length) {
    const body = Buffer.from(input.text, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
    return [
      ...headers,
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      body,
    ].join("\r\n");
  }
  const boundary = `vanr-${randomBytes(16).toString("hex")}`;
  const body = Buffer.from(input.text, "utf8");
  const parts = [
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(body),
  ];
  for (const attachment of input.attachments) {
    const filename = safeAttachmentFilename(attachment.filename);
    const contentType = safeAttachmentContentType(attachment.contentType);
    const ascii = asciiFilenameFallback(filename);
    const nonAscii = ascii !== filename;
    const encoded = nonAscii ? rfc2231Filename(filename) : "";
    const nameParam = nonAscii ? `name="${ascii}"; name*=${encoded}` : `name="${ascii}"`;
    const filenameParam = nonAscii ? `filename="${ascii}"; filename*=${encoded}` : `filename="${ascii}"`;
    const content =
      typeof attachment.content === "string"
        ? Buffer.from(attachment.content, "utf8")
        : Buffer.from(attachment.content);
    parts.push(
      `--${boundary}`,
      `Content-Type: ${contentType}; ${nameParam}`,
      `Content-Disposition: attachment; ${filenameParam}`,
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(content),
    );
  }
  parts.push(`--${boundary}--`);
  return [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, "", ...parts].join("\r\n");
}
