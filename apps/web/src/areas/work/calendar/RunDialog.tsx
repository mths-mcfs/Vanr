// One future run of a routine: when, which agent, where it answers, what a run costs, and "skip this run".
// Whoever may change the routine skips a time (or takes the skip back); the routine keeps its other times.
import { useApiMutation } from "@vanr/client/react";
import type { CalendarRoutineRun } from "@vanr/contract";
import { Button, Dialog, DialogContent } from "@vanr/ui";
import { AppLink } from "../../../app/navigation.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { type Actors, useOutcome } from "../issues/shared.tsx";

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
  actors,
  onClose,
}: {
  workspaceId: string;
  run: CalendarRoutineRun;
  actors: Actors;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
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

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        title={run.name}
        closeLabel={common("action.close")}
        footer={
          run.canSkip ? (
            <Button
              variant={skipped ? "primary" : "secondary"}
              loading={skip.isPending}
              onClick={() =>
                skip.mutate({ workspaceId, routineId: run.routineId, body: { at: run.at, skip: !skipped } })
              }
            >
              {skipped ? t("run.unskip") : t("run.skip")}
            </Button>
          ) : undefined
        }
      >
        <dl className="work-facts">
          <dt>{t("run.when")}</dt>
          <dd className={skipped ? "work-run--skipped" : undefined}>{when}</dd>
          {run.agentId !== null && (
            <>
              <dt>{t("run.agent")}</dt>
              <dd>{actors.name({ type: "agent", id: run.agentId })}</dd>
            </>
          )}
          <dt>{t("run.where")}</dt>
          <dd>{t(`run.target.${run.target.kind}`)}</dd>
          <dt>{t("recur.cost")}</dt>
          <dd>{cost(run.estimate)}</dd>
        </dl>
        {skipped && <p className="work-note">{t("run.skippedNote")}</p>}
        {run.queued === true && <p className="work-note">{t("run.queuedNote")}</p>}
        {!run.canSkip && run.queued !== true && <p className="page__muted">{t("run.cantSkip")}</p>}
        <AppLink route="routines" params={{ workspaceId }}>
          {t("run.open")}
        </AppLink>
      </DialogContent>
    </Dialog>
  );
}
