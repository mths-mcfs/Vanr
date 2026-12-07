// Transactional outbox of domain events. A mutation inserts its event in the same transaction
// (`insertDomainEvent`), and a consumer claims pending rows later, so an event exists exactly when the change
// committed.
import type { ActorRef, DomainEventStatus } from "@vanr/contract";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createdAt, ts } from "./columns";
import { sectors } from "./sectors";
import { workspaces } from "./workspaces";

export const domainEvents = pgTable(
  "domain_events",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sectorId: text("sector_id"),
    /** `<area>.<what happened>`: `base.row_updated`, `process.decision_resolved`. */
    type: text("type").notNull(),
    subjectKind: text("subject_kind"),
    subjectId: text("subject_id"),
    payload: jsonb("payload_json").$type<Record<string, unknown>>().notNull().default({}),
    actor: jsonb("actor").$type<ActorRef>(),
    /** Flag A: the event carries content from outside the workspace (a customer message, an email). */
    untrusted: boolean("untrusted").notNull().default(false),
    /** Where an untrusted event came from (`desk:<bridgeId>`). */
    source: text("source"),
    /** One event per key in the workspace: a producer that retries inserts it once. */
    dedupeKey: text("dedupe_key"),
    status: text("status", { enum: ["pending", "processing", "delivered", "dead"] })
      .$type<DomainEventStatus>()
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    availableAt: ts("available_at").notNull().defaultNow(),
    claimedAt: ts("claimed_at"),
    claimedBy: text("claimed_by"),
    /** Subscribers that already handled the event: a retry skips them. */
    deliveredTo: jsonb("delivered_to").$type<string[]>().notNull().default([]),
    deliveredAt: ts("delivered_at"),
    lastError: text("last_error"),
    occurredAt: ts("occurred_at").notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "domain_events_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("set null"),
    uniqueIndex("domain_events_dedupe_uq").on(t.workspaceId, t.dedupeKey).where(sql`dedupe_key is not null`),
    index("domain_events_pending_idx").on(t.availableAt).where(sql`status in ('pending', 'processing')`),
    index("domain_events_type_idx").on(t.workspaceId, t.type, t.occurredAt),
    check("domain_events_status_chk", sql`${t.status} in ('pending', 'processing', 'delivered', 'dead')`),
  ],
);
