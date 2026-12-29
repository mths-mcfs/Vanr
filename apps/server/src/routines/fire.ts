import { occurrences } from "@vanr/core/recurrence";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { existingDm, openDm, openDmTx } from "../channels";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import { buildEmailBinding, type Fire, ROUTINE_CONTEXT_CHARS, testerOf } from "./common";
import { anchorOf, seriesRule } from "./schedule";
import type { ExecutionRow, RoutineRow, Tx } from "./schemas";
import { storedTargetOf, timedTrigger, triggersOf, USER_SKIP, withContent } from "./schemas";

const { routines, routineExecutions, agents } = schema;
export async function registerFireChecked(
  deps: AppDeps,
  routineId: string,
  fire: Fire,
): Promise<
  | { run: ExecutionRow; duplicate: false }
  | { run: ExecutionRow | null; duplicate: true }
  | { run: null; duplicate: false; aborted: true }
> {
  const { db } = deps;
  if (fire.expectSnapshot || fire.verifyInTx) {
    const snap = fire.expectSnapshot;
    const outcome = await db.transaction(async (tx) => {
      const [routine] = await tx
        .select()
        .from(routines)
        .where(
          and(
            eq(routines.id, routineId),
            snap ? eq(routines.version, snap.version) : undefined,
            snap && snap.active !== undefined ? eq(routines.active, snap.active) : undefined,
            snap
              ? snap.agentId === null
                ? isNull(routines.agentId)
                : eq(routines.agentId, snap.agentId)
              : undefined,
            snap
              ? snap.sectorId === null
                ? isNull(routines.sectorId)
                : eq(routines.sectorId, snap.sectorId)
              : undefined,
            snap ? sql`${routines.target} = ${JSON.stringify(snap.target)}::jsonb` : undefined,
            snap ? sql`${routines.trigger} = ${JSON.stringify(snap.trigger)}::jsonb` : undefined,
            snap ? sql`${routines.extraTriggers} = ${JSON.stringify(snap.extraTriggers)}::jsonb` : undefined,
            snap ? sql`${routines.policy} = ${JSON.stringify(snap.policy)}::jsonb` : undefined,
          ),
        )
        .for("no key update");
      if (!routine) return { aborted: true as const };
      if (fire.verifyInTx && !(await fire.verifyInTx(tx, routine))) return { aborted: true as const };
      const channelId = await fireChannel(tx, routine, fire, { inTx: true });
      const emailBinding = fire.trigger === "email" ? buildEmailBinding(routine, fire.key) : undefined;
      const run = await insertFire(tx, deps.now(), routineId, fire, channelId, routine.version, emailBinding);
      if (run) return { aborted: false as const, run, duplicate: false as const };
      const [existing] = await tx
        .select()
        .from(routineExecutions)
        .where(
          and(
            eq(routineExecutions.routineId, routineId),
            fire.scheduledFor
              ? eq(routineExecutions.scheduledFor, fire.scheduledFor)
              : eq(routineExecutions.dedupeKey, fire.key ?? ""),
          ),
        );
      return { aborted: false as const, run: existing ?? null, duplicate: true as const };
    });
    if (outcome.aborted) return { run: null, duplicate: false, aborted: true };
    return outcome.duplicate ? { run: outcome.run, duplicate: true } : { run: outcome.run, duplicate: false };
  }
  const [routine] = await db.select().from(routines).where(eq(routines.id, routineId));
  const channelId = routine ? await fireChannel(db, routine, fire) : null;
  const emailBinding = routine && fire.trigger === "email" ? buildEmailBinding(routine, fire.key) : undefined;
  const run = await insertFire(db, deps.now(), routineId, fire, channelId, routine?.version, emailBinding);
  if (run) return { run, duplicate: false };
  const [existing] = await db
    .select()
    .from(routineExecutions)
    .where(
      and(
        eq(routineExecutions.routineId, routineId),
        fire.scheduledFor
          ? eq(routineExecutions.scheduledFor, fire.scheduledFor)
          : eq(routineExecutions.dedupeKey, fire.key ?? ""),
      ),
    );
  return { run: existing ?? null, duplicate: true };
}

export async function registerFire(
  deps: AppDeps,
  routineId: string,
  fire: Fire,
): Promise<{ run: ExecutionRow; duplicate: false } | { run: ExecutionRow | null; duplicate: true }> {
  const reg = await registerFireChecked(deps, routineId, fire);
  if ("aborted" in reg) throw new HttpError(409, "action.changed_since", "The routine changed before firing");
  return reg;
}

export async function fireChannel(
  db: Db | Tx,
  published: RoutineRow,
  fire?: Pick<Fire, "trigger" | "params">,
  { open = true, inTx = false }: { open?: boolean; inTx?: boolean } = {},
): Promise<string | null> {
  const test = fire?.trigger === "test";
  const tested = test ? fire?.params?.content : undefined;
  const row = typeof tested === "string" ? withContent(published, tested) : published;
  const target = storedTargetOf(row);
  if (target.kind === "process") return null;
  if (target.kind === "channel" && !test) return target.channelId;
  const agentId = row.agentId;
  if (
    agentId &&
    (test || target.kind === "dm" || target.kind === "conversation" || target.kind === "channel")
  ) {
    const dm = {
      workspaceId: row.workspaceId,
      userId: test ? testerOf(row, fire?.params) : row.createdBy,
      other: { type: "agent" as const, id: agentId },
    };
    const [agent] = await db
      .select({ archivedAt: agents.archivedAt })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!open || !agent || agent.archivedAt) return existingDm(db, dm);
    return inTx ? openDmTx(db as Tx, dm) : openDm(db as Db, dm);
  }
  return null;
}

export async function insertFire(
  db: Db | Tx,
  at: Date,
  routineId: string,
  fire: Fire,
  channelId: string | null,
  version?: number | null,
  emailBinding?: string,
): Promise<ExecutionRow | null> {
  const payload = fire.context
    ? { ...fire.context, text: fire.context.text.slice(0, ROUTINE_CONTEXT_CHARS) }
    : null;
  const summaryVars =
    emailBinding !== undefined ? { ...(fire.params ?? {}), emailBinding } : (fire.params ?? null);
  const [run] = await db
    .insert(routineExecutions)
    .values({
      id: newId("rrun"),
      routineId,
      at,
      status: "pending",
      trigger: fire.trigger,
      scheduledFor: fire.scheduledFor ?? null,
      dedupeKey: fire.key ?? null,
      payload,
      summaryVars,
      replayOf: fire.replayOf ?? null,
      channelId,
      version: version ?? null,
    })
    .onConflictDoNothing()
    .returning();
  return run ?? null;
}
export function runsAt(row: RoutineRow, at: Date): boolean {
  if (!row.active) return false;
  const trigger = timedTrigger(triggersOf(row));
  if (!trigger) return false;
  if (trigger.kind === "once") return Date.parse(trigger.at) === at.getTime();
  const anchor = anchorOf(row);
  const [hit] = occurrences(seriesRule(trigger.rule, anchor), {
    from: at,
    to: new Date(at.getTime() + 1),
    anchor,
    limit: 1,
  });
  return hit?.getTime() === at.getTime();
}

export async function skipRun(deps: AppDeps, row: RoutineRow, at: Date, by: string) {
  const trigger = timedTrigger(triggersOf(row));
  const channelId = await fireChannel(deps.db, row, undefined, { open: false });
  if (at <= deps.now()) throw new HttpError(400, "routine.skip_past", "That time has already passed");
  await deps.db
    .insert(routineExecutions)
    .values({
      id: newId("rrun"),
      routineId: row.id,
      at,
      status: "skipped",
      trigger: trigger?.kind === "once" ? "once" : "schedule",
      scheduledFor: at,
      reason: USER_SKIP,
      summary: `Skipped by ${by}`,
      summaryKey: "routines.run.userSkipped",
      summaryVars: { name: by },
      finishedAt: at,
      channelId,
    })
    .onConflictDoNothing();
  const [slot] = await deps.db
    .select({ status: routineExecutions.status, reason: routineExecutions.reason })
    .from(routineExecutions)
    .where(and(eq(routineExecutions.routineId, row.id), eq(routineExecutions.scheduledFor, at)));
  if (slot?.status !== "skipped" || slot.reason !== USER_SKIP)
    throw new HttpError(409, "routine.skip_taken", "That run is already registered");
}

export async function unskipRuns(deps: AppDeps, routineId: string, at?: Date): Promise<number> {
  const gone = await deps.db
    .delete(routineExecutions)
    .where(
      and(
        eq(routineExecutions.routineId, routineId),
        eq(routineExecutions.status, "skipped"),
        eq(routineExecutions.reason, USER_SKIP),
        gt(routineExecutions.scheduledFor, deps.now()),
        at ? eq(routineExecutions.scheduledFor, at) : undefined,
      ),
    )
    .returning({ id: routineExecutions.id });
  return gone.length;
}
