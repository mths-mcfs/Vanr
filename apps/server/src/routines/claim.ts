import type { RoutinePolicy } from "@vanr/contract";
import { canonicalJson } from "@vanr/core/effects";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import type { AppDeps } from "../context";
import { mailboxesOf } from "../integrations/mail";
import {
  type EmailBinding,
  emailBindingSchema,
  LEGACY_LOCK_MS,
  PENDING_STALE_MS,
  STALE_GRACE_MS,
} from "./common";
import { finishRun, release, updateRun } from "./lifecycle";
import { originOf } from "./process-target";
import type { ExecutionRow, RoutineRow } from "./schemas";
import { policyOf, SERIES_ENDED, storedTargetOf, triggersOf, withContent } from "./schemas";
import { sectorStop } from "./sectors";

const { routines, routineExecutions, agents, mailConnections } = schema;
async function own(deps: AppDeps, run: ExecutionRow): Promise<ExecutionRow | null> {
  const now = deps.now();
  const [row] = await deps.db
    .update(routineExecutions)
    .set({ notBefore: now })
    .where(
      and(
        eq(routineExecutions.id, run.id),
        eq(routineExecutions.status, "pending"),
        or(
          isNull(routineExecutions.notBefore),
          lt(routineExecutions.notBefore, new Date(now.getTime() - PENDING_STALE_MS)),
        ),
      ),
    )
    .returning();
  return row ?? null;
}

async function claim(
  deps: AppDeps,
  row: RoutineRow,
  policy: RoutinePolicy,
  test: boolean,
): Promise<{ at: Date; until: Date } | null> {
  const at = deps.now();
  const until = new Date(at.getTime() + policy.maxMinutes * 60_000);
  if (test) return { at, until };
  const expired = new Date(at.getTime() - STALE_GRACE_MS);
  const [claimed] = await deps.db
    .update(routines)
    .set({ runningSince: at, runningUntil: until })
    .where(
      and(
        eq(routines.id, row.id),
        or(
          isNull(routines.runningSince),
          lt(routines.runningUntil, expired),
          and(
            isNull(routines.runningUntil),
            lt(routines.runningSince, new Date(expired.getTime() - LEGACY_LOCK_MS)),
          ),
        ),
      ),
    )
    .returning({ id: routines.id });
  return claimed ? { at, until } : null;
}
export async function claimRoutineExecution(deps: AppDeps, registered: ExecutionRow) {
  const { db } = deps;
  const [before] = await db.select().from(routines).where(eq(routines.id, registered.routineId));
  if (!before) return { kind: "gone" as const, row: registered };
  let run = registered;
  if (run.status === "pending") {
    const owned = await own(deps, run);
    if (!owned) return { kind: "gone" as const, row: run };
    run = owned;
  }
  const mine = run;
  const decided = await db.transaction(async (tx) => {
    const scoped = { ...deps, db: tx };
    const [fresh] = await tx
      .select()
      .from(routines)
      .where(eq(routines.id, mine.routineId))
      .for("no key update");
    if (!fresh) return { kind: "gone" as const };
    const vars = mine.trigger === "test" ? mine.summaryVars : null;
    const definition = typeof vars?.content === "string" ? withContent(fresh, vars.content) : fresh;
    const version = typeof vars?.version === "number" ? vars.version : fresh.version;
    const retryRoot =
      mine.trigger === "retry" && mine.retryOf
        ? (
            await tx
              .select({
                trigger: routineExecutions.trigger,
                summaryVars: routineExecutions.summaryVars,
                version: routineExecutions.version,
              })
              .from(routineExecutions)
              .where(eq(routineExecutions.id, mine.retryOf))
          )[0]
        : null;
    const isEmailOriginated =
      mine.trigger === "email" ||
      (mine.trigger === "retry" &&
        (retryRoot?.trigger === "email" ||
          typeof mine.summaryVars?.emailBinding === "string" ||
          typeof retryRoot?.summaryVars?.emailBinding === "string"));
    if (isEmailOriginated) {
      const rawBinding =
        typeof mine.summaryVars?.emailBinding === "string"
          ? mine.summaryVars.emailBinding
          : typeof retryRoot?.summaryVars?.emailBinding === "string"
            ? retryRoot.summaryVars.emailBinding
            : null;
      let bindingChanged = false;
      let bound: EmailBinding | null = null;
      if (rawBinding) {
        try {
          const parsed = emailBindingSchema.safeParse(JSON.parse(rawBinding));
          if (parsed.success) bound = parsed.data;
          else bindingChanged = true;
        } catch {
          bindingChanged = true;
        }
      } else {
        bindingChanged = true;
      }
      if (bound && !bindingChanged) {
        const expectedVersion = mine.version ?? retryRoot?.version ?? bound.version;
        const agentId = fresh.agentId;
        if (
          !agentId ||
          fresh.version !== bound.version ||
          fresh.version !== expectedVersion ||
          agentId !== bound.agentId ||
          fresh.sectorId !== bound.sectorId ||
          canonicalJson(storedTargetOf(fresh)) !== bound.target ||
          !triggersOf(fresh).some(
            (t) => t.kind === "email" && t.accountId === bound.accountId && t.folder === bound.folder,
          )
        ) {
          bindingChanged = true;
        }
        if (!bindingChanged && mine.channelId !== null) {
          const target = storedTargetOf(fresh);
          if (target.kind === "channel" && target.channelId !== mine.channelId) bindingChanged = true;
        }
        if (!bindingChanged && agentId) {
          const [agent] = await tx
            .select({ archivedAt: agents.archivedAt })
            .from(agents)
            .where(eq(agents.id, agentId));
          if (!agent || agent.archivedAt) bindingChanged = true;
        }
        if (!bindingChanged) {
          const [account] = await tx
            .select()
            .from(mailConnections)
            .where(
              and(
                eq(mailConnections.id, bound.accountId),
                eq(mailConnections.workspaceId, fresh.workspaceId),
              ),
            );
          if (account?.status !== "active" || (account.via !== "imap" && account.via !== "composio")) {
            bindingChanged = true;
          }
        }
        if (!bindingChanged && agentId) {
          const box = (await mailboxesOf(tx as unknown as Db, agentId)).find(
            (b) => b.accountId === bound.accountId,
          );
          if (
            !box ||
            box.level === "none" ||
            (box.policy.folders.length > 0 && !box.policy.folders.includes(bound.folder))
          ) {
            bindingChanged = true;
          }
        }
      }
      if (bindingChanged) {
        const skipped = await finishRun(
          scoped,
          mine,
          {
            status: "skipped",
            reason: "changed",
            summary: "The routine changed before the email ran",
            summaryKey: "routines.run.paused",
            dedupeKey: null,
          },
          [mine.status],
        );
        return { kind: "skipped" as const, row: skipped ?? mine };
      }
    }
    const policy = policyOf(definition);
    const paused = !fresh.active && fresh.pausedReason !== SERIES_ENDED;
    if (paused && !(await askedExplicitly(scoped, mine))) {
      const skipped = await finishRun(
        scoped,
        mine,
        {
          status: "skipped",
          reason: "paused",
          summary: "The routine was paused",
          summaryKey: "routines.run.paused",
          dedupeKey: null,
        },
        [mine.status],
      );
      return { kind: "skipped" as const, row: skipped ?? mine };
    }
    const stopped = await sectorStop(tx, fresh.workspaceId, fresh.sectorId, { lock: true });
    if (stopped) {
      const skipped = await finishRun(
        scoped,
        mine,
        {
          status: "skipped",
          reason: stopped,
          summary: stopped === "sector_paused" ? "The sector is paused" : "The sector was archived",
          summaryKey: `routines.run.${stopped}`,
        },
        [mine.status],
      );
      return { kind: "skipped" as const, row: skipped ?? mine };
    }
    const lock = await claim(scoped, fresh, policy, mine.trigger === "test");
    if (!lock) return { kind: "busy" as const, policy };
    const running = await updateRun(
      scoped,
      mine.id,
      { status: "running", startedAt: lock.at, deadlineAt: lock.until, version },
      ["pending", "queued"],
    );
    if (!running && mine.trigger !== "test") await release(scoped, fresh.id, lock.at);
    return { kind: "claimed" as const, routine: definition, policy, running };
  });
  if (decided.kind === "gone") return { kind: "gone" as const, row: run };
  if (decided.kind === "skipped") return decided;
  if (decided.kind === "busy") {
    const { policy } = decided;
    if (run.status === "queued") return { kind: "skipped" as const, row: run };
    if (policy.overlap === "queue" && run.trigger !== "retry") {
      try {
        const queued = await updateRun(deps, run.id, { status: "queued", notBefore: deps.now() }, [
          run.status,
        ]);
        if (queued) return { kind: "skipped" as const, row: queued };
      } catch {}
    }
    const row =
      (await finishRun(
        deps,
        run,
        {
          status: "skipped",
          reason: "overlap",
          summary: "Still running the previous time",
          summaryKey: "routines.run.busy",
          dedupeKey: null,
        },
        [run.status],
      )) ?? run;
    return { kind: "skipped" as const, row };
  }
  return decided;
}
async function askedExplicitly(deps: AppDeps, run: ExecutionRow): Promise<boolean> {
  const { trigger } = await originOf(deps, run);
  return trigger === "manual" || trigger === "once" || trigger === "test" || trigger === "replay";
}
