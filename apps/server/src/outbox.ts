// Delayed send outbox (undo window): send and cancel race on status='pending'; mid-send failures stay 'sending' (at-most-once).
import type { AgentAction, AgentActionKind } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { AgentRow } from "./agents";
import { agentCanPost } from "./channels";
import type { AppDeps } from "./context";
import { HttpError } from "./http";
import { mailboxesOf, sentOutOf, transmitMail } from "./integrations/mail";
import { actionMode } from "./integrations/mail-rules";
import { isMailSendUncertain } from "./integrations/smtp";
import { log } from "./logger";
import { postMessage, publishActions } from "./messages";

const { outbox, reversibleActions, agents, channels, mailConnections, integrationUsage, messages } = schema;

export type OutboxRow = typeof outbox.$inferSelect;

const mailItem = z.object({
  accountId: z.string().min(1),
  envelope: z.object({ from: z.string().min(1), to: z.array(z.string().min(1)).min(1) }),
  raw: z.string(),
  threadId: z.string().min(1).max(1024).nullable().optional(),
  usageId: z.string().min(1),
});
const postItem = z.object({
  channelId: z.string().min(1),
  text: z.string(),
  clientId: z.string().min(1),
});

const agentMailItem = z.object({
  inboxId: z.string().min(1),
  channelId: z.string().min(1),
  mail: z.object({
    to: z.array(z.string().min(1)).min(1),
    cc: z.array(z.string().min(1)),
    subject: z.string(),
    text: z.string(),
  }),
  usageId: z.string().min(1),
  approved: z.boolean().default(false),
});

export type MailItem = z.infer<typeof mailItem>;
export type PostItem = z.infer<typeof postItem>;
export type AgentMailItem = z.infer<typeof agentMailItem>;

type Item =
  | { kind: "mail"; payload: MailItem }
  | { kind: "post"; payload: PostItem }
  | { kind: "agent_mail"; payload: AgentMailItem };

export const DELIVER_BATCH = 50;

export interface OutboxRun {
  deps: AppDeps;
  workspaceId: string;
  agent: Pick<AgentRow, "id">;
  runId: string;
  recordAction(
    action: {
      id?: string;
      kind: AgentActionKind;
      target: AgentAction["target"];
      params?: Record<string, unknown>;
      revertibleUntil?: Date;
    },
    tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  ): Promise<void>;
}

export async function queueSend(ctx: OutboxRun, item: Item & { title: string }): Promise<OutboxRow> {
  const { db, now, config, runtime } = ctx.deps;
  const at = now();
  const sendAt = new Date(at.getTime() + config.undoSendMs);
  const payload: Record<string, unknown> = { ...item.payload };
  const row = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(outbox)
      .values({
        id: newId("out"),
        workspaceId: ctx.workspaceId,
        agentId: ctx.agent.id,
        runId: ctx.runId,
        kind: item.kind,
        payload,
        sendAt,
        createdAt: at,
      })
      .returning();
    if (!inserted) throw new Error("outbox insert returned nothing");
    await ctx.recordAction(
      {
        kind: item.kind === "post" ? "message_posted" : "mail_sent",
        target: { type: "outbox", id: inserted.id, title: item.title },
        params: { outboxId: inserted.id, sendAt: sendAt.toISOString() },
        ...(item.kind === "post" ? {} : { revertibleUntil: sendAt }),
      },
      tx,
    );
    return inserted;
  });
  runtime.wakeAt(sendAt);
  return row;
}

export async function deliverDue(deps: AppDeps): Promise<number> {
  const due = await deps.db
    .select({ id: outbox.id })
    .from(outbox)
    .where(and(eq(outbox.status, "pending"), lte(outbox.sendAt, deps.now())))
    .orderBy(asc(outbox.sendAt))
    .limit(DELIVER_BATCH);
  let sent = 0;
  for (const { id } of due) if (await deliver(deps, id)) sent++;
  // Recover missed receipt writes from persisted clientId without republishing.
  try {
    const retargeted = await deps.db
      .update(reversibleActions)
      .set({
        target: sql`jsonb_build_object('type', 'message', 'id', ${messages.id}, 'title', ${reversibleActions.target}->>'title')`,
      })
      .from(outbox)
      .innerJoin(
        messages,
        and(
          eq(messages.workspaceId, outbox.workspaceId),
          eq(messages.channelId, sql`${outbox.payload}->>'channelId'`),
          eq(messages.authorKind, "agent"),
          eq(messages.authorId, outbox.agentId),
          eq(messages.clientId, sql`${outbox.payload}->>'clientId'`),
        ),
      )
      .where(
        and(
          eq(outbox.kind, "post"),
          inArray(outbox.status, ["sending", "sent"]),
          eq(reversibleActions.workspaceId, outbox.workspaceId),
          sql`${reversibleActions.params}->>'outboxId' = ${outbox.id}`,
          sql`${reversibleActions.target}->>'type' = 'outbox'`,
        ),
      )
      .returning({ messageId: reversibleActions.messageId });
    for (const { messageId } of retargeted) if (messageId) await publishActions(deps, messageId);
  } catch (err) {
    log.warn("outbox.receipt_update_failed", { err });
  }
  return sent;
}

async function deliver(deps: AppDeps, id: string): Promise<boolean> {
  const { db } = deps;
  const [row] = await db
    .update(outbox)
    .set({ status: "sending" })
    .where(and(eq(outbox.id, id), eq(outbox.status, "pending"), lte(outbox.sendAt, deps.now())))
    .returning();
  if (!row) return false;
  let ok = true;
  let out = false;
  try {
    if (row.kind === "post") await deliverPost(deps, row);
    else if (row.kind === "agent_mail") {
      const { deliverAgentMail } = await import("./integrations/agent-mail-inbox");
      await deliverAgentMail(deps, row, payloadOf(row, agentMailItem));
    } else await deliverMail(deps, row);
    out = true;
    await db.update(outbox).set({ status: "sent", sentAt: deps.now() }).where(eq(outbox.id, row.id));
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (out || sentOutOf(err)) {
      // Post-send errors never retry or mark the item failed.
      log.warn("outbox.sent_with_error", { id: row.id, error });
      await db.update(outbox).set({ status: "sent", sentAt: deps.now(), error }).where(eq(outbox.id, row.id));
    } else if (isMailSendUncertain(err)) {
      // Unknown delivery outcome keeps status='sending' and retains quota (at-most-once).
      ok = false;
      log.warn("outbox.send_uncertain", { id: row.id, kind: row.kind, error });
      const receiptError = `Delivery uncertain: ${error}`.slice(0, 300);
      await db.transaction(async (tx) => {
        await tx.update(outbox).set({ status: "sending", error }).where(eq(outbox.id, row.id));
        await tx
          .update(reversibleActions)
          .set({
            params: sql`${reversibleActions.params} || ${JSON.stringify({ uncertain: true, failed: receiptError })}::jsonb`,
          })
          .where(sql`${reversibleActions.params}->>'outboxId' = ${row.id}`);
      });
    } else {
      ok = false;
      log.warn("outbox.send_failed", { id: row.id, kind: row.kind, error });
      // Update status, refund quota, and update receipt atomically.
      await db.transaction(async (tx) => {
        await tx.update(outbox).set({ status: "failed", error }).where(eq(outbox.id, row.id));
        // Agent mailbox keeps failed send quota (provider may have accepted it).
        if (row.kind !== "agent_mail") await giveQuotaBack(tx, row);
        await tx
          .update(reversibleActions)
          .set({
            params: sql`${reversibleActions.params} || ${JSON.stringify({ failed: error.slice(0, 300) })}::jsonb`,
          })
          .where(sql`${reversibleActions.params}->>'outboxId' = ${row.id}`);
      });
    }
  }
  await publishFor(deps, row.id);
  return ok;
}

function payloadOf<T>(row: OutboxRow, shape: z.ZodType<T>): T {
  const parsed = shape.safeParse(row.payload);
  if (!parsed.success) throw new Error("The queued send is malformed");
  return parsed.data;
}

async function deliverPost(deps: AppDeps, row: OutboxRow) {
  const { db } = deps;
  const item = payloadOf(row, postItem);
  const [channel] = await db.select().from(channels).where(eq(channels.id, item.channelId));
  if (!channel || channel.archivedAt || channel.workspaceId !== row.workspaceId)
    throw new Error("The channel is gone");
  // Re-check channel access and archive status at send time.
  const [agent] = await db
    .select({ archivedAt: agents.archivedAt })
    .from(agents)
    .where(eq(agents.id, row.agentId));
  if (!agent || agent.archivedAt || !(await agentCanPost(db, channel, row.agentId)))
    throw new Error("The agent can no longer post in this channel");
  try {
    await postMessage(deps, {
      workspaceId: row.workspaceId,
      channel,
      author: { type: "agent", id: row.agentId },
      body: item.text,
      clientId: item.clientId,
    });
  } catch (err) {
    // Persisted post counts as sent even if indexing or notices fail.
    const [posted] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.workspaceId, row.workspaceId),
          eq(messages.channelId, item.channelId),
          eq(messages.authorKind, "agent"),
          eq(messages.authorId, row.agentId),
          eq(messages.clientId, item.clientId),
        ),
      );
    if (!posted) throw err;
    log.warn("outbox.post_sent_with_error", { id: row.id, messageId: posted.id, err });
  }
}

async function deliverMail(deps: AppDeps, row: OutboxRow) {
  const { db } = deps;
  const item = payloadOf(row, mailItem);
  const [agent] = await db
    .select({ archivedAt: agents.archivedAt })
    .from(agents)
    .where(and(eq(agents.id, row.agentId), eq(agents.workspaceId, row.workspaceId)));
  if (!agent || agent.archivedAt) throw new Error("The agent can no longer send email");
  const [account] = await db
    .select()
    .from(mailConnections)
    .where(and(eq(mailConnections.id, item.accountId), eq(mailConnections.workspaceId, row.workspaceId)));
  const box = (await mailboxesOf(db, row.agentId)).find((b) => b.accountId === item.accountId);
  if (
    account?.status !== "active" ||
    !box ||
    actionMode({
      action: "send",
      level: box.level,
      deletable: box.deletable,
      policy: box.policy,
      disabledActions: account.disabledActions,
      confirmActions: account.confirmActions,
      recipients: item.envelope.to,
    }) === "off"
  )
    throw new Error("The mailbox is no longer available to this agent");
  await transmitMail(
    deps,
    account,
    item.envelope,
    item.raw,
    item.threadId ? { threadId: item.threadId } : undefined,
  );
}

type Tx = Parameters<Parameters<AppDeps["db"]["transaction"]>[0]>[0];

async function giveQuotaBack(tx: Tx, row: OutboxRow) {
  if (row.kind === "post") return;
  const parsed = (row.kind === "mail" ? mailItem : agentMailItem).safeParse(row.payload);
  if (parsed.success) await tx.delete(integrationUsage).where(eq(integrationUsage.id, parsed.data.usageId));
}

/** Cancels pending send and refunds quota atomically; 409 once sending/sent. */
export async function cancelQueued(
  deps: AppDeps,
  workspaceId: string,
  id: string,
  actorUserId: string,
): Promise<void> {
  const canceled = await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .update(outbox)
      .set({ status: "canceled", canceledByUserId: actorUserId })
      .where(and(eq(outbox.id, id), eq(outbox.workspaceId, workspaceId), eq(outbox.status, "pending")))
      .returning();
    if (row) await giveQuotaBack(tx, row);
    return row !== undefined;
  });
  if (canceled) return;
  const [now] = await deps.db
    .select({ status: outbox.status })
    .from(outbox)
    .where(and(eq(outbox.id, id), eq(outbox.workspaceId, workspaceId)));
  if (now?.status === "canceled") return;
  throw new HttpError(409, "action.changed_since", "It already went out");
}

async function publishFor(deps: AppDeps, outboxId: string) {
  const [action] = await deps.db
    .select({ messageId: reversibleActions.messageId })
    .from(reversibleActions)
    .where(sql`${reversibleActions.params}->>'outboxId' = ${outboxId}`);
  if (action?.messageId) await publishActions(deps, action.messageId);
}
