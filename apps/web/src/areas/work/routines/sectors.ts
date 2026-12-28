import { useApiQuery } from "@vanr/client/react";
import { can } from "@vanr/contract";
import { useMemo } from "react";
import { useSession } from "../../../session/react.tsx";
import { useSectorRoles } from "../../wiki/page/Governance.tsx";

export type SeatableSectors = {
  status: "loading" | "failed" | "ready";
  list: readonly { id: string; name: string }[];
  name: (id: string) => string | undefined;
  retry: () => void;
};

export function useSeatableSectors(workspaceId: string, enabled: boolean): SeatableSectors {
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  const admin = can(role, "configure");
  const sectors = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } }, { enabled });
  const liveIds = useMemo(
    () => (sectors.data ?? []).filter((sector) => sector.archivedAt === null).map((sector) => sector.id),
    [sectors.data],
  );
  const roles = useSectorRoles(workspaceId, liveIds, me?.user.id, enabled && !admin && sectors.isSuccess);
  return useMemo(() => {
    const list = (sectors.data ?? [])
      .filter((sector) => sector.archivedAt === null && (admin || roles?.has(sector.id)))
      .map((sector) => ({ id: sector.id, name: sector.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const status =
      sectors.data === undefined
        ? sectors.isError
          ? "failed"
          : "loading"
        : !admin && roles === undefined
          ? "loading"
          : "ready";
    return {
      status,
      list,
      name: (id) => sectors.data?.find((sector) => sector.id === id)?.name,
      retry: () => void sectors.refetch(),
    };
  }, [sectors, roles, admin]);
}
