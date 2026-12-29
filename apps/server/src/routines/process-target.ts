import type { ProcessLaunchPort, ProcessLaunchResult, ProcessRoutineTarget } from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import {
  type Executed,
  fail,
  iso,
  type Outcome,
  type PendingLaunch,
  type RoutineContext,
  testerOf,
} from "./common";
import {
  type ExecutionRow,
  FORBIDDEN_SEGMENTS,
  INPUT_FIELD,
  isPlainObject,
  MAPPING_MAX_DEPTH,
  MAPPING_MAX_FIELDS,
  PATH_SEGMENT,
  type RoutineRow,
} from "./schemas";
import { memberRole, sectorRole } from "./sectors";

const { processes, routineExecutions } = schema;
const launchers = new WeakMap<object, ProcessLaunchPort>();

export function bindRoutineProcessLaunch(deps: Pick<AppDeps, "config">, port: ProcessLaunchPort | null) {
  if (port) launchers.set(deps.config, port);
  else launchers.delete(deps.config);
}

export function readPath(root: unknown, path: string): unknown {
  const parts = path.split(".");
  if (parts.length > MAPPING_MAX_DEPTH) return undefined;
  let at: unknown = root;
  for (const part of parts) {
    if (!PATH_SEGMENT.test(part) || FORBIDDEN_SEGMENTS.has(part)) return undefined;
    if (Array.isArray(at)) {
      if (!/^\d{1,6}$/.test(part)) return undefined;
      at = at[Number(part)];
    } else if (isPlainObject(at) && Object.hasOwn(at, part)) at = at[part];
    else return undefined;
  }
  return at;
}

export function mapProcessInput(
  mapping: Record<string, string>,
  root: unknown,
): { input: Record<string, unknown>; missing: string[] } {
  const input: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const field of Object.keys(mapping).sort().slice(0, MAPPING_MAX_FIELDS)) {
    const path = mapping[field];
    if (!INPUT_FIELD.test(field) || FORBIDDEN_SEGMENTS.has(field) || typeof path !== "string") continue;
    const value = readPath(root, path);
    if (value === undefined) missing.push(field);
    else input[field] = JSON.parse(JSON.stringify(value)) as unknown;
  }
  return { input, missing };
}

export const FIRE_DATA_CHARS = 16_000;

export function fireData(value: unknown): Record<string, unknown> | null {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "";
  } catch {
    return null;
  }
  if (text.length > FIRE_DATA_CHARS) return null;
  const parsed = JSON.parse(text || "null") as unknown;
  return isPlainObject(parsed) ? parsed : null;
}

interface Origin {
  trigger: string | null;
  at: Date;
  scheduledFor: Date | null;
}

function fireRoot(
  row: RoutineRow,
  origin: Origin,
  context: RoutineContext | undefined,
): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  if (isPlainObject(context?.data))
    for (const [key, value] of Object.entries(context.data))
      if (!FORBIDDEN_SEGMENTS.has(key)) root[key] = value;
  return Object.assign(root, {
    trigger: origin.trigger,
    firedAt: origin.at.toISOString(),
    scheduledFor: iso(origin.scheduledFor),
    routine: { id: row.id, name: row.name },
    text: context?.text ?? null,
  });
}

export async function originOf(deps: AppDeps, run: ExecutionRow): Promise<Origin> {
  if (run.trigger !== "retry" || !run.retryOf)
    return { trigger: run.trigger, at: run.at, scheduledFor: run.scheduledFor };
  const [root] = await deps.db
    .select({
      trigger: routineExecutions.trigger,
      at: routineExecutions.at,
      scheduledFor: routineExecutions.scheduledFor,
    })
    .from(routineExecutions)
    .where(eq(routineExecutions.id, run.retryOf));
  return root ?? { trigger: null, at: run.at, scheduledFor: null };
}

export async function launchAuthority(
  db: Db,
  row: Pick<RoutineRow, "workspaceId" | "sectorId">,
  userId: string,
): Promise<"creator_gone" | "sector_authority_lost" | null> {
  const role = await memberRole(db, row.workspaceId, userId);
  if (!role) return "creator_gone";
  if (!row.sectorId || can(role, "configure")) return null;
  return (await sectorRole(db, row.workspaceId, row.sectorId, userId)) === "lead"
    ? null
    : "sector_authority_lost";
}

export const authorityFailure = (authority: "creator_gone" | "sector_authority_lost"): Outcome =>
  authority === "creator_gone"
    ? fail("routines.run.creator_gone", "Who runs this routine left the workspace", "creator_gone")
    : fail(
        "routines.run.sector_authority_lost",
        "Who runs this routine no longer leads its sector",
        "sector_authority_lost",
      );

export async function prepareLaunch(
  deps: AppDeps,
  row: RoutineRow,
  run: ExecutionRow,
  target: ProcessRoutineTarget,
  context: RoutineContext | undefined,
): Promise<Executed> {
  if (!launchers.get(deps.config))
    return fail(
      "routines.run.process_unavailable",
      "This server can't start processes yet",
      "process_unavailable",
    );
  const test = run.trigger === "test";
  const startedBy = test ? testerOf(row, run.summaryVars) : row.createdBy;
  const authority = await launchAuthority(deps.db, row, startedBy);
  if (authority) return authorityFailure(authority);
  const [process] = await deps.db
    .select({ sectorId: processes.sectorId, status: processes.status })
    .from(processes)
    .where(and(eq(processes.workspaceId, row.workspaceId), eq(processes.id, target.processId)));
  if (!process || process.status === "archived")
    return fail("routines.run.process_not_found", "The process no longer exists", "process_not_found");
  if (process.sectorId !== row.sectorId)
    return fail(
      "routines.run.process_sector_mismatch",
      "The process is no longer of the routine's sector",
      "process_sector_mismatch",
    );
  const origin = await originOf(deps, run);
  const { input, missing } = mapProcessInput(target.inputMapping, fireRoot(row, origin, context));
  const event = isPlainObject(context?.data?.event) ? context.data.event : null;
  const fromEvent = !test && (origin.trigger === "event" || origin.trigger === "replay");
  return {
    launch: {
      workspaceId: row.workspaceId,
      processId: target.processId,
      input,
      mode: test ? "dry_run" : "live",
      trigger: origin.trigger === "event" ? "event" : "routine",
      dedupeKey: `routine_exec:${run.retryOf ?? run.id}`,
      routineId: row.id,
      routineExecutionId: run.id,
      sourceEventId: fromEvent && typeof event?.id === "string" ? event.id : null,
      untrusted: !!context?.untrusted || origin.trigger === "webhook" || origin.trigger === "email",
      startedBy: { type: "person", id: startedBy },
    },
    missing,
  };
}

export async function sendLaunch(deps: AppDeps, { launch, missing }: PendingLaunch): Promise<Outcome> {
  const port = launchers.get(deps.config);
  if (!port)
    return fail(
      "routines.run.process_unavailable",
      "This server can't start processes yet",
      "process_unavailable",
    );
  const test = launch.mode === "dry_run";
  let result: ProcessLaunchResult;
  try {
    result = await port.launch(launch);
  } catch (err) {
    log.error("routine.process_launch_failed", { routineId: launch.routineId, err });
    return fail("routines.run.error", err instanceof Error ? err.message : String(err), "error");
  }
  if (result.ok)
    return {
      status: "ok",
      summary: `${test ? "Dry run" : "Run"} ${result.run.id} of the process`,
      summaryKey: test ? "routines.run.processDryRun" : "routines.run.process",
      summaryVars: {
        processId: result.run.processId,
        processRunId: result.run.id,
        processVersion: result.run.version,
        ...(result.duplicate ? { duplicate: 1 } : {}),
        ...(missing.length ? { missing: missing.join(",") } : {}),
      },
    };
  switch (result.reason) {
    case "sector_paused":
      return {
        status: "skipped",
        reason: result.reason,
        summary: "The sector is paused",
        summaryKey: "routines.run.sector_paused",
      };
    case "process_paused":
      return {
        status: "skipped",
        reason: result.reason,
        summary: "The process is paused",
        summaryKey: "routines.run.process_paused",
      };
    case "budget":
      return {
        status: "skipped",
        reason: "budget",
        summary: "The sector's budget is used up",
        summaryKey: "routines.run.budget",
      };
    case "not_found":
      return fail("routines.run.process_not_found", "The process no longer exists", "process_not_found");
    case "not_published":
      return fail(
        "routines.run.process_not_published",
        "The process has no published version",
        "process_not_published",
      );
  }
}
