import type { ProcessLaunchInput, RoutineRunTrigger, RoutineTrigger, RoutineWouldDo } from "@vanr/contract";
import { canonicalJson } from "@vanr/core/effects";
import { z } from "zod";
import type { RoutineRow, Tx } from "./schemas";
import { storedTargetOf, triggersOf } from "./schemas";
export const iso = (d: Date | null) => d?.toISOString() ?? null;
export interface Outcome {
  status: "ok" | "silent" | "failed" | "skipped";
  reason?: string | null;
  summary: string | null;
  summaryKey: string | null;
  summaryVars?: Record<string, string | number>;
  channelId?: string | null;
  threadId?: string | null;
  messageId?: string | null;
  runId?: string | null;
  wouldDo?: RoutineWouldDo[];
}

export interface PendingLaunch {
  launch: ProcessLaunchInput;
  missing: string[];
}

export type Executed = Outcome | PendingLaunch;

export const fail = (
  summaryKey: string,
  summary: string,
  reason: string,
  params?: Record<string, string | number>,
): Outcome => ({
  status: "failed",
  reason,
  summary,
  summaryKey,
  ...(params ? { summaryVars: params } : {}),
});

export const RETRYABLE = new Set(["model", "busy", "error", "interrupted", "agent_not_in_channel"]);
export const RETRY_BASE_MS = 60_000;
export const retryDelayMs = (attempt: number) => RETRY_BASE_MS * 4 ** (attempt - 1);
export const CATCH_UP_MAX_MS = 7 * 24 * 60 * 60_000;
export const STALE_GRACE_MS = 5 * 60_000;
export const LEGACY_LOCK_MS = 30 * 60_000;
export const PENDING_STALE_MS = 2 * 60_000;

export interface RoutineContext {
  text: string;
  untrusted?: string;
  channelId?: string;
  sectorId?: string;
  issueId?: string;
  data?: Record<string, unknown>;
}

export const ROUTINE_CONTEXT_CHARS = 12_000;
export const CONTEXT_SEPARATOR = "\n\n---\n";

export const carriesContext = (trigger: RoutineTrigger) =>
  trigger.kind === "webhook" || trigger.kind === "email" || trigger.kind === "event";

export const contextChars = (triggers: RoutineTrigger[]) =>
  triggers.some(carriesContext) ? ROUTINE_CONTEXT_CHARS + CONTEXT_SEPARATOR.length : 0;

export const emailBindingSchema = z.object({
  version: z.number().int(),
  agentId: z.string().min(1),
  sectorId: z.string().nullable(),
  accountId: z.string().min(1),
  folder: z.string().min(1),
  target: z.string().min(1),
});
export type EmailBinding = z.infer<typeof emailBindingSchema>;

function parseEmailKeyBinding(key: string | null | undefined): { accountId: string; folder: string } | null {
  if (!key?.startsWith("email:")) return null;
  const parts = key.split(":");
  const accountId = parts[1];
  if (!accountId || !parts[2]) return null;
  try {
    const folder = decodeURIComponent(parts[2]);
    return folder ? { accountId, folder } : null;
  } catch {
    return null;
  }
}

export function buildEmailBinding(routine: RoutineRow, key: string | null | undefined): string {
  let bound = parseEmailKeyBinding(key);
  if (!bound && !key?.startsWith("email:")) {
    const emailTriggers = triggersOf(routine).filter((t) => t.kind === "email");
    const only = emailTriggers[0];
    if (emailTriggers.length === 1 && only) {
      bound = { accountId: only.accountId, folder: only.folder };
    }
  }
  if (!bound || !routine.agentId) return "";
  return JSON.stringify({
    version: routine.version,
    agentId: routine.agentId,
    sectorId: routine.sectorId,
    accountId: bound.accountId,
    folder: bound.folder,
    target: canonicalJson(storedTargetOf(routine)),
  } satisfies EmailBinding);
}

export interface FireSnapshot {
  version: number;
  active?: boolean;
  agentId: string | null;
  sectorId: string | null;
  target: unknown;
  trigger: unknown;
  extraTriggers: unknown;
  policy: unknown;
}

export interface Fire {
  trigger: RoutineRunTrigger;
  key?: string | null;
  scheduledFor?: Date | null;
  context?: RoutineContext;
  params?: Record<string, string | number>;
  replayOf?: string;
  expectSnapshot?: FireSnapshot;
  verifyInTx?: (tx: Tx, routine: RoutineRow) => Promise<boolean>;
}
export function testerOf(row: RoutineRow, vars: Record<string, string | number> | null | undefined): string {
  return typeof vars?.by === "string" ? vars.by : row.createdBy;
}

export function publicVars(vars: Record<string, string | number>): Record<string, string | number> {
  const { content: _content, version: _version, by: _by, emailBinding: _emailBinding, ...rest } = vars;
  return rest;
}
