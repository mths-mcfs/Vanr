import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import { can, type Sector } from "@vanr/contract";
import { useCallback } from "react";
import { useLocale } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";

type AccessScope = "member" | "outside";

const scopeGenerations = new WeakMap<QueryClient, Map<string, { scope: AccessScope; gen: number }>>();

function scopeGeneration(queryClient: QueryClient, key: string, scope: AccessScope): number {
  let bySector = scopeGenerations.get(queryClient);
  if (bySector === undefined) {
    bySector = new Map();
    scopeGenerations.set(queryClient, bySector);
  }
  const previous = bySector.get(key);
  if (previous === undefined) {
    bySector.set(key, { scope, gen: 0 });
    return 0;
  }
  if (previous.scope !== scope) {
    const next = { scope, gen: previous.gen + 1 };
    bySector.set(key, next);
    return next.gen;
  }
  return previous.gen;
}

type Role = Parameters<typeof can>[0];

/** The signed-in person and their role in this workspace. */
export function useMe(workspaceId: string): { id: string; role: Role } {
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  return { id: me?.user.id ?? "", role };
}

export type SectorAccess = {
  me: string;
  admin: boolean;
  manage: boolean;
  member: boolean;
  known: boolean;
  /** Non-403 error from checking sector membership, with a retry callback. */
  error: unknown;
  retry: () => void;
  seesSpend: boolean;
  accessGeneration: number;
};

export type SectorTabProps = { workspaceId: string; sector: Sector; access: SectorAccess };

export function useSectorAccess(workspaceId: string, sectorId: string): SectorAccess {
  const me = useMe(workspaceId);
  const queryClient = useQueryClient();
  const admin = can(me.role, "configure");
  const members = useApiQuery("listSectorMembers", { workspaceId, sectorId });
  // A refusal is the answer: someone just taken out of the sector keeps no lead controls from the cached list.
  const refused = isForbidden(members.error);
  const mine = refused ? undefined : members.data?.find((member) => member.userId === me.id);
  const failed = !admin && members.isError && !refused;
  const member = admin || mine !== undefined;
  const known = admin || refused || members.data !== undefined;
  const scope: AccessScope = known && !member ? "outside" : "member";
  const accessGeneration = scopeGeneration(queryClient, `${workspaceId}:${sectorId}:${me.id}`, scope);
  return {
    me: me.id,
    admin,
    manage: admin || mine?.role === "lead",
    member,
    known,
    error: failed ? members.error : null,
    retry: () => void members.refetch(),
    seesSpend: can(me.role, "view_usage"),
    accessGeneration,
  };
}

/** What a change to the sector made stale. */
export const sectorChanged = (workspaceId: string, sectorId: string) => [
  { method: "getSector" as const, args: { workspaceId, sectorId } },
  { method: "listSectors" as const, args: { workspaceId } },
  { method: "getSectorBudget" as const, args: { workspaceId, sectorId } },
];

export const isForbidden = (error: unknown) => isApiError(error) && error.status === 403;

export function useMoney(): (usd: number) => string {
  const { locale } = useLocale();
  return useCallback(
    (usd: number) => {
      const cents = Number.isInteger(usd) ? 0 : 2;
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: cents,
        maximumFractionDigits: cents,
      }).format(usd);
    },
    [locale],
  );
}
