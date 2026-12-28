// Sector-owned mailboxes for process runs: sends bypass the agent outbox (effect key enforces once) and require approval with pinned recipients.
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

const sectorMailPolicy = policyInput.required();

export const SECTOR_MAIL_READS = ["folders", "search", "read"] as const satisfies readonly MailAction[];
export type SectorMailAction = (typeof SECTOR_MAIL_READS)[number] | "send" | "reply";

const SECTOR_MAIL_ACTIONS: readonly string[] = [...SECTOR_MAIL_READS, "send", "reply"];

export const isSectorMailOutgoing = (action: SectorMailAction): action is "send" | "reply" =>
  action === "send" || action === "reply";

export const sectorMailAction = (action: string): SectorMailAction | null =>
  SECTOR_MAIL_ACTIONS.includes(action) ? (action as SectorMailAction) : null;

export const unknownMailAction = (action: string): string =>
  `"${action}" is not an action a process takes on a mailbox`;

export interface SectorMailbox {
  account: MailAccountRow;
  policy: schema.MailPolicyRow;
  mode: SectorGrantMode;
}

/** Resolves a live sector mailbox grant; fails closed if limits are missing or invalid. */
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

/** Checks whether every recipient is a workspace domain or allowlisted; empty allowlist grants no external trust. */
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

/** `ok: false` means nothing was sent (quota released); throw means delivery is unknown (quota kept). */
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

async function sectorReply(
  deps: AppDeps,
  where: { workspaceId: string; sectorId: string },
  box: SectorMailbox,
  input: z.infer<typeof sectorReplyInput>,
): Promise<SectorMailResult> {
  const { account, policy } = box;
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
    if (sentOutOf(err)) return { ok: true, output: sentOutput(account, policy, mail) };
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
