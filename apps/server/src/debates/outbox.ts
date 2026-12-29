import type { ActorRef } from "@vanr/contract";
import type { DivergenceSynthesis } from "@vanr/core/debate-protocol";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import { toBusEvent } from "../events/bus";
import { domainEventData, fireRoutineEvent } from "../routines";
import { type DebateRow, endReasonOf, originOf, synthesisOf } from "./types";
import { audience } from "./visibility";

export const CONCLUDED_OUTBOX_PREFIX = "debate:concluded:";
export const concludedOutboxKey = (debateId: string) => `${CONCLUDED_OUTBOX_PREFIX}${debateId}`;

export async function hasPendingConcludedOutbox(db: Db, debateId: string): Promise<boolean> {
  const [row] = await db
    .select({ key: schema.effectKeys.key })
    .from(schema.effectKeys)
    .where(
      and(eq(schema.effectKeys.key, concludedOutboxKey(debateId)), eq(schema.effectKeys.status, "pending")),
    );
  return !!row;
}

const concludedOutboxSchema = z.object({
  decision: z.string().nullable(),
  summary: z.string(),
});

export async function drainConcludedOutbox(
  deps: AppDeps,
  row: DebateRow,
  opts?: { deferRoutineStart?: boolean },
): Promise<string[]> {
  const key = concludedOutboxKey(row.id);
  const [outbox] = await deps.db
    .select()
    .from(schema.effectKeys)
    .where(and(eq(schema.effectKeys.key, key), eq(schema.effectKeys.status, "pending")));
  if (!outbox) return [];
  const parsed = outbox.output?.content
    ? concludedOutboxSchema.safeParse(JSON.parse(outbox.output.content))
    : null;
  const fallback = synthesisOf(row)?.structured;
  const decision = parsed?.success ? parsed.data.decision : (fallback?.decision ?? null);
  const summary = parsed?.success ? parsed.data.summary : (fallback?.summary ?? "");
  let triggered: string[] = [];
  if (originOf(row)?.kind !== "routine" && (await audience(deps.db, row)) === "workspace") {
    const [event] = await deps.db
      .select()
      .from(schema.domainEvents)
      .where(
        and(
          eq(schema.domainEvents.workspaceId, row.workspaceId),
          eq(schema.domainEvents.dedupeKey, `debate.concluded:${row.id}`),
        ),
      );
    const runs = await fireRoutineEvent(
      deps,
      {
        workspaceId: row.workspaceId,
        event: "debate.concluded",
        eventId: row.id,
        context: `Debate "${row.title}" concluded.\n\n${decision ?? ""}\n\n${summary}`.trim(),
        facts: {
          author: row.createdBy,
          labels: [],
          text: `${row.title}\n${decision ?? ""}\n${summary}`,
        },
        data: event ? domainEventData(toBusEvent(event)) : null,
      },
      { deferStart: opts?.deferRoutineStart },
    );
    triggered = runs.map((r) => r.id);
  }
  await deps.db.delete(schema.effectKeys).where(eq(schema.effectKeys.key, key));
  return triggered;
}

export function concludedEvent(row: DebateRow, structured: DivergenceSynthesis) {
  const untrusted = typeof row.origin?.untrusted === "string" ? row.origin.untrusted : null;
  return {
    workspaceId: row.workspaceId,
    type: "debate.concluded",
    subjectKind: "debate",
    subjectId: row.id,
    actor: { type: row.createdBy.type, id: row.createdBy.id } satisfies ActorRef,
    untrusted: untrusted !== null,
    source: untrusted,
    payload: {
      origin: row.origin ?? null,
      endReason: endReasonOf(row),
      title: row.title,
      decision: structured.decision ?? null,
      summary: structured.summary,
    },
    dedupeKey: `debate.concluded:${row.id}`,
  };
}
