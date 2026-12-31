import { useQuery } from "@tanstack/react-query";
import { queryKey, shouldRetry, useVanrClient } from "@vanr/client/react";
import type { DecisionItem, Role } from "@vanr/contract";

const WAITING_FRESH_MS = 15_000;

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

export const namesOtherSector = (item: Pick<DecisionItem, "kind" | "payload" | "sectorId">) =>
  item.kind === "cross_sector_debate" &&
  Array.isArray(item.payload.sectors) &&
  item.payload.sectors.some((id) => id !== item.sectorId);

export function useWaitingDecisions(
  workspaceId: string,
  _role: Role,
  _userId: string,
  _myApprovalQueue: number | undefined,
  enabled = true,
): WaitingState {
  const client = useVanrClient();
  const summary = useQuery({
    queryKey: queryKey(client, "getActionableDecisionSummary", { workspaceId }),
    queryFn: ({ signal }) => client.call("getActionableDecisionSummary", { workspaceId }, { signal }),
    staleTime: WAITING_FRESH_MS,
    retry: shouldRetry,
    enabled,
  });

  const retry = () => {
    void summary.refetch();
  };

  if (!enabled) return { state: "loading", retry };
  if (summary.isError) return { state: "failed", retry };
  if (summary.isPending) return { state: "loading", retry };

  return {
    state: "ready",
    count: summary.data.actionable,
    urgent: summary.data.urgent,
    truncated: false,
    retry,
  };
}
