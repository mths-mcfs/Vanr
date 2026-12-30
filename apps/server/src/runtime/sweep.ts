import { schema } from "@vanr/engine/db";
import { and, asc, eq, lte } from "drizzle-orm";
import { failInterruptedAgentJobs } from "../agent-lab";
import { googleSweep } from "../calendar/google";
import { refreshDueOutsideCalendars } from "../calendar/ics";
import { debateDeadlines, resumeDebates } from "../debates";
import { pruneExpiredPendingStatusEvents, reconcilePendingStatusEvents } from "../desk/channel-events";
import { sweepDeskPauseLifecycle } from "../desk/escalation";
import { sweepPendingFromMeReconciliations } from "../desk/from-me";
import { processDueDeskTurns } from "../desk/turn-worker";
import { pollConnectorTasks } from "../integrations/connector-tasks";
import { pollDeskEmailBridges, recoverPendingDeskDeliveries } from "../integrations/desk-bridges";
import { pollEmailRoutines } from "../integrations/mail-trigger";
import { resumeStorageMigrations } from "../integrations/storage";
import { log } from "../logger";
import { postMessage, resumeUnsettledAgentPosts } from "../messages";
import { notificationTick } from "../notify/notifications";
import { deliverDue } from "../outbox";
import { drainQueues, dueRoutines, resumeRoutineHandoffs } from "../routines";
import { expireRunnerRequests } from "../runners/requests";
import { purgeReservations } from "../usage-ledger";
import { expireWaits } from "./control-waits";
import { failLeft, retryUnresolvedFinishes } from "./finish";
import type { RuntimeHost } from "./state";

const { agents, channels, reminders } = schema;

export interface StartBackgroundOptions {
  skipGlobalRecovery?: boolean;
}

export interface Sweeper {
  startBackground(opts?: StartBackgroundOptions): Promise<void>;
  stop(): void;
  wakeAt(at: Date): void;
  tick(): Promise<number>;
}

export function createSweeper(host: RuntimeHost): Sweeper {
  let timer: ReturnType<typeof setInterval> | null = null;
  const wakes = new Set<ReturnType<typeof setTimeout>>();
  let ticking = false;
  let calendarsBusy = false;
  let deskTurnsBusy = false;
  const scheduleDeskTurns = () => {
    if (deskTurnsBusy) return;
    deskTurnsBusy = true;
    host.track(
      processDueDeskTurns(host.deps)
        .catch((err) => log.warn("desk.turn_sweep_failed", { err }))
        .finally(() => {
          deskTurnsBusy = false;
        }),
      "desk.turns",
    );
  };

  const tick = async (): Promise<number> => {
    if (ticking || host.stopped) return 0;
    ticking = true;
    try {
      const { db } = host.deps;
      for (const left of host.unfailed.splice(0))
        await failLeft(host, left.live, left.messageIds).catch(() => host.unfailed.push(left));
      await expireWaits(host);
      await notificationTick(host.deps);
      await debateDeadlines(host.deps);
      await dueRoutines(host.deps);
      await drainQueues(host.deps);
      await pollEmailRoutines(host.deps);
      await pollDeskEmailBridges(host.deps).catch((err) => log.warn("desk.email_poll_failed", { err }));
      await pollConnectorTasks(host.deps);
      await expireRunnerRequests(host.deps);
      await purgeReservations(db, host.deps.now());
      await deliverDue(host.deps);
      await resumeUnsettledAgentPosts(host.deps);
      await retryUnresolvedFinishes(host);
      scheduleDeskTurns();
      await sweepPendingFromMeReconciliations(host.deps).catch((err) =>
        log.warn("desk.from_me_sweep_failed", { err }),
      );
      await recoverPendingDeskDeliveries(host.deps).catch((err) => log.warn("desk.recover_failed", { err }));
      await sweepDeskPauseLifecycle(host.deps).catch((err) => log.warn("desk.pause_sweep_failed", { err }));
      await reconcilePendingStatusEvents(host.deps).catch((err) =>
        log.warn("desk.pending_status_reconcile_failed", { err }),
      );
      await pruneExpiredPendingStatusEvents(host.deps.db).catch((err) =>
        log.warn("desk.pending_status_prune_failed", { err }),
      );
      if (!calendarsBusy) {
        calendarsBusy = true;
        host.track(
          Promise.allSettled([
            refreshDueOutsideCalendars(host.deps).catch((err) =>
              log.error("calendar.outside_failed", { err }),
            ),
            googleSweep(host.deps).catch((err) => log.error("google_calendar.sweep_failed", { err })),
          ]).finally(() => {
            calendarsBusy = false;
          }),
          "calendars",
        );
      }
      const due = await db
        .select()
        .from(reminders)
        .where(and(eq(reminders.status, "scheduled"), lte(reminders.at, host.deps.now())))
        .orderBy(asc(reminders.at))
        .limit(50);
      let sent = 0;
      for (const r of due) {
        if (r.agentId !== null) {
          const [agent] = await db
            .select({ archivedAt: agents.archivedAt })
            .from(agents)
            .where(eq(agents.id, r.agentId));
          if (!agent || agent.archivedAt) {
            await db
              .update(reminders)
              .set({ status: "canceled" })
              .where(and(eq(reminders.id, r.id), eq(reminders.status, "scheduled")));
            continue;
          }
        }
        const [channel] = await db.select().from(channels).where(eq(channels.id, r.channelId));
        const author =
          r.agentId !== null
            ? ({ type: "agent", id: r.agentId } as const)
            : ({ type: "person", id: r.createdById } as const);
        if (channel && !channel.archivedAt)
          await postMessage(host.deps, {
            workspaceId: r.workspaceId,
            channel,
            author,
            body: r.text,
            clientId: `reminder:${r.id}`,
            threadId: r.threadId,
            meta: { reminder: { reminderId: r.id } },
          });
        const marked = await db
          .update(reminders)
          .set({ status: "sent", sentAt: host.deps.now() })
          .where(and(eq(reminders.id, r.id), eq(reminders.status, "scheduled")))
          .returning({ id: reminders.id });
        if (marked.length === 0 || !channel || channel.archivedAt) continue;
        sent++;
      }
      return sent;
    } finally {
      ticking = false;
    }
  };

  return {
    async startBackground(opts?: StartBackgroundOptions) {
      await resumeDebates(host.deps);
      await resumeRoutineHandoffs(host.deps);
      await resumeStorageMigrations(host.deps);
      if (!opts?.skipGlobalRecovery) {
        await failInterruptedAgentJobs(host.deps.db);
      }
      scheduleDeskTurns();
      await sweepPendingFromMeReconciliations(host.deps).catch((err) =>
        log.warn("desk.from_me_sweep_failed", { err }),
      );
      await recoverPendingDeskDeliveries(host.deps).catch((err) => log.warn("desk.recover_failed", { err }));
      await sweepDeskPauseLifecycle(host.deps).catch((err) => log.warn("desk.pause_sweep_failed", { err }));
      await reconcilePendingStatusEvents(host.deps).catch((err) =>
        log.warn("desk.pending_status_reconcile_failed", { err }),
      );
      await pruneExpiredPendingStatusEvents(host.deps.db).catch((err) =>
        log.warn("desk.pending_status_prune_failed", { err }),
      );
      const every = host.opts.tickEveryMs ?? 15_000;
      if (every > 0) {
        timer = setInterval(() => host.track(tick(), "tick"), every);
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      for (const t of wakes) clearTimeout(t);
      wakes.clear();
    },
    wakeAt(at: Date) {
      if ((host.opts.tickEveryMs ?? 15_000) <= 0 || host.stopped) return;
      const t = setTimeout(
        () => {
          wakes.delete(t);
          host.track(deliverDue(host.deps), "outbox");
        },
        Math.max(0, at.getTime() - Date.now()) + 50,
      );
      wakes.add(t);
    },
    tick,
  };
}
