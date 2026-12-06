// Atendimento (Desk) E-mail (IMAP/SMTP) adapter: inbound polling, bounce/loop filtering,
// RFC 5322 threading, and fenced SMTP reply delivery reusing mail.ts + mime.ts.
import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { injectionNotice, injectionSignals } from "@vanr/engine/injection";
import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { badRequest, HttpError, notFound } from "../http";
import { log } from "../logger";
import { type MailAccountRow, sentOutOf, transmitMail, withImap } from "./mail";
import { isAddress } from "./mail-rules";
import { buildMail, type ParsedMail, parseMail } from "./mime";
import { outsideText } from "./outside-text";
import { SmtpError, smtpAmbiguousOf } from "./smtp";

const {
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
  mailConnections: mc,
} = schema;
type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;
type EmailMeta = T.DeskUntrustedMeta & { emailMessageId?: string; emailReferences?: string[] };
export type EmailFencedResult<R> =
  | { kind: "response"; res: R }
  | { kind: "revoked"; reason: string; deleted: boolean };
export interface EmailSendResult {
  ok: boolean;
  status: number | null;
  retryable?: boolean;
  ambiguous?: boolean;
  revoked?: boolean;
  deleted?: boolean;
  aborted?: boolean;
  error?: string;
}
export interface EmailPollHooks {
  pollMs: number;
  maxPerPoll: number;
  enqueue: <R>(key: string, fn: () => Promise<R>) => Promise<R>;
  onCreated: (b: BridgeRow, c: ConvRow, m: MsgRow, senderId: string, senderAuth: boolean) => void;
}

const MAX_TEXT = 16_000;
const BOUNCE_LOCALS = new Set(["mailer-daemon", "mail-daemon", "postmaster", "bounces", "bounce"]);
const IGNORE_PREC = new Set(["bulk", "junk", "list", "auto_reply"]);
const PERM_CODES = new Set([
  "mail.auth",
  "mail.unsupported",
  "mail.blocked_host",
  "mail.tls_required",
  "invalid_mail_header",
]);
const lastPoll = new Map<string, number>();
const busy = new Set<string>();

export const resetDeskEmailPollState = (id?: string) => (id ? void lastPoll.delete(id) : lastPoll.clear());
const oneLine = (s?: string | null) => (s ?? "").replace(/[\r\n\u2028\u2029]+/g, " ").trim();
const sha = (v: string, len: number) => createHash("sha256").update(v, "utf8").digest("hex").slice(0, len);

function normSubject(raw?: string | null): string {
  let s = oneLine(raw);
  for (;;) {
    const next = s.replace(/^(?:re|fwd|fw|enc|res)(?:\[\d+\])?:\s*/i, "");
    if (next === s) break;
    s = next;
  }
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

function replySubject(subject?: string | null): string {
  const c = oneLine(subject).slice(0, 240);
  return !c ? "Re: (no subject)" : /^re(?:\[\d+\])?:/i.test(c) ? c : `Re: ${c}`;
}

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const isValidHostname = (v: string) => v.length <= 253 && DOMAIN_RE.test(v) && !isIPv4(v);

export interface MailAuthTrust {
  exactAuthServIds: readonly string[];
  authServSuffixes: readonly string[];
  internalHosts: readonly string[];
  internalDomains: readonly string[];
  allowLoopback: boolean;
}

type PresetTrust = Omit<MailAuthTrust, "internalHosts" | "allowLoopback">;
const presetTrust = (
  authServSuffixes: readonly string[],
  internalDomains: readonly string[],
  exactAuthServIds: readonly string[] = [],
): PresetTrust => ({ exactAuthServIds, authServSuffixes, internalDomains });

const PRESET_AUTH_TRUST: Readonly<Record<string, PresetTrust>> = {
  gmail: presetTrust([], ["google.com", "gmail.com"], ["mx.google.com"]),
  outlook: presetTrust(
    ["protection.outlook.com", "mail.protection.outlook.com", "outlook.com"],
    ["outlook.com", "prod.exchangelabs.com", "protection.outlook.com", "outlook.office365.com"],
  ),
  fastmail: presetTrust(["messagingengine.com", "fastmail.com"], ["messagingengine.com", "fastmail.com"]),
  icloud: presetTrust(["icloud.com", "me.com", "apple.com"], ["icloud.com", "me.com", "apple.com"]),
  yahoo: presetTrust(
    ["mail.yahoo.com", "yahoodns.net", "yahoo.com"],
    ["mail.yahoo.com", "yahoodns.net", "yahoo.com"],
  ),
  zoho: presetTrust(["zohomail.com", "zoho.com"], ["zohomail.com", "zoho.com"]),
};

export function normalizeEmailAuthServId(raw?: string | null): string | null {
  const v = raw?.trim().toLowerCase() ?? "";
  if (!v) return null;
  if (!isValidHostname(v))
    throw badRequest("accountRef must be a valid receiving mail service hostname", { field: "accountRef" });
  return v;
}

function normalizeHopHost(raw: string): string | null {
  let h = raw.trim().toLowerCase();
  if (!h) return null;
  if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1).trim();
    if (h.startsWith("ipv6:")) h = h.slice(5);
  }
  if (h.endsWith(".")) h = h.slice(0, -1);
  return h || null;
}

export function resolveMailAuthTrust(
  bridge: Pick<BridgeRow, "accountRef">,
  account: Pick<MailAccountRow, "preset">,
  imapHost?: string | null,
): MailAuthTrust | null {
  const normImap = imapHost ? normalizeHopHost(imapHost) : null;
  const rawRef = bridge.accountRef?.trim().toLowerCase() ?? "";
  if (rawRef) {
    if (!isValidHostname(rawRef)) return null;
    const internalHosts = normImap && normImap !== rawRef ? [rawRef, normImap] : [rawRef];
    return {
      exactAuthServIds: [rawRef],
      authServSuffixes: [],
      internalHosts,
      internalDomains: [],
      allowLoopback: true,
    };
  }
  const preset = PRESET_AUTH_TRUST[account.preset?.trim().toLowerCase() ?? ""];
  if (!preset) return null;
  return {
    ...preset,
    internalHosts: normImap ? [normImap] : [],
    allowLoopback: true,
  };
}

function msgIds(header?: string | null, cap = 500): string[] {
  if (!header) return [];
  const seen = new Set<string>();
  for (const m of header.matchAll(/<[^<>\s\r\n\0]{1,254}>/g)) {
    seen.add(m[0]);
    if (seen.size >= cap) break;
  }
  return [...seen];
}

export type RawHeader = { name: string; value: string };
export function parseRawHeaders(raw: string): RawHeader[] {
  const norm = raw.replace(/\r\n/g, "\n");
  const at = norm.indexOf("\n\n");
  const out: RawHeader[] = [];
  let last: RawHeader | null = null;
  for (const line of (at === -1 ? norm : norm.slice(0, at)).split("\n")) {
    if (/^[ \t]/.test(line)) {
      if (last) last.value = `${last.value} ${line.trim()}`.trim();
    } else {
      const col = line.indexOf(":");
      const name = col > 0 ? line.slice(0, col).trim().toLowerCase() : "";
      last = name ? { name, value: line.slice(col + 1).trim() } : null;
      if (last) out.push(last);
    }
  }
  return out;
}

type AuthTok = { k: "a" | "q"; t: string } | { k: ";" };
function tokenizeAuthRes(value: string): AuthTok[] | null {
  const toks: AuthTok[] = [];
  let [i, atom] = [0, ""];
  const flush = () => {
    if (atom) toks.push({ k: "a", t: atom });
    atom = "";
  };
  while (i < value.length) {
    const ch = value[i] as string;
    if (ch === " " || ch === "\t" || ch === ";") {
      flush();
      if (ch === ";") toks.push({ k: ";" });
      i++;
    } else if (ch === "(") {
      flush();
      let d = 0;
      for (; i < value.length; i++) {
        if (value[i] === "\\") i++;
        else if (value[i] === "(") d++;
        else if (value[i] === ")" && --d === 0) break;
      }
      if (d !== 0) return null;
      i++;
    } else if (ch === ")") return null;
    else if (ch === '"') {
      if (atom && !atom.endsWith("=")) return null;
      flush();
      let [text, closed] = ["", false];
      for (i++; i < value.length; i++) {
        const c = value[i] as string;
        if (c === "\\") {
          if (++i >= value.length) return null;
          text += value[i] as string;
        } else if (c === '"') {
          closed = true;
          break;
        } else text += c;
      }
      if (!closed) return null;
      const next = value[++i];
      if (next !== undefined && !/[ \t;(]/.test(next)) return null;
      toks.push({ k: "q", t: text });
    } else if (ch >= "\x21" && ch <= "\x7e") {
      atom += ch;
      i++;
    } else return null;
  }
  flush();
  return toks;
}

function readAuthPair(seg: readonly AuthTok[], i: number) {
  const [t0, t1, t2] = [seg[i], seg[i + 1], seg[i + 2]];
  if (t0?.k !== "a") return null;
  const eq = t0.t.indexOf("=");
  if (eq === 0) return null;
  if (eq > 0) {
    const [key, rest] = [t0.t.slice(0, eq), t0.t.slice(eq + 1)];
    if (rest) return { key, value: rest, quoted: false, next: i + 1 };
    return t1 && t1.k !== ";" ? { key, value: t1.t, quoted: t1.k === "q", next: i + 2 } : null;
  }
  if (t1?.k !== "a" || !t1.t.startsWith("=")) return null;
  if (t1.t.length > 1) return { key: t0.t, value: t1.t.slice(1), quoted: false, next: i + 2 };
  return t2 && t2.k !== ";" ? { key: t0.t, value: t2.t, quoted: t2.k === "q", next: i + 3 } : null;
}

const domainAligned = (raw: string, dom: string, sub: boolean) => {
  const d = raw.trim().toLowerCase();
  return DOMAIN_RE.test(d) && (d === dom || (sub && d.endsWith(`.${dom}`)));
};
const identityAligned = (raw: string, from: string, dom: string, sub: boolean, needAt: boolean) => {
  const v = raw.trim().toLowerCase();
  if (!v) return false;
  if (!v.includes("@")) return !needAt && domainAligned(v, dom, sub);
  return v.startsWith("@") ? domainAligned(v.slice(1), dom, sub) : v === from;
};

function parseAuthServId(seg0: readonly AuthTok[]): string | null {
  if (seg0.length < 1 || seg0.length > 2) return null;
  const [idTok, verTok] = seg0;
  if (idTok?.k !== "a") return null;
  if (verTok && (verTok.k !== "a" || !/^\d+$/.test(verTok.t))) return null;
  const id = idTok.t.trim().toLowerCase();
  return isValidHostname(id) ? id : null;
}

function authServMatches(authServId: string, trust: MailAuthTrust): boolean {
  if (trust.exactAuthServIds.includes(authServId)) return true;
  return trust.authServSuffixes.some((suf) => domainAligned(authServId, suf, true));
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host === "::1") return true;
  if (isIPv4(host)) return host.startsWith("127.");
  if (host.startsWith("::ffff:")) {
    const v4 = host.slice(7);
    return isIPv4(v4) && v4.startsWith("127.");
  }
  return isIPv6(host) && /^(?:0{1,4}:){7}0{0,3}1$/.test(host);
}

function isTrustedInternalHost(raw: string, trust: MailAuthTrust): boolean {
  const host = normalizeHopHost(raw);
  if (!host) return false;
  if (trust.allowLoopback && isLoopbackHost(host)) return true;
  if (trust.internalHosts.includes(host)) return true;
  return trust.internalDomains.some((dom) => domainAligned(host, dom, true));
}

type ReceivedTok = { k: "w" | "c"; t: string };
function tokenizeReceived(value: string): ReceivedTok[] | null {
  const toks: ReceivedTok[] = [];
  let [i, word] = [0, ""];
  const flush = () => {
    if (word) toks.push({ k: "w", t: word });
    word = "";
  };
  while (i < value.length) {
    const ch = value[i] as string;
    if (ch === ";") break;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      flush();
      i++;
    } else if (ch === "(") {
      flush();
      let [depth, text] = [0, ""];
      for (; i < value.length; i++) {
        const c = value[i] as string;
        if (c === "\\") {
          if (++i >= value.length) return null;
          if (depth > 0) text += value[i] as string;
        } else if (c === "(") {
          if (depth++ > 0) text += c;
        } else if (c === ")") {
          if (--depth === 0) break;
          text += c;
        } else text += c;
      }
      if (depth !== 0) return null;
      toks.push({ k: "c", t: text });
      i++;
    } else if (ch === ")") return null;
    else {
      word += ch;
      i++;
    }
  }
  flush();
  return toks;
}

function parseReceivedHop(value: string): { from: string | null; fromComments: string[]; by: string } | null {
  const toks = tokenizeReceived(value);
  if (!toks?.length) return null;
  let i = 0;
  const skipC = (out?: string[]) => {
    while (i < toks.length && toks[i]?.k === "c") {
      out?.push((toks[i] as ReceivedTok).t);
      i++;
    }
  };
  skipC();
  let from: string | null = null;
  const fromComments: string[] = [];
  if (toks[i]?.k === "w" && toks[i]?.t.toLowerCase() === "from") {
    i++;
    skipC();
    if (toks[i]?.k !== "w") return null;
    from = (toks[i++] as ReceivedTok).t;
    skipC(fromComments);
  }
  if (toks[i]?.k !== "w" || toks[i]?.t.toLowerCase() !== "by") return null;
  i++;
  skipC();
  if (toks[i]?.k !== "w") return null;
  const by = (toks[i++] as ReceivedTok).t;
  skipC();
  const nextKw = toks[i]?.k === "w" ? toks[i]?.t.toLowerCase() : "";
  return nextKw === "from" || nextKw === "by" ? null : { from, fromComments, by };
}

function fromCommentsTrusted(comments: readonly string[], trust: MailAuthTrust): boolean {
  for (const raw of comments) {
    const parts = raw.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const ipIdx = parts.findIndex((p) => {
      if (p.startsWith("[") && p.endsWith("]")) return true;
      const n = normalizeHopHost(p);
      return Boolean(n && (isIPv4(n) || isIPv6(n)));
    });
    if (ipIdx === -1) continue;
    const ipTok = parts[ipIdx] as string;
    const prev = ipIdx > 0 ? parts[ipIdx - 1] : undefined;
    if (prev && !prev.includes("=")) {
      const prevLow = normalizeHopHost(prev) ?? "";
      const loopbackAlias =
        trust.allowLoopback &&
        isTrustedInternalHost(ipTok, trust) &&
        (prevLow === "localhost.localdomain" || prevLow === "ip6-localhost");
      if (!loopbackAlias && !isTrustedInternalHost(prev, trust)) return false;
      continue;
    }
    const bracketed = ipTok.startsWith("[") && ipTok.endsWith("]");
    if ((bracketed || !trust.internalDomains.length) && !isTrustedInternalHost(ipTok, trust)) return false;
  }
  return true;
}

function isTrustedInternalReceived(value: string, trust: MailAuthTrust): boolean {
  const hop = parseReceivedHop(value);
  if (!hop || !isTrustedInternalHost(hop.by, trust)) return false;
  if (hop.from === null) return true;
  return isTrustedInternalHost(hop.from, trust) && fromCommentsTrusted(hop.fromComments, trust);
}

/** Verifies aligned DMARC/DKIM pass from trusted Authentication-Results within the receiving service boundary. */
export function isSenderAuthenticated(
  headers: readonly RawHeader[],
  from: string,
  trust: MailAuthTrust | null,
): boolean {
  if (!trust) return false;
  const normFrom = from.trim().toLowerCase();
  const fromDom = normFrom.slice(normFrom.lastIndexOf("@") + 1);
  if (!DOMAIN_RE.test(fromDom)) return false;
  let [hasPass, dmarcFailed] = [false, false];
  for (const h of headers) {
    if (h.name === "received") {
      if (!isTrustedInternalReceived(h.value, trust)) break;
      continue;
    }
    if (h.name !== "authentication-results") continue;
    const toks = tokenizeAuthRes(h.value);
    if (!toks) return false;
    const segs: AuthTok[][] = [[]];
    for (const tok of toks) tok.k === ";" ? segs.push([]) : segs.at(-1)?.push(tok);
    if (segs.length < 2) continue;
    const authServId = parseAuthServId(segs[0] ?? []);
    if (!authServId || !authServMatches(authServId, trust)) continue;
    for (const seg of segs.slice(1)) {
      const head = seg.length ? readAuthPair(seg, 0) : null;
      if (!head || head.quoted || !/^[a-z0-9-]+(?:\/\d+)?$/i.test(head.key)) continue;
      const [method, res] = [(head.key.split("/")[0] ?? "").toLowerCase(), head.value.toLowerCase()];
      if ((method !== "dmarc" && method !== "dkim") || !/^[a-z0-9-]+$/.test(res)) continue;
      if (method === "dmarc" && ["fail", "permerror", "temperror"].includes(res)) {
        dmarcFailed = true;
        continue;
      }
      if (res !== "pass") continue;
      const props = new Map<string, string[]>();
      let [idx, ok] = [head.next, true];
      if (idx < seg.length) {
        const maybeReason = readAuthPair(seg, idx);
        if (maybeReason && maybeReason.key.toLowerCase() === "reason") {
          if (!maybeReason.value || (!maybeReason.quoted && maybeReason.value.includes("="))) continue;
          idx = maybeReason.next;
        }
      }
      while (idx < seg.length) {
        const p = readAuthPair(seg, idx);
        if (!p || !/^[a-z0-9-]+\.[a-z0-9-]+$/i.test(p.key)) {
          ok = false;
          break;
        }
        const k = p.key.toLowerCase();
        props.set(k, [...(props.get(k) ?? []), p.value]);
        idx = p.next;
      }
      if (!ok) continue;
      if (method === "dmarc") {
        const hf = props.get("header.from") ?? [];
        if (hf.length === 1 && identityAligned(hf[0] ?? "", normFrom, fromDom, false, false)) hasPass = true;
      } else {
        const [hd, hi] = [props.get("header.d") ?? [], props.get("header.i") ?? []];
        if (hd.length > 1 || hi.length > 1) continue;
        const iOk = !hi.length || identityAligned(hi[0] ?? "", normFrom, fromDom, true, true);
        if ((hd.length ? domainAligned(hd[0] ?? "", fromDom, true) : hi.length === 1) && iOk) hasPass = true;
      }
    }
  }
  return hasPass && !dmarcFailed;
}

function isAutoMail(headers: readonly RawHeader[], from: string): boolean {
  const local = from.slice(0, from.indexOf("@")).toLowerCase();
  if (BOUNCE_LOCALS.has(local) || /^(?:mailer-daemon|bounces?)\+/.test(local)) return true;
  const h = new Map<string, string>();
  for (const row of headers) if (!h.has(row.name)) h.set(row.name, row.value);
  const low = (k: string) => h.get(k)?.trim().toLowerCase() ?? "";
  const auto = low("auto-submitted");
  const rep = low("x-autoreply");
  return Boolean(
    (auto && auto !== "no") ||
      IGNORE_PREC.has(low("precedence")) ||
      (rep && rep !== "no" && rep !== "false") ||
      h.has("x-autorespond") ||
      h.get("return-path")?.trim() === "<>" ||
      low("content-type").startsWith("multipart/report"),
  );
}

const displayNameOf = (hdr: string, addr: string) => {
  const s = oneLine(hdr.replace(/<[^>]*>|\([^)]*\)/g, ""))
    .replace(/^"(.*)"$/, "$1")
    .trim();
  return s && s.toLowerCase() !== addr.toLowerCase() ? s.slice(0, 120) : null;
};

function parseCursor(raw: Record<string, unknown> | null) {
  if (!raw || typeof raw !== "object") return null;
  const { accountId, folder, uidValidity, lastUid } = raw;
  if (typeof accountId !== "string" || !accountId || typeof folder !== "string" || !folder) return null;
  if (uidValidity !== null && (typeof uidValidity !== "number" || !Number.isFinite(uidValidity))) return null;
  if (typeof lastUid !== "number" || !Number.isInteger(lastUid) || lastUid < 0) return null;
  return { accountId, folder, uidValidity, lastUid };
}

export async function activeImapConn(
  db: Db,
  wsId: string,
  id?: string | null,
  lock = false,
): Promise<MailAccountRow | null> {
  if (!id) return null;
  const q = db
    .select()
    .from(mc)
    .where(and(eq(mc.id, id), eq(mc.workspaceId, wsId)));
  const [row] = lock ? await q.for("share") : await q;
  return row?.via === "imap" && row.status === "active" ? row : null;
}

export async function requireActiveImapConn(db: Db, wsId: string, rawId?: string | null) {
  const id = rawId?.trim();
  if (!id) throw badRequest("mailConnectionId is required for email_imap", { field: "mailConnectionId" });
  const [row] = await db
    .select()
    .from(mc)
    .where(and(eq(mc.id, id), eq(mc.workspaceId, wsId)));
  if (!row) throw notFound("Mail connection not found");
  if (row.via !== "imap")
    throw badRequest("Email bridge requires an IMAP mail connection", { field: "mailConnectionId" });
  if (row.status !== "active")
    throw badRequest("Linked mail connection must be active", { field: "mailConnectionId" });
  return row;
}

export async function testDeskEmailBridge(
  deps: AppDeps,
  wsId: string,
  bridge: BridgeRow,
): Promise<T.DeskBridgeTestResult> {
  const account = await activeImapConn(deps.db, wsId, bridge.mailConnectionId);
  if (!account) return { ok: false, status: null, message: "Linked IMAP mail connection is unavailable" };
  try {
    const box = await withImap(deps, account, (imap) => imap.open("INBOX", true));
    return { ok: true, status: 200, message: `INBOX verified (${box.exists} messages)` };
  } catch (err) {
    if (err instanceof HttpError && err.code === "mail.blocked_host") throw err;
    return { ok: false, status: null, message: outsideText(err, []) || "IMAP connection failed" };
  }
}

function classifyEmailError(err: unknown): { retryable: boolean; message: string } {
  const message = outsideText(err, []) || "SMTP delivery failed";
  if (err instanceof HttpError && PERM_CODES.has(err.code)) return { retryable: false, message };
  if (err instanceof SmtpError)
    return {
      retryable:
        err.kind === "unreachable" ||
        ((err.kind === "protocol" || err.kind === "rejected") && /\b4\d\d\b/.test(message)),
      message,
    };
  const lo = message.toLowerCase();
  const perm =
    /\b5\d\d\b|mail server refused|rejected the password|bad credentials|authentication|user unknown|mailbox unavailable/;
  if (perm.test(lo)) return { retryable: false, message };
  const temp =
    /\b4\d\d\b|could not reach|did not answer in time|econnrefused|econnreset|etimedout|temporar|try again/;
  return { retryable: temp.test(lo), message };
}

async function resolveReplyHeaders(db: Db, msg: MsgRow) {
  const [conv] = await db
    .select({ subject: convs.subject })
    .from(convs)
    .where(and(eq(convs.id, msg.conversationId), eq(convs.workspaceId, msg.workspaceId)));
  const recent = (
    await db
      .select({ dir: msgs.direction, extId: msgs.externalMessageId, meta: msgs.untrustedMetaJson })
      .from(msgs)
      .where(
        and(
          eq(msgs.workspaceId, msg.workspaceId),
          eq(msgs.conversationId, msg.conversationId),
          eq(msgs.bridgeId, msg.bridgeId),
          eq(msgs.destinationEpoch, msg.destinationEpoch),
          ne(msgs.id, msg.id),
          ne(msgs.direction, "internal_note"),
        ),
      )
      .orderBy(desc(msgs.createdAt), desc(msgs.id))
      .limit(20)
  ).reverse();
  const chain = new Set<string>();
  let latest: string | null = null;
  for (const r of recent) {
    const m = r.meta as EmailMeta | null;
    if (r.dir === "inbound")
      for (const ref of m?.emailReferences ?? []) for (const t of msgIds(ref)) chain.add(t);
    const id = msgIds(r.dir === "inbound" ? m?.emailMessageId : r.extId)[0];
    if (id) {
      chain.add(id);
      latest = id;
    }
  }
  const refs = [...chain].slice(-15);
  return {
    subject: replySubject(conv?.subject),
    inReplyTo: latest,
    references: refs.length ? refs.join(" ") : null,
  };
}

export async function sendDeskEmailMessage(
  deps: AppDeps,
  account: MailAccountRow,
  msg: MsgRow,
  target: string,
  bodyText: string,
  runFenced: (
    launch: () => Promise<void>,
    extra?: Partial<typeof msgs.$inferInsert>,
  ) => Promise<EmailFencedResult<void>>,
  opts?: { signal?: AbortSignal; isAutoReply?: boolean },
): Promise<EmailSendResult> {
  const signal = opts?.signal;
  const recipient = target.trim().toLowerCase();
  const from = account.address.trim().toLowerCase();
  const text = bodyText.trim();
  if (!isAddress(recipient)) return failEmail("Invalid recipient email address");
  if (!isAddress(from)) return failEmail("Invalid mailbox sender address");
  if (recipient === from) return failEmail("Refusing to send email to own mailbox address");
  if (!text) return failEmail("Empty message");

  const hdr = await resolveReplyHeaders(deps.db, msg);
  const at = from.lastIndexOf("@");
  const rfcId = `<vanr.${msg.id}@${at > 0 && at < from.length - 1 ? from.slice(at + 1) : "vanr.local"}>`;
  let raw: string;
  try {
    raw = buildMail({
      from,
      to: [recipient],
      subject: hdr.subject,
      text,
      date: deps.now(),
      messageId: rfcId,
      inReplyTo: hdr.inReplyTo,
      references: hdr.references,
      autoSubmitted: opts?.isAutoReply ? "auto-replied" : null,
    });
  } catch (err) {
    return failEmail(outsideText(err, []) || "Invalid email headers");
  }

  let launched = false;
  try {
    const out = await runFenced(
      () => {
        if (signal?.aborted) return Promise.reject(signal.reason ?? "bridge_revoked");
        launched = true;
        return transmitMail(deps, account, { from, to: [recipient] }, raw);
      },
      { externalMessageId: rfcId },
    );
    return out.kind === "revoked"
      ? failEmail(out.reason, { revoked: true, deleted: out.deleted })
      : { ok: true, status: 250 };
  } catch (err) {
    if (sentOutOf(err)) {
      log.warn("desk.email_sent_post_error", {
        bridgeId: msg.bridgeId,
        messageId: msg.id,
        err: outsideText(err, []),
      });
      return { ok: true, status: 250 };
    }
    if (typeof err === "string" || signal?.aborted) {
      const reason =
        typeof signal?.reason === "string" ? signal.reason : typeof err === "string" ? err : "bridge_revoked";
      const deleted = reason === "bridge_deleted";
      return launched
        ? failEmail(reason, { ambiguous: true, deleted })
        : failEmail(reason, { revoked: true, deleted, aborted: true });
    }
    if (smtpAmbiguousOf(err))
      return failEmail(outsideText(err, []) || "SMTP delivery outcome unknown", {
        retryable: false,
        ambiguous: true,
      });
    const { retryable, message } = classifyEmailError(err);
    return failEmail(message, { retryable });
  }
}

function fallbackKey(from: string, normSubj: string, rootRef: string | null): string {
  if (rootRef) return `email:ref:${sha(`${from}\0${rootRef}`, 32)}`;
  const base = `email:${from}:${normSubj || "(no-subject)"}`;
  return base.length <= 240 ? base : `${base.slice(0, 223)}:${sha(base, 16)}`;
}

const failEmail = (error: string, extra?: Partial<EmailSendResult>): EmailSendResult => ({
  ok: false,
  status: null,
  error,
  ...extra,
});

async function ingestEmail(
  deps: AppDeps,
  bridge: BridgeRow,
  account: MailAccountRow,
  uidValidity: number | null,
  imapHost: string,
  item: { uid: number; raw: string; mail: ParsedMail },
  hooks: EmailPollHooks,
): Promise<"created" | "duplicate" | "skipped" | "stopped"> {
  const { uid, raw, mail } = item;
  const from = mail.fromAddress?.trim().toLowerCase() ?? "";
  const rawHeaders = parseRawHeaders(raw);
  if (
    !from ||
    !isAddress(from) ||
    from === account.address.trim().toLowerCase() ||
    isAutoMail(rawHeaders, from)
  )
    return "skipped";
  const subj = oneLine(mail.subject).slice(0, 240);
  const atts: T.DeskAttachment[] = mail.attachments
    .slice(0, 10)
    .map((n) => ({ kind: "file", name: n.slice(0, 200) }));
  const body = (
    mail.text.trim() ||
    atts.map((a) => `[attachment: ${a.name ?? "file"}]`).join(" ") ||
    subj
  ).slice(0, MAX_TEXT);
  if (!body) return "skipped";

  const name = displayNameOf(mail.from, from);
  const rfcId = msgIds(mail.messageId, 1)[0] ?? null;
  const inReplyToIds = msgIds(mail.inReplyTo, 10);
  const rawRefIds = msgIds(mail.references);
  const rootRef = rawRefIds[0] ?? inReplyToIds[0] ?? null;
  const matchRefs = [...new Set([...inReplyToIds, ...rawRefIds.slice(-30).reverse()])].slice(0, 30);
  const storedRefs = [
    ...new Set([...(rootRef ? [rootRef] : []), ...rawRefIds.slice(-28), ...inReplyToIds]),
  ].slice(-30);
  const uidExtId = `email:${account.id}:${uidValidity ?? "-"}:${uid}`;
  const sigs = injectionSignals(name, from, subj, body);
  const notice = injectionNotice("email", name, from, subj, body);
  const meta: EmailMeta = {
    source: `external:email_imap:${bridge.id}:${from}`,
    ...(sigs.length ? { injectionSignals: sigs } : {}),
    ...(notice ? { notice } : {}),
    ...(rfcId ? { emailMessageId: rfcId } : {}),
    ...(storedRefs.length ? { emailReferences: storedRefs } : {}),
  };

  const out = await hooks.enqueue(`desk-in:${bridge.id}:e${bridge.destinationEpoch}`, () =>
    deps.db.transaction(async (tx) => {
      const [b] = await tx.select().from(bridges).where(eq(bridges.id, bridge.id)).for("share");
      if (!b?.enabled || b.mailConnectionId !== account.id || b.destinationEpoch !== bridge.destinationEpoch)
        return { kind: "stopped" as const };
      const scope = and(eq(msgs.bridgeId, b.id), eq(msgs.destinationEpoch, b.destinationEpoch));
      const scopeCols = { workspaceId: b.workspaceId, bridgeId: b.id, destinationEpoch: b.destinationEpoch };
      const [dup] = await tx
        .select({ id: msgs.id })
        .from(msgs)
        .where(and(scope, eq(msgs.externalMessageId, uidExtId)));
      if (dup) return { kind: "duplicate" as const };

      const senderAuthenticated = isSenderAuthenticated(
        rawHeaders,
        from,
        resolveMailAuthTrust(b, account, imapHost),
      );

      let matchedCid: string | null = null;
      if (senderAuthenticated && matchRefs.length) {
        const refMatch = or(
          inArray(msgs.externalMessageId, matchRefs),
          inArray(sql`${msgs.untrustedMetaJson}->>'emailMessageId'`, matchRefs),
        );
        const [hit] = await tx
          .select({ cid: msgs.conversationId })
          .from(msgs)
          .innerJoin(convs, eq(convs.id, msgs.conversationId))
          .where(and(scope, eq(msgs.workspaceId, b.workspaceId), eq(convs.contactHandle, from), refMatch))
          .orderBy(desc(msgs.createdAt), desc(msgs.id))
          .limit(1);
        matchedCid = hit?.cid ?? null;
      }

      const now = deps.now();
      const preview = body.slice(0, 160);
      const patch = {
        ...(name ? { contactName: name } : {}),
        ...(subj ? { subject: sql`coalesce(${convs.subject}, ${subj})` } : {}),
        status: sql`case when ${convs.status} = 'resolved' then 'open' else ${convs.status} end`,
        unreadCount: sql`${convs.unreadCount} + 1`,
        lastMessageAt: now,
        lastMessagePreview: preview,
        updatedAt: now,
      };
      const convWhere = matchedCid
        ? and(
            eq(convs.id, matchedCid),
            eq(convs.workspaceId, b.workspaceId),
            eq(convs.bridgeId, b.id),
            eq(convs.destinationEpoch, b.destinationEpoch),
          )
        : null;
      let conv = convWhere ? (await tx.update(convs).set(patch).where(convWhere).returning())[0] : undefined;
      if (!conv) {
        const externalKey = senderAuthenticated
          ? fallbackKey(from, normSubject(subj), rootRef)
          : `email-unauth:${account.id}:${uidValidity ?? "-"}:${uid}`;
        [conv] = await tx
          .insert(convs)
          .values({
            id: newId("ecv"),
            ...scopeCols,
            platform: b.platform,
            externalKey,
            contactName: name,
            contactHandle: from,
            subject: subj || null,
            unreadCount: 1,
            lastMessageAt: now,
            lastMessagePreview: preview,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [convs.bridgeId, convs.destinationEpoch, convs.externalKey],
            set: patch,
          })
          .returning();
      }
      if (!conv) throw new Error("Failed to upsert email conversation");

      const [msg] = await tx
        .insert(msgs)
        .values({
          id: newId("ems"),
          ...scopeCols,
          conversationId: conv.id,
          direction: "inbound",
          senderType: "contact",
          senderId: from,
          senderName: name,
          body,
          attachmentsJson: atts,
          externalMessageId: uidExtId,
          untrustedMetaJson: meta,
          deliveryStatus: "received",
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      return msg
        ? { kind: "created" as const, bridge: b, conv, msg, senderAuthenticated }
        : { kind: "duplicate" as const };
    }),
  );
  if (out.kind !== "created") return out.kind;
  hooks.onCreated(out.bridge, out.conv, out.msg, from, out.senderAuthenticated);
  return "created";
}

type PollStep =
  | { kind: "msg"; uid: number; raw: string; mail: ParsedMail }
  | { kind: "expunged"; uid: number };

async function pollOne(deps: AppDeps, bridge: BridgeRow, account: MailAccountRow, hooks: EmailPollHooks) {
  const found = await withImap(deps, account, async (imap, secret) => {
    const { uidValidity } = await imap.open("INBOX", true);
    const p = parseCursor(bridge.mailCursorJson);
    const cur =
      p?.accountId === account.id && p.folder === "INBOX" && p.uidValidity === uidValidity ? p : null;
    const all = (await imap.search({ all: true })).sort((a, b) => a - b);
    const top = all.at(-1) ?? 0;
    const imapHost = secret.imap.host;
    if (!cur) return { uidValidity, imapHost, baseline: top as number | null, steps: [] as PollStep[] };
    const fresh = all.filter((u) => u > cur.lastUid);
    if (!fresh.length)
      return { uidValidity, imapHost, baseline: null as number | null, steps: [] as PollStep[] };
    const batch = fresh.slice(0, Math.max(1, hooks.maxPerPoll));
    const fetched = await imap.fetch(batch, 65_536);
    const byUid = new Map(fetched.map((m) => [m.uid, m]));
    const steps: PollStep[] = [];
    for (const uid of batch) {
      const m = byUid.get(uid);
      if (m) {
        steps.push({ kind: "msg", uid, raw: m.raw.toString("latin1"), mail: await parseMail(m.raw) });
        continue;
      }
      // Missing from FETCH: advance past this UID only if IMAP confirms it was genuinely expunged.
      const stillPresent = await imap.search({ uid: `${uid}:${uid}` });
      if (stillPresent.includes(uid)) break;
      steps.push({ kind: "expunged", uid });
    }
    return { uidValidity, imapHost: secret.imap.host, baseline: null as number | null, steps };
  });

  const cursorWhere = and(
    eq(bridges.id, bridge.id),
    eq(bridges.enabled, true),
    eq(bridges.mailConnectionId, account.id),
    eq(bridges.destinationEpoch, bridge.destinationEpoch),
  );
  const save = (lastUid: number) =>
    deps.db
      .update(bridges)
      .set({
        mailCursorJson: { accountId: account.id, folder: "INBOX", uidValidity: found.uidValidity, lastUid },
      })
      .where(cursorWhere);
  if (found.baseline !== null) {
    await save(found.baseline);
    return 0;
  }
  let ingested = 0;
  for (const step of found.steps) {
    if (step.kind === "msg") {
      const res = await ingestEmail(deps, bridge, account, found.uidValidity, found.imapHost, step, hooks);
      if (res === "stopped") return ingested;
      if (res === "created") ingested++;
    }
    await save(step.uid);
  }
  return ingested;
}

export async function pollDeskEmailBridgesInternal(
  deps: AppDeps,
  hooks: EmailPollHooks,
  opts?: { force?: boolean },
): Promise<number> {
  const join = and(eq(mc.id, bridges.mailConnectionId), eq(mc.workspaceId, bridges.workspaceId));
  const cond = and(
    eq(bridges.provider, "email_imap"),
    eq(bridges.enabled, true),
    eq(mc.via, "imap"),
    eq(mc.status, "active"),
  );
  const rows = await deps.db
    .select({ bridge: bridges, account: mc })
    .from(bridges)
    .innerJoin(mc, join)
    .where(cond);
  const nowMs = deps.now().getTime();
  let total = 0;
  for (const { bridge, account } of rows) {
    const last = lastPoll.get(bridge.id);
    if (busy.has(bridge.id) || (!opts?.force && last !== undefined && nowMs - last < hooks.pollMs)) continue;
    busy.add(bridge.id);
    lastPoll.set(bridge.id, nowMs);
    try {
      total += await pollOne(deps, bridge, account, hooks);
    } catch (err) {
      log.warn("desk.email_poll_failed", { bridgeId: bridge.id, err });
    } finally {
      busy.delete(bridge.id);
    }
  }
  return total;
}
