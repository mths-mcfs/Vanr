import { storableText } from "@vanr/core/props";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

const { deskIntents, processes } = schema;

export type DeskIntentRow = typeof deskIntents.$inferSelect;
export type DeskIntentStatus = DeskIntentRow["status"];

export class DeskIntentClaimedError extends Error {
  constructor(readonly intentId: string) {
    super(`Desk intent ${intentId} is currently claimed by another worker`);
    this.name = "DeskIntentClaimedError";
  }
}

export const ACTIVE_DESK_INTENT_STATUSES = ["requested", "started"] as const;

export interface DeskIntentSummary {
  id: string;
  processId: string | null;
  processName: string | null;
  status: DeskIntentStatus;
  summary: string;
  rejectionReason: string | null;
  errorCode: string | null;
  processRunId: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

const MAX_INTENT_SUMMARY = 500;
const MAX_FORMATTED_SUMMARY = 160;

export function clampText(value: string, limit: number): string {
  const chars = Array.from(storableText(value).trim());
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : chars.join("");
}

export function clampSummary(value: string): string {
  return Array.from(storableText(value).trim()).slice(0, MAX_INTENT_SUMMARY).join("");
}

export function sanitizeFields(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") continue;
    const key = storableText(k);
    if (!key) continue;
    out[key] = storableText(v);
  }
  return out;
}

export async function createDeskIntentInTx(
  tx: Db,
  input: {
    workspaceId: string;
    sectorId: string | null;
    bridgeId: string;
    conversationId: string;
    turnId: string | null;
    processId: string;
    destinationEpoch: number;
    bindingRevision: number;
    summary: string;
    fields: Record<string, string>;
  },
): Promise<DeskIntentRow> {
  const [row] = await tx
    .insert(deskIntents)
    .values({
      id: newId("din"),
      workspaceId: input.workspaceId,
      sectorId: input.sectorId,
      bridgeId: input.bridgeId,
      conversationId: input.conversationId,
      turnId: input.turnId,
      processId: input.processId,
      destinationEpoch: input.destinationEpoch,
      bindingRevision: input.bindingRevision,
      status: "requested",
      summary: clampSummary(input.summary),
      fieldsJson: sanitizeFields(input.fields),
      createdAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .returning();
  if (!row) throw new Error("Failed to insert desk intent");
  return row;
}

export async function loadConversationDeskIntents(
  db: Db,
  workspaceId: string,
  conversationId: string,
  limit = 5,
  sectorId?: string | null,
): Promise<DeskIntentSummary[]> {
  if (limit <= 0 || sectorId === null) return [];
  const rows = await db
    .select({
      id: deskIntents.id,
      processId: deskIntents.processId,
      processName: processes.name,
      status: deskIntents.status,
      summary: deskIntents.summary,
      rejectionReason: deskIntents.rejectionReason,
      errorCode: deskIntents.errorCode,
      processRunId: deskIntents.processRunId,
      createdAt: deskIntents.createdAt,
      completedAt: deskIntents.completedAt,
    })
    .from(deskIntents)
    .leftJoin(
      processes,
      and(eq(processes.workspaceId, deskIntents.workspaceId), eq(processes.id, deskIntents.processId)),
    )
    .where(
      and(
        eq(deskIntents.workspaceId, workspaceId),
        eq(deskIntents.conversationId, conversationId),
        ...(sectorId !== undefined
          ? [
              eq(deskIntents.sectorId, sectorId),
              or(isNull(deskIntents.processId), eq(processes.sectorId, sectorId)),
            ]
          : []),
      ),
    )
    .orderBy(
      sql`case when ${deskIntents.status} in ('requested', 'started') then 0 else 1 end asc`,
      desc(deskIntents.createdAt),
      desc(deskIntents.id),
    )
    .limit(Math.max(1, Math.trunc(limit)));
  return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
}

export function activeDeskIntentProcessIds(
  intents: readonly Pick<DeskIntentSummary, "processId" | "status">[],
): Set<string> {
  const active = new Set<string>();
  for (const intent of intents) {
    if (intent.processId && (intent.status === "requested" || intent.status === "started")) {
      active.add(intent.processId);
    }
  }
  return active;
}

export async function loadActiveDeskIntentProcessIds(
  db: Db,
  workspaceId: string,
  conversationId: string,
  sectorId?: string | null,
): Promise<Set<string>> {
  if (sectorId === null) return new Set();
  const rows = await db
    .selectDistinct({ processId: deskIntents.processId })
    .from(deskIntents)
    .leftJoin(
      processes,
      and(eq(processes.workspaceId, deskIntents.workspaceId), eq(processes.id, deskIntents.processId)),
    )
    .where(
      and(
        eq(deskIntents.workspaceId, workspaceId),
        eq(deskIntents.conversationId, conversationId),
        inArray(deskIntents.status, [...ACTIVE_DESK_INTENT_STATUSES]),
        isNotNull(deskIntents.processId),
        ...(sectorId !== undefined
          ? [eq(deskIntents.sectorId, sectorId), eq(processes.sectorId, sectorId)]
          : []),
      ),
    );
  const active = new Set<string>();
  for (const row of rows) {
    if (row.processId) active.add(row.processId);
  }
  return active;
}

export function formatDeskIntentsSummary(intents: readonly DeskIntentSummary[]): string | null {
  if (intents.length === 0) return null;
  let hasActive = false;
  const parts = intents.map((intent) => {
    const label = intent.processName?.trim() || intent.processId || "process";
    const details: string[] = [];
    const summary = intent.summary.trim();
    if (summary) details.push(clampText(summary, MAX_FORMATTED_SUMMARY));
    if (intent.status === "rejected" && intent.rejectionReason) {
      details.push(`reason=${intent.rejectionReason}`);
    }
    if (intent.status === "failed" && intent.errorCode) {
      details.push(`error=${intent.errorCode}`);
    }
    if (intent.status === "requested" || intent.status === "started") hasActive = true;
    return `${label}: ${intent.status}${details.length > 0 ? ` (${details.join(", ")})` : ""}`;
  });
  const base = parts.join("; ");
  return hasActive ? `${base} (active — do not trigger this process again)` : base;
}
