// What a conversation keeps while it is open: its history (every message seen, and posts on their
// way), its live runs, who is typing, marking it read, and forgetting a channel the person lost.
import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import {
  prefixKey,
  useApiMutation,
  useApiQuery,
  useRealtime,
  useRealtimeEvent,
  useVanrClient,
} from "@vanr/client/react";
import type { FileRef, Message } from "@vanr/contract";
import { type UIEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useClock } from "../../platform/clock.tsx";
import { forgetChannelQueries } from "../../realtime/react.tsx";
import { LANDING_MS, type LiveRun } from "./live.ts";
import { NEAR_END_PX } from "./MessageLog.tsx";
import { type ChannelRuns, channelRuns, forgetChannelRuns } from "./runs-store.ts";

/** One page of history, as the server sends it at most. */
export const PAGE = 100;

/** The current time, read again every `ms` while `on`. */
export function useTicker(on: boolean, ms: number): number {
  const clock = useClock();
  const [now, setNow] = useState(() => clock.now());
  useEffect(() => {
    if (!on) return;
    let cancel = () => {};
    const tick = () => {
      setNow(clock.now());
      cancel = clock.setTimer(tick, ms);
    };
    cancel = clock.setTimer(tick, ms);
    return () => cancel();
  }, [on, ms, clock]);
  return on ? now : clock.now();
}

type ScrollOwner = {
  toEnd: () => void;
  sync: () => void;
  setPrepending: (active: boolean) => void;
};

const scrollOwners = new WeakMap<HTMLElement, ScrollOwner>();

/** Moves a conversation scroller to its end through its single scroll owner, keeping its baseline current. */
export function scrollToEnd(box: HTMLElement | null): void {
  if (box === null) return;
  const owner = scrollOwners.get(box);
  if (owner !== undefined) owner.toEnd();
  else box.scrollTop = box.scrollHeight;
}

/** Records the scroller's current offset after an explicit jump (New line, recap focus, or prepend). */
export function syncScrollOwner(box: HTMLElement | null): void {
  if (box === null) return;
  scrollOwners.get(box)?.sync();
}

/** Tells the scroll owner while older messages are prepending so resize follow never yanks to the bottom. */
export function setScrollPrepending(box: HTMLElement | null, active: boolean): void {
  if (box === null) return;
  scrollOwners.get(box)?.setPrepending(active);
}

/**
 * Keeps a person who is at the end of a history there: as an answer streams, as async blocks reflow,
 * and as what stands around the history takes room or gives it back. Scrolling up leaves the end, and
 * so does opening something in the history that doesn't fit: it stays where it was pressed. Scrolling
 * back down follows again. `loaded` is whether the messages are drawn now: what stands in their place
 * (loading, an error) says nothing of where the person is.
 */
export function useFollowEnd(loaded: boolean) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const lastTop = useRef(0);
  const prepending = useRef(false);
  useEffect(() => {
    const [box, inner] = [scroller.current, content.current];
    if (!loaded || box === null || inner === null) return;
    const below = () => box.scrollHeight - box.scrollTop - box.clientHeight;
    const sync = () => {
      lastTop.current = box.scrollTop;
    };
    const toEnd = () => {
      if (prepending.current) return;
      box.scrollTop = box.scrollHeight;
      lastTop.current = box.scrollTop;
    };
    const setPrepending = (active: boolean) => {
      prepending.current = active;
      if (active) atEnd.current = false;
    };
    sync();
    const owner: ScrollOwner = { toEnd, sync, setPrepending };
    scrollOwners.set(box, owner);
    const follow = new ResizeObserver(() => {
      if (atEnd.current && !prepending.current) toEnd();
    });
    follow.observe(box);
    follow.observe(inner);
    let frame = 0;
    const onClick = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || event.target.closest("[aria-expanded]") === null) return;
      atEnd.current = false;
      // Drawn by then, and not followed yet: what opened (or closed) may leave the end in sight.
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (below() <= 1) atEnd.current = true;
        sync();
      });
    };
    const onWheel = (event: WheelEvent) => {
      // Scrolling up with the wheel leaves the end before a concurrent streaming chunk or reflow lands.
      if (event.deltaY < 0 && box.scrollHeight > box.clientHeight) atEnd.current = false;
    };
    box.addEventListener("click", onClick);
    box.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      follow.disconnect();
      box.removeEventListener("click", onClick);
      box.removeEventListener("wheel", onWheel);
      if (scrollOwners.get(box) === owner) scrollOwners.delete(box);
    };
  }, [loaded]);
  const onScroll = useCallback(
    (event: UIEvent<HTMLElement>) => {
      if (!loaded) return;
      const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
      const maxTop = Math.max(0, scrollHeight - clientHeight);
      const clampedTop = Math.min(Math.max(0, scrollTop), maxTop);
      if (prepending.current) {
        lastTop.current = clampedTop;
        return;
      }
      // Upward movement detaches even inside NEAR_END_PX; clamping ignores elastic overscroll bounce at the end.
      // A top that went down only because the content got shorter (a pill or a card gone) is still the end.
      const below = maxTop - clampedTop;
      if (clampedTop < lastTop.current && below > 1) atEnd.current = false;
      else if (below < NEAR_END_PX && (clampedTop > lastTop.current || below <= 1)) atEnd.current = true;
      lastTop.current = clampedTop;
    },
    [loaded],
  );
  return { scroller, content, atEnd, onScroll };
}

export const newClientId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `c${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

/** With an agent at work here: `now` joins its run, `queue` waits for the run to end. */
export type Delivery = "now" | "queue";

export type Outgoing = {
  body: string;
  replyTo?: string;
  replyExcerpt?: Message["meta"]["replyTo"];
  /** Files already uploaded to this conversation. */
  files?: readonly FileRef[];
  delivery?: Delivery;
};

const without = (list: readonly string[] | undefined, id: string): string[] =>
  (list ?? []).filter((each) => each !== id);

const byTime = (a: Message, b: Message) =>
  a.createdAt === b.createdAt ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.createdAt < b.createdAt ? -1 : 1;

/** The answer a channel gives someone who can no longer read it: the same as one that does not exist. */
const isLost = (error: unknown) => isApiError(error) && (error.status === 404 || error.status === 403);

/**
 * The conversation's messages, oldest first. Every message seen is kept in one place, in its newest
 * version: the latest page each time it is read, the older pages asked for, and what the events say
 * about any of them. The posts of this tab still on their way, or failed, come last. A post is sent
 * with an id the browser chose, so a retry is stored once and its echo replaces the local copy.
 *
 * When the channel answers 404 or 403 the person lost it: what was shown is dropped and `lost` says
 * so; `useForgetChannel` then clears the cache once the conversation is off screen.
 */
export function useHistory(workspaceId: string, channelId: string, authorId: string, threadId?: string) {
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const args = {
    workspaceId,
    channelId,
    query: threadId === undefined ? { limit: PAGE } : { threadId, limit: PAGE },
  };
  const latest = useApiQuery("listChannelMessages", args);
  const [known, setKnown] = useState<ReadonlyMap<string, Message>>(() => new Map());
  const [more, setMore] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<unknown>(null);
  const [local, setLocal] = useState<Message[]>([]);
  const [lost, setLost] = useState(false);
  // When each post still on its way goes to the agent at work (kept for a retry).
  const deliveries = useRef(new Map<string, Delivery>());

  const upsert = useCallback((list: readonly Message[]) => {
    if (list.length === 0) return;
    setKnown((current) => {
      const next = new Map(current);
      for (const message of list) {
        // A deleted message stays the mark: a version that still has it (a post that was going out) comes late.
        if (next.get(message.id)?.deletedAt && !message.deletedAt) continue;
        next.set(message.id, message);
      }
      return next;
    });
  }, []);
  const patch = useCallback((messageId: string, change: (message: Message) => Message) => {
    setKnown((current) => {
      const message = current.get(messageId);
      return message === undefined ? current : new Map(current).set(messageId, change(message));
    });
  }, []);

  useEffect(() => {
    if (latest.data !== undefined) upsert(latest.data);
  }, [latest.data, upsert]);
  // The events refetch only the latest page: these keep the older ones current too.
  // The channel's main conversation takes messages outside threads (a routine test's opener has its own thread);
  // a thread, its root and its replies.
  const here = (message: Message) =>
    message.channelId === channelId &&
    (threadId === undefined
      ? message.threadId === null && message.meta.routine?.test !== true
      : message.threadId === threadId || message.id === threadId);
  useRealtimeEvent("message.posted", (event) => {
    if (here(event.payload.message)) upsert([event.payload.message]);
  });
  useRealtimeEvent("message.updated", (event) => {
    if (here(event.payload.message)) upsert([event.payload.message]);
  });
  // A deleted message keeps its place as a mark: its text, files, reactions and cards are gone.
  useRealtimeEvent("message.deleted", (event) =>
    patch(event.payload.messageId, (message) => ({
      ...message,
      body: "",
      agentMentionIds: [],
      deletedAt: message.deletedAt ?? new Date().toISOString(),
      meta: {},
      reactions: [],
    })),
  );
  useRealtimeEvent("message.queued", (event) => {
    const { agentId } = event.payload;
    patch(event.payload.messageId, (message) =>
      message.receipts.queuedBy?.includes(agentId) === true
        ? message
        : {
            ...message,
            receipts: { ...message.receipts, queuedBy: [...(message.receipts.queuedBy ?? []), agentId] },
          },
    );
  });
  // Taken into the run ("send now"): it no longer waits for that agent.
  useRealtimeEvent("run.steered", (event) => {
    const { messageId, agentId } = event.payload;
    if (messageId === undefined) return;
    patch(messageId, (message) => ({
      ...message,
      receipts: { ...message.receipts, queuedBy: without(message.receipts.queuedBy, agentId) },
    }));
  });
  useRealtimeEvent("message.reactions_updated", (event) =>
    patch(event.payload.messageId, (message) => ({ ...message, reactions: event.payload.reactions })),
  );
  useRealtimeEvent("message.actions_updated", (event) =>
    patch(event.payload.messageId, (message) => ({ ...message, actions: event.payload.actions })),
  );
  useRealtimeEvent("message.memories_updated", (event) =>
    patch(event.payload.messageId, (message) => ({ ...message, memories: event.payload.memories })),
  );
  useRealtimeEvent("thread.info_changed", (event) => {
    const { replyCount } = event.payload;
    if (replyCount !== undefined) patch(event.payload.threadId, (message) => ({ ...message, replyCount }));
  });
  useRealtimeEvent("message.claimed", (event) =>
    patch(event.payload.messageId, (message) =>
      message.receipts.claimedBy.includes(event.payload.agentId)
        ? message
        : {
            ...message,
            receipts: {
              ...message.receipts,
              claimedBy: [...message.receipts.claimedBy, event.payload.agentId],
              queuedBy: without(message.receipts.queuedBy, event.payload.agentId),
            },
          },
    ),
  );
  useRealtimeEvent("message.handled", (event) => {
    const { agentId, runId, status } = event.payload;
    patch(event.payload.messageId, (message) => ({
      ...message,
      receipts: {
        ...message.receipts,
        handled: [
          ...message.receipts.handled.filter(
            (entry) => !(entry.agentId === agentId && entry.runId === runId),
          ),
          { agentId, runId, status },
        ],
      },
    }));
  });
  useRealtimeEvent("message.routed", (event) => {
    const { claimedBy, viewedBy, blocked, interruptedBy, queuedBy } = event.payload;
    patch(event.payload.messageId, (message) => ({
      ...message,
      receipts: {
        ...message.receipts,
        ...(claimedBy !== undefined && { claimedBy }),
        ...(viewedBy !== undefined && { viewedBy }),
        ...(blocked !== undefined && { blocked }),
        ...(interruptedBy !== undefined && { interruptedBy }),
        ...(queuedBy !== undefined && { queuedBy }),
      },
    }));
  });

  const forget = useCallback(() => {
    setLost(true);
    setKnown(new Map());
    setLocal([]);
  }, []);

  useEffect(() => {
    if (latest.isError && isLost(latest.error)) forget();
  }, [latest.isError, latest.error, forget]);

  const messages = useMemo(() => {
    const out = [...known.values()].sort(byTime);
    const echoed = new Set(out.flatMap((message) => (message.clientId === null ? [] : [message.clientId])));
    return [...out, ...local.filter((message) => message.clientId === null || !echoed.has(message.clientId))];
  }, [known, local]);

  const canLoadOlder = (latest.data?.length ?? 0) >= PAGE && more;

  const loadOlder = async () => {
    const first = messages.find((message) => message.local === undefined);
    if (first === undefined || loadingOlder) return;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const page = await client.api.listChannelMessages({
        workspaceId,
        channelId,
        query: { ...args.query, before: first.id },
      });
      upsert(page);
      setMore(page.length >= PAGE);
    } catch (error) {
      if (isLost(error)) forget();
      else setOlderError(error);
    } finally {
      setLoadingOlder(false);
    }
  };

  const deliveryContext = useRef({ client, queryClient, workspaceId, channelId, threadId });
  deliveryContext.current = { client, queryClient, workspaceId, channelId, threadId };

  const deliver = useCallback(
    async (message: Message) => {
      const {
        client: currentClient,
        queryClient: currentQueryClient,
        workspaceId: currentWorkspaceId,
        channelId: currentChannelId,
        threadId: currentThreadId,
      } = deliveryContext.current;
      const clientId = message.clientId ?? "";
      setLocal((current) => current.map((m) => (m.clientId === clientId ? { ...m, local: "pending" } : m)));
      try {
        const posted = await currentClient.api.createChannelMessage({
          workspaceId: currentWorkspaceId,
          channelId: currentChannelId,
          body: {
            body: message.body,
            clientId,
            ...(currentThreadId !== undefined && { threadId: currentThreadId }),
            ...(message.meta.replyTo !== undefined && { replyTo: message.meta.replyTo.messageId }),
            ...(message.meta.files !== undefined && {
              attachments: message.meta.files.map((file) => file.id),
            }),
            ...(deliveries.current.has(clientId) && { delivery: deliveries.current.get(clientId) }),
          },
        });
        // The echo goes in at once, so the local copy and the server's never show together.
        upsert([posted]);
        deliveries.current.delete(clientId);
        setLocal((current) => current.filter((m) => m.clientId !== clientId));
        // Posting in a public channel joins it, and every post changes what is unread.
        void currentQueryClient.invalidateQueries({
          queryKey: prefixKey(currentClient, {
            method: "listChannels",
            args: { workspaceId: currentWorkspaceId },
          }),
        });
      } catch (error) {
        if (isLost(error)) forget();
        else
          setLocal((current) =>
            current.map((m) => (m.clientId === clientId ? { ...m, local: "failed" } : m)),
          );
      }
    },
    [upsert, forget],
  );

  const send = (outgoing: Outgoing) => {
    const clientId = newClientId();
    const message: Message = {
      id: `local-${clientId}`,
      actions: [],
      agentMentionIds: [],
      author: { type: "person", id: authorId },
      body: outgoing.body,
      channelId,
      clientId,
      createdAt: new Date().toISOString(),
      editedAt: null,
      local: "pending",
      memories: [],
      meta: {
        ...(outgoing.replyExcerpt !== undefined && { replyTo: outgoing.replyExcerpt }),
        ...(outgoing.files !== undefined && outgoing.files.length > 0 && { files: [...outgoing.files] }),
      },
      reactions: [],
      receipts: { claimedBy: [], handled: [], viewedBy: [] },
      replyCount: 0,
      runId: null,
      threadId: threadId ?? null,
      usage: null,
    };
    if (outgoing.delivery !== undefined) deliveries.current.set(clientId, outgoing.delivery);
    setLocal((current) => [...current, message]);
    void deliver(message);
  };

  const retry = useCallback((message: Message) => void deliver(message), [deliver]);

  return { latest, messages, send, retry, canLoadOlder, loadOlder, loadingOlder, olderError, lost };
}

function useChannelRunsStore(workspaceId: string, channelId: string): ChannelRuns | null {
  const realtime = useRealtime();
  const clock = useClock();
  const client = useVanrClient();
  return useMemo(
    () =>
      realtime === null
        ? null
        : channelRuns(
            realtime,
            channelId,
            clock,
            async (id) => (await client.api.listChannelActiveRuns({ workspaceId, channelId: id })) ?? [],
          ),
    [realtime, channelId, clock, client, workspaceId],
  );
}

function useLiveRunsSelector<T>(
  workspaceId: string,
  channelId: string,
  select: (runs: readonly LiveRun[]) => T,
  equal: (a: T, b: T) => boolean,
  enabled = true,
): T {
  const store = useChannelRunsStore(workspaceId, channelId);
  const cache = useRef<{
    runs: readonly LiveRun[] | null;
    select: (runs: readonly LiveRun[]) => T;
    value: T;
    initialized: boolean;
  }>({
    runs: null,
    select,
    value: undefined as T,
    initialized: false,
  });

  const getSnapshot = useCallback(() => {
    const runs = enabled ? (store?.snapshot() ?? NO_RUNS) : NO_RUNS;
    const entry = cache.current;
    if (entry.initialized && entry.runs === runs && entry.select === select) return entry.value;
    const next = select(runs);
    if (entry.initialized && equal(entry.value, next)) {
      entry.runs = runs;
      entry.select = select;
      return entry.value;
    }
    entry.runs = runs;
    entry.select = select;
    entry.value = next;
    entry.initialized = true;
    return next;
  }, [enabled, store, select, equal]);

  return useSyncExternalStore(
    enabled ? (store?.subscribe ?? noSubscription) : noSubscription,
    getSnapshot,
    getSnapshot,
  );
}

function sameRunRefs(a: readonly LiveRun[], b: readonly LiveRun[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const EMPTY_LIVE_AGENTS: ReadonlySet<string> = new Set();

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

export type WorkingRuns = { count: number; agentIds: readonly string[] };
const NO_WORKING: WorkingRuns = { count: 0, agentIds: [] };

function selectWorkingRuns(runs: readonly LiveRun[]): WorkingRuns {
  let count = 0;
  let agentIds: string[] | null = null;
  for (const run of runs) {
    if (run.endedAt === null && run.threadId === null) {
      count += 1;
      agentIds ??= [];
      if (!agentIds.includes(run.agentId)) agentIds.push(run.agentId);
    }
  }
  return count === 0 ? NO_WORKING : { count, agentIds: agentIds ?? [] };
}

function sameWorkingRuns(a: WorkingRuns, b: WorkingRuns): boolean {
  if (a === b) return true;
  if (a.count !== b.count || a.agentIds.length !== b.agentIds.length) return false;
  for (let i = 0; i < a.agentIds.length; i += 1) {
    if (a.agentIds[i] !== b.agentIds[i]) return false;
  }
  return true;
}

const selectDisabledUntil = (): number | null => null;
const selectVisibleUntil = (runs: readonly LiveRun[]): number | null => {
  let maxUntil: number | null = null;
  for (const run of runs) {
    if (run.endedAt === null) return Number.POSITIVE_INFINITY;
    const until = run.endedAt + LANDING_MS;
    if (maxUntil === null || until > maxUntil) maxUntil = until;
  }
  return maxUntil;
};

/**
 * Keeps the channel's active-run store hydrated from `listChannelActiveRuns` without subscribing
 * the caller to per-token run updates.
 */
export function useChannelRunsHydration(workspaceId: string, channelId: string) {
  const clock = useClock();
  const store = useChannelRunsStore(workspaceId, channelId);
  // Every answer is a new value, even one equal to the last: an empty list read again after a
  // reconnect still ends the runs heard of in between.
  const active = useApiQuery(
    "listChannelActiveRuns",
    { workspaceId, channelId },
    { structuralSharing: false },
  );
  const { data, fetchStatus } = active;
  // When the list was asked for: a run heard from after that may be missing from it and still be live.
  const askedAt = useRef(clock.now());
  useEffect(() => {
    if (fetchStatus === "fetching") askedAt.current = clock.now();
  }, [fetchStatus, clock]);
  useEffect(() => {
    if (data != null) store?.list(data, askedAt.current);
  }, [data, store]);
  return active;
}

/**
 * Subscribes to the channel's already-hydrated live-run store without mounting a duplicate
 * `listChannelActiveRuns` query observer. Returns `refetch` to force a fresh server read on demand.
 */
export function useSubscribedRuns(workspaceId: string, channelId: string, threadId?: string) {
  const queryClient = useQueryClient();
  const client = useVanrClient();
  const select = useCallback(
    (runs: readonly LiveRun[]): readonly LiveRun[] => {
      if (threadId === undefined) return runs;
      let matched: LiveRun[] | null = null;
      for (const run of runs) {
        if (run.threadId === threadId) {
          matched ??= [];
          matched.push(run);
        }
      }
      return matched ?? NO_RUNS;
    },
    [threadId],
  );
  const runs = useLiveRunsSelector(workspaceId, channelId, select, sameRunRefs);
  const refetch = useCallback(
    () =>
      queryClient.refetchQueries({
        queryKey: prefixKey(client, { method: "listChannelActiveRuns", args: { workspaceId, channelId } }),
      }),
    [queryClient, client, workspaceId, channelId],
  );
  return { runs, refetch };
}

/**
 * The live runs of a conversation: the server's list, kept current by the run events.
 * When `threadId` is given, only runs belonging to that thread trigger re-renders.
 */
export function useLiveRuns(workspaceId: string, channelId: string, threadId?: string) {
  const select = useCallback(
    (runs: readonly LiveRun[]): readonly LiveRun[] => {
      if (threadId === undefined) return runs;
      let matched: LiveRun[] | null = null;
      for (const run of runs) {
        if (run.threadId === threadId) {
          matched ??= [];
          matched.push(run);
        }
      }
      return matched ?? NO_RUNS;
    },
    [threadId],
  );
  const runs = useLiveRunsSelector(workspaceId, channelId, select, sameRunRefs);
  const active = useChannelRunsHydration(workspaceId, channelId);
  return { runs, active };
}

/**
 * The agents with an active run in this conversation (`threadId === null`) or thread.
 * Stable across streaming deltas; updates immediately when runs start, end, or change thread.
 */
export function useLiveAgents(
  workspaceId: string,
  channelId: string,
  threadId: string | null,
): ReadonlySet<string> {
  const select = useCallback(
    (runs: readonly LiveRun[]): ReadonlySet<string> => {
      let set: Set<string> | null = null;
      for (const run of runs) {
        if (run.endedAt === null && run.threadId === threadId) {
          set ??= new Set();
          set.add(run.agentId);
        }
      }
      return set ?? EMPTY_LIVE_AGENTS;
    },
    [threadId],
  );
  return useLiveRunsSelector(workspaceId, channelId, select, sameStringSet);
}

/** Active non-thread runs in this channel, for the notice above the composer. */
export function useWorkingRuns(workspaceId: string, channelId: string): WorkingRuns {
  return useLiveRunsSelector(workspaceId, channelId, selectWorkingRuns, sameWorkingRuns);
}

/**
 * Whether any run is active or still in its post-end landing window.
 * Used when a conversation has no messages yet, staying stable across streaming deltas.
 */
export function useHasShowingRuns(workspaceId: string, channelId: string, enabled: boolean): boolean {
  const clock = useClock();
  const [, setTick] = useState(0);
  const until = useLiveRunsSelector(
    workspaceId,
    channelId,
    enabled ? selectVisibleUntil : selectDisabledUntil,
    Object.is,
    enabled,
  );
  const now = clock.now();
  const remaining = until === null || until === Number.POSITIVE_INFINITY ? null : until - now;
  useEffect(() => {
    if (!enabled || remaining === null || remaining <= 0) return;
    return clock.setTimer(() => setTick((n) => n + 1), remaining);
  }, [enabled, remaining, clock]);
  if (!enabled || until === null) return false;
  return until === Number.POSITIVE_INFINITY || now < until;
}

const NO_RUNS: readonly LiveRun[] = [];
const noSubscription = () => () => {};

/**
 * Marks the conversation read up to its last message, while the tab is in front. A tab in the
 * background leaves it unread and marks it when it comes back.
 */
export function useMarkRead(
  workspaceId: string,
  channelId: string,
  member: boolean,
  lastId: string | undefined,
) {
  const mark = useApiMutation("markChannelRead", {
    invalidates: () => [
      { method: "listChannels", args: { workspaceId } },
      { method: "getDms", args: { workspaceId } },
    ],
  });
  // The last message marked, or on its way to be; a failure clears it, so coming back tries again.
  const marked = useRef<string | undefined>(undefined);
  const { mutate } = mark;
  const markNow = useCallback(() => {
    if (!member || lastId === undefined || marked.current === lastId) return;
    if (document.visibilityState !== "visible") return;
    marked.current = lastId;
    mutate(
      { workspaceId, channelId },
      {
        onError: () => {
          if (marked.current === lastId) marked.current = undefined;
        },
      },
    );
  }, [member, lastId, workspaceId, channelId, mutate]);
  useEffect(() => {
    markNow();
    document.addEventListener("visibilitychange", markNow);
    return () => document.removeEventListener("visibilitychange", markNow);
  }, [markNow]);
}

/** The people typing in this channel now, other than `me`; a person leaves the list when they post. */
export function useTypingPeople(channelId: string, me: string): string[] {
  const clock = useClock();
  const [typing, setTyping] = useState<ReadonlyMap<string, number>>(new Map());
  useRealtimeEvent("person.typing", (event) => {
    if (event.scope.kind !== "channel" || event.scope.channelId !== channelId) return;
    if (event.payload.userId === me) return;
    const until = clock.now() + event.payload.ttlMs;
    setTyping((current) => new Map(current).set(event.payload.userId, until));
  });
  useRealtimeEvent("message.posted", (event) => {
    const { author } = event.payload.message;
    if (author.type !== "person") return;
    setTyping((current) => {
      if (!current.has(author.id)) return current;
      const next = new Map(current);
      next.delete(author.id);
      return next;
    });
  });
  const next = Math.min(...typing.values());
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    return clock.setTimer(
      () => {
        const now = clock.now();
        setTyping((current) => new Map([...current].filter(([, until]) => until > now)));
      },
      Math.max(0, next - clock.now()),
    );
  }, [next, clock]);
  return [...typing.keys()];
}

/** Tells the channel the person is typing, at most once every few seconds. */
export function useTypingSignal(channelId: string): () => void {
  const realtime = useRealtime();
  const clock = useClock();
  const last = useRef(Number.NEGATIVE_INFINITY);
  return useCallback(() => {
    const now = clock.now();
    if (realtime === null || now - last.current < 3000) return;
    last.current = now;
    realtime.typing(channelId);
  }, [realtime, clock, channelId]);
}

/**
 * Drops everything cached about a channel the person lost: its history, directory, runs, members and
 * pins, and reads the lists of conversations again. Called once nothing that reads them is on screen,
 * so nothing reads them back in.
 */
export function useForgetChannel(workspaceId: string, channelId: string) {
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const realtime = useRealtime();
  useEffect(() => {
    forgetChannelQueries(queryClient, client, workspaceId, channelId);
    for (const method of ["listChannels", "getDms", "listThreads"] as const)
      void queryClient.invalidateQueries({ queryKey: prefixKey(client, { method, args: { workspaceId } }) });
    if (realtime !== null) forgetChannelRuns(realtime, channelId);
  }, [queryClient, client, workspaceId, channelId, realtime]);
}

/** An agent the person called that can't take their message, as the server told them alone. */
export type AgentNotice = {
  key: string;
  agentId: string;
  reason: string;
  text: string;
  threadId: string | null;
};

/** The notices of this channel since it opened, until the person dismisses them. */
export function useAgentNotices(channelId: string) {
  const [notices, setNotices] = useState<readonly AgentNotice[]>([]);
  useRealtimeEvent("run.agent_unavailable", (event) => {
    const { payload } = event;
    if (payload.channelId !== channelId) return;
    const key = `${payload.messageId ?? ""}:${payload.agentId}`;
    const notice: AgentNotice = {
      key,
      agentId: payload.agentId,
      reason: payload.reason,
      text: payload.text ?? "",
      threadId: payload.threadId ?? null,
    };
    setNotices((current) => (current.some((each) => each.key === key) ? current : [...current, notice]));
  });
  const dismiss = useCallback(
    (key: string) => setNotices((current) => current.filter((each) => each.key !== key)),
    [],
  );
  return { notices, dismiss };
}
