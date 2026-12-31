import { useApiQuery, useVanrClient } from "@vanr/client/react";
import type { DeskConversation, DeskConversationStatus, DeskPauseReason, DeskPlatform } from "@vanr/contract";
import { useEffect, useRef, useState } from "react";

export type QueueFilters = {
  platform?: DeskPlatform | undefined;
  bridgeId?: string | undefined;
  assignee?: "mine" | "unassigned" | undefined;
  sectorId?: string | undefined;
  pauseReason?: DeskPauseReason | undefined;
  q?: string | undefined;
};

type ExtraPageState = {
  key: string;
  extra: DeskConversation[];
  nextCursor: string | null;
  hasLoadedMore: boolean;
  loadingMore: boolean;
};

type SectionState = {
  rows: DeskConversation[];
  nextCursor: string | null;
  loadingMore: boolean;
  loadMore: () => Promise<void>;
};

const emptyExtra = (key: string): ExtraPageState => ({
  key,
  extra: [],
  nextCursor: null,
  hasLoadedMore: false,
  loadingMore: false,
});

function mergeUnique(
  current: readonly DeskConversation[],
  incoming: readonly DeskConversation[],
): DeskConversation[] {
  if (incoming.length === 0) return [...current];
  const seen = new Set(current.map((c) => c.id));
  const merged = [...current];
  for (const row of incoming) {
    if (!seen.has(row.id)) {
      seen.add(row.id);
      merged.push(row);
    }
  }
  return merged;
}

export function useDeskQueue(
  workspaceId: string,
  resolved: boolean,
  canConfigure: boolean,
  enabled: boolean,
  filters: QueueFilters,
  onError: (err: unknown) => void,
) {
  const client = useVanrClient();
  const trimmedQ = filters.q?.trim() ?? "";
  const baseQuery = {
    ...(filters.platform && { platform: filters.platform }),
    ...(canConfigure && filters.bridgeId && { bridgeId: filters.bridgeId }),
    ...(filters.assignee === "mine" && { mine: true }),
    ...(filters.assignee === "unassigned" && { unassigned: true }),
    ...(filters.sectorId && { sectorId: filters.sectorId }),
    ...(filters.pauseReason && { pauseReason: filters.pauseReason }),
    ...(trimmedQ !== "" && { q: trimmedQ }),
  };
  const filterKey = JSON.stringify({ workspaceId, resolved, canConfigure, baseQuery });

  const waiting = useApiQuery(
    "listDeskConversationsPage",
    { workspaceId, query: { status: "pending", ...baseQuery } },
    { enabled: enabled && !resolved },
  );
  const open = useApiQuery(
    "listDeskConversationsPage",
    { workspaceId, query: { status: "open", ...baseQuery } },
    { enabled: enabled && !resolved },
  );
  const done = useApiQuery(
    "listDeskConversationsPage",
    { workspaceId, query: { status: "resolved", ...baseQuery } },
    { enabled: enabled && resolved },
  );

  const [extras, setExtras] = useState<Record<DeskConversationStatus, ExtraPageState>>(() => ({
    pending: emptyExtra(filterKey),
    open: emptyExtra(filterKey),
    resolved: emptyExtra(filterKey),
  }));
  const epochRef = useRef(0);
  const filterKeyRef = useRef(filterKey);
  filterKeyRef.current = filterKey;
  const inFlightRef = useRef<Record<DeskConversationStatus, number | null>>({
    pending: null,
    open: null,
    resolved: null,
  });
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    epochRef.current += 1;
    inFlightRef.current = { pending: null, open: null, resolved: null };
    setExtras({
      pending: emptyExtra(filterKey),
      open: emptyExtra(filterKey),
      resolved: emptyExtra(filterKey),
    });
    return () => {
      epochRef.current += 1;
    };
  }, [filterKey]);

  const sectionFor = (
    status: DeskConversationStatus,
    data: { conversations: DeskConversation[]; nextCursor: string | null } | undefined,
  ): SectionState => {
    const state = extras[status].key === filterKey ? extras[status] : emptyExtra(filterKey);
    const first = data?.conversations ?? [];
    const nextCursor = state.hasLoadedMore ? state.nextCursor : (data?.nextCursor ?? null);
    const loadMore = async () => {
      if (!nextCursor) return;
      const reqEpoch = epochRef.current;
      const reqKey = filterKeyRef.current;
      if (inFlightRef.current[status] === reqEpoch) return;
      inFlightRef.current[status] = reqEpoch;
      setExtras((prev) => {
        const cur = prev[status].key === reqKey ? prev[status] : emptyExtra(reqKey);
        return { ...prev, [status]: { ...cur, loadingMore: true } };
      });
      try {
        const page = await client.api.listDeskConversationsPage({
          workspaceId,
          query: { status, ...baseQuery, cursor: nextCursor },
        });
        if (epochRef.current !== reqEpoch || filterKeyRef.current !== reqKey) return;
        setExtras((prev) => {
          const cur = prev[status].key === reqKey ? prev[status] : emptyExtra(reqKey);
          return {
            ...prev,
            [status]: {
              key: reqKey,
              extra: mergeUnique(cur.extra, page.conversations),
              nextCursor: page.nextCursor,
              hasLoadedMore: true,
              loadingMore: false,
            },
          };
        });
      } catch (err) {
        if (epochRef.current !== reqEpoch || filterKeyRef.current !== reqKey) return;
        setExtras((prev) => {
          const cur = prev[status].key === reqKey ? prev[status] : emptyExtra(reqKey);
          return { ...prev, [status]: { ...cur, loadingMore: false } };
        });
        onErrorRef.current(err);
      } finally {
        if (inFlightRef.current[status] === reqEpoch) {
          inFlightRef.current[status] = null;
        }
      }
    };
    return {
      rows: mergeUnique(first, state.extra),
      nextCursor,
      loadingMore: state.loadingMore,
      loadMore,
    };
  };

  const parts = resolved ? [done] : [waiting, open];
  const emptySection: SectionState = {
    rows: [],
    nextCursor: null,
    loadingMore: false,
    loadMore: async () => {},
  };
  return {
    pending: parts.some((q) => q.isPending),
    error: parts.find((q) => q.isError)?.error,
    retry: () => {
      for (const q of parts) if (q.isError) void q.refetch();
    },
    waiting: resolved ? emptySection : sectionFor("pending", waiting.data),
    rest: resolved ? sectionFor("resolved", done.data) : sectionFor("open", open.data),
  };
}
