// Reading and building email messages (RFC 5322 + MIME): enough for the agent to read the text of a
// message and reply. HTML becomes plain text; attachments only show up by name.
import { HttpError } from "../http";

export interface ParsedMail {
  messageId: string | null;
  /** The From header as people read it (encoded words decoded). Never a sender's address: see `fromAddress`. */
  from: string;
  /** The sender's address when the raw From is one unambiguous mailbox, else null (see `senderOf`). */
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

/** Decodes in the message's charset; TextDecoder itself rejects an unknown label (falls back to UTF-8). */
function decode(bytes: Uint8Array, charset: string): string {
  const label = charset.trim().toLowerCase() === "utf8" ? "utf-8" : charset.trim().toLowerCase() || "utf-8";
  try {
    return new TextDecoder(label as "utf-8").decode(bytes);
  } catch {
    return Buffer.from(bytes).toString("utf8");
  }
}

function decodeWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, charset: string, enc: string, data: string) => {
      try {
        const bytes =
          enc.toUpperCase() === "B"
            ? Buffer.from(data, "base64")
            : Buffer.from(
                data
                  .replace(/_/g, " ")
                  .replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))),
                "latin1",
              );
        return decode(bytes, charset);
      } catch {
        return data;
      }
    });
}

function splitHead(raw: string): { headers: Map<string, string>; body: string } {
  const norm = raw.replace(/\r\n/g, "\n");
  const at = norm.indexOf("\n\n");
  const head = at === -1 ? norm : norm.slice(0, at);
  const body = at === -1 ? "" : norm.slice(at + 2);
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
  return { headers, body };
}

/** The values of every header named `name` (unfolded), in order: how many From headers a message has. */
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

/**
 * Splits a raw address header into atoms, quoted strings and specials in one pass (RFC 5322 §3.2), dropping
 * whitespace and comments. Comments nest and take `\` escapes; a quote inside a comment is just text. null when a
 * comment or a quoted string doesn't close, or for a domain literal or a character outside the grammar.
 */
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
    } else return null; // `[` (a domain literal), `]`, `\` or a control character
  }
  return tokens;
}

/** atext (RFC 5322 §3.2.3), and UTF-8 beyond ASCII (RFC 6532). */
const ATEXT = /[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~\u0080-\uffff]/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

/** `local@domain` from the tokens of an addr-spec, or null: a dot-atom or quoted local part, a host name domain. */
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

/**
 * The sender of a raw message, or null when it isn't one unambiguous mailbox: exactly one From header holding
 * exactly one `addr-spec` or `[display-name] <addr-spec>`. A list, a group, an empty group, a source route, a
 * display name with specials (an encoded word with `<`, `@` or `,` in it), a second From header or anything that
 * doesn't parse is null, and a check that trusts the sender acts on nothing (fail closed). The display name is
 * words only (atoms, quoted strings, obsolete dots) and is never read for the address.
 */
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

function param(value: string, name: string): string | null {
  const m = new RegExp(`${name}\\*?=("([^"]*)"|[^;\\s]+)`, "i").exec(value);
  return m ? (m[2] ?? m[1] ?? "").replace(/^"|"$/g, "") : null;
}

function decodeBody(body: string, encoding: string, charset: string): string {
  const enc = encoding.toLowerCase();
  let bytes: Buffer;
  if (enc === "base64") bytes = Buffer.from(body.replace(/\s+/g, ""), "base64");
  else if (enc === "quoted-printable") {
    const soft = body.replace(/=\r?\n/g, "");
    const out: number[] = [];
    for (let i = 0; i < soft.length; i++) {
      const ch = soft[i];
      const hex = soft.slice(i + 1, i + 3);
      if (ch === "=" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
        out.push(parseInt(hex, 16));
        i += 2;
      } else out.push(...Buffer.from(ch ?? "", "utf8"));
    }
    bytes = Buffer.from(out);
  } else bytes = Buffer.from(body, "utf8");
  return decode(bytes, charset);
}

/** A tag that becomes a new line: a line break or a block's end. */
const BREAK = /^(br\s*\/?|\/(p|div|li|tr|h\d))$/i;
const RAW = ["script", "style"] as const;

/**
 * Readable text of an HTML body, in one pass: comments, script and style go with their content (left open, they
 * take the rest, as in a browser), a line break or a block's end becomes a new line, every other tag goes. Linear
 * on any input, since the body comes from outside: each search either moves forward or ends the scan.
 */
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

/** Text of the part (recursive in multipart): prefers text/plain, falls back to converted HTML. */
function textOf(
  raw: string,
  attachments: string[],
  depth = 0,
): { plain: string | null; html: string | null } {
  const { headers, body } = splitHead(raw);
  const type = headers.get("content-type") ?? "text/plain";
  const encoding = headers.get("content-transfer-encoding") ?? "7bit";
  const disposition = headers.get("content-disposition") ?? "";
  const filename = param(disposition, "filename") ?? param(type, "name");
  if (/^multipart\//i.test(type) && depth < 5) {
    const boundary = param(type, "boundary");
    if (!boundary) return { plain: body, html: null };
    let plain: string | null = null;
    let html: string | null = null;
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith("--")) break;
      const got = textOf(part.replace(/^\n/, ""), attachments, depth + 1);
      plain ??= got.plain;
      html ??= got.html;
    }
    return { plain, html };
  }
  if (/attachment/i.test(disposition) || (filename && !/^text\//i.test(type))) {
    attachments.push(attachmentName(filename));
    return { plain: null, html: null };
  }
  const charset = param(type, "charset") ?? "utf-8";
  const decoded = decodeBody(body, encoding, charset);
  if (/^text\/html/i.test(type)) return { plain: null, html: decoded };
  if (/^text\//i.test(type)) return { plain: decoded, html: null };
  return { plain: null, html: null };
}

/**
 * An attachment's name as the sender wrote it, reduced to its last path part: the name comes from outside, and
 * whoever saves the file uses it (`../../etc/passwd` becomes `passwd`). Control characters go away.
 */
export function attachmentName(raw: string | null | undefined): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
  const decoded = decodeWords(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "");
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
  // Without quoted strings and comments, a comma only separates mailboxes.
  // An angle address is kept whole (its local part may be quoted: `<"ana"@client.test>`).
  const bare = value.replace(/<[^>]*>|"(?:[^"\\]|\\.)*"|\([^()]*\)/g, (m) => (m.startsWith("<") ? m : " "));
  for (const mailbox of bare.split(",")) {
    // In `name <addr>` the address ends the mailbox: a display name can't add one after it.
    const angle = [...mailbox.matchAll(/<([^>]*)>/g)].at(-1);
    const addr = (angle ? angle[1] : mailbox.match(/[^\s,;:<>"]+@[^\s,;:<>"]+/)?.[0])?.trim().toLowerCase();
    if (addr) out.push(addr);
  }
  return out;
}

export function parseMail(raw: string): ParsedMail {
  const { headers } = splitHead(raw);
  const attachments: string[] = [];
  const { plain, html } = textOf(raw, attachments);
  return {
    messageId: headers.get("message-id") ?? null,
    from: decodeWords(headers.get("from") ?? ""),
    // From the raw header: a display name in encoded words decodes to anything, an allowed address included.
    fromAddress: senderOf(raw),
    to: addresses(headers.get("to")),
    cc: addresses(headers.get("cc")),
    subject: decodeWords(headers.get("subject") ?? ""),
    date: headers.get("date") ?? null,
    inReplyTo: headers.get("in-reply-to") ?? null,
    references: headers.get("references") ?? null,
    text: (plain ?? (html ? htmlToText(html) : "")).trim(),
    attachments,
  };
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

/** Builds a UTF-8 text message (base64 body, 76-character lines). */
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
}): string {
  assertHeaderValue("from", input.from);
  for (const a of input.to) assertHeaderValue("to", a);
  for (const a of input.cc ?? []) assertHeaderValue("cc", a);
  assertHeaderValue("subject", input.subject);
  assertHeaderValue("message-id", input.messageId);
  if (input.inReplyTo) assertHeaderValue("in-reply-to", input.inReplyTo);
  if (input.references) assertHeaderValue("references", input.references);
  const body = Buffer.from(input.text, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const lines = [
    `From: ${input.from}`,
    `To: ${input.to.join(", ")}`,
    ...(input.cc?.length ? [`Cc: ${input.cc.join(", ")}`] : []),
    `Subject: ${encodeWord(input.subject)}`,
    `Date: ${input.date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${input.messageId}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references ? [`References: ${input.references}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ];
  return lines.join("\r\n");
}
