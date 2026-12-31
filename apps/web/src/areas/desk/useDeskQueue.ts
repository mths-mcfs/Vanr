import { useInfiniteQuery } from "@tanstack/react-query";
import { queryKey, shouldRetry, useVanrClient } from "@vanr/client/react";
import type { DeskConversation, DeskConversationStatus, DeskPauseReason, DeskPlatform } from "@vanr/contract";
import { useRef } from "react";

export type QueueFilters = {
  platform?: DeskPlatform | undefined;
  bridgeId?: string | undefined;
  assignee?: "mine" | "unassigned" | undefined;
  sectorId?: string | undefined;
  pauseReason?: DeskPauseReason | undefined;
  q?: string | undefined;
};

type QueueQuery = {
  status: DeskConversationStatus;
  platform?: DeskPlatform;
  bridgeId?: string;
  mine?: true;
  unassigned?: true;
  sectorId?: string;
  pauseReason?: DeskPauseReason;
  q?: string;
};

type SectionState = {
  rows: DeskConversation[];
  nextCursor: string | null;
  loadingMore: boolean;
  busy: boolean;
  loadMore: () => Promise<void>;
};

function flattenPages(
  pages: readonly { conversations: readonly DeskConversation[] }[] | undefined,
): DeskConversation[] {
  if (!pages) return [];
  const seen = new Set<string>();
  const rows: DeskConversation[] = [];
  for (const page of pages) {
    for (const row of page.conversations) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        rows.push(row);
      }
    }
  }
  return rows;
}

function useQueueSection(
  client: ReturnType<typeof useVanrClient>,
  workspaceId: string,
  query: QueueQuery,
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: [...queryKey(client, "listDeskConversationsPage", { workspaceId, query }), "pages"],
    queryFn: ({ pageParam, signal }) =>
      client.call(
        "listDeskConversationsPage",
        { workspaceId, query: pageParam === undefined ? query : { ...query, cursor: pageParam } },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
    retry: shouldRetry,
  });
}

export function useDeskQueue(
  workspaceId: string,
  resolved: boolean,
  enabled: boolean,
  filters: QueueFilters,
  onError: (err: unknown) => void,
) {
  const client = useVanrClient();
  const trimmedQ = filters.q?.trim() ?? "";
  const baseQuery = {
    ...(filters.platform && { platform: filters.platform }),
    ...(filters.bridgeId && { bridgeId: filters.bridgeId }),
    ...(filters.assignee === "mine" && { mine: true as const }),
    ...(filters.assignee === "unassigned" && { unassigned: true as const }),
    ...(filters.sectorId && { sectorId: filters.sectorId }),
    ...(filters.pauseReason && { pauseReason: filters.pauseReason }),
    ...(trimmedQ !== "" && { q: trimmedQ }),
  };

  const waiting = useQueueSection(
    client,
    workspaceId,
    { status: "pending", ...baseQuery },
    enabled && !resolved,
  );
  const open = useQueueSection(client, workspaceId, { status: "open", ...baseQuery }, enabled && !resolved);
  const done = useQueueSection(
    client,
    workspaceId,
    { status: "resolved", ...baseQuery },
    enabled && resolved,
  );

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const sectionFor = (q: typeof waiting): SectionState => ({
    rows: flattenPages(q.data?.pages),
    nextCursor: q.hasNextPage ? (q.data?.pages.at(-1)?.nextCursor ?? null) : null,
    loadingMore: q.isFetchingNextPage,
    busy: q.isFetching,
    loadMore: async () => {
      if (!q.hasNextPage || q.isFetching) return;
      const res = await q.fetchNextPage({ cancelRefetch: false });
      if (res.isError) onErrorRef.current(res.error);
    },
  });

  const parts = resolved ? [done] : [waiting, open];
  const emptySection: SectionState = {
    rows: [],
    nextCursor: null,
    loadingMore: false,
    busy: false,
    loadMore: async () => {},
  };
  return {
    pending: parts.some((q) => q.isPending),
    error: parts.find((q) => q.isError && q.data === undefined)?.error,
    retry: () => {
      for (const q of parts) if (q.isError && q.data === undefined) void q.refetch();
    },
    waiting: resolved ? emptySection : sectionFor(waiting),
    rest: resolved ? sectionFor(done) : sectionFor(open),
  };
}
