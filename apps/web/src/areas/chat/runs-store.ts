// The live runs of every conversation of the open workspace, kept outside the screens. Leaving a
// conversation in the middle of a run and coming back shows the run where it is, text and steps
// included: while a channel has a live run, its events are still followed, and once its runs end the
// channel is let go. A reload starts over from the server's list.
import { isApiError, type RealtimeClient } from "@vanr/client";
import type { ActiveRun } from "@vanr/contract";
import type { Clock } from "../../platform/clock.tsx";
import { followChannel, onChannelLost } from "../../realtime/react.tsx";
import {
  applyRunEvent,
  type LiveRun,
  prune,
  type RunEvent,
  type RunEventBase,
  reconcile,
  resetStreamForResync,
} from "./live.ts";

const RUN_EVENTS = [
  "run.status_changed",
  "run.text_delta",
  "run.thinking",
  "run.commentary",
  "run.tool_call",
  "run.tool_result",
  "run.tool_terminal",
  "run.completed",
  "run.stopped",
  "run.idle",
  "delegation.started",
  "delegation.completed",
] as const;

const ENDING: ReadonlySet<string> = new Set(["run.completed", "run.stopped", "run.idle"]);
/** Channel access loss (403/404): only these errors justify forgetting tracked runs. */
const isLost = (error: unknown) => isApiError(error) && (error.status === 404 || error.status === 403);
/** Bounded exponential retry delays for transient reconnect/resync read errors. */
export const RESYNC_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000] as const;

/** The runs of one channel. */
export class ChannelRuns {
  runs: readonly LiveRun[] = [];
  /** Runs known to have ended: a list read before the end never brings one back. */
  private readonly ended = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private release: (() => void) | null = null;

  constructor(
    private readonly realtime: RealtimeClient,
    private readonly channelId: string,
    private readonly clock: Clock,
    private readonly onForget?: () => void,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = () => this.runs;

  /** The channel is followed only for a live run of it. */
  get held(): boolean {
    return this.release !== null;
  }

  apply(base: RunEventBase, event: RunEvent): void {
    // A late event of a run that ended never brings it back.
    if (base.runId !== undefined && this.ended.has(base.runId)) return;
    if (base.runId !== undefined && ENDING.has(event.type)) this.ended.add(base.runId);
    this.set(applyRunEvent(this.runs, base, event, this.clock.now()));
  }

  list(active: readonly ActiveRun[], readAt: number, options?: { resync?: boolean }): void {
    this.set(reconcile(this.runs, active, readAt, this.ended, options));
  }

  /** Clears stale partial stream text after a buffer-eviction signal before HTTP refetch lands. */
  prepareResync(): void {
    this.set(resetStreamForResync(this.runs));
  }

  /** Drops everything of the channel: the person can no longer read it. */
  forget(): void {
    this.onForget?.();
    this.ended.clear();
    this.set([]);
  }

  private set(next: readonly LiveRun[]): void {
    const runs = prune(next, this.clock.now());
    if (runs === this.runs) return;
    this.runs = runs;
    // While a run is live the channel stays followed, so nothing it says is missed off screen.
    const live = runs.some((run) => run.endedAt === null);
    if (live && this.release === null) this.release = followChannel(this.realtime, this.channelId);
    if (!live && this.release !== null) {
      this.release();
      this.release = null;
    }
    for (const listener of this.listeners) listener();
  }
}

/** Reads a channel's active runs from the server. */
export type ReadRuns = (channelId: string) => Promise<readonly ActiveRun[]>;

type Workspace = {
  channels: Map<string, ChannelRuns>;
  clock: Clock;
  read: ReadRuns;
  retries: Map<string, () => void>;
  /** Monotonic per-channel read generation; invalidates superseded in-flight reads and forgotten channels. */
  generations: Map<string, number>;
};
const workspaces = new WeakMap<RealtimeClient, Workspace>();

/** The runs of a channel on this connection; the first call starts listening to the run events. */
export function channelRuns(
  realtime: RealtimeClient,
  channelId: string,
  clock: Clock,
  read: ReadRuns,
): ChannelRuns {
  let workspace = workspaces.get(realtime);
  if (workspace === undefined) {
    const created: Workspace = {
      channels: new Map(),
      clock,
      read,
      retries: new Map(),
      generations: new Map(),
    };
    workspace = created;
    workspaces.set(realtime, created);
    const bumpGeneration = (id: string) => {
      const next = (created.generations.get(id) ?? 0) + 1;
      created.generations.set(id, next);
      return next;
    };
    const cancelRetry = (id: string) => {
      const cancel = created.retries.get(id);
      if (!cancel) return;
      created.retries.delete(id);
      cancel();
    };
    const invalidate = (id: string) => {
      bumpGeneration(id);
      cancelRetry(id);
    };
    const refresh = (id: string, each: ChannelRuns, opts: { resync: boolean; attempt: number }) => {
      const gen = bumpGeneration(id);
      cancelRetry(id);
      const at = created.clock.now();
      created.read(id).then(
        (active) => {
          if (created.generations.get(id) !== gen) return;
          cancelRetry(id);
          each.list(active, at, opts.resync ? { resync: true } : undefined);
        },
        (error: unknown) => {
          if (created.generations.get(id) !== gen) return;
          // Only drop tracked runs when the server proves channel access was lost (403/404).
          // For transient network/5xx errors, keep runs held and schedule a bounded retry so
          // off-screen active runs recover without a page reload.
          if (isLost(error)) {
            each.forget();
            return;
          }
          const delay = RESYNC_RETRY_DELAYS_MS[opts.attempt];
          if (delay === undefined) return;
          const cancel = created.clock.setTimer(() => {
            created.retries.delete(id);
            if (created.generations.get(id) !== gen) return;
            const current = created.channels.get(id);
            if (!current || (!opts.resync && !current.held)) return;
            refresh(id, current, { resync: opts.resync, attempt: opts.attempt + 1 });
          }, delay);
          created.retries.set(id, cancel);
        },
      );
    };
    // After a reconnect, a channel followed only for its run reads its runs again: an end missed
    // while the connection was down lets the channel go.
    realtime.onReconnect(() => {
      for (const [id, each] of created.channels) {
        if (!each.held) continue;
        refresh(id, each, { resync: false, attempt: 0 });
      }
    });
    // Buffer evicted or server restarted: reset partial stream state and refetch authoritative runs.
    realtime.onChannelResync((id) => {
      const each = created.channels.get(id);
      if (!each) return;
      each.prepareResync();
      refresh(id, each, { resync: true, attempt: 0 });
    });
    // A channel the person lost keeps nothing of its runs.
    onChannelLost(realtime, (channelId) => {
      invalidate(channelId);
      created.channels.get(channelId)?.forget();
    });
    for (const type of RUN_EVENTS) {
      realtime.on(type, (event) => {
        const payload: Record<string, unknown> = { ...event.payload };
        const channelId =
          typeof payload.channelId === "string"
            ? payload.channelId
            : event.scope.kind === "channel"
              ? event.scope.channelId
              : undefined;
        const agentId = typeof payload.agentId === "string" ? payload.agentId : undefined;
        const runId = typeof payload.runId === "string" ? payload.runId : undefined;
        // A delegation names only its run: the channel is the one that run lives in.
        const home =
          channelId ??
          [...created.channels.entries()].find(([, each]) =>
            each.runs.some((run) => run.runId === runId),
          )?.[0];
        if (home === undefined || agentId === undefined) return;
        const threadId = payload.threadId;
        channelRuns(realtime, home, created.clock, created.read).apply(
          {
            agentId,
            ...(runId !== undefined && { runId }),
            ...((typeof threadId === "string" || threadId === null) && { threadId }),
          },
          { ...payload, type } as RunEvent,
        );
      });
    }
  }
  let runs = workspace.channels.get(channelId);
  if (runs === undefined) {
    const ws = workspace;
    runs = new ChannelRuns(realtime, channelId, ws.clock, () => {
      ws.generations.set(channelId, (ws.generations.get(channelId) ?? 0) + 1);
      ws.retries.get(channelId)?.();
      ws.retries.delete(channelId);
    });
    ws.channels.set(channelId, runs);
  }
  return runs;
}

/** Drops a channel's live runs, when the person lost the channel. */
export function forgetChannelRuns(realtime: RealtimeClient, channelId: string): void {
  const workspace = workspaces.get(realtime);
  if (!workspace) return;
  workspace.generations.set(channelId, (workspace.generations.get(channelId) ?? 0) + 1);
  workspace.retries.get(channelId)?.();
  workspace.retries.delete(channelId);
  workspace.channels.get(channelId)?.forget();
}
