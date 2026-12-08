// Who the signed-in person is to a sector, as the server decides it: a workspace admin runs every
// sector, a lead runs theirs (pause, rename, members), a member reads its members and grants, anyone
// else in the workspace sees the sector but not who is in it. Hiding a control is only a courtesy: the
// server refuses what the person may not do.
import { isApiError } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import { can, type Sector } from "@vanr/contract";
import { useCallback } from "react";
import { useLocale } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";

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
};

/** What every tab of a sector's workspace is given. */
export type SectorTabProps = { workspaceId: string; sector: Sector; access: SectorAccess };

/** The person's access to a sector, from their workspace role and the sector's members. */
export function useSectorAccess(workspaceId: string, sectorId: string): SectorAccess {
  const me = useMe(workspaceId);
  const admin = can(me.role, "configure");
  const members = useApiQuery("listSectorMembers", { workspaceId, sectorId });
  // A refusal is the answer: someone just taken out of the sector keeps no lead controls from the cached list.
  const refused = isForbidden(members.error);
  const mine = refused ? undefined : members.data?.find((member) => member.userId === me.id);
  const failed = !admin && members.isError && !refused;
  return {
    me: me.id,
    admin,
    manage: admin || mine?.role === "lead",
    member: admin || mine !== undefined,
    known: admin || refused || members.data !== undefined,
    error: failed ? members.error : null,
    retry: () => void members.refetch(),
    seesSpend: can(me.role, "view_usage"),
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
