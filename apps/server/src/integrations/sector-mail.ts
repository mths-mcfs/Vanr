// A sector's own mailboxes, for process runs (no agent). A process step reads or sends with a mailbox granted to
// its sector (`sector_grants` of kind `mail_connection`), under the grant's limits (a whole `MailPolicyRow`) and the
// sector's own daily quota. Nothing here asks a person: the motor's gate already did (a send is always asked,
// `processEffectPolicy`), on the step's own input, so the approver sees and pins every recipient, the subject and
// the text. A send goes straight out, not through the outbox, whose rows belong to an agent: the motor's effect key
// keeps it to one.
//
// A reply is left out: its recipients come from the message it answers, read only when it runs, so the approval
// could not show or pin them.
import type { SectorGrantMode } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import { classifyRecipients, workspaceDomains } from "./destinations";
import { type MailAccountRow, sentOutOf, transmitMail, withImap } from "./mail";
import { allowedBy, type MailAction, normalizePolicy, policyInput } from "./mail-rules";
import {
  allowedFolders,
  composeMail,
  FOLDER,
  type OutgoingMail,
  readOne,
  searchMailbox,
  searchQuery,
  sendInput,
} from "./mail-tools";
import { smtpAmbiguousOf } from "./smtp";
import { releaseUsage, reserveUsage } from "./usage";

const { mailConnections, sectorGrants, sectors } = schema;

/** A `mail_connection` grant's limits: a whole `MailPolicyRow`. */
const sectorMailPolicy = policyInput.required();

export const SECTOR_MAIL_READS = ["folders", "search", "read"] as const satisfies readonly MailAction[];
export type SectorMailAction = (typeof SECTOR_MAIL_READS)[number] | "send";

const SECTOR_MAIL_ACTIONS: readonly string[] = [...SECTOR_MAIL_READS, "send"];

/** The action a process may take on a sector mailbox; null for any other name (a reply, a delete, a typo). */
export const sectorMailAction = (action: string): SectorMailAction | null =>
  SECTOR_MAIL_ACTIONS.includes(action) ? (action as SectorMailAction) : null;

/** Why a process can't take this action on a mailbox. */
export const unknownMailAction = (action: string): string =>
  action === "reply"
    ? `A process can't "reply" yet: the approval can't show who a reply goes to. Use "send" with to, cc, subject and text`
    : `"${action}" is not an action a process takes on a mailbox`;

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
  if (account.status !== "active" || account.via !== "imap")
    return { refused: `${account.address} is not connected by IMAP or needs reconnecting` };
  const policy = sectorMailPolicy.safeParse(found.policy);
  if (!policy.success) return { refused: `The sector's grant of ${account.address} has no valid limits` };
  if (policy.data.senderAddress && policy.data.senderAddress !== account.address)
    return { refused: `The sector's grant of ${account.address} sends from another address` };
  return { account, policy: normalizePolicy(policy.data), mode: found.mode };
}

const sectorReadInput = z
  .object({ folder: FOLDER.default("INBOX"), uid: z.number().int().positive() })
  .strict();
const sectorSendInput = sendInput.omit({ account: true }).strict();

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
  if (!mail.success) return false;
  const { fresh } = classifyRecipients([...mail.data.to, ...mail.data.cc], {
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
