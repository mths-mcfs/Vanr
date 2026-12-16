// Domain events: what changed in the workspace, written in the same transaction as the change.

import type { ActorRef } from "./common.ts";

export type DomainEventStatus = "dead" | "delivered" | "pending" | "processing";

export interface DomainEvent {
  id: string;
  actor: ActorRef | null;
  occurredAt: string;
  payload: Record<string, unknown>;
  sectorId: string | null;
  /** Where an untrusted event came from (`desk:<bridgeId>`). */
  source: string | null;
  subjectId: string | null;
  subjectKind: string | null;
  /** `<area>.<what happened>`: `base.row_updated`, `process.decision_resolved`. */
  type: string;
  /** The event carries content from outside the workspace (flag A). */
  untrusted: boolean;
  workspaceId: string;
}

/** An event to record: `insertDomainEvent` writes it inside the caller's transaction. */
export interface DomainEventInput {
  actor?: ActorRef | null;
  /** One event per key in the workspace: a retried producer records it once. */
  dedupeKey?: string | null;
  payload?: Record<string, unknown>;
  sectorId?: string | null;
  source?: string | null;
  subjectId?: string | null;
  subjectKind?: string | null;
  type: string;
  untrusted?: boolean;
  workspaceId: string;
}

export type ProjectEventType = "project.deleted" | "project.updated";

export interface ProjectEventPayload {
  projectId: string;
}
