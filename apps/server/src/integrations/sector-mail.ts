// A sector's own mailboxes, for process runs (no agent). A process step reads or sends with a mailbox granted to
// its sector (`sector_grants` of kind `mail_connection`), under the grant's limits (a whole `MailPolicyRow`) and the
// sector's own daily quota. Nothing here asks a person: the motor's gate already did (a send is always asked,
// `processEffectPolicy`), on the step's own input, so the approver sees and pins every recipient, the subject and
// the text. A send goes straight out, not through the outbox, whose rows belong to an agent: the motor's effect key
// keeps it to one.
//
// A reply names its real recipient (Reply-To or From) and pins it as the explicit `to` of the step, so the approval
// shows and pins who it goes to before it runs; it threads with the original's Subject, In-Reply-To and References.
import type { SectorGrantMode } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import { classifyRecipients, workspaceDomains } from "./destinations";
import { type MailAccountRow, sentOutOf, transmitMail } from "./mail";
import { allowedBy, isAddress, type MailAction, normalizePolicy, policyInput } from "./mail-rules";
import {
  allowedFolders,
  composeMail,
  FOLDER,
  type OutgoingMail,
  readOneFor,
  searchMailbox,
  searchQuery,
  sendInput,
} from "./mail-tools";
import { isBareAddress, isMailSendUncertain } from "./smtp";
import { releaseUsage, reserveUsage } from "./usage";

const { mailConnections, sectorGrants, sectors } = schema;

/** A `mail_connection` grant's limits: a whole `MailPolicyRow`. */
const sectorMailPolicy = policyInput.required();

export const SECTOR_MAIL_READS = ["folders", "search", "read"] as const satisfies readonly MailAction[];
export type SectorMailAction = (typeof SECTOR_MAIL_READS)[number] | "send" | "reply";

const SECTOR_MAIL_ACTIONS: readonly string[] = [...SECTOR_MAIL_READS, "send", "reply"];

/** True when the sector mail action sends mail out of the mailbox (K2, always asked, never read-only). */
export const isSectorMailOutgoing = (action: SectorMailAction): action is "send" | "reply" =>
  action === "send" || action === "reply";

/**
 * The action a process may take on a sector mailbox; null for any other name (a delete, a typo).
 * Preserves the exact action identity (`"send"` vs `"reply"`) end-to-end.
 */
export const sectorMailAction = (action: string): SectorMailAction | null =>
  SECTOR_MAIL_ACTIONS.includes(action) ? (action as SectorMailAction) : null;

/** Why a process can't take this action on a mailbox. */
export const unknownMailAction = (action: string): string =>
  `"${action}" is not an action a process takes on a mailbox`;

export interface SectorMailbox {
  account: MailAccountRow;
  policy: schema.MailPolicyRow;
  mode: SectorGrantMode;
}

/**
 * The mailbox the sector holds a live grant of: the sector active (not paused or archived), the account of the same
 * workspace, active and by IMAP, the limits a whole `MailPolicyRow` sending from the account's own address. Anything
 * else is a refusal with its reason: a grant with no limits or broken ones reads and sends nothing.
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
        eq(sectors.status, "active"),
        isNull(sectors.archivedAt),
      ),
    )
    .limit(1);
  if (!found) return { refused: "The sector holds no grant of this mailbox" };
  const { account } = found;
  if (account.status !== "active" || (account.via !== "imap" && account.via !== "composio"))
    return { refused: `${account.address} is not connected by IMAP/Composio or needs reconnecting` };
  const policy = sectorMailPolicy.safeParse(found.policy);
  if (!policy.success) return { refused: `The sector's grant of ${account.address} has no valid limits` };
  if (policy.data.senderAddress && policy.data.senderAddress !== account.address)
    return { refused: `The sector's grant of ${account.address} sends from another address` };
  return { account, policy: normalizePolicy(policy.data), mode: found.mode };
}

const strictAddress = z
  .string()
  .trim()
  .toLowerCase()
  .refine((s) => isBareAddress(s) && isAddress(s), "Use a full email address");
const UID = z.union([z.number().int().positive(), z.string().min(1).max(1024)]);
const sectorReadInput = z.object({ folder: FOLDER.default("INBOX"), uid: UID }).strict();
const sectorSendInput = sendInput.omit({ account: true }).strict();
const sectorReplyInput = z
  .object({
    folder: FOLDER.default("INBOX"),
    uid: UID,
    to: z.array(strictAddress).min(1).max(50),
    cc: z.array(strictAddress).max(50).default([]),
    text: z.string().min(1).max(50_000),
  })
  .strict();

/**
 * Whether a send's recipients are known destinations: every `to` and `cc`, read as the send reads them, of a
 * workspace domain or on the grant's recipient list. An empty list adds nobody here (a run with outside content
 * may then only write inside the workspace); a read grant, a broken input or a grant that no longer resolves
 * reaches no one. A person still approves every send (`processEffectPolicy.approval`).
 */
export async function sectorMailDestinationAllowed(
  db: Db,
  where: { workspaceId: string; sectorId: string },
  connectionId: string,
  input: Record<string, unknown>,
): Promise<boolean> {
  const box = await sectorMailbox(db, where, connectionId);
  if ("refused" in box || box.mode === "read") return false;
  const mail = sectorSendInput.safeParse(input);
  const reply = mail.success ? null : sectorReplyInput.safeParse(input);
  const recipients = mail.success
    ? [...mail.data.to, ...mail.data.cc]
    : reply?.success && reply.data.to.length > 0
      ? [...reply.data.to, ...reply.data.cc]
      : null;
  if (!recipients) return false;
  const { fresh } = classifyRecipients(recipients, {
    workspaceDomains: await workspaceDomains(db, where.workspaceId),
    allowList: box.policy.recipientAllowlist,
    thread: [],
  });
  return fresh.length === 0;
}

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
  if (action === "send") {
    if (box.mode === "read") return { ok: false, error: `${account.address}: the sector grant only reads` };
    const p = parsed(sectorSendInput, input);
    if (!p.ok) return p;
    return sectorSend(deps, where, box, p.data);
  }
  if (action === "reply") {
    if (box.mode === "read") return { ok: false, error: `${account.address}: the sector grant only reads` };
    const p = parsed(sectorReplyInput, input);
    if (!p.ok) return p;
    return sectorReply(deps, where, box, p.data);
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
    const { mail, replyTo } = await readOneFor(deps, account, policy, p.data.folder, p.data.uid, deps.now());
    return {
      ok: true,
      output: {
        from: mail.from,
        to: mail.to,
        cc: mail.cc,
        date: mail.date ?? null,
        subject: mail.subject,
        messageId: mail.messageId,
        inReplyTo: mail.inReplyTo,
        references: mail.references,
        replyTo,
        attachments: mail.attachments,
        text: mail.text,
      },
    };
  } catch (err) {
    return { ok: false, error: refusalOf(err) };
  }
}

/** Resolves the real recipient (Reply-To or From), Subject and threading headers of a reply. */
async function sectorReply(
  deps: AppDeps,
  where: { workspaceId: string; sectorId: string },
  box: SectorMailbox,
  input: z.infer<typeof sectorReplyInput>,
): Promise<SectorMailResult> {
  const { account, policy } = box;
  // Pre-send read and validation failures never send mail and never consume quota.
  let target: Awaited<ReturnType<typeof readOneFor>>;
  try {
    target = await readOneFor(deps, account, policy, input.folder, input.uid, deps.now());
  } catch (err) {
    return { ok: false, error: refusalOf(err) };
  }
  const { mail, replyTo, threadId } = target;
  const sender = (replyTo ?? mail.fromAddress)?.trim().toLowerCase() ?? null;
  if (!sender || !isBareAddress(sender) || !isAddress(sender))
    return { ok: false, error: "That message has no single sender to reply to" };
  if (sender === account.address.trim().toLowerCase())
    return { ok: false, error: "That message is from this mailbox; send a new email instead" };
  if (input.to.length !== 1 || input.to[0] !== sender)
    return { ok: false, error: `A reply to ${input.uid} goes to ${sender}` };
  const subject = /^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject}`;
  const references = [mail.references, mail.messageId].filter(Boolean).join(" ") || null;
  return sectorSend(
    deps,
    where,
    box,
    {
      to: [sender],
      cc: input.cc,
      subject,
      text: input.text,
      inReplyTo: mail.messageId,
      references,
    },
    threadId,
  );
}

/**
 * A send of the sector: every recipient inside the grant's list, one unit of the sector's day reserved, then out
 * through the account's SMTP/proxy. A failure before the server took it gives the unit back; one after it (the copy
 * in Sent) is a send; one that leaves it unknown keeps the unit and throws.
 */
async function sectorSend(
  deps: AppDeps,
  where: { workspaceId: string; sectorId: string },
  { account, policy }: SectorMailbox,
  mail: OutgoingMail,
  threadId?: string | null,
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
    await transmitMail(deps, account, out.envelope, out.raw, threadId ? { threadId } : undefined);
  } catch (err) {
    // It went out and the copy in Sent failed: a send all the same.
    if (sentOutOf(err)) return { ok: true, output: sentOutput(account, policy, mail) };
    // The server may have taken it: the unit stays spent and the motor calls the effect unknown.
    if (isMailSendUncertain(err)) throw err;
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
