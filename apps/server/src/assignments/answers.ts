// Updates lock the assignment row in one transaction to prevent lost writes.
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import { badRequest, conflict, notFound } from "../http";
import type { CommandRow, DecisionRow, SubmissionRow } from "./core";
import { ruleFor } from "./engine";

const {
  assignments,
  assignmentCommands,
  assignmentDecisions,
  assignmentSubmissions,
  assignmentCommandRules,
  messages,
} = schema;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const submissionClosed = () =>
  conflict("assignment.submission_closed", "This submission was already answered");

export function addOpinion(
  deps: AppDeps,
  input: { assignmentId: string; decisionId: string; userId: string; option: string },
): Promise<DecisionRow> {
  return deps.db.transaction(async (tx) => {
    const [d] = await tx
      .select()
      .from(assignmentDecisions)
      .where(
        and(
          eq(assignmentDecisions.id, input.decisionId),
          eq(assignmentDecisions.assignmentId, input.assignmentId),
        ),
      )
      .for("update");
    if (!d) throw notFound("Decision not found");
    if (!d.options.includes(input.option)) throw badRequest("Not one of the options", { field: "option" });
    const opinions = [
      ...d.opinions.filter((o) => o.userId !== input.userId),
      { userId: input.userId, option: input.option, at: deps.now().toISOString() },
    ];
    const [next] = await tx
      .update(assignmentDecisions)
      .set({ opinions })
      .where(eq(assignmentDecisions.id, d.id))
      .returning();
    return next ?? d;
  });
}

export function checkSubmissionItem(
  deps: AppDeps,
  input: { assignmentId: string; submissionId: string; itemId: string; verifiedBy: string | null },
): Promise<SubmissionRow> {
  return deps.db.transaction(async (tx) => {
    const [d] = await tx
      .select()
      .from(assignmentSubmissions)
      .where(
        and(
          eq(assignmentSubmissions.id, input.submissionId),
          eq(assignmentSubmissions.assignmentId, input.assignmentId),
        ),
      )
      .for("update");
    if (!d) throw notFound("Submission not found");
    if (d.status !== "pending") throw submissionClosed();
    if (!d.checklist.some((i) => i.id === input.itemId)) throw notFound("Item not found");
    const checklist = d.checklist.map((i) =>
      i.id === input.itemId ? { ...i, verifiedBy: input.verifiedBy } : i,
    );
    const [next] = await tx
      .update(assignmentSubmissions)
      .set({ checklist })
      .where(eq(assignmentSubmissions.id, d.id))
      .returning();
    return next ?? d;
  });
}

const suggestionMeta = z.object({
  assignmentId: z.string(),
  text: z.string(),
  status: z.enum(["pending", "accepted", "declined"]).optional(),
});
export type Suggestion = z.infer<typeof suggestionMeta>;

export function answerSuggestion(
  deps: AppDeps,
  input: {
    workspaceId: string;
    assignmentId: string;
    threadId: string;
    messageId: string;
    status: "accepted" | "declined";
  },
): Promise<{ suggestion: Suggestion; authorId: string }> {
  return deps.db.transaction(async (tx) => {
    const [msg] = await tx
      .select()
      .from(messages)
      .where(and(eq(messages.id, input.messageId), eq(messages.workspaceId, input.workspaceId)))
      .for("update");
    const parsed = suggestionMeta.safeParse(msg?.meta.assignmentSuggestion);
    const s = parsed.success ? parsed.data : null;
    if (!msg || msg.threadId !== input.threadId || !s || s.assignmentId !== input.assignmentId)
      throw notFound("Suggestion not found");
    if (s.status && s.status !== "pending")
      throw conflict("assignment.suggestion_closed", "This suggestion was already answered");
    const suggestion = { ...s, status: input.status };
    await tx
      .update(messages)
      .set({ meta: { ...msg.meta, assignmentSuggestion: suggestion } })
      .where(eq(messages.id, msg.id));
    return { suggestion, authorId: msg.authorId };
  });
}

async function lockOpen(tx: Tx, assignmentId: string) {
  const [row] = await tx.select().from(assignments).where(eq(assignments.id, assignmentId)).for("update");
  if (!row) throw notFound("Assignment not found");
  return row;
}

async function insertRules(tx: Tx, assignmentId: string, wanted: readonly string[], by: string) {
  const have = new Set(
    (
      await tx
        .select({ rule: assignmentCommandRules.rule })
        .from(assignmentCommandRules)
        .where(eq(assignmentCommandRules.assignmentId, assignmentId))
    ).map((r) => r.rule),
  );
  for (const rule of wanted.filter((r) => !have.has(r))) {
    await tx.insert(assignmentCommandRules).values({ id: newId("acr"), assignmentId, rule, by });
    have.add(rule);
  }
  return have;
}

/** "always" saves rules in the same tx; a rule failure leaves the command pending. */
export function decideCommand(
  deps: AppDeps,
  input: { assignmentId: string; commandId: string; decision: "allow" | "deny" | "always"; by: string },
): Promise<CommandRow | null> {
  return deps.db.transaction(async (tx) => {
    await lockOpen(tx, input.assignmentId);
    const [cmd] = await tx
      .update(assignmentCommands)
      .set({
        state: input.decision === "deny" ? "denied" : "allowed",
        always: input.decision === "always",
        decidedBy: input.by,
        decidedAt: deps.now(),
      })
      .where(
        and(
          eq(assignmentCommands.id, input.commandId),
          eq(assignmentCommands.assignmentId, input.assignmentId),
          eq(assignmentCommands.state, "pending"),
        ),
      )
      .returning();
    if (!cmd) return null;
    if (input.decision === "always") await insertRules(tx, input.assignmentId, cmd.rules, input.by);
    return cmd;
  });
}

/** Allows only still-denied commands and saves their rules in one tx. */
export function allowJobCommands(
  deps: AppDeps,
  input: { assignmentId: string; jobId: string; commands: readonly string[]; by: string },
): Promise<{ freed: CommandRow[]; rules: Set<string> }> {
  return deps.db.transaction(async (tx) => {
    await lockOpen(tx, input.assignmentId);
    const asked = new Set(input.commands.map((c) => c.trim()));
    const waiting = await tx
      .select()
      .from(assignmentCommands)
      .where(
        and(
          eq(assignmentCommands.assignmentId, input.assignmentId),
          eq(assignmentCommands.jobId, input.jobId),
          eq(assignmentCommands.state, "pending"),
        ),
      );
    const ids = waiting.filter((cmd) => asked.has(cmd.command.trim())).map((cmd) => cmd.id);
    if (ids.length === 0) throw conflict("assignment.command_closed", "None of these commands is waiting");
    const freed = await tx
      .update(assignmentCommands)
      .set({ state: "allowed", decidedBy: input.by, decidedAt: deps.now() })
      .where(and(inArray(assignmentCommands.id, ids), eq(assignmentCommands.state, "pending")))
      .returning();
    const wanted = [
      ...new Set(freed.flatMap((cmd) => (cmd.rules.length ? cmd.rules : [ruleFor(cmd.command)]))),
    ];
    return { freed, rules: await insertRules(tx, input.assignmentId, wanted, input.by) };
  });
}
