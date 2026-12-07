// Writes a domain event in the caller's transaction: the event exists exactly when the change committed.
import type { DomainEventInput } from "@vanr/contract";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { newId } from "../ids";
import { domainEvents } from "./schema/events";

/** Any Drizzle database or transaction over Postgres. */
type Writer = Pick<PgDatabase<PgQueryResultHKT, Record<string, unknown>>, "insert">;

/**
 * Inserts the event and returns its id. With a `dedupeKey` already recorded in the workspace, it inserts
 * nothing and returns null: the producer retried and the first event stands.
 */
export async function insertDomainEvent(tx: Writer, event: DomainEventInput): Promise<string | null> {
  const id = newId("evt");
  const rows = await tx
    .insert(domainEvents)
    .values({
      id,
      workspaceId: event.workspaceId,
      sectorId: event.sectorId ?? null,
      type: event.type,
      subjectKind: event.subjectKind ?? null,
      subjectId: event.subjectId ?? null,
      payload: event.payload ?? {},
      actor: event.actor ?? null,
      untrusted: event.untrusted ?? false,
      source: event.source ?? null,
      dedupeKey: event.dedupeKey ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: domainEvents.id });
  return rows[0]?.id ?? null;
}
