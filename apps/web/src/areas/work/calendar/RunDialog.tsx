// One future run of a routine, as a group: its name and when (the agent's face, or its sector's tone), where it
// answers, what a run costs, the routines, and "skip this run". Whoever may change the routine skips a time (or
// takes the skip back); the routine keeps its other times.
import { useApiMutation } from "@vanr/client/react";
import type { CalendarRoutineRun } from "@vanr/contract";
import { AgentSigil, Button, Group, GroupActions, IdentityRow, Row, Tile } from "@vanr/ui";
import { Repeat } from "lucide-react";
import { AppLink } from "../../../app/navigation.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { type Actors, useOutcome } from "../issues/shared.tsx";
import type { SectorOf } from "./Entry.tsx";
import { CloseButton, FreeRow, GroupDialog } from "./GroupDialog.tsx";

/** A run's cost in a line: the ceiling and what the latest runs measured, when there are any. */
export function useCostLine(): (estimate: CalendarRoutineRun["estimate"]) => string {
  const t = useMessages("work");
  const { locale } = useLocale();
  const usd = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 2 });
  return ({ upToUsd, recent }) => {
    const parts = [
      ...(upToUsd === null ? [] : [t("recur.cost.upTo", { value: usd.format(upToUsd) })]),
      ...(recent === null || recent.runs === 0
        ? []
        : [
            t("recur.cost.recent", {
              count: recent.runs,
              avg: usd.format(recent.avgUsd),
              max: usd.format(recent.maxUsd),
            }),
          ]),
    ];
    return parts.length === 0 ? t("recur.cost.unknown") : parts.join(" ");
  };
}

export function RunDialog({
  workspaceId,
  run,
  sectorOf,
  actors,
  onClose,
}: {
  workspaceId: string;
  run: CalendarRoutineRun;
  sectorOf: SectorOf;
  actors: Actors;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const cost = useCostLine();
  const skip = useApiMutation("skipRoutineRun", {
    invalidates: () => [{ method: "getCalendar", args: { workspaceId } }],
    onSuccess: (_result, args) => {
      outcome.done(args.body.skip ? t("run.skipDone") : t("run.unskipDone"));
      onClose();
    },
    onError: (error) => outcome.failed(error),
  });
  const skipped = run.skipped === true;
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "short" }).format(
    new Date(run.at),
  );

  const tone = sectorOf(run);
  return (
    <GroupDialog title={run.name} onClose={onClose}>
      <Group>
        <IdentityRow
          tile={
            run.agentId !== null && tone === undefined ? (
              <Tile>
                <AgentSigil agentId={run.agentId} name={actors.name({ type: "agent", id: run.agentId })} />
              </Tile>
            ) : (
              <Tile tone={tone ?? "ink"} icon={Repeat} />
            )
          }
          name={run.name}
          description={<span className={skipped ? "work-cal-struck" : undefined}>{when}</span>}
          trailing={<CloseButton />}
        />
        <Row kind="property" title={t("run.where")} value={t(`run.target.${run.target.kind}`)} />
        <FreeRow>
          <span className="work-cal-free__key">{t("recur.cost")}</span>
          <span>{cost(run.estimate)}</span>
        </FreeRow>
        {skipped && <FreeRow tone="muted">{t("run.skippedNote")}</FreeRow>}
        {run.queued === true && <FreeRow tone="muted">{t("run.queuedNote")}</FreeRow>}
        {!run.canSkip && run.queued !== true && <FreeRow tone="muted">{t("run.cantSkip")}</FreeRow>}
        <Row
          kind="property"
          title={t("run.open")}
          link={<AppLink route="routines" params={{ workspaceId }} />}
        />
        {run.canSkip && (
          <GroupActions>
            <Button
              variant={skipped ? "primary" : "quiet"}
              loading={skip.isPending}
              onClick={() =>
                skip.mutate({ workspaceId, routineId: run.routineId, body: { at: run.at, skip: !skipped } })
              }
            >
              {skipped ? t("run.unskip") : t("run.skip")}
            </Button>
          </GroupActions>
        )}
      </Group>
    </GroupDialog>
  );
}
