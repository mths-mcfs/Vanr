// The sector's processes, one row each: its name, when it runs and how it last went. A process whose last
// run waits on a person's decision says "waits for you" and opens that decision; any other opens the
// process's own page, where it is built, run, paused and resumed. When it runs comes from the routines that
// start it; a process no routine starts runs when someone starts it. The server lists a sector's processes
// only to its members: anyone else is told so instead of an empty list.
import { useApiQuery } from "@vanr/client/react";
import type { Process, Routine } from "@vanr/contract";
import { Group, Row, type RowValueTone } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { useTriggerText } from "../work/routines/words.ts";
import type { SectorTabProps } from "./access.ts";
import { SheetNote, TabState } from "./TabState.tsx";

export function ProcessesGroup({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const outside = access.known && !access.member;
  const list = useApiQuery(
    "listProcesses",
    { workspaceId, query: { sectorId: sector.id } },
    { enabled: !outside },
  );
  const routines = useApiQuery("listRoutines", { workspaceId }, { enabled: !outside });
  const label = t("processes.title");
  if (outside) return <SheetNote label={label}>{t("processes.forbidden")}</SheetNote>;
  return (
    <TabState query={list} label={label} failed={t("processes.failed")}>
      {(processes) =>
        processes.length === 0 ? (
          <SheetNote label={label}>
            {t("processes.empty")}{" "}
            <AppLink route="processes" params={{ workspaceId }}>
              {t("processes.all")}
            </AppLink>
          </SheetNote>
        ) : (
          <Group label={label}>
            {processes.map((process) => (
              <ProcessRow
                key={process.id}
                workspaceId={workspaceId}
                process={process}
                routines={routines.data}
              />
            ))}
          </Group>
        )
      }
    </TabState>
  );
}

/** The routines that start a process, the active ones first. */
function startersOf(routines: readonly Routine[], processId: string): Routine[] {
  return routines
    .filter((routine) => routine.target.kind === "process" && routine.target.processId === processId)
    .sort((a, b) => Number(b.active) - Number(a.active));
}

function ProcessRow({
  workspaceId,
  process,
  routines,
}: {
  workspaceId: string;
  process: Process;
  /** Undefined until the workspace's routines are read, or when they could not be. */
  routines: Routine[] | undefined;
}) {
  const t = useMessages("sectors");
  const trigger = useTriggerText();
  const state = useLastState(workspaceId, process);
  const [starter] = routines === undefined ? [] : startersOf(routines, process.id);
  const detail =
    process.version === null
      ? t("processes.unpublished")
      : starter !== undefined
        ? trigger(starter.trigger)
        : routines !== undefined
          ? t("processes.manual")
          : undefined;
  return (
    <Row
      title={process.name}
      {...(detail !== undefined && { detail })}
      {...(state.value !== undefined && { value: state.value, valueTone: state.tone })}
      link={
        state.decisionId !== undefined ? (
          <AppLink route="decision" params={{ workspaceId, decisionId: state.decisionId }} />
        ) : (
          <AppLink route="process" params={{ workspaceId, processId: process.id }} />
        )
      }
    />
  );
}

type LastState = { value?: string; tone: RowValueTone; decisionId?: string };

/** How the process stands: draft, paused or archived, or else how its newest run went. */
function useLastState(workspaceId: string, process: Process): LastState {
  const t = useMessages("sectors");
  const when = useRelativeTime();
  const active = process.status === "active";
  const runs = useApiQuery(
    "listProcessRuns",
    { workspaceId, processId: process.id, query: { limit: 1 } },
    { enabled: active },
  );
  if (!active) return { value: t(`processes.status.${process.status}`), tone: "muted" };
  if (runs.data === undefined) return { tone: "muted" };
  const [run] = runs.data.runs;
  if (run === undefined) return { value: t("processes.run.none"), tone: "muted" };
  const at = when(run.finishedAt ?? run.startedAt ?? run.createdAt);
  switch (run.status) {
    case "waiting":
      return run.wait?.kind === "decision"
        ? { value: t("processes.run.waitsForYou"), tone: "decision", decisionId: run.wait.decisionItemId }
        : { value: t("processes.run.waiting"), tone: "muted" };
    case "queued":
    case "running":
      return { value: t("processes.run.running"), tone: "muted" };
    case "paused":
      return { value: t("processes.run.paused"), tone: "muted" };
    case "succeeded":
      return { value: t("processes.run.succeeded", { when: at }), tone: "muted" };
    case "failed":
      return { value: t("processes.run.failed", { when: at }), tone: "muted" };
    case "canceled":
      return { value: t("processes.run.canceled", { when: at }), tone: "muted" };
  }
}
