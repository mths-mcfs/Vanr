import { useApiQuery } from "@vanr/client/react";
import { can, type Debate, type Role } from "@vanr/contract";
import { useInvalidateOn } from "../realtime/react.tsx";
import type { NavCount } from "./waiting.ts";

const DEBATES_FRESH_MS = 15_000;

export function isDebateAwaitingHuman(
  debate: Pick<
    Debate,
    "status" | "waitingUserIds" | "veto" | "verdictState" | "createdBy" | "requesterUserId" | "leadUserId"
  >,
  userId: string,
  role: Role,
): boolean {
  if (debate.status === "open") return debate.waitingUserIds.includes(userId);
  if (debate.status === "done") {
    const started =
      (debate.createdBy.type === "person" && debate.createdBy.id === userId) ||
      debate.requesterUserId === userId ||
      debate.leadUserId === userId;
    return debate.veto === null && debate.verdictState === null && (started || can(role, "configure"));
  }
  return false;
}

export function countWaitingDebates(debates: readonly Debate[], userId: string, role: Role): number {
  let total = 0;
  for (const debate of debates) {
    if (isDebateAwaitingHuman(debate, userId, role)) total += 1;
  }
  return total;
}

export function useWaitingDebates(workspaceId: string, role: Role, userId: string): NavCount | undefined {
  const scope = { workspaceId };
  const query = useApiQuery("listDebates", scope, { staleTime: DEBATES_FRESH_MS });
  useInvalidateOn("debate.turn_requested", { method: "listDebates", args: scope });
  if (query.data === undefined || query.isError) return undefined;
  return countWaitingDebates(query.data, userId, role);
}
