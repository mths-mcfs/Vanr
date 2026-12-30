import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import type * as T from "@vanr/contract";
import { injectionNotice, injectionSignals } from "@vanr/core/injection";
import { type Db, schema } from "@vanr/engine/db";
import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import {
  finalizePendingAdmissionInTx,
  markPendingAdmissionTerminalInTx,
  type PendingRateLimitAdmission,
  persistAndAdmitInboundMessage,
  withLockedBridgeShare,
} from "../desk/admission";
import { type FencedDeliveryResult, InboundDuplicateRollbackError } from "../desk/delivery";
import type { DeskPauseNotificationTask } from "../desk/escalation";
import { notifyDeskHandoff } from "../desk/notify";
import type { DeskTurnRow } from "../desk/turns";
import { badRequest, HttpError, notFound } from "../http";
import { log } from "../logger";
import { takeOpenSenderRateLimitWithCount } from "./desk-audience";
import { fetchImapMessagesChunked, parseFetchedEmail, resolveMailAttachments } from "./desk-email-fetch";
import { type MailAccountRow, sentOutOf, transmitMail, withImap } from "./mail";
import {
  advanceComposioCursor,
  type ComposioCursor,
  cursorWithMeta,
  isProviderNotFoundError,
  listMessages,
  parseComposioCursor,
  planComposioContinuation,
  pollComposioFolder,
  readMessage,
} from "./mail-composio";
import { isAddress } from "./mail-rules";
import { buildMail, type ParsedMail, type ParsedMailWithAttachments } from "./mime";
import { outsideText } from "./outside-text";
import { isMailSendUncertain, SmtpError } from "./smtp";

const {
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
  mailConnections: mc,
} = schema;
type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;
type EmailMeta = T.DeskUntrustedMeta & {
  emailMessageId?: string;
  emailReferences?: string[];
  emailThreadId?: string;
};
export type EmailFencedResult<R> = FencedDeliveryResult<R>;
export interface EmailSendResult {
  ok: boolean;
  status: number | null;
  retryable?: boolean;
  ambiguous?: boolean;
  revoked?: boolean;
  deferred?: boolean;
  ownershipLost?: boolean;
  launched?: boolean;
  deleted?: boolean;
  aborted?: boolean;
  error?: string;
  providerMessageId?: string | null;
}
export interface EmailPollHooks {
  pollMs: number;
  maxPerPoll: number;
  enqueue: <R>(key: string, fn: () => Promise<R>) => Promise<R>;
  onCreated: (
    b: BridgeRow,
    c: ConvRow,
    m: MsgRow,
    senderId: string,
    senderAuth: boolean,
    inlineBlobs?: readonly (Uint8Array | null)[],
    admission?: {
      mediaAllowed: boolean;
      turn: DeskTurnRow | null;
      shouldAbortInFlight: boolean;
      nudgeExistingTurn?: boolean;
    },
  ) => void | Promise<void>;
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

const SINGLE_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const isValidHostname = (v: string) => v.length <= 253 && DOMAIN_RE.test(v) && !isIPv4(v);

export type MailAuthProfile = "custom" | "gmail" | "fastmail" | "outlook";

export interface MailAuthTrust {
  profile: MailAuthProfile;
  exactAuthServIds: readonly string[];
  authServSuffixes: readonly string[];
  internalHosts: readonly string[];
}

type PresetTrust = Omit<MailAuthTrust, "internalHosts">;
const PRESET_AUTH_TRUST: Readonly<Record<string, PresetTrust>> = {
  gmail: { profile: "gmail", exactAuthServIds: ["mx.google.com"], authServSuffixes: [] },
  fastmail: { profile: "fastmail", exactAuthServIds: [], authServSuffixes: ["messagingengine.com"] },
  outlook: { profile: "outlook", exactAuthServIds: [], authServSuffixes: ["protection.outlook.com"] },
};

export function normalizeEmailAuthServId(raw?: string | null): string | null {
  const v = raw?.trim().toLowerCase() ?? "";
  if (!v) return null;
  if (!isValidHostname(v))
    throw badRequest("accountRef must be a valid receiving mail service hostname", { field: "accountRef" });
  return v;
}

function normalizeHopHost(raw: string): string | null {
  const t = raw.trim().toLowerCase();
  if (!t) return null;
  if (t.startsWith("[") || t.endsWith("]")) {
    if (!t.startsWith("[") || !t.endsWith("]")) return null;
    let inner = t.slice(1, -1).trim();
    if (inner.startsWith("ipv6:")) inner = inner.slice(5);
    return isIPv4(inner) || isIPv6(inner) ? inner : null;
  }
  if (t.includes("[") || t.includes("]")) return null;
  if (t.endsWith(".")) {
    const stripped = t.slice(0, -1);
    return stripped && !isIPv4(stripped) && !isIPv6(stripped) ? stripped : null;
  }
  return t;
}

export function resolveMailAuthTrust(
  bridge: Pick<BridgeRow, "accountRef">,
  account: Pick<MailAccountRow, "preset"> & { provider?: string | null },
  imapHost?: string | null,
): MailAuthTrust | null {
  const normImap = imapHost ? normalizeHopHost(imapHost) : null;
  const rawRef = bridge.accountRef?.trim().toLowerCase() ?? "";
  if (rawRef) {
    if (!isValidHostname(rawRef)) return null;
    const internalHosts = normImap && normImap !== rawRef ? [rawRef, normImap] : [rawRef];
    return {
      profile: "custom",
      exactAuthServIds: [rawRef],
      authServSuffixes: [],
      internalHosts,
    };
  }
  const preset = PRESET_AUTH_TRUST[(account.preset ?? account.provider ?? "").trim().toLowerCase()];
  if (!preset) return null;
  return {
    ...preset,
    internalHosts: normImap ? [normImap] : [],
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
  if (raw.startsWith("\r\n") || raw.startsWith("\n")) return [];
  const crlfEnd = raw.indexOf("\r\n\r\n");
  const lfEnd = raw.indexOf("\n\n");
  const useCrlf =
    crlfEnd !== -1 && (lfEnd === -1 || crlfEnd < lfEnd)
      ? true
      : lfEnd !== -1
        ? raw.slice(0, lfEnd).includes("\r\n")
        : raw.includes("\r\n");
  const eol = useCrlf ? "\r\n" : "\n";
  const at = useCrlf ? crlfEnd : lfEnd;
  const head = at === -1 ? raw : raw.slice(0, at);
  const out: RawHeader[] = [];
  let last: RawHeader | null = null;
  for (const line of head.split(eol)) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (last) last.value += line;
    } else {
      const col = line.indexOf(":");
      const name = col > 0 ? line.slice(0, col).trim().toLowerCase() : "";
      last = name ? { name, value: line.slice(col + 1) } : null;
      if (last) out.push(last);
    }
  }
  for (const h of out) h.value = h.value.replace(/^[ \t]+|[ \t]+$/g, "");
  return out;
}

type AuthTok = { k: "a" | "q"; t: string } | { k: ";" };
function tokenizeAuthRes(
  value: string,
  start = 0,
  stopAtSemi = false,
): { toks: AuthTok[]; semiIdx: number } | null {
  const toks: AuthTok[] = [];
  let [i, atom, semiIdx] = [start, "", -1];
  const flush = () => {
    if (atom) toks.push({ k: "a", t: atom });
    atom = "";
  };
  while (i < value.length) {
    const ch = value[i] as string;
    if (ch === ";") {
      flush();
      if (stopAtSemi) {
        semiIdx = i;
        break;
      }
      toks.push({ k: ";" });
      i++;
    } else if (ch === " " || ch === "\t") {
      flush();
      i++;
    } else if (ch === "(") {
      flush();
      let d = 0;
      for (; i < value.length; i++) {
        const c = value[i] as string;
        if (c === "\\") {
          if (++i >= value.length) return null;
        } else if (c === "(") d++;
        else if (c === ")" && --d === 0) break;
        else if ((c < "\x20" && c !== "\t") || c === "\x7f") return null;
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
        } else if ((c < "\x20" && c !== "\t") || c === "\x7f") return null;
        else text += c;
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
  return { toks, semiIdx };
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
  return isValidHostname(d) && (d === dom || (sub && d.endsWith(`.${dom}`)));
};
const identityAligned = (raw: string, from: string, dom: string, sub: boolean, needAt: boolean) => {
  const v = raw.trim().toLowerCase();
  if (!v) return false;
  if (!v.includes("@")) return !needAt && domainAligned(v, dom, sub);
  return v.startsWith("@") ? domainAligned(v.slice(1), dom, sub) : v === from;
};

function authServMatches(
  authServId: string,
  trust: MailAuthTrust,
  requiredAuthServId?: string | null,
): boolean {
  if (requiredAuthServId) return authServId === requiredAuthServId;
  if (trust.exactAuthServIds.includes(authServId)) return true;
  return trust.authServSuffixes.some((suf) => domainAligned(authServId, suf, true));
}

function readLeadingAuthServId(value: string): string | null {
  let i = 0;
  while (i < value.length) {
    const ch = value[i] as string;
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if (ch === "(") {
      let depth = 0;
      for (; i < value.length; i++) {
        const c = value[i] as string;
        if (c === "\\") {
          if (++i >= value.length) return null;
        } else if (c === "(") depth++;
        else if (c === ")" && --depth === 0) break;
        else if ((c < "\x20" && c !== "\t") || c === "\x7f") return null;
      }
      if (depth !== 0) return null;
      i++;
      continue;
    }
    break;
  }
  if (i >= value.length) return null;
  if (value[i] === '"') {
    let [text, closed] = ["", false];
    for (i++; i < value.length; i++) {
      const c = value[i] as string;
      if (c === "\\") {
        if (++i >= value.length) return null;
        text += value[i] as string;
      } else if (c === '"') {
        closed = true;
        break;
      } else if ((c < "\x20" && c !== "\t") || c === "\x7f") return null;
      else text += c;
    }
    if (!closed) return null;
    const next = value[i + 1];
    if (next !== undefined && !/[ \t;()]/.test(next)) return null;
    return text.toLowerCase();
  }
  let atom = "";
  for (; i < value.length; i++) {
    const c = value[i] as string;
    if (c === " " || c === "\t" || c === ";" || c === "(" || c === ")") break;
    if (c === '"' || c < "\x21" || c > "\x7e") return null;
    atom += c;
  }
  return atom ? atom.toLowerCase() : null;
}

function extractTrustedAuthSegs(
  value: string,
  trust: MailAuthTrust,
  requiredAuthServId?: string | null,
): "ignore" | "malformed" | AuthTok[][] {
  const leadId = readLeadingAuthServId(value);
  if (leadId !== null && isValidHostname(leadId) && !authServMatches(leadId, trust, requiredAuthServId)) {
    return "ignore";
  }

  const headRes = tokenizeAuthRes(value, 0, true);
  if (!headRes?.toks.length) return "malformed";
  const { toks: seg0, semiIdx } = headRes;

  const firstPair = readAuthPair(seg0, 0);
  if (
    trust.profile === "outlook" &&
    !requiredAuthServId &&
    firstPair &&
    !firstPair.quoted &&
    /^[a-z0-9-]+(?:\/\d+)?$/i.test(firstPair.key) &&
    /^[a-z0-9-]+$/i.test(firstPair.value)
  ) {
    if (semiIdx === -1) return [seg0];
    const rest = tokenizeAuthRes(value, semiIdx + 1, false);
    if (!rest) return "malformed";
    const segs: AuthTok[][] = [seg0, []];
    for (const tok of rest.toks) tok.k === ";" ? segs.push([]) : segs.at(-1)?.push(tok);
    return segs;
  }

  const idTok = seg0[0];
  if (!idTok || (idTok.k !== "a" && idTok.k !== "q")) return "malformed";
  const authServId = idTok.t.toLowerCase();
  if (!isValidHostname(authServId) || !authServMatches(authServId, trust, requiredAuthServId))
    return "ignore";

  if (seg0.length > 2) return "malformed";
  const verTok = seg0[1];
  if (verTok && (verTok.k !== "a" || verTok.t !== "1")) return "malformed";
  if (semiIdx === -1) return "malformed";
  const rest = tokenizeAuthRes(value, semiIdx + 1, false);
  if (!rest) return "malformed";
  const segs: AuthTok[][] = [[]];
  for (const tok of rest.toks) tok.k === ";" ? segs.push([]) : segs.at(-1)?.push(tok);
  return segs;
}

function expandIPv6(ip: string): number[] | null {
  if (!isIPv6(ip)) return null;
  let s = ip.toLowerCase();
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!isIPv4(tail)) return null;
    const [a, b, c, d] = tail.split(".").map(Number) as [number, number, number, number];
    s = `${s.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right].map((g) => Number.parseInt(g, 16));
  return groups.length === 8 && groups.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff)
    ? groups
    : null;
}

function ipv4OctetsOf(ip: string): [number, number, number, number] | null {
  if (isIPv4(ip)) {
    const o = ip.split(".").map(Number);
    return [o[0] as number, o[1] as number, o[2] as number, o[3] as number];
  }
  const g = expandIPv6(ip);
  if (g && g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return [(g[6] as number) >> 8, (g[6] as number) & 0xff, (g[7] as number) >> 8, (g[7] as number) & 0xff];
  }
  return null;
}

function isLoopbackIp(ip: string): boolean {
  const v4 = ipv4OctetsOf(ip);
  if (v4) return v4[0] === 127;
  const g = expandIPv6(ip);
  return Boolean(
    g &&
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      g[6] === 0 &&
      g[7] === 1,
  );
}

function isPrivate10Ip(ip: string): boolean {
  const v4 = ipv4OctetsOf(ip);
  return Boolean(v4 && v4[0] === 10);
}

function isPrivateInternalIp(ip: string): boolean {
  const v4 = ipv4OctetsOf(ip);
  if (v4) {
    return v4[0] === 10 || (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31) || (v4[0] === 192 && v4[1] === 168);
  }
  const g = expandIPv6(ip);
  if (!g) return false;
  const first = g[0] as number;
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

function isMicrosoftExchangeIp(ip: string): boolean {
  if (isLoopbackIp(ip) || isPrivateInternalIp(ip)) return true;
  const g = expandIPv6(ip);
  if (!g) return false;
  const [g0, g1, g2] = g as [number, number, number];
  return (
    (g0 === 0x2603 && (g1 & 0xff00) === 0x1000) ||
    (g0 === 0x2a01 && g1 === 0x0111 && (g2 & 0xfc00) === 0xf400)
  );
}

const isLoopbackName = (host: string) =>
  host === "localhost" || host === "localhost.localdomain" || host === "ip6-localhost";

type ReceivedTok = { k: "w" | "c"; t: string };
function splitReceived(value: string): { toks: ReceivedTok[]; datePart: string } | null {
  const toks: ReceivedTok[] = [];
  let [i, word, semiIdx] = [0, "", -1];
  const flush = () => {
    if (word) toks.push({ k: "w", t: word });
    word = "";
  };
  while (i < value.length) {
    const ch = value[i] as string;
    if (ch === ";") {
      flush();
      semiIdx = i;
      break;
    }
    if (ch === " " || ch === "\t") {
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
        } else if ((c < "\x20" && c !== "\t") || c === "\x7f") return null;
        else text += c;
      }
      if (depth !== 0) return null;
      toks.push({ k: "c", t: text });
      i++;
    } else if (ch === ")") return null;
    else if (ch >= "\x21" && ch <= "\x7e") {
      word += ch;
      i++;
    } else return null;
  }
  if (semiIdx === -1) return null;
  return { toks, datePart: value.slice(semiIdx + 1) };
}

const RFC5322_WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const RFC5322_MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
] as const;
const RFC5322_MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const RFC5322_OBS_ZONE_RE = /^(?:ut|gmt|[ecmp][sd]t|[a-ik-z])$/i;

function decodeRfc5322Year(rawYear: string): number {
  const num = Number(rawYear);
  if (!Number.isSafeInteger(num)) return -1;
  if (rawYear.length === 2) return num < 50 ? 2000 + num : 1900 + num;
  if (rawYear.length === 3) return 1900 + num;
  return num >= 1900 ? num : -1;
}

function isValidReceivedDate(raw: string): boolean {
  let pos = 0;
  const len = raw.length;
  const isWsp = (ch: string) => ch === " " || ch === "\t";
  const isDigit = (ch: string) => ch >= "0" && ch <= "9";
  const isAlpha = (ch: string) => (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");

  const skipCfws = (): { ok: boolean; endedWithWsp: boolean } => {
    let endedWithWsp = false;
    while (pos < len) {
      const ch = raw[pos] as string;
      if (isWsp(ch)) {
        pos++;
        endedWithWsp = true;
      } else if (ch === "(") {
        let depth = 0;
        for (; pos < len; pos++) {
          const c = raw[pos] as string;
          if (c === "\\") {
            if (++pos >= len) return { ok: false, endedWithWsp: false };
          } else if (c === "(") {
            depth++;
          } else if (c === ")") {
            if (--depth === 0) {
              pos++;
              break;
            }
          } else if ((c < "\x20" && c !== "\t") || c === "\x7f") {
            return { ok: false, endedWithWsp: false };
          }
        }
        if (depth !== 0) return { ok: false, endedWithWsp: false };
        endedWithWsp = false;
      } else {
        break;
      }
    }
    return { ok: true, endedWithWsp };
  };

  const readDigits = (): string => {
    const start = pos;
    while (pos < len && isDigit(raw[pos] as string)) pos++;
    return raw.slice(start, pos);
  };

  const readAlpha = (): string => {
    const start = pos;
    while (pos < len && isAlpha(raw[pos] as string)) pos++;
    return raw.slice(start, pos);
  };

  if (!skipCfws().ok) return false;
  let expectedDow = -1;
  if (pos < len && isAlpha(raw[pos] as string)) {
    const dowTok = readAlpha().toLowerCase();
    expectedDow = RFC5322_WEEKDAYS.indexOf(dowTok as (typeof RFC5322_WEEKDAYS)[number]);
    if (expectedDow < 0) return false;
    if (!skipCfws().ok || raw[pos] !== ",") return false;
    pos++;
    if (!skipCfws().ok) return false;
  }

  const dayStr = readDigits();
  if (dayStr.length < 1 || dayStr.length > 2) return false;
  const day = Number(dayStr);
  if (!skipCfws().ok) return false;

  const monthTok = readAlpha().toLowerCase();
  const monthIdx = RFC5322_MONTHS.indexOf(monthTok as (typeof RFC5322_MONTHS)[number]);
  if (monthIdx < 0) return false;
  if (!skipCfws().ok) return false;

  const yearDigits = readDigits();
  if (yearDigits.length < 2) return false;
  if (!skipCfws().ok) return false;

  let rawYear: string;
  let hourStr: string;
  if (raw[pos] === ":") {
    if (yearDigits.length < 4) return false;
    rawYear = yearDigits.slice(0, -2);
    hourStr = yearDigits.slice(-2);
  } else {
    rawYear = yearDigits;
    hourStr = readDigits();
    if (hourStr.length !== 2) return false;
    if (!skipCfws().ok || raw[pos] !== ":") return false;
  }

  pos++;
  if (!skipCfws().ok) return false;
  const minStr = readDigits();
  if (minStr.length !== 2) return false;
  const afterMin = skipCfws();
  if (!afterMin.ok) return false;

  let sec = 0;
  let beforeZone = afterMin;
  if (raw[pos] === ":") {
    pos++;
    if (!skipCfws().ok) return false;
    const secStr = readDigits();
    if (secStr.length !== 2) return false;
    sec = Number(secStr);
    beforeZone = skipCfws();
    if (!beforeZone.ok) return false;
  }

  if (raw[pos] === "+" || raw[pos] === "-") {
    if (!beforeZone.endedWithWsp) return false;
    pos++;
    const tzDigits = readDigits();
    if (tzDigits.length !== 4) return false;
    const [tzH, tzM] = [Number(tzDigits.slice(0, 2)), Number(tzDigits.slice(2, 4))];
    if (tzH > 23 || tzM > 59) return false;
  } else {
    const obsZone = readAlpha();
    if (!RFC5322_OBS_ZONE_RE.test(obsZone)) return false;
  }

  if (!skipCfws().ok || pos !== len) return false;

  const year = decodeRfc5322Year(rawYear);
  const hour = Number(hourStr);
  const min = Number(minStr);
  if (year < 1900 || hour > 23 || min > 59 || sec > 60) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = monthIdx === 1 && isLeap ? 29 : (RFC5322_MONTH_DAYS[monthIdx] as number);
  if (day < 1 || day > maxDay) return false;
  if (
    expectedDow >= 0 &&
    new Date(Date.UTC(2000 + (year % 400), monthIdx, day)).getUTCDay() !== expectedDow
  ) {
    return false;
  }
  return true;
}

const OPT_RECEIVED_KWS = new Set(["via", "with", "id", "for", "convert"]);
const ALL_RECEIVED_KWS = new Set(["from", "by", "via", "with", "id", "for", "convert"]);

interface ParsedReceivedHop {
  from: string | null;
  fromComments: string[];
  by: string;
  byComments: string[];
  withProto: string | null;
}

function parseReceivedHop(value: string): ParsedReceivedHop | null {
  const split = splitReceived(value);
  if (!split?.toks.length || !isValidReceivedDate(split.datePart)) return null;
  const { toks } = split;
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
    const lowFrom = from.toLowerCase();
    if (lowFrom === "from" || lowFrom === "by") return null;
    skipC(fromComments);
  }
  if (toks[i]?.k !== "w" || toks[i]?.t.toLowerCase() !== "by") return null;
  i++;
  skipC();
  if (toks[i]?.k !== "w") return null;
  const by = (toks[i++] as ReceivedTok).t;
  const lowBy = by.toLowerCase();
  if (lowBy === "from" || lowBy === "by") return null;
  const byComments: string[] = [];
  skipC(byComments);

  const seen = new Set<string>();
  let withProto: string | null = null;
  while (i < toks.length) {
    skipC();
    if (i >= toks.length) break;
    if (toks[i]?.k !== "w") return null;
    const kw = (toks[i++] as ReceivedTok).t.toLowerCase();
    if (!OPT_RECEIVED_KWS.has(kw) || seen.has(kw)) return null;
    seen.add(kw);
    skipC();
    const vals: string[] = [];
    while (i < toks.length) {
      if (toks[i]?.k === "c") {
        i++;
        continue;
      }
      const w = (toks[i] as ReceivedTok).t;
      if (ALL_RECEIVED_KWS.has(w.toLowerCase())) break;
      vals.push(w);
      i++;
    }
    if (!vals.length) return null;
    const joined = vals.join(" ").toLowerCase();
    if (kw === "with") {
      if (vals.length === 1) {
        if (!/^[a-z0-9-]+$/i.test(vals[0] as string)) return null;
        withProto = joined;
      } else if (joined === "microsoft smtp server") {
        withProto = joined;
      } else return null;
    } else if (kw === "via") {
      if (vals.length === 1) {
        if (!/^[a-z0-9-]+$/i.test(vals[0] as string)) return null;
      } else if (joined !== "frontend transport" && joined !== "mailbox transport") return null;
    } else if (vals.length !== 1) return null;
  }
  return { from, fromComments, by, byComments, withProto };
}

function parseIpToken(raw: string): { kind: "ip"; ip: string } | { kind: "bad_bracket" } | null {
  const t = raw.trim();
  if (!t) return null;
  if (t.startsWith("[")) {
    const close = t.indexOf("]");
    if (close <= 1) return { kind: "bad_bracket" };
    const tail = t.slice(close + 1);
    if (tail && !/^:\d{1,5}$/.test(tail)) return { kind: "bad_bracket" };
    let inner = t.slice(1, close).trim().toLowerCase();
    if (inner.startsWith("ipv6:")) inner = inner.slice(5);
    return isIPv4(inner) || isIPv6(inner) ? { kind: "ip", ip: inner } : { kind: "bad_bracket" };
  }
  if (t.includes("[") || t.includes("]")) return { kind: "bad_bracket" };
  const low = t.toLowerCase();
  if (isIPv4(low)) return { kind: "ip", ip: low };
  const v4Port = /^(\d+\.\d+\.\d+\.\d+):\d{1,5}$/.exec(low);
  if (v4Port && isIPv4(v4Port[1] as string)) return { kind: "ip", ip: v4Port[1] as string };
  const v6 = low.startsWith("ipv6:") ? low.slice(5) : low;
  if (isIPv6(v6)) return { kind: "ip", ip: v6 };
  return null;
}

function inspectFromComments(
  comments: readonly string[],
  allowIp: (ip: string) => boolean,
  allowHost: (host: string) => boolean,
): boolean {
  let ipCount = 0;
  for (const raw of comments) {
    const parts = raw
      .trim()
      .split(/[\s,;()]+/)
      .filter(Boolean);
    for (const part of parts) {
      let tok = part;
      const eq = part.indexOf("=");
      if (eq >= 0) {
        const k = part.slice(0, eq).toLowerCase();
        const v = part.slice(eq + 1);
        if (k === "port" && /^\d{1,5}$/.test(v)) continue;
        if (!v) return false;
        tok = v;
      }
      const ipRes = parseIpToken(tok);
      if (ipRes?.kind === "bad_bracket") return false;
      if (ipRes?.kind === "ip") {
        if (!allowIp(ipRes.ip)) return false;
        ipCount++;
        continue;
      }
      let hostTok = tok;
      if (tok.includes("@")) {
        const at = tok.indexOf("@");
        if (at === 0 || at !== tok.lastIndexOf("@") || at === tok.length - 1) return false;
        hostTok = tok.slice(at + 1);
      }
      const host = hostTok.toLowerCase().replace(/\.$/, "");
      if (!host || !allowHost(host)) return false;
    }
  }
  return ipCount > 0;
}

interface ReceivedWalkState {
  gmailIngressCrossed: boolean;
  fastmailMilterHost: string | null;
}

function canCrossReceivedHop(value: string, trust: MailAuthTrust, state: ReceivedWalkState): boolean {
  const hop = parseReceivedHop(value);
  if (!hop) return false;
  const by = normalizeHopHost(hop.by);
  if (!by) return false;

  if (trust.profile === "gmail") {
    if (state.gmailIngressCrossed) return false;
    if (hop.from === null) return isIPv4(by) || isIPv6(by) || domainAligned(by, "google.com", true);
    if (by === "mx.google.com" && normalizeHopHost(hop.from) !== null) {
      state.gmailIngressCrossed = true;
      return true;
    }
    return false;
  }

  if (trust.profile === "fastmail") {
    if (state.fastmailMilterHost !== null) return false;
    const isFmSlot = (h: string) => SINGLE_LABEL_RE.test(h) && /^slot[a-z0-9-]+$/.test(h);
    const isFmShortHost = (h: string) =>
      SINGLE_LABEL_RE.test(h) &&
      /^(?:slot[a-z0-9-]+|(?:[a-z0-9]{2,6}-)?(?:mx|compute|lmtpproxy|mailmx)[a-z0-9-]*)$/.test(h);
    const isFmBy = (h: string) =>
      isFmShortHost(h) ||
      domainAligned(h, "internal", true) ||
      domainAligned(h, "messagingengine.com", true) ||
      domainAligned(h, "fastmail.com", true);
    const isFmHost = (h: string) => isLoopbackName(h) || isLoopbackIp(h) || isPrivate10Ip(h) || isFmBy(h);

    const isAuthMilter = hop.byComments.some((c) => c.trim().toLowerCase() === "authentication milter");
    if (isAuthMilter) {
      if (!domainAligned(by, "messagingengine.com", true)) return false;
      if (hop.withProto !== null && !["esmtp", "esmtps", "smtp"].includes(hop.withProto)) return false;
      if (hop.from === null) return false;
      const from = normalizeHopHost(hop.from);
      if (
        !from ||
        !(from === "mailmx" || (/^mailmx\d*\./.test(from) && domainAligned(from, "internal", true)))
      )
        return false;
      if (!inspectFromComments(hop.fromComments, isLoopbackIp, isFmHost)) return false;
      state.fastmailMilterHost = by;
      return true;
    }

    if (!isFmBy(by)) return false;
    if (isFmSlot(by)) {
      if (hop.withProto !== "lmtp" && hop.withProto !== "lmtpa") return false;
    } else if (
      hop.withProto !== null &&
      !["lmtp", "lmtpa", "esmtp", "esmtps", "esmtpa", "esmtpsa", "smtp"].includes(hop.withProto)
    ) {
      return false;
    }
    if (hop.from === null) return true;
    const from = normalizeHopHost(hop.from);
    if (!from || !isFmHost(from)) return false;
    return inspectFromComments(hop.fromComments, (ip) => isLoopbackIp(ip) || isPrivate10Ip(ip), isFmHost);
  }

  if (trust.profile === "outlook") {
    const isMsHost = (h: string) =>
      isValidHostname(h) &&
      (h.endsWith(".prod.outlook.com") ||
        h.endsWith(".prod.exchangelabs.com") ||
        domainAligned(h, "outlook.office365.com", true) ||
        h.endsWith(".protection.outlook.com"));
    if (!isMsHost(by)) return false;
    if (hop.from === null) return true;
    const from = normalizeHopHost(hop.from);
    if (!from || !isMsHost(from)) return false;
    return inspectFromComments(
      hop.fromComments,
      isMicrosoftExchangeIp,
      (h) => isMsHost(h) || isLoopbackName(h),
    );
  }

  const isCustomBy = (h: string) => isLoopbackName(h) || isLoopbackIp(h) || trust.internalHosts.includes(h);
  const isCustomFrom = (h: string) =>
    isIPv4(h) || isIPv6(h) ? isLoopbackIp(h) : isLoopbackName(h) || trust.internalHosts.includes(h);
  if (!isCustomBy(by)) return false;
  if (hop.from === null) return true;
  const from = normalizeHopHost(hop.from);
  if (!from || !isCustomFrom(from)) return false;
  return inspectFromComments(hop.fromComments, isLoopbackIp, isCustomFrom);
}

export function isSenderAuthenticated(
  headers: readonly RawHeader[],
  from: string,
  trust: MailAuthTrust | null,
): boolean {
  if (!trust) return false;
  const normFrom = from.trim().toLowerCase();
  const fromDom = normFrom.slice(normFrom.lastIndexOf("@") + 1);
  if (!isValidHostname(fromDom)) return false;
  const walkState: ReceivedWalkState = {
    gmailIngressCrossed: false,
    fastmailMilterHost: null,
  };
  let [hasPass, dmarcFailed] = [false, false];
  for (const h of headers) {
    if (h.name === "received") {
      if (!canCrossReceivedHop(h.value, trust, walkState)) break;
      continue;
    }
    if (h.name !== "authentication-results") continue;
    const parsed = extractTrustedAuthSegs(h.value, trust, walkState.fastmailMilterHost);
    if (parsed === "ignore") continue;
    if (parsed === "malformed") return false;
    for (const seg of parsed) {
      const head = seg.length ? readAuthPair(seg, 0) : null;
      if (!head || head.quoted) continue;
      const methodMatch = /^([a-z0-9-]+)(?:\/(\d+))?$/i.exec(head.key);
      if (!methodMatch || (methodMatch[2] !== undefined && methodMatch[2] !== "1")) continue;
      const [method, res] = [(methodMatch[1] as string).toLowerCase(), head.value.toLowerCase()];
      if ((method !== "dmarc" && method !== "dkim") || !/^[a-z0-9-]+$/.test(res)) continue;
      if (method === "dmarc" && ["fail", "permerror", "temperror"].includes(res)) {
        dmarcFailed = true;
        continue;
      }
      if (res !== "pass") continue;
      const props = new Map<string, string[]>();
      let [idx, ok, sawReason, sawAction] = [head.next, true, false, false];
      while (idx < seg.length) {
        const p = readAuthPair(seg, idx);
        if (!p) {
          ok = false;
          break;
        }
        const k = p.key.toLowerCase();
        if (k === "reason" && !sawReason && props.size === 0) {
          if (!p.quoted && (!p.value || /[<>@,:;\\/[\]?=]/.test(p.value))) {
            ok = false;
            break;
          }
          sawReason = true;
          idx = p.next;
          continue;
        }
        if (
          trust.profile === "outlook" &&
          method === "dmarc" &&
          k === "action" &&
          !sawAction &&
          props.size === 0
        ) {
          if (p.quoted || !/^[a-z0-9-]+$/i.test(p.value)) {
            ok = false;
            break;
          }
          sawAction = true;
          idx = p.next;
          continue;
        }
        if (trust.profile === "fastmail" && method === "dkim" && k === "x-bits") {
          if (p.quoted || !/^\d+$/.test(p.value)) {
            ok = false;
            break;
          }
          idx = p.next;
          continue;
        }
        if (!/^[a-z0-9-]+\.[a-z0-9-]+$/i.test(k)) {
          ok = false;
          break;
        }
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
  return row?.status === "active" && (row.via === "imap" || row.via === "composio") ? row : null;
}

export async function requireActiveImapConn(db: Db, wsId: string, rawId?: string | null) {
  const id = rawId?.trim();
  if (!id) throw badRequest("mailConnectionId is required for email_imap", { field: "mailConnectionId" });
  const [row] = await db
    .select()
    .from(mc)
    .where(and(eq(mc.id, id), eq(mc.workspaceId, wsId)));
  if (!row) throw notFound("Mail connection not found");
  if (row.via !== "imap" && row.via !== "composio")
    throw badRequest("Email bridge requires an IMAP or Composio mail connection", {
      field: "mailConnectionId",
    });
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
  if (!account) return { ok: false, status: null, message: "Linked mail connection is unavailable" };
  try {
    if (account.via === "composio") {
      const messages = await listMessages(deps, account, { folder: "INBOX", limit: 100 });
      return { ok: true, status: 200, message: `INBOX verified (${messages.length} messages)` };
    }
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
  let threadId: string | null = null;
  for (const r of recent) {
    const m = r.meta as EmailMeta | null;
    if (r.dir === "inbound") {
      for (const ref of m?.emailReferences ?? []) for (const t of msgIds(ref)) chain.add(t);
      if (typeof m?.emailThreadId === "string" && m.emailThreadId) threadId = m.emailThreadId;
    }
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
    threadId,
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
        return transmitMail(
          deps,
          account,
          { from, to: [recipient] },
          raw,
          account.via === "composio" && account.provider === "gmail" && hdr.threadId
            ? { threadId: hdr.threadId }
            : undefined,
        );
      },
      { externalMessageId: rfcId, providerMessageId: rfcId },
    );
    if (out.kind === "ownership_lost")
      return failEmail("delivery_ownership_lost", { ownershipLost: true, launched: false });
    if (out.kind === "deferred") return failEmail(out.reason, { deferred: true, launched: false });
    return out.kind === "revoked"
      ? failEmail(out.reason, { revoked: true, deleted: out.deleted, launched: false })
      : { ok: true, status: 250, launched: true, providerMessageId: rfcId };
  } catch (err) {
    if (sentOutOf(err)) {
      log.warn("desk.email_sent_post_error", {
        bridgeId: msg.bridgeId,
        messageId: msg.id,
        err: outsideText(err, []),
      });
      return { ok: true, status: 250, launched: true, providerMessageId: rfcId };
    }
    if (typeof err === "string" || signal?.aborted) {
      const reason =
        typeof signal?.reason === "string" ? signal.reason : typeof err === "string" ? err : "bridge_revoked";
      const deleted = reason === "bridge_deleted";
      return launched
        ? failEmail(reason, { ambiguous: true, deleted, launched: true })
        : failEmail(reason, { revoked: true, deleted, aborted: true, launched: false });
    }
    if (isMailSendUncertain(err))
      return failEmail(outsideText(err, []) || "Mail delivery outcome unknown", {
        retryable: false,
        ambiguous: true,
        launched: true,
      });
    const { retryable, message } = classifyEmailError(err);
    return failEmail(message, { retryable, launched });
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
  item: {
    uid: number | string;
    raw: string;
    mail: ParsedMail | ParsedMailWithAttachments;
    threadId?: string | null;
    truncated?: boolean;
  },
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
  const { attachments: atts, inlineBlobs } = resolveMailAttachments(mail, item.truncated);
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
    ...(item.threadId ? { emailThreadId: item.threadId } : {}),
  };

  const out = await hooks.enqueue(`desk-in:${bridge.id}:e${bridge.destinationEpoch}`, async () => {
    let phase1:
      | { kind: "stopped" | "duplicate" }
      | {
          kind: "created";
          bridge: BridgeRow;
          conv: ConvRow;
          msg: MsgRow;
          senderAuthenticated: boolean;
          mediaAllowed: boolean;
          turn: DeskTurnRow | null;
          shouldAbortInFlight: boolean;
          nudgeExistingTurn?: boolean;
          ttlPendingAlert?: DeskPauseNotificationTask | null;
        }
      | (PendingRateLimitAdmission & { senderAuthenticated: boolean });
    const toCreated = (
      b: BridgeRow,
      f: Extract<Awaited<ReturnType<typeof persistAndAdmitInboundMessage>>, { kind: "created" }>,
      senderAuthenticated: boolean,
    ) => ({
      kind: "created" as const,
      bridge: b,
      conv: f.conv,
      msg: f.msg,
      senderAuthenticated,
      mediaAllowed: f.mediaAllowed,
      turn: f.turn,
      shouldAbortInFlight: f.shouldAbortInFlight,
      nudgeExistingTurn: f.nudgeExistingTurn,
      ttlPendingAlert: f.ttlPendingAlert,
    });
    try {
      phase1 = await withLockedBridgeShare(
        deps.db,
        bridge.workspaceId,
        bridge.id,
        async (tx, b) => {
          if (
            !b?.enabled ||
            b.mailConnectionId !== account.id ||
            b.destinationEpoch !== bridge.destinationEpoch
          )
            return { kind: "stopped" as const };
          const scope = and(eq(msgs.bridgeId, b.id), eq(msgs.destinationEpoch, b.destinationEpoch));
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
          const externalKey = senderAuthenticated
            ? fallbackKey(from, normSubject(subj), rootRef)
            : `email-unauth:${account.id}:${uidValidity ?? "-"}:${uid}`;
          const persisted = await persistAndAdmitInboundMessage(tx, deps, {
            bridge: b,
            externalMessageId: uidExtId,
            existingConversationId: matchedCid,
            externalKey,
            contactHandle: from,
            contactName: name,
            subject: subj || null,
            body,
            preview: body.slice(0, 160),
            attachments: atts,
            meta,
            target: from,
            isGroup: false,
            requireSenderAuth: true,
            senderAuthenticated,
            deferOpenRateLimit: true,
            expectedMailConnectionId: account.id,
            now: deps.now(),
          });
          if (persisted.kind === "duplicate") return { kind: "duplicate" as const };
          if (persisted.kind === "needs_rate_limit") return { ...persisted, senderAuthenticated };
          return toCreated(b, persisted, senderAuthenticated);
        },
        () => ({ kind: "stopped" as const }),
      );
    } catch (err) {
      if (err instanceof InboundDuplicateRollbackError) return { kind: "duplicate" as const };
      throw err;
    }
    if (phase1.kind !== "needs_rate_limit") return phase1;
    const rateVerdict = await takeOpenSenderRateLimitWithCount(deps, phase1.bridge, from, {
      preserveCase: false,
      idempotencyKey: phase1.msg.id,
    });
    return withLockedBridgeShare(
      deps.db,
      bridge.workspaceId,
      bridge.id,
      async (tx, b) => {
        if (
          !b?.enabled ||
          b.mailConnectionId !== account.id ||
          b.destinationEpoch !== phase1.bridge.destinationEpoch
        ) {
          await markPendingAdmissionTerminalInTx(tx, phase1.msg.id, "manual", phase1.claimToken);
          return { kind: "stopped" as const };
        }
        const [liveConv] = await tx
          .select()
          .from(convs)
          .where(and(eq(convs.workspaceId, b.workspaceId), eq(convs.id, phase1.conv.id)))
          .for("no key update");
        if (!liveConv) return { kind: "stopped" as const };
        const finalized = await finalizePendingAdmissionInTx(tx, deps, {
          bridge: b,
          conv: liveConv,
          msg: phase1.msg,
          target: phase1.target,
          isGroup: false,
          requireSenderAuth: true,
          senderAuthenticated: phase1.senderAuthenticated,
          expectedAutomationGeneration: phase1.expectedAutomationGeneration,
          autoReplyEligibleAtReceipt: phase1.autoReplyEligibleAtReceipt,
          lazyResumeEligibleAtReceipt: phase1.lazyResumeEligibleAtReceipt,
          claimToken: phase1.claimToken,
          rateVerdict,
          now: deps.now(),
        });
        return finalized
          ? toCreated(b, finalized, phase1.senderAuthenticated)
          : { kind: "duplicate" as const };
      },
      () => ({ kind: "stopped" as const }),
    );
  });
  if (out.kind !== "created") return out.kind;
  if (out.ttlPendingAlert) await notifyDeskHandoff(deps, out.ttlPendingAlert).catch(() => {});
  await hooks.onCreated(out.bridge, out.conv, out.msg, from, out.senderAuthenticated, inlineBlobs, {
    mediaAllowed: out.mediaAllowed,
    turn: out.turn,
    shouldAbortInFlight: out.shouldAbortInFlight,
    nudgeExistingTurn: out.nudgeExistingTurn,
  });
  return "created";
}

type PollStep =
  | { kind: "msg"; uid: number; raw: string; mail: ParsedMailWithAttachments; truncated: boolean }
  | { kind: "expunged"; uid: number };

async function pollOneComposio(
  deps: AppDeps,
  bridge: BridgeRow,
  account: MailAccountRow,
  hooks: EmailPollHooks,
): Promise<number> {
  const existing = parseComposioCursor(bridge.mailCursorJson, account.id, "INBOX");
  const maxItems = Math.max(1, hooks.maxPerPoll);
  const batchResult = await pollComposioFolder(
    deps,
    account,
    "INBOX",
    existing,
    existing ? { maxItems } : undefined,
  );
  const save = (cursor: ComposioCursor) =>
    deps.db
      .update(bridges)
      .set({ mailCursorJson: cursor as unknown as Record<string, unknown> })
      .where(
        and(
          eq(bridges.id, bridge.id),
          eq(bridges.enabled, true),
          eq(bridges.mailConnectionId, account.id),
          eq(bridges.destinationEpoch, bridge.destinationEpoch),
        ),
      );
  const plan = planComposioContinuation(existing, batchResult);
  if (!existing) {
    let cursor: ComposioCursor | null = null;
    for (const item of batchResult.items) {
      cursor = advanceComposioCursor(
        cursor,
        account.id,
        "INBOX",
        { id: item.id, timestampMs: item.timestampMs ?? (Date.parse(item.date ?? "") || 0) },
        plan.baselineMeta,
      );
    }
    await save(
      cursor ?? {
        accountId: account.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: 0,
        watermarkMs: 0,
        seenAtWatermark: [],
        ...plan.baselineMeta,
      },
    );
    return 0;
  }
  const fresh = batchResult.items.slice(0, maxItems);
  const deferredIds = [...batchResult.overflowIds, ...batchResult.items.slice(fresh.length).map((i) => i.id)];
  const prevPendingSet = new Set(existing.pendingIds ?? []);
  const pendingFailures = new Set(batchResult.failedIds);
  const pendingCarry = new Set<string>(deferredIds);
  for (const item of fresh) {
    if (prevPendingSet.has(item.id)) pendingCarry.add(item.id);
  }
  const nextPendingList = (tail: readonly string[] = []) => [
    ...new Set([...pendingFailures, ...tail, ...pendingCarry]),
  ];
  if (fresh.length === 0) {
    await save(
      cursorWithMeta(
        existing,
        account.id,
        "INBOX",
        plan.metaFor({
          hasPendingFailures: pendingFailures.size > 0,
          hasPendingCarry: pendingCarry.size > 0,
          isFinalStep: true,
          pendingIds: nextPendingList(),
        }),
      ),
    );
    return 0;
  }
  let ingested = 0;
  let cursor: ComposioCursor = existing;
  for (let i = 0; i < fresh.length; i++) {
    const item = fresh[i] as (typeof fresh)[number];
    const tailIds = fresh.slice(i + 1).map((x) => x.id);
    let msg: Awaited<ReturnType<typeof readMessage>>;
    try {
      msg = await readMessage(deps, account, item.id, { folder: "INBOX" });
    } catch (err) {
      if (isProviderNotFoundError(err)) {
        pendingCarry.delete(item.id);
        pendingFailures.delete(item.id);
        cursor = advanceComposioCursor(
          cursor,
          account.id,
          "INBOX",
          { id: item.id, timestampMs: item.timestampMs ?? (Date.parse(item.date ?? "") || 0) },
          {
            holdWatermark: true,
            ...plan.metaFor({
              hasPendingFailures: pendingFailures.size > 0,
              hasPendingCarry: pendingCarry.size > 0,
              isFinalStep: i === fresh.length - 1,
              pendingIds: nextPendingList(tailIds),
            }),
          },
        );
        await save(cursor);
        continue;
      }
      pendingFailures.add(item.id);
      for (const rem of fresh.slice(i + 1)) pendingCarry.add(rem.id);
      await save(
        cursorWithMeta(
          cursor,
          account.id,
          "INBOX",
          plan.metaFor({
            hasPendingFailures: true,
            hasPendingCarry: pendingCarry.size > 0,
            isFinalStep: false,
            pendingIds: nextPendingList(),
          }),
        ),
      );
      log.warn("desk.email_fetch_failed", { bridgeId: bridge.id, messageId: item.id, err });
      return ingested;
    }
    const res = await ingestEmail(
      deps,
      bridge,
      account,
      null,
      account.provider === "gmail" ? "imap.gmail.com" : "outlook.office365.com",
      { uid: msg.id, raw: msg.raw, mail: msg, threadId: account.provider === "gmail" ? msg.threadId : null },
      hooks,
    );
    if (res === "stopped") return ingested;
    if (res === "created") ingested++;
    pendingCarry.delete(msg.id);
    pendingFailures.delete(msg.id);
    cursor = advanceComposioCursor(
      cursor,
      account.id,
      "INBOX",
      {
        id: msg.id,
        timestampMs: item.timestampMs ?? (Date.parse(msg.date ?? "") || 0),
      },
      {
        holdWatermark: pendingFailures.size > 0,
        ...plan.metaFor({
          hasPendingFailures: pendingFailures.size > 0,
          hasPendingCarry: pendingCarry.size > 0,
          isFinalStep: i === fresh.length - 1,
          pendingIds: nextPendingList(tailIds),
        }),
      },
    );
    await save(cursor);
  }
  return ingested;
}

async function pollOne(deps: AppDeps, bridge: BridgeRow, account: MailAccountRow, hooks: EmailPollHooks) {
  if (account.via === "composio") return pollOneComposio(deps, bridge, account, hooks);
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
    const fetched = await fetchImapMessagesChunked(imap, batch);
    const byUid = new Map(fetched.map((m) => [m.uid, m]));
    const steps: PollStep[] = [];
    for (const uid of batch) {
      const m = byUid.get(uid);
      if (m) {
        steps.push({ kind: "msg", uid, ...(await parseFetchedEmail(m.raw)) });
        continue;
      }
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
    inArray(mc.via, ["imap", "composio"]),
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
