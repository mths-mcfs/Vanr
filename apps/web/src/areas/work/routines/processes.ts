// The processes a routine can start, with their sectors' names: read only when a routine names one or the
// editor offers them.
import { useApiQuery } from "@vanr/client/react";
import type { Process, RoutineTarget, RoutineTrigger } from "@vanr/contract";
import { useMemo } from "react";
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

/** Whether a routine starts a process. */
export const startsProcess = (target: RoutineTarget): target is Extract<RoutineTarget, { kind: "process" }> =>
  target.kind === "process";

/** An event trigger on one of the workspace's domain events (anything but the oldest two). */
export const onDomainEvent = (
  trigger: RoutineTrigger,
): trigger is Extract<RoutineTrigger, { kind: "event" }> =>
  trigger.kind === "event" && !(ROUTINE_EVENTS as readonly string[]).includes(trigger.event);
