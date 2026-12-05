// Atendimento (Desk) E-mail (IMAP/SMTP) adapter: inbound polling, bounce/loop filtering,
// RFC 5322 threading, and fenced SMTP reply delivery reusing mail.ts + mime.ts.
import { createHash } from "node:crypto";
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
import { SmtpError } from "./smtp";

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
  onCreated: (bridge: BridgeRow, conv: ConvRow, msg: MsgRow, senderId: string) => void;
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

function msgIds(header?: string | null): string[] {
  if (!header) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of header.matchAll(/<[^<>\s\r\n\0]{1,254}>/g)) {
    if (!seen.has(m[0])) {
      seen.add(m[0]);
      out.push(m[0]);
      if (out.length >= 30) break;
    }
  }
  return out;
}

function isAutoMail(raw: string, from: string): boolean {
  const local = from.slice(0, from.indexOf("@")).toLowerCase();
  if (BOUNCE_LOCALS.has(local) || /^(?:mailer-daemon|bounces?)\+/.test(local)) return true;
  const norm = raw.replace(/\r\n/g, "\n");
  const at = norm.indexOf("\n\n");
  const h = new Map<string, string>();
  let last = "";
  for (const line of (at === -1 ? norm : norm.slice(0, at)).split("\n")) {
    if (/^[ \t]/.test(line) && last) h.set(last, `${h.get(last) ?? ""} ${line.trim()}`);
    else {
      const col = line.indexOf(":");
      const k = col > 0 ? line.slice(0, col).trim().toLowerCase() : "";
      last = k && !h.has(k) ? k : "";
      if (last) h.set(last, line.slice(col + 1).trim());
    }
  }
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
      retryable: err.kind === "unreachable" || (err.kind === "protocol" && /\b4\d\d\b/.test(message)),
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
  const where = and(
    eq(msgs.workspaceId, msg.workspaceId),
    eq(msgs.conversationId, msg.conversationId),
    eq(msgs.bridgeId, msg.bridgeId),
    eq(msgs.destinationEpoch, msg.destinationEpoch),
    ne(msgs.id, msg.id),
    ne(msgs.direction, "internal_note"),
  );
  const recent = (
    await db
      .select({ dir: msgs.direction, extId: msgs.externalMessageId, meta: msgs.untrustedMetaJson })
      .from(msgs)
      .where(where)
      .orderBy(desc(msgs.createdAt), desc(msgs.id))
      .limit(20)
  ).reverse();
  const chain: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      chain.push(id);
    }
  };
  let latest: string | null = null;
  for (const r of recent) {
    const m = r.meta as EmailMeta | null;
    if (r.dir === "inbound") for (const ref of m?.emailReferences ?? []) for (const t of msgIds(ref)) add(t);
    const id = msgIds(r.dir === "inbound" ? m?.emailMessageId : r.extId)[0];
    if (id) {
      add(id);
      latest = id;
    }
  }
  const refs = chain.slice(-15);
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
  signal?: AbortSignal,
): Promise<EmailSendResult> {
  const recipient = target.trim().toLowerCase();
  const from = account.address.trim().toLowerCase();
  const text = bodyText.trim();
  if (!isAddress(recipient)) return { ok: false, status: null, error: "Invalid recipient email address" };
  if (!isAddress(from)) return { ok: false, status: null, error: "Invalid mailbox sender address" };
  if (recipient === from)
    return { ok: false, status: null, error: "Refusing to send email to own mailbox address" };
  if (!text) return { ok: false, status: null, error: "Empty message" };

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
    });
  } catch (err) {
    return { ok: false, status: null, error: outsideText(err, []) || "Invalid email headers" };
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
      ? { ok: false, status: null, revoked: true, deleted: out.deleted, error: out.reason }
      : { ok: true, status: 250 };
  } catch (err) {
    if (sentOutOf(err)) {
      log.warn("desk.email_sent_post_error", {
        bridgeId: msg.bridgeId,
        messageId: msg.id,
        error: outsideText(err, []),
      });
      return { ok: true, status: 250 };
    }
    if (typeof err === "string" || signal?.aborted) {
      const reason =
        typeof signal?.reason === "string" ? signal.reason : typeof err === "string" ? err : "bridge_revoked";
      const deleted = reason === "bridge_deleted";
      return launched
        ? { ok: false, status: null, ambiguous: true, deleted, error: reason }
        : { ok: false, status: null, revoked: true, deleted, aborted: true, error: reason };
    }
    const { retryable, message } = classifyEmailError(err);
    return { ok: false, status: null, retryable, error: message };
  }
}

function fallbackKey(from: string, normSubj: string, rootRef: string | null): string {
  if (rootRef) return `email:ref:${sha(`${from}\0${rootRef}`, 32)}`;
  const base = `email:${from}:${normSubj || "(no-subject)"}`;
  return base.length <= 240 ? base : `${base.slice(0, 223)}:${sha(base, 16)}`;
}

async function ingestEmail(
  deps: AppDeps,
  bridge: BridgeRow,
  account: MailAccountRow,
  uidValidity: number | null,
  item: { uid: number; raw: string; mail: ParsedMail },
  hooks: EmailPollHooks,
): Promise<"created" | "duplicate" | "skipped" | "stopped"> {
  const { uid, raw, mail } = item;
  const from = mail.fromAddress?.trim().toLowerCase() ?? "";
  if (!from || !isAddress(from) || from === account.address.trim().toLowerCase() || isAutoMail(raw, from))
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
  const rfcId = msgIds(mail.messageId)[0] ?? null;
  const refs = [...new Set([...msgIds(mail.references), ...msgIds(mail.inReplyTo)])].slice(0, 30);
  const uidExtId = `email:${account.id}:${uidValidity ?? "-"}:${uid}`;
  const sigs = injectionSignals(name, from, subj, body);
  const notice = injectionNotice("email", name, from, subj, body);
  const meta: EmailMeta = {
    source: `external:email_imap:${bridge.id}:${from}`,
    ...(sigs.length ? { injectionSignals: sigs } : {}),
    ...(notice ? { notice } : {}),
    ...(rfcId ? { emailMessageId: rfcId } : {}),
    ...(refs.length ? { emailReferences: refs } : {}),
  };

  const out = await hooks.enqueue(`desk-in:${bridge.id}:e${bridge.destinationEpoch}`, () =>
    deps.db.transaction(async (tx) => {
      const [b] = await tx.select().from(bridges).where(eq(bridges.id, bridge.id)).for("share");
      if (!b?.enabled || b.mailConnectionId !== account.id || b.destinationEpoch !== bridge.destinationEpoch)
        return { kind: "stopped" as const };
      const scope = and(eq(msgs.bridgeId, b.id), eq(msgs.destinationEpoch, b.destinationEpoch));
      const [dup] = await tx
        .select({ id: msgs.id })
        .from(msgs)
        .where(and(scope, eq(msgs.externalMessageId, uidExtId)));
      if (dup) return { kind: "duplicate" as const };

      let matchedCid: string | null = null;
      if (refs.length) {
        const refMatch = or(
          inArray(msgs.externalMessageId, refs),
          inArray(sql`${msgs.untrustedMetaJson}->>'emailMessageId'`, refs),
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
        [conv] = await tx
          .insert(convs)
          .values({
            id: newId("ecv"),
            workspaceId: b.workspaceId,
            bridgeId: b.id,
            platform: b.platform,
            destinationEpoch: b.destinationEpoch,
            externalKey: fallbackKey(from, normSubject(subj), refs[0] ?? null),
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
          workspaceId: b.workspaceId,
          conversationId: conv.id,
          bridgeId: b.id,
          destinationEpoch: b.destinationEpoch,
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
      return msg ? { kind: "created" as const, bridge: b, conv, msg } : { kind: "duplicate" as const };
    }),
  );
  if (out.kind !== "created") return out.kind;
  hooks.onCreated(out.bridge, out.conv, out.msg, from);
  return "created";
}

async function pollOne(deps: AppDeps, bridge: BridgeRow, account: MailAccountRow, hooks: EmailPollHooks) {
  const found = await withImap(deps, account, async (imap) => {
    const { uidValidity } = await imap.open("INBOX", true);
    const p = parseCursor(bridge.mailCursorJson);
    const cur =
      p?.accountId === account.id && p.folder === "INBOX" && p.uidValidity === uidValidity ? p : null;
    const all = (await imap.search({ all: true })).sort((a, b) => a - b);
    const top = all.at(-1) ?? 0;
    if (!cur)
      return { uidValidity, end: top, messages: [] as { uid: number; raw: string; mail: ParsedMail }[] };
    const fresh = all.filter((u) => u > cur.lastUid);
    if (!fresh.length) return { uidValidity, end: cur.lastUid, messages: [] };
    const batch = fresh.slice(0, Math.max(1, hooks.maxPerPoll));
    const end = fresh.length > batch.length ? (batch.at(-1) ?? cur.lastUid) : top;
    const fetched = await imap.fetch(batch, 65_536);
    const messages = await Promise.all(
      fetched.map(async (m) => ({ uid: m.uid, raw: m.raw.toString("latin1"), mail: await parseMail(m.raw) })),
    );
    return { uidValidity, end, messages };
  });

  const cursorWhere = and(
    eq(bridges.id, bridge.id),
    eq(bridges.mailConnectionId, account.id),
    eq(bridges.destinationEpoch, bridge.destinationEpoch),
  );
  const save = (lastUid: number) => {
    const mailCursorJson = {
      accountId: account.id,
      folder: "INBOX",
      uidValidity: found.uidValidity,
      lastUid,
    };
    return deps.db.update(bridges).set({ mailCursorJson }).where(cursorWhere);
  };
  if (!found.messages.length) {
    await save(found.end);
    return 0;
  }
  let ingested = 0;
  for (const item of found.messages) {
    const res = await ingestEmail(deps, bridge, account, found.uidValidity, item, hooks);
    if (res === "stopped") return ingested;
    if (res === "created") ingested++;
    await save(item.uid);
  }
  await save(found.end);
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
