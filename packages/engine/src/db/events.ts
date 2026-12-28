import type { DomainEventInput } from "@vanr/contract";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { newId } from "../ids";
import { domainEvents } from "./schema/events";

type Writer = Pick<PgDatabase<PgQueryResultHKT, Record<string, unknown>>, "insert">;

/** Returns null when `dedupeKey` already exists in the workspace. */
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
