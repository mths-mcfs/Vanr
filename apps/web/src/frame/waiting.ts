// What waits on the person in the decision queue. An approval counts only for whoever may answer it, which
// the overview already says (`myApprovalQueue`); every other open item counts only when the person may
// resolve it (a workspace admin, or a lead of the item's sector, matching the server's `mayResolve`). The
// frame's badges and the home share the same queries, so they never disagree.
import { useQueries, useQuery } from "@tanstack/react-query";
import { isApiError, type VanrClient } from "@vanr/client";
import { queryKey, shouldRetry, useVanrClient } from "@vanr/client/react";
import { can, type DecisionItem, type Role } from "@vanr/contract";
import { useMemo } from "react";

/** The first page of the open queue; paging stops once enough resolvable items are counted. */
export const OPEN_DECISIONS = { status: "open", limit: 100 } as const;

const WAITING_FRESH_MS = 15_000;
const WAITING_CAP = OPEN_DECISIONS.limit;
const MAX_PAGES = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A count shown on the rail or sidebar: exact, or a lower bound when older queue pages were not scanned. */
export type NavCount = number | { readonly count: number; readonly atLeast: true };

export function navCountState(value: NavCount | undefined): {
  count: number;
  atLeast: boolean;
  active: boolean;
} {
  if (value === undefined) return { count: 0, atLeast: false, active: false };
  if (typeof value === "number") return { count: value, atLeast: false, active: value > 0 };
  return { count: value.count, atLeast: value.atLeast, active: value.count > 0 || value.atLeast };
}

export type WaitingState =
  | { state: "loading"; retry: () => void }
  | { state: "failed"; retry: () => void }
  | { state: "ready"; count: number; urgent: number; truncated: boolean; retry: () => void };

type CandidateScan = {
  readonly items: readonly DecisionItem[];
  /** True when open queue pages remain beyond the scan cutoff (so counts and urgency are lower bounds). */
  readonly truncated: boolean;
};

const isForbidden = (error: unknown) => isApiError(error) && error.status === 403;

/**
 * Collects open non-approval items the viewer may be able to resolve across queue pages. Approvals are
 * counted from `myApprovalQueue` and skipped here without triggering overflow, so a page full of read-only
 * approvals never invents a "99+" badge. If scanning stops while `nextCursor` is still present, `truncated`
 * stays true so callers never mistake an incomplete scan for an exact count or empty queue.
 */
async function fetchCandidateDecisions(
  client: VanrClient,
  workspaceId: string,
  admin: boolean,
  signal: AbortSignal,
): Promise<CandidateScan> {
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  const items: DecisionItem[] = [];
  let truncated = false;
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
    const page = await client.call(
      "listDecisions",
      { workspaceId, query: cursor === undefined ? OPEN_DECISIONS : { ...OPEN_DECISIONS, cursor } },
      { signal },
    );
    for (const item of page.decisions) {
      if (item.kind === "action_approval") continue;
      if (!admin && item.sectorId === null) continue;
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      items.push(item);
    }
    if (page.nextCursor === null) break;
    if (
      seenCursors.has(page.nextCursor) ||
      (admin && items.length >= WAITING_CAP) ||
      pageIndex === MAX_PAGES - 1
    ) {
      truncated = true;
      break;
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return { items, truncated };
}

/** A debate that names a sector besides the item's: only an admin settles it, as the server decides. */
export const namesOtherSector = (item: Pick<DecisionItem, "kind" | "payload" | "sectorId">) =>
  item.kind === "cross_sector_debate" &&
  Array.isArray(item.payload.sectors) &&
  item.payload.sectors.some((id) => id !== item.sectorId);

/** Keeps only the open non-approval items this viewer may actually resolve. */
export function resolvableDecisions(
  items: readonly DecisionItem[],
  admin: boolean,
  ledSectors: ReadonlySet<string>,
): DecisionItem[] {
  return items.filter(
    (item) =>
      item.kind !== "action_approval" &&
      (admin || (item.sectorId !== null && ledSectors.has(item.sectorId) && !namesOtherSector(item))),
  );
}

/** How many decisions wait on the person. */
export function waitingDecisions(myApprovalQueue: number, resolvable: readonly DecisionItem[]): number {
  return myApprovalQueue + resolvable.length;
}

/**
 * How many waiting decisions are late or due within a day. Every pending approval expires in 24 hours
 * (`DECISION_TTL_MS`), so every approval in `myApprovalQueue` counts toward this deadline.
 */
export function urgentDecisions(
  myApprovalQueue: number,
  resolvable: readonly DecisionItem[],
  now: number,
): number {
  const soon = now + DAY_MS;
  const urgentOthers = resolvable.filter(
    (item) => item.dueAt !== null && Date.parse(item.dueAt) <= soon,
  ).length;
  return myApprovalQueue + urgentOthers;
}

/** Shared open-decision count and urgency for the frame badges and Home card. */
export function useWaitingDecisions(
  workspaceId: string,
  role: Role,
  userId: string,
  myApprovalQueue: number | undefined,
  enabled = true,
): WaitingState {
  const client = useVanrClient();
  const admin = can(role, "configure");
  const decisions = useQuery({
    queryKey: [
      ...queryKey(client, "listDecisions", { workspaceId, query: OPEN_DECISIONS }),
      "waiting",
      { admin },
    ],
    queryFn: ({ signal }) => fetchCandidateDecisions(client, workspaceId, admin, signal),
    staleTime: WAITING_FRESH_MS,
    retry: shouldRetry,
    enabled,
  });

  const sectorIds = useMemo(() => {
    if (admin || decisions.data === undefined) return [];
    const ids = new Set<string>();
    for (const item of decisions.data.items) {
      if (item.sectorId !== null) ids.add(item.sectorId);
    }
    return [...ids].sort();
  }, [admin, decisions.data]);

  const memberQueries = useQueries({
    queries: sectorIds.map((sectorId) => ({
      queryKey: queryKey(client, "listSectorMembers", { workspaceId, sectorId }),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        client.call("listSectorMembers", { workspaceId, sectorId }, { signal }),
      staleTime: WAITING_FRESH_MS,
      retry: false,
      enabled,
    })),
  });

  const retry = () => {
    if (decisions.isError) void decisions.refetch();
    for (const query of memberQueries) {
      if (query.isError && !isForbidden(query.error)) void query.refetch();
    }
  };

  if (!enabled) return { state: "loading", retry };
  if (decisions.isError) return { state: "failed", retry };
  if (myApprovalQueue === undefined || decisions.isPending) return { state: "loading", retry };

  const ledSectors = new Set<string>();
  let pendingMembers = false;
  let failedMembers = false;
  sectorIds.forEach((sectorId, index) => {
    const query = memberQueries[index];
    if (query === undefined) return;
    if (query.isPending) {
      pendingMembers = true;
      return;
    }
    if (query.isError) {
      if (!isForbidden(query.error)) failedMembers = true;
      return;
    }
    if (query.data.some((member) => member.userId === userId && member.role === "lead")) {
      ledSectors.add(sectorId);
    }
  });

  if (pendingMembers) return { state: "loading", retry };
  if (failedMembers) return { state: "failed", retry };

  const resolvable = resolvableDecisions(decisions.data.items, admin, ledSectors);
  return {
    state: "ready",
    count: waitingDecisions(myApprovalQueue, resolvable),
    urgent: urgentDecisions(myApprovalQueue, resolvable, Date.now()),
    truncated: decisions.data.truncated,
    retry,
  };
}
