// Who the signed-in person is to a sector, as the server decides it: a workspace admin runs every
// sector, a lead runs theirs (pause, rename, members), a member reads its members and grants, anyone
// else in the workspace sees the sector but not who is in it. Hiding a control is only a courtesy: the
// server refuses what the person may not do.
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import { can, type Sector } from "@vanr/contract";
import { useCallback } from "react";
import { useLocale } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";

type AccessScope = "member" | "outside";

/**
 * Tracks a monotonic generation per QueryClient + viewer + sector in SectorView so every
 * "outside" <-> "member" transition advances even while the Decisions tab is unmounted.
 */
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
  /** Creates, archives and deletes sectors, sets budgets and grants: `configure`. */
  admin: boolean;
  /** Pauses, renames and staffs the sector: an admin or the sector's lead. */
  manage: boolean;
  /** Reads who is in the sector and what it was granted, and sees its processes and decisions. */
  member: boolean;
  /** Whether the person's place in the sector is known yet: until then `manage` and `member` say no. */
  known: boolean;
  /** Non-403 error from checking sector membership, with a retry callback. */
  error: unknown;
  retry: () => void;
  /** Sees what the sector spends: `view_usage`. */
  seesSpend: boolean;
  /** Monotonic counter incremented on every "member" <-> "outside" access transition for this sector. */
  accessGeneration: number;
};

/** What every tab of a sector's workspace is given. */
export type SectorTabProps = { workspaceId: string; sector: Sector; access: SectorAccess };

/** The person's access to a sector, from their workspace role and the sector's members. */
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

/** Whether a call was refused because the person may not see or do it. */
export const isForbidden = (error: unknown) => isApiError(error) && error.status === 403;

/** Dollars in the interface language, to the cent. */
export function useMoney(): (usd: number) => string {
  const { locale } = useLocale();
  return useCallback(
    (usd: number) =>
      new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(
        usd,
      ),
    [locale],
  );
}
