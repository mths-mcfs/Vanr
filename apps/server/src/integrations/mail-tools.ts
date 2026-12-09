// The agent's email tools over the mailboxes the workspace gave it. The mailbox's policy (folders, senders, day
// window, recipients, send quota) holds on every call, and so does the run's channel: a channel rule on the
// mailbox (or on every connection) can only turn it off, leave it read-only or make every write ask a person.
// A send never goes out from here: it is queued in the outbox, with its undo window and its receipt.
//
// Effect class (seam 1): reading is K0 and raises A (the content comes from outside and the From is not
// authenticated); a draft and organizing are K1; sending, replying and forwarding are K2 for the workspace and
// whoever is already in the thread and K3 for a new address (destinations.ts); deleting is K3.
import type { SectorGrantMode } from "@vanr/contract";
import { effectiveLevel } from "@vanr/engine/action-credential";
import { type Db, schema } from "@vanr/engine/db";
import type { Preview } from "@vanr/engine/effects";
import { randomId } from "@vanr/engine/ids";
import { injectionNotice } from "@vanr/engine/injection";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import { queueSend } from "../outbox";
import { linksIn } from "../runtime/preview";
import { define, type ToolContext, type ToolDef, ToolInputError, type ToolPlan } from "../runtime/tools";
import { channelRulesOf } from "./access";
import { classifyRecipients, workspaceDomains } from "./destinations";
import type { ImapClient } from "./imap";
import { folderByRole, type MailAccountRow, mailboxesOf, sentOutOf, transmitMail, withImap } from "./mail";
import {
  actionMode,
  allowedBy,
  isAddress,
  type MailAction,
  normalizePolicy,
  policyInput,
  WRITE_ACTIONS,
} from "./mail-rules";
import { buildMail, type ParsedMail, parseMail } from "./mime";
import { smtpAmbiguousOf } from "./smtp";
import { releaseUsage, reserveUsage } from "./usage";

const { mailConnections, outbox, sectorGrants, sectors } = schema;
type MailboxRow = Awaited<ReturnType<typeof mailboxesOf>>[number];

const FOLDER = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\r\n\0"\\]+$/, "Invalid folder name");
const SEARCH_TEXT = z
  .string()
  .trim()
  .max(200)
  .transform((s) => s.replace(/[\r\n\0]/g, " "));
const ADDRESS = z.string().trim().toLowerCase().refine(isAddress, { message: "Use a full email address" });
/** A subject is one header line: a line break would start a header of its own (a hidden Bcc). */
const SUBJECT = z
  .string()
  .max(300)
  .regex(/^[^\r\n\0]*$/, "The subject can't have a line break");

/** What the mailbox tools read of a run: its agent, its workspace and the channel it runs in. */
type MailRun = Pick<ToolContext, "deps" | "agent" | "workspaceId" | "channel">;

interface Box {
  account: MailAccountRow;
  box: MailboxRow;
  /** The run's channel asks a person for every write on this mailbox. */
  channelAsks: boolean;
}

/**
 * The agent's own mailboxes, of the run's workspace, active and by IMAP, as the run's channel leaves them: a
 * channel can turn a mailbox off or leave it read-only, never widen it.
 */
async function boxesOf(ctx: MailRun): Promise<Box[]> {
  const boxes = (await mailboxesOf(ctx.deps.db, ctx.agent.id)).filter(
    (b) => b.level !== "none" && b.workspaceId === ctx.workspaceId,
  );
  if (boxes.length === 0) return [];
  const accounts = await ctx.deps.db
    .select()
    .from(mailConnections)
    .where(
      and(
        eq(mailConnections.workspaceId, ctx.workspaceId),
        inArray(
          mailConnections.id,
          boxes.map((b) => b.accountId),
        ),
        eq(mailConnections.status, "active"),
        eq(mailConnections.via, "imap"),
      ),
    );
  const rules = await channelRulesOf(ctx.deps.db, ctx.workspaceId, ctx.agent.id);
  return boxes.flatMap((box) => {
    const account = accounts.find((a) => a.id === box.accountId);
    if (!account) return [];
    const granted = box.level === "read_write" ? "write" : "read";
    const effective = effectiveLevel(granted, rules, ctx.channel.id, [account.id]);
    if (!effective) return [];
    const level = effective.level === "write" ? box.level : "read";
    return [{ account, box: { ...box, level }, channelAsks: effective.ask }];
  });
}

function modeOf(b: Box, action: MailAction, recipients?: string[]) {
  const mode = actionMode({
    action,
    level: b.box.level,
    deletable: b.box.deletable,
    policy: b.box.policy,
    disabledActions: b.account.disabledActions,
    confirmActions: b.account.confirmActions,
    recipients,
  });
  return mode === "run" && b.channelAsks && WRITE_ACTIONS.includes(action) ? "ask" : mode;
}

async function pick(ctx: MailRun, account: string, action: MailAction, recipients?: string[]) {
  const all = await boxesOf(ctx);
  const key = account.trim().toLowerCase();
  const found = all.find((b) => b.account.address === key || b.account.id === account);
  if (!found)
    throw new ToolInputError(
      `Unknown mailbox. Available: ${all.map((b) => b.account.address).join(", ") || "none"}`,
    );
  const mode = modeOf(found, action, recipients);
  if (mode === "off") throw new ToolInputError(`You can't ${action} in ${found.account.address}.`);
  return { ...found, mode };
}

function folderAllowed(policy: schema.MailPolicyRow, folder: string) {
  if (policy.folders.length > 0 && !policy.folders.includes(folder))
    throw new ToolInputError(`The folder ${folder} is not available. Allowed: ${policy.folders.join(", ")}`);
}

/**
 * A message inside the policy: its sender allowed (the strict one: a From that isn't one unambiguous mailbox
 * matches no list) and inside the day window.
 */
function visible(policy: schema.MailPolicyRow, mail: ParsedMail, now: Date): boolean {
  if (
    policy.senderAllowlist.length > 0 &&
    !(mail.fromAddress && allowedBy(policy.senderAllowlist, mail.fromAddress))
  )
    return false;
  // With a day window, a message without a readable date is outside it (fail closed).
  if (policy.lookbackDays !== null) {
    const at = mail.date ? new Date(mail.date).getTime() : Number.NaN;
    if (Number.isNaN(at) || now.getTime() - at > policy.lookbackDays * 86_400_000) return false;
  }
  return true;
}

async function readOne(
  imap: ImapClient,
  policy: schema.MailPolicyRow,
  folder: string,
  uid: number,
  now: Date,
  /** Opens the folder for writing: the change then acts on the message checked here, in the same selection. */
  writable = false,
) {
  folderAllowed(policy, folder);
  await imap.open(folder, !writable);
  const [msg] = await imap.fetch([uid], 262_144);
  if (!msg) throw new ToolInputError(`No message ${uid} in ${folder}.`);
  const mail = await parseMail(msg.raw);
  if (!visible(policy, mail, now)) throw new ToolInputError("That message is outside what you can read.");
  return { mail, flags: msg.flags };
}

interface OutgoingMail {
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
}

/** The message as it leaves the mailbox: from the policy's sender (else the account), with a fresh Message-ID. */
function composeMail(
  deps: AppDeps,
  account: MailAccountRow,
  policy: schema.MailPolicyRow,
  mail: OutgoingMail,
) {
  const from = policy.senderAddress ?? account.address;
  const raw = buildMail({
    from,
    to: mail.to,
    cc: mail.cc,
    subject: mail.subject,
    text: mail.text,
    date: deps.now(),
    messageId: `<${randomId(20)}@${from.slice(from.indexOf("@") + 1)}>`,
    inReplyTo: mail.inReplyTo,
    references: mail.references,
  });
  return { raw, envelope: { from, to: [...mail.to, ...mail.cc] } };
}

/**
 * Queues the send in the outbox (its undo window, its receipt in the conversation, the check of the mailbox
 * when it goes out). The day's quota is reserved first and comes back if the send is undone or fails.
 */
async function send(ctx: ToolContext, b: Box, mail: OutgoingMail): Promise<string> {
  const reserved = await reserveUsage(ctx.deps, {
    workspaceId: ctx.workspaceId,
    agentId: ctx.agent.id,
    resourceId: b.account.id,
    kind: "mail_send",
    cap: b.box.policy.sendsPerDay,
  });
  if (!reserved)
    throw new ToolInputError(
      `Daily limit of ${b.box.policy.sendsPerDay} emails reached for ${b.account.address}.`,
    );
  try {
    const { envelope, raw } = composeMail(ctx.deps, b.account, b.box.policy, mail);
    await queueSend(ctx, {
      kind: "mail",
      payload: { accountId: b.account.id, envelope, raw, usageId: reserved },
      title: mail.to.join(", "),
    });
  } catch (err) {
    // Back only when nothing was queued: a send already in the outbox (its wake-up failed after the commit)
    // still goes out, and the outbox gives its reservation back if it is undone or fails.
    const [queued] = await ctx.deps.db
      .select({ id: outbox.id })
      .from(outbox)
      .where(and(eq(outbox.workspaceId, ctx.workspaceId), sql`${outbox.payload}->>'usageId' = ${reserved}`));
    if (!queued) await releaseUsage(ctx.deps, reserved);
    throw err;
  }
  const seconds = Math.round(ctx.deps.config.undoSendMs / 1000);
  return `Queued: the email to ${mail.to.join(", ")} goes out in ${seconds} s; the person who asked can undo it until then.`;
}

const account = z.string().min(1).max(254).describe("Mailbox address");

/**
 * The plan of a send: K2 if every recipient is of the workspace, of the thread or of the mailbox's list; K3 if
 * there is a new address (the destination is not allowed: without A it asks a person, with A the gate denies).
 * A mailbox in "ask" mode adds the request.
 */
async function outgoing(
  ctx: ToolContext,
  b: Box & { mode: "ask" | "run" },
  mail: { to: string[]; cc: string[]; subject: string; text: string; thread: string[] },
  card: { action: "send" | "reply" | "forward"; title: string; payload: Record<string, unknown> },
): Promise<ToolPlan> {
  // A send is queued by the outbox, whose wake-up is the runtime's: rejected here, before any approval is asked.
  const all = [...mail.to, ...mail.cc];
  const { fresh } = classifyRecipients(all, {
    workspaceDomains: await workspaceDomains(ctx.deps.db, ctx.workspaceId),
    allowList: b.box.policy.recipientAllowlist,
    thread: mail.thread,
  });
  const from = b.box.policy.senderAddress ?? b.account.address;
  const preview: Preview = {
    title: card.title,
    body: `Subject: ${mail.subject}\n\n${mail.text}`,
    recipients: [...mail.to, ...mail.cc.map((c) => `cc: ${c}`)],
    links: linksIn(mail.text),
  };
  return {
    effect: fresh.length ? "K3" : "K2",
    destination: {
      kind: "external",
      allowed: fresh.length === 0,
      target: (fresh.length ? fresh : all).join(", "),
    },
    ...(b.mode === "ask" ? { policy: "ask" as const } : {}),
    payload: { from, to: mail.to, cc: mail.cc, subject: mail.subject, text: mail.text, ...card.payload },
    preview,
    card: {
      scope: `mail:${b.account.id}:${card.action}`,
      params: { from, to: mail.to, cc: mail.cc, subject: mail.subject },
    },
    // "Always allow" covers this mailbox and exactly these recipients (only in K2).
    ...(fresh.length === 0
      ? {
          rule: {
            key: `mail:${b.account.id}:${card.action}:${[...new Set(all.map((a) => a.toLowerCase()))].sort().join(",")}`,
            label: `${all.join(", ")} (${from})`,
          },
        }
      : {}),
  };
}

/** A write in "ask" mode (the account's or the channel's rule): the plan asks a person. */
const askedBy = (b: { mode: "ask" | "run" }): ToolPlan => (b.mode === "ask" ? { policy: "ask" } : {});

const READ_UNTRUSTED = (what: string) => [{ flag: "A" as const, source: what }];

/** The mailbox's folders the policy leaves open. */
async function allowedFolders(deps: AppDeps, account: MailAccountRow, policy: schema.MailPolicyRow) {
  const folders = await withImap(deps, account, (imap) => imap.folders());
  return folders
    .filter((f) => policy.folders.length === 0 || policy.folders.includes(f.name))
    .map((f) => ({ name: f.name, special: f.special }));
}

const searchQuery = z.object({
  folder: FOLDER.default("INBOX"),
  from: SEARCH_TEXT.optional(),
  subject: SEARCH_TEXT.optional(),
  text: SEARCH_TEXT.optional(),
  unreadOnly: z.boolean().default(false),
  sinceDays: z.number().int().min(1).max(3650).optional(),
  limit: z.number().int().min(1).max(30).default(10),
});

/** The newest messages that match, inside the policy (folder, senders, day window), at most `limit`. */
async function searchMailbox(
  deps: AppDeps,
  account: MailAccountRow,
  policy: schema.MailPolicyRow,
  input: z.infer<typeof searchQuery>,
) {
  folderAllowed(policy, input.folder);
  const now = deps.now();
  const days = [input.sinceDays, policy.lookbackDays].filter((d): d is number => typeof d === "number");
  const query = {
    all: true,
    from: input.from || undefined,
    subject: input.subject || undefined,
    text: input.text || undefined,
    ...(input.unreadOnly ? { seen: false } : {}),
    ...(days.length ? { since: new Date(now.getTime() - Math.min(...days) * 86_400_000) } : {}),
  };
  return withImap(deps, account, async (imap) => {
    await imap.open(input.folder, true);
    const uids = (await imap.search(query)).slice(-200).reverse();
    const out: { uid: number; date: string | null; from: string; subject: string; unread: boolean }[] = [];
    for (let i = 0; i < uids.length && out.length < input.limit; i += 20) {
      const batch = await imap.fetch(uids.slice(i, i + 20), 8_192);
      for (const m of batch.sort((x, y) => y.uid - x.uid)) {
        const mail = await parseMail(m.raw);
        if (!visible(policy, mail, now)) continue;
        out.push({
          uid: m.uid,
          date: mail.date ?? null,
          from: mail.from,
          subject: mail.subject,
          unread: !m.flags.includes("\\Seen"),
        });
        if (out.length >= input.limit) break;
      }
    }
    return out;
  });
}

const mailFolders = define({
  name: "mail_folders",
  description: "List the folders of a mailbox you can use.",
  effect: "K0",
  input: z.object({ account }),
  async run(ctx, input) {
    const b = await pick(ctx, input.account, "folders");
    const folders = await allowedFolders(ctx.deps, b.account, b.box.policy);
    // The names come from the mail server: they count as outside content for the run's next calls.
    return {
      content: folders.map((f) => `${f.name}${f.special ? ` (${f.special})` : ""}`).join("\n"),
      reads: READ_UNTRUSTED(`mail_folders ${input.account}`),
    };
  },
});

const mailSearch = define({
  name: "mail_search",
  description: "Search a mailbox. Returns uid, date, sender and subject; read one with mail_read.",
  effect: "K0",
  input: searchQuery.extend({ account }),
  async plan(_ctx, input) {
    return { raises: READ_UNTRUSTED(`mail_search ${input.account}/${input.folder}`) };
  },
  async run(ctx, input) {
    const b = await pick(ctx, input.account, "search");
    const entries = await searchMailbox(ctx.deps, b.account, b.box.policy, input);
    if (!entries.length) return "No messages found.";
    const lines = entries.map(
      (e) => `${e.uid}\t${e.date ?? ""}\t${e.from}\t${e.subject}${e.unread ? " [unread]" : ""}`,
    );
    const text = `uid\tdate\tfrom\tsubject\n${lines.join("\n")}`;
    const notice = injectionNotice("email", ...entries.map((e) => e.subject));
    return notice ? `${notice}\n\n${text}` : text;
  },
});

/** A message as the reader sees it: its headers, its attachments by name, its text. */
const messageText = (mail: ParsedMail) =>
  [
    `From: ${mail.from}`,
    `To: ${mail.to.join(", ")}`,
    ...(mail.cc.length ? [`Cc: ${mail.cc.join(", ")}`] : []),
    `Date: ${mail.date ?? ""}`,
    `Subject: ${mail.subject}`,
    ...(mail.attachments.length ? [`Attachments: ${mail.attachments.join(", ")}`] : []),
    "",
    mail.text,
  ].join("\n");

const mailRead = define({
  name: "mail_read",
  description: "Read one message (text, sender, recipients, attachments by name).",
  effect: "K0",
  input: z.object({ account, folder: FOLDER.default("INBOX"), uid: z.number().int().positive() }),
  async plan(_ctx, input) {
    return { raises: READ_UNTRUSTED(`mail_read ${input.account}/${input.folder}/${input.uid}`) };
  },
  async run(ctx, input) {
    const b = await pick(ctx, input.account, "read");
    const { mail } = await withImap(ctx.deps, b.account, (imap) =>
      readOne(imap, b.box.policy, input.folder, input.uid, ctx.deps.now()),
    );
    const text = messageText(mail);
    const notice = injectionNotice("email", text);
    return notice ? `${notice}\n\n${text}` : text;
  },
});

const mailDraft = define({
  name: "mail_draft",
  description: "Save a draft in the mailbox for a person to review and send.",
  effect: "K1",
  input: z.object({
    account,
    to: z.array(ADDRESS).min(1).max(50),
    cc: z.array(ADDRESS).max(50).default([]),
    subject: SUBJECT,
    text: z.string().max(50_000),
  }),
  async plan(ctx, input) {
    const b = await pick(ctx, input.account, "draft");
    // With a folder list, the drafts folder must be in it: checked here, before a person is asked.
    if (b.box.policy.folders.length > 0)
      await withImap(ctx.deps, b.account, async (imap) =>
        folderAllowed(b.box.policy, await folderByRole(imap, "drafts", "Drafts")),
      );
    return askedBy(b);
  },
  async run(ctx, input) {
    const b = await pick(ctx, input.account, "draft");
    const from = b.box.policy.senderAddress ?? b.account.address;
    const raw = buildMail({
      from,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      text: input.text,
      date: ctx.deps.now(),
      messageId: `<${randomId(20)}@${from.slice(from.indexOf("@") + 1)}>`,
    });
    const folder = await withImap(ctx.deps, b.account, async (imap) => {
      const drafts = await folderByRole(imap, "drafts", "Drafts");
      folderAllowed(b.box.policy, drafts);
      await imap.append(drafts, raw, ["\\Draft", "\\Seen"]);
      return drafts;
    });
    return `Draft saved in ${folder}.`;
  },
});

const mailOrganize = define({
  name: "mail_organize",
  description: "Mark a message as read or flagged, or move it to another folder.",
  effect: "K1",
  input: z.object({
    account,
    folder: FOLDER.default("INBOX"),
    uid: z.number().int().positive(),
    markRead: z.boolean().optional(),
    flag: z.boolean().optional(),
    moveTo: FOLDER.optional(),
  }),
  async plan(ctx, input) {
    const b = await pick(ctx, input.account, "organize");
    if (!input.moveTo) return askedBy(b);
    folderAllowed(b.box.policy, input.moveTo);
    const moveTo = input.moveTo;
    const trash = await withImap(ctx.deps, b.account, (imap) => trashFolders(imap));
    if (!isTrash(trash, moveTo)) {
      plannedTrash.delete(input);
      return askedBy(b);
    }
    // Moving to the trash is deleting: mail_delete's rule ("can delete", a person always decides) and its scope.
    assertDeletable(b);
    plannedTrash.add(input);
    return {
      effect: "K3",
      policy: "ask",
      preview: { title: `Delete message ${input.uid} from ${input.folder}`, body: `Move to ${moveTo}` },
      card: {
        scope: `mail:${b.account.id}:delete`,
        params: { account: b.account.address, folder: input.folder, uid: input.uid },
      },
    };
  },
  async run(ctx, input) {
    const b = await pick(ctx, input.account, "organize");
    if (input.moveTo) folderAllowed(b.box.policy, input.moveTo);
    await withImap(ctx.deps, b.account, async (imap) => {
      // Classified again in the session that moves: a folder that became a trash after the plan was not approved
      // as a delete, so the move doesn't run.
      if (input.moveTo && isTrash(await trashFolders(imap), input.moveTo)) {
        if (!plannedTrash.has(input))
          throw new ToolInputError(
            `${input.moveTo} is a trash folder now: call mail_organize again so a person approves it as a delete.`,
          );
        assertDeletable(b);
      }
      await readOne(imap, b.box.policy, input.folder, input.uid, ctx.deps.now(), true);
      if (input.markRead) await imap.addFlag(input.uid, "\\Seen");
      if (input.flag) await imap.addFlag(input.uid, "\\Flagged");
      if (input.moveTo) await imap.move(input.uid, input.moveTo);
    });
    return "Done.";
  },
});

/**
 * The folders the server marks as trash (RFC 6154 `\Trash`; a server may mark several), or "Trash" when it marks
 * none, as `folderByRole` falls back.
 */
async function trashFolders(imap: ImapClient): Promise<string[]> {
  // `\Trash` on its own: a folder may announce it next to another role (`\Sent \Trash`).
  const marked = (await imap.folders()).filter((f) => f.roles.includes("trash")).map((f) => f.name);
  return marked.length > 0 ? marked : ["Trash"];
}

/** Folder names compared as the server may: without case. */
const isTrash = (trash: readonly string[], folder: string) =>
  trash.some((t) => t.toLowerCase() === folder.toLowerCase());

/**
 * The mail_organize calls whose plan classified the move as a trash move (K3, a person decides). `runTool` plans
 * and runs with the same input object, so the run knows what its own plan decided.
 */
const plannedTrash = new WeakSet<object>();

/** Deleting (or moving to the trash) needs "can delete" on the mailbox and the action not turned off. */
function assertDeletable(b: Box) {
  if (modeOf(b, "delete") === "off") throw new ToolInputError(`You can't delete in ${b.account.address}.`);
}

const sendInput = z.object({
  account,
  to: z.array(ADDRESS).min(1).max(50),
  cc: z.array(ADDRESS).max(50).default([]),
  subject: SUBJECT,
  text: z.string().min(1).max(50_000),
});

const mailSend = define({
  name: "mail_send",
  description: "Send a new email. A person approves it first unless the mailbox allows these recipients.",
  effect: "K2",
  input: sendInput,
  async plan(ctx, input) {
    const b = await pick(ctx, input.account, "send", [...input.to, ...input.cc]);
    return {
      ...(await outgoing(
        ctx,
        b,
        { ...input, thread: [] },
        { action: "send", title: `Send an email to ${input.to.join(", ")}`, payload: {} },
      )),
      editable: ["to", "cc", "subject", "text"],
    };
  },
  async run(ctx, input) {
    const b = await pick(ctx, input.account, "send", [...input.to, ...input.cc]);
    return send(ctx, b, { to: input.to, cc: input.cc, subject: input.subject, text: input.text });
  },
});

const replyInput = z.object({
  account,
  folder: FOLDER.default("INBOX"),
  uid: z.number().int().positive(),
  text: z.string().min(1).max(50_000),
  replyAll: z.boolean().default(false),
});

/** Who is already in the message's conversation: its sender (the strict one) and its recipients. */
const participants = (mail: ParsedMail) => [
  ...(mail.fromAddress ? [mail.fromAddress] : []),
  ...mail.to,
  ...mail.cc,
];

async function replyTarget(
  deps: AppDeps,
  account: MailAccountRow,
  policy: schema.MailPolicyRow,
  input: Pick<z.infer<typeof replyInput>, "folder" | "uid" | "replyAll">,
) {
  const { mail } = await withImap(deps, account, (imap) =>
    readOne(imap, policy, input.folder, input.uid, deps.now()),
  );
  // The reply goes to the one unambiguous sender: a From that hides another address gets no reply.
  if (!mail.fromAddress) throw new ToolInputError("That message has no single sender to reply to.");
  const self = account.address;
  const to = [mail.fromAddress].filter((a) => a !== self);
  if (to.length === 0)
    throw new ToolInputError("That message is from this mailbox; send a new email instead.");
  const cc = input.replyAll ? [...mail.to, ...mail.cc].filter((a) => a !== self && !to.includes(a)) : [];
  const subject = /^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject}`;
  return { mail, to, cc, subject };
}

const mailReply = define({
  name: "mail_reply",
  description: "Reply to a message. A person approves it first unless the mailbox allows these recipients.",
  effect: "K2",
  input: replyInput,
  async plan(ctx, input) {
    const first = await pick(ctx, input.account, "reply");
    const t = await replyTarget(ctx.deps, first.account, first.box.policy, input);
    const b = await pick(ctx, input.account, "reply", [...t.to, ...t.cc]);
    return {
      ...(await outgoing(
        ctx,
        b,
        { to: t.to, cc: t.cc, subject: t.subject, text: input.text, thread: participants(t.mail) },
        { action: "reply", title: `Reply to ${t.to.join(", ")}`, payload: { inReplyTo: t.mail.messageId } },
      )),
      editable: ["text"],
    };
  },
  async run(ctx, input) {
    const first = await pick(ctx, input.account, "reply");
    const t = await replyTarget(ctx.deps, first.account, first.box.policy, input);
    const b = await pick(ctx, input.account, "reply", [...t.to, ...t.cc]);
    const references = [t.mail.references, t.mail.messageId].filter(Boolean).join(" ") || null;
    return send(ctx, b, {
      to: t.to,
      cc: t.cc,
      subject: t.subject,
      text: input.text,
      inReplyTo: t.mail.messageId,
      references,
    });
  },
});

const forwardInput = z.object({
  account,
  folder: FOLDER.default("INBOX"),
  uid: z.number().int().positive(),
  to: z.array(ADDRESS).min(1).max(50),
  text: z.string().max(50_000).default(""),
});

/** The text a forward sends: the agent's note and the original message quoted. */
const forwardText = (mail: ParsedMail, text: string) =>
  [
    text,
    "",
    "---------- Forwarded message ---------",
    `From: ${mail.from}`,
    `Date: ${mail.date ?? ""}`,
    `Subject: ${mail.subject}`,
    `To: ${mail.to.join(", ")}`,
    "",
    mail.text,
  ].join("\n");

const forwardSubject = (mail: ParsedMail) =>
  /^fwd?:/i.test(mail.subject) ? mail.subject : `Fwd: ${mail.subject}`;

const mailForward = define({
  name: "mail_forward",
  description: "Forward a message. A person approves it first unless the mailbox allows these recipients.",
  effect: "K2",
  input: forwardInput,
  async plan(ctx, input) {
    const b = await pick(ctx, input.account, "forward", input.to);
    const { mail } = await withImap(ctx.deps, b.account, (imap) =>
      readOne(imap, b.box.policy, input.folder, input.uid, ctx.deps.now()),
    );
    return {
      ...(await outgoing(
        ctx,
        b,
        {
          to: input.to,
          cc: [],
          subject: forwardSubject(mail),
          text: forwardText(mail, input.text),
          thread: participants(mail),
        },
        {
          action: "forward",
          title: `Forward an email to ${input.to.join(", ")}`,
          payload: { messageId: mail.messageId, folder: input.folder, uid: input.uid },
        },
      )),
      editable: ["to", "text"],
    };
  },
  async run(ctx, input) {
    const b = await pick(ctx, input.account, "forward", input.to);
    const { mail } = await withImap(ctx.deps, b.account, (imap) =>
      readOne(imap, b.box.policy, input.folder, input.uid, ctx.deps.now()),
    );
    return send(ctx, b, {
      to: input.to,
      cc: [],
      subject: forwardSubject(mail),
      text: forwardText(mail, input.text),
    });
  },
});

const mailDelete = define({
  name: "mail_delete",
  description: "Move a message to the trash. A person always approves it first.",
  effect: "K3",
  input: z.object({ account, folder: FOLDER.default("INBOX"), uid: z.number().int().positive() }),
  async plan(ctx, input) {
    const b = await pick(ctx, input.account, "delete");
    // The trash must be in the folder list too: checked here, before a person is asked.
    const { mail } = await withImap(ctx.deps, b.account, async (imap) => {
      folderAllowed(b.box.policy, await folderByRole(imap, "trash", "Trash"));
      return readOne(imap, b.box.policy, input.folder, input.uid, ctx.deps.now());
    });
    return {
      payload: {
        account: b.account.address,
        folder: input.folder,
        uid: input.uid,
        messageId: mail.messageId,
      },
      preview: {
        title: `Delete message ${input.uid} from ${input.folder}`,
        body: `From: ${mail.from}\nSubject: ${mail.subject}\n\n${mail.text.slice(0, 2000)}`,
      },
      card: {
        scope: `mail:${b.account.id}:delete`,
        params: { account: b.account.address, folder: input.folder, uid: input.uid },
      },
    };
  },
  async run(ctx, input) {
    const b = await pick(ctx, input.account, "delete");
    await withImap(ctx.deps, b.account, async (imap) => {
      const trash = await folderByRole(imap, "trash", "Trash");
      folderAllowed(b.box.policy, trash);
      await readOne(imap, b.box.policy, input.folder, input.uid, ctx.deps.now(), true);
      await imap.move(input.uid, trash);
    });
    return "Moved to the trash.";
  },
});

const ALL: readonly [MailAction, ToolDef<unknown>][] = [
  ["folders", mailFolders],
  ["search", mailSearch],
  ["read", mailRead],
  ["draft", mailDraft],
  ["organize", mailOrganize],
  ["send", mailSend],
  ["reply", mailReply],
  ["forward", mailForward],
  ["delete", mailDelete],
];

/** Only the tools some mailbox of the agent allows in the run's channel. */
/** Every mail tool, whatever the mailboxes allow (the draft allowlist walks them). */
export const MAIL_TOOLS: readonly ToolDef<unknown>[] = ALL.map(([, tool]) => tool);

export async function mailToolsFor(ctx: MailRun): Promise<ToolDef<unknown>[]> {
  const boxes = await boxesOf(ctx);
  if (boxes.length === 0) return [];
  return ALL.filter(([action]) => boxes.some((b) => modeOf(b, action, []) !== "off")).map(([, tool]) => tool);
}

// ---- A sector's own mailboxes (process runs, no agent) ----
// A process step reads or sends with a mailbox granted to its sector (`sector_grants` of kind `mail_connection`),
// under the grant's limits (a whole `MailPolicyRow`) and the sector's own daily quota. Nothing here asks a person:
// the motor's gate already did (a send is always asked, `processEffectPolicy`). A send goes straight out, not
// through the outbox, whose rows belong to an agent: the motor's effect key keeps it to one.

/** A `mail_connection` grant's limits: a whole `MailPolicyRow`. */
const sectorMailPolicy = policyInput.required();

export const SECTOR_MAIL_READS = ["folders", "search", "read"] as const satisfies readonly MailAction[];
export const SECTOR_MAIL_SENDS = ["send", "reply"] as const satisfies readonly MailAction[];
export type SectorMailAction = (typeof SECTOR_MAIL_READS)[number] | (typeof SECTOR_MAIL_SENDS)[number];

const SECTOR_MAIL_ACTIONS: readonly string[] = [...SECTOR_MAIL_READS, ...SECTOR_MAIL_SENDS];

/** The action a process may take on a sector mailbox; null for any other name (a delete, a typo). */
export const sectorMailAction = (action: string): SectorMailAction | null =>
  SECTOR_MAIL_ACTIONS.includes(action) ? (action as SectorMailAction) : null;

export const sectorMailSends = (action: SectorMailAction): boolean =>
  (SECTOR_MAIL_SENDS as readonly string[]).includes(action);

export interface SectorMailbox {
  account: MailAccountRow;
  policy: schema.MailPolicyRow;
  mode: SectorGrantMode;
}

/**
 * The mailbox the sector holds a live grant of: the sector not archived, the account of the same workspace, active
 * and by IMAP, the limits a whole `MailPolicyRow` sending from the account's own address. Anything else is a refusal
 * with its reason: a grant with no limits or broken ones reads and sends nothing.
 */
export async function sectorMailbox(
  db: Db,
  where: { workspaceId: string; sectorId: string },
  connectionId: string,
): Promise<SectorMailbox | { refused: string }> {
  const [found] = await db
    .select({ account: mailConnections, policy: sectorGrants.policy, mode: sectorGrants.mode })
    .from(sectorGrants)
    .innerJoin(
      sectors,
      and(eq(sectors.id, sectorGrants.sectorId), eq(sectors.workspaceId, sectorGrants.workspaceId)),
    )
    .innerJoin(
      mailConnections,
      and(
        eq(mailConnections.id, sectorGrants.resourceId),
        eq(mailConnections.workspaceId, sectorGrants.workspaceId),
      ),
    )
    .where(
      and(
        eq(sectorGrants.workspaceId, where.workspaceId),
        eq(sectorGrants.sectorId, where.sectorId),
        eq(sectorGrants.resourceKind, "mail_connection"),
        eq(sectorGrants.resourceId, connectionId),
        isNull(sectorGrants.revokedAt),
        isNull(sectors.archivedAt),
      ),
    )
    .limit(1);
  if (!found) return { refused: "The sector holds no grant of this mailbox" };
  const { account } = found;
  if (account.status !== "active" || account.via !== "imap")
    return { refused: `${account.address} is not connected by IMAP or needs reconnecting` };
  const policy = sectorMailPolicy.safeParse(found.policy);
  if (!policy.success) return { refused: `The sector's grant of ${account.address} has no valid limits` };
  if (policy.data.senderAddress && policy.data.senderAddress !== account.address)
    return { refused: `The sector's grant of ${account.address} sends from another address` };
  return { account, policy: normalizePolicy(policy.data), mode: found.mode };
}

const uid = z.number().int().positive();
const sectorReadInput = z.object({ folder: FOLDER.default("INBOX"), uid }).strict();
const sectorSendInput = sendInput.omit({ account: true }).strict();
const sectorReplyInput = replyInput.omit({ account: true }).strict();

type SectorMailResult = { ok: true; output: Record<string, unknown> } | { ok: false; error: string };

const refusalOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function parsed<T>(
  shape: z.ZodType<T>,
  input: unknown,
): { ok: true; data: T } | { ok: false; error: string } {
  const r = shape.safeParse(input);
  return r.success ? { ok: true, data: r.data } : { ok: false, error: z.prettifyError(r.error) };
}

/**
 * One action on a sector mailbox. `ok: false` always means nothing left the mailbox (a refusal, a bad input, a read
 * or a send that failed before the server took it: its quota unit comes back). A throw means a send may have gone
 * out: its unit stays spent.
 */
export async function runSectorMail(
  deps: AppDeps,
  where: { workspaceId: string; sectorId: string },
  box: SectorMailbox,
  action: SectorMailAction,
  input: Record<string, unknown>,
): Promise<SectorMailResult> {
  const { account, policy } = box;
  if (account.disabledActions.includes(action))
    return { ok: false, error: `${account.address}: "${action}" is off for this workspace` };
  if (sectorMailSends(action) && box.mode === "read")
    return { ok: false, error: `${account.address}: the sector grant only reads` };
  if (action === "send") {
    const p = parsed(sectorSendInput, input);
    if (!p.ok) return p;
    return sectorSend(deps, where, box, {
      to: p.data.to,
      cc: p.data.cc,
      subject: p.data.subject,
      text: p.data.text,
    });
  }
  if (action === "reply") {
    const p = parsed(sectorReplyInput, input);
    if (!p.ok) return p;
    let t: Awaited<ReturnType<typeof replyTarget>>;
    try {
      t = await replyTarget(deps, account, policy, p.data);
    } catch (err) {
      return { ok: false, error: refusalOf(err) };
    }
    const references = [t.mail.references, t.mail.messageId].filter(Boolean).join(" ") || null;
    return sectorSend(deps, where, box, {
      to: t.to,
      cc: t.cc,
      subject: t.subject,
      text: p.data.text,
      inReplyTo: t.mail.messageId,
      references,
    });
  }
  // A read sends nothing: any failure of it is a plain refusal.
  try {
    if (action === "folders") {
      const p = parsed(z.object({}).strict(), input);
      if (!p.ok) return p;
      return { ok: true, output: { folders: await allowedFolders(deps, account, policy) } };
    }
    if (action === "search") {
      const p = parsed(searchQuery.strict(), input);
      if (!p.ok) return p;
      return { ok: true, output: { messages: await searchMailbox(deps, account, policy, p.data) } };
    }
    const p = parsed(sectorReadInput, input);
    if (!p.ok) return p;
    const { mail } = await withImap(deps, account, (imap) =>
      readOne(imap, policy, p.data.folder, p.data.uid, deps.now()),
    );
    return {
      ok: true,
      output: {
        from: mail.from,
        to: mail.to,
        cc: mail.cc,
        date: mail.date ?? null,
        subject: mail.subject,
        attachments: mail.attachments,
        text: mail.text,
      },
    };
  } catch (err) {
    return { ok: false, error: refusalOf(err) };
  }
}

/**
 * A send of the sector: every recipient inside the grant's list, one unit of the sector's day reserved, then out
 * through the account's SMTP. A failure before the server took it gives the unit back; one after it (the copy in
 * Sent) is a send; one that leaves it unknown keeps the unit and throws.
 */
async function sectorSend(
  deps: AppDeps,
  where: { workspaceId: string; sectorId: string },
  { account, policy }: SectorMailbox,
  mail: OutgoingMail,
): Promise<SectorMailResult> {
  const outside = [...mail.to, ...mail.cc].filter((r) => !allowedBy(policy.recipientAllowlist, r));
  if (outside.length > 0)
    return { ok: false, error: `${account.address} may not send to ${outside.join(", ")}` };
  const reserved = await reserveUsage(deps, {
    workspaceId: where.workspaceId,
    sectorId: where.sectorId,
    resourceId: account.id,
    kind: "mail_send",
    cap: policy.sendsPerDay,
  });
  if (!reserved)
    return {
      ok: false,
      error: `Daily limit of ${policy.sendsPerDay} emails reached for ${account.address}.`,
    };
  try {
    const out = composeMail(deps, account, policy, mail);
    await transmitMail(deps, account, out.envelope, out.raw);
  } catch (err) {
    // It went out and the copy in Sent failed: a send all the same.
    if (sentOutOf(err)) return { ok: true, output: sentOutput(account, policy, mail) };
    // The server may have taken it: the unit stays spent and the motor calls the effect unknown.
    if (smtpAmbiguousOf(err)) throw err;
    await releaseUsage(deps, reserved);
    return { ok: false, error: refusalOf(err) };
  }
  return { ok: true, output: sentOutput(account, policy, mail) };
}

const sentOutput = (account: MailAccountRow, policy: schema.MailPolicyRow, mail: OutgoingMail) => ({
  sent: true,
  from: policy.senderAddress ?? account.address,
  to: mail.to,
  cc: mail.cc,
  subject: mail.subject,
});
