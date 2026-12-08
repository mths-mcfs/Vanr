// The processes a routine can start, with their sectors' names: read only when a routine names one or the
// editor offers them.
import { useApiQuery } from "@vanr/client/react";
import { can, type Process, type RoutineTarget, type RoutineTrigger } from "@vanr/contract";
import { useMemo } from "react";
import { useSession } from "../../../session/react.tsx";
import { useSectorRoles } from "../../wiki/page/Governance.tsx";
import { ROUTINE_EVENTS } from "./words.ts";

export type RoutineProcesses = {
  /** The workspace's processes this person reads, archived ones left out. */
  list: Process[];
  process: (id: string) => Process | undefined;
  sectorName: (id: string) => string | undefined;
  /** The processes were read: one missing from them is gone or out of reach, not still loading. */
  settled: boolean;
};

export function useRoutineProcesses(workspaceId: string, enabled: boolean): RoutineProcesses {
  const processes = useApiQuery("listProcesses", { workspaceId }, { enabled, retry: false });
  const sectors = useApiQuery("listSectors", { workspaceId }, { enabled, retry: false });
  const settled = processes.isSuccess;
  return useMemo(
    () => ({
      list: (processes.data ?? []).filter((each) => each.status !== "archived"),
      process: (id) => processes.data?.find((each) => each.id === id),
      sectorName: (id) => sectors.data?.find((each) => each.id === id)?.name,
      settled,
    }),
    [processes.data, sectors.data, settled],
  );
}

/**
 * The processes this person may have a routine start: an admin any, anyone else those of a sector they lead (the
 * server's rule for a routine's sector). Undefined until the sectors' members are read.
 */
export function useOfferedProcesses(
  workspaceId: string,
  processes: RoutineProcesses,
  enabled: boolean,
): Process[] | undefined {
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  const admin = can(role, "configure");
  const sectorIds = useMemo(
    () => [...new Set(processes.list.map((process) => process.sectorId))],
    [processes.list],
  );
  const roles = useSectorRoles(workspaceId, sectorIds, me?.user.id, enabled && !admin);
  if (admin) return processes.list;
  return roles === undefined
    ? undefined
    : processes.list.filter((process) => roles.get(process.sectorId) === "lead");
}

/** Whether a routine starts a process. */
export const startsProcess = (target: RoutineTarget): target is Extract<RoutineTarget, { kind: "process" }> =>
  target.kind === "process";

/** An event trigger on one of the workspace's domain events (anything but the oldest two). */
export const onDomainEvent = (
  trigger: RoutineTrigger,
): trigger is Extract<RoutineTrigger, { kind: "event" }> =>
  trigger.kind === "event" && !(ROUTINE_EVENTS as readonly string[]).includes(trigger.event);
