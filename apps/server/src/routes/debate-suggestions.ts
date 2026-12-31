import { createHash } from "node:crypto";
import type { DebateSuggestion } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { readableChannel } from "../channels";
import type { AppDeps, Ctx, WorkspaceMember } from "../context";
import { conflict, notFound, param } from "../http";
import { type MessageRow, messageInWorkspace } from "../messages";

const { messages } = schema;

const suggestionMeta = z.object({
  title: z.string(),
  goal: z.string().optional(),
  agentIds: z.array(z.string()),
  sectorIds: z.array(z.string()).optional(),
  state: z.enum(["accepted", "dismissed", "pending"]).optional(),
  debateId: z.string().nullable().optional(),
});

function suggestionOf(row: MessageRow): { suggestion: DebateSuggestion; sectorIds: string[] } {
  const parsed = suggestionMeta.safeParse(row.meta.debateSuggestion);
  if (!parsed.success) throw notFound("Suggestion not found");
  const s = parsed.data;
  return {
    sectorIds: [...new Set(s.sectorIds ?? [])],
    suggestion: {
      messageId: row.id,
      title: s.title,
      goal: s.goal ?? s.title,
      agentIds: s.agentIds,
      state: s.state ?? "pending",
      debateId: s.debateId ?? null,
      proposerAgentId: row.authorId,
    },
  };
}

export async function suggestionMessage(c: Ctx, me: WorkspaceMember) {
  const { db } = c.get("deps");
  const row = await messageInWorkspace(db, me.workspaceId, param(c, "messageId"));
  if (!row) throw notFound("Message not found");
  await readableChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId: row.channelId });
  const { suggestion, sectorIds } = suggestionOf(row);
  if (suggestion.state !== "pending")
    throw conflict("debate.suggestion_closed", "This suggestion was already answered");
  return { row, suggestion, sectorIds };
}

export async function claimSuggestion(deps: AppDeps, messageId: string, state: "accepted" | "dismissed") {
  const [claimed] = await deps.db
    .update(messages)
    .set({
      meta: sql`jsonb_set(${messages.meta}, '{debateSuggestion,state}', ${JSON.stringify(state)}::jsonb)`,
    })
    .where(
      and(
        eq(messages.id, messageId),
        sql`coalesce(${messages.meta}->'debateSuggestion'->>'state', 'pending') = 'pending'`,
      ),
    )
    .returning({ id: messages.id });
  if (!claimed) throw conflict("debate.suggestion_closed", "This suggestion was already answered");
}

export async function releaseSuggestion(deps: AppDeps, messageId: string) {
  await deps.db
    .update(messages)
    .set({ meta: sql`jsonb_set(${messages.meta}, '{debateSuggestion,state}', '"pending"'::jsonb)` })
    .where(eq(messages.id, messageId));
}

export const suggestionDebateId = (messageId: string) =>
  `deb_${createHash("sha256").update(`debate-suggestion:${messageId}`).digest("hex").slice(0, 16)}`;

export async function settleSuggestion(
  deps: AppDeps,
  row: MessageRow,
  suggestion: DebateSuggestion,
  extra: { debate?: { debateId: string; title: string } } = {},
) {
  const patch = {
    title: suggestion.title,
    goal: suggestion.goal,
    agentIds: suggestion.agentIds,
    state: suggestion.state,
    debateId: suggestion.debateId,
  };
  const set = extra.debate
    ? sql`jsonb_set(${messages.meta}, '{debateSuggestion}', coalesce(${messages.meta}->'debateSuggestion', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb) || ${JSON.stringify({ debate: extra.debate })}::jsonb`
    : sql`jsonb_set(${messages.meta}, '{debateSuggestion}', coalesce(${messages.meta}->'debateSuggestion', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`;
  await deps.db.update(messages).set({ meta: set }).where(eq(messages.id, row.id));
  deps.hub.toChannel(row.channelId, { type: "debate.suggestion_updated", messageId: row.id, suggestion });
}
