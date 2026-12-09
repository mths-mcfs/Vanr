// A routine's last ten runs, read every 3 seconds while one is going, each a row with its result; and one run on its
// own: when and how it started, with which version, its attempt, how late it was, what it said, what a test would
// have done, a way into the conversation it happened in, and a replay of a real one.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Routine, RoutineRun } from "@vanr/contract";
import { Button, Group, GroupActions, GroupLabel, Row } from "@vanr/ui";
import { useRef } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useLocale, useLookup, useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { routineLink } from "./shared.tsx";

const RUNS_SHOWN = 10;
const RUNS_REFRESH_MS = 3_000;
const unfinished = (run: RoutineRun) =>
  run.status === "pending" || run.status === "queued" || run.status === "running";

function useRuns(workspaceId: string, routine: Routine) {
  return useApiQuery(
    "listRoutineRuns",
    { workspaceId, routineId: routine.id },
    {
      refetchInterval: (query) =>
        routine.running || (query.state.data ?? []).some(unfinished) ? RUNS_REFRESH_MS : false,
    },
  );
}

/** The server's key read in the person's language; its own words when the key isn't one known here. */
function useSummary(): (run: RoutineRun) => string {
  const lookup = useLookup("work");
  return (run) =>
    (run.summaryKey === null
      ? undefined
      : lookup(`summary.${run.summaryKey}`, run.summaryVars ?? undefined)) ??
    run.summary ??
    "";
}

export function RecentRuns({ workspaceId, routine }: { workspaceId: string; routine: Routine }) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const runs = useRuns(workspaceId, routine);
  const summaryOf = useSummary();
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  if (runs.isPending)
    return (
      <>
        <GroupLabel>{t("recur.runs")}</GroupLabel>
        <PartLoading />
      </>
    );
  if (runs.isError && runs.data === undefined)
    return (
      <>
        <GroupLabel>{t("recur.runs")}</GroupLabel>
        <PartError title={t("recur.runs.failed")} error={runs.error} onRetry={() => void runs.refetch()} />
      </>
    );
  return (
    <Group label={t("recur.runs")}>
      {runs.data.length === 0 ? (
        <Row kind="property" title={t("recur.runs.none")} />
      ) : (
        runs.data
          .slice(0, RUNS_SHOWN)
          .map((run) => (
            <Row
              key={run.id}
              title={when.format(new Date(run.at))}
              detail={summaryOf(run) || (run.trigger === null ? undefined : t(`recur.via.${run.trigger}`))}
              value={t(`recur.status.${run.status}`)}
              valueTone={run.status === "failed" ? "strong" : "muted"}
              link={routineLink(workspaceId, { routine: routine.id, run: run.id })}
            />
          ))
      )}
    </Group>
  );
}

export function RunView({
  workspaceId,
  routine,
  runId,
  mayEdit,
}: {
  workspaceId: string;
  routine: Routine;
  runId: string;
  mayEdit: boolean;
}) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const runs = useRuns(workspaceId, routine);
  const summaryOf = useSummary();
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  if (runs.isPending) return <PartLoading />;
  if (runs.isError && runs.data === undefined)
    return (
      <PartError title={t("recur.runs.failed")} error={runs.error} onRetry={() => void runs.refetch()} />
    );
  const run = runs.data.find((each) => each.id === runId);
  if (run === undefined) return <p className="work-routine-gone">{t("recur.run.gone")}</p>;
  const late =
    run.scheduledFor !== null && run.startedAt !== null
      ? Math.round((Date.parse(run.startedAt) - Date.parse(run.scheduledFor)) / 60_000)
      : 0;
  const summary = summaryOf(run);
  const session =
    run.channelId === null ? undefined : run.threadId !== null ? (
      <AppLink route="thread" params={{ workspaceId, threadId: run.threadId }} />
    ) : (
      <AppLink route="channel" params={{ workspaceId, channelId: run.channelId }} />
    );
  const replay = mayEdit && run.trigger !== "test" && !unfinished(run);
  return (
    <>
      <Group role="group" aria-label={t("recur.run.title")}>
        <Row
          kind="property"
          title={t("recur.run.result")}
          value={t(`recur.status.${run.status}`)}
          valueTone="strong"
        />
        <Row kind="property" title={t("recur.run.when")} value={when.format(new Date(run.at))} />
        {run.trigger !== null && (
          <Row kind="property" title={t("recur.run.via")} value={t(`recur.via.${run.trigger}`)} />
        )}
        {run.version !== null && (
          <Row
            kind="property"
            title={t("recur.version")}
            value={t("recur.run.version", { n: run.version })}
          />
        )}
        {run.attempt > 1 && (
          <Row
            kind="property"
            title={t("recur.run.attemptTitle")}
            value={t("recur.run.attempt", { count: run.attempt })}
          />
        )}
        {late >= 2 && (
          <Row
            kind="property"
            title={t("recur.run.lateTitle")}
            value={t("recur.run.late", { minutes: late })}
          />
        )}
        {run.status === "queued" && run.notBefore !== null && (
          <Row
            kind="property"
            title={t("recur.status.queued")}
            value={t("recur.run.queued", { when: when.format(new Date(run.notBefore)) })}
          />
        )}
        {summary !== "" && (
          <div className="work-routine-text">
            <span className="work-routine-text__label">{t("recur.run.summary")}</span>
            <p className="work-routine-text__body">{summary}</p>
          </div>
        )}
        {session !== undefined && <Row title={t("recur.run.session")} link={session} />}
        {replay && (
          <GroupActions>
            <Replay workspaceId={workspaceId} routine={routine} run={run} />
          </GroupActions>
        )}
      </Group>
      {run.wouldDo !== null && run.wouldDo.length > 0 && (
        <Group label={t("recur.run.wouldDo")}>
          {run.wouldDo.map((each, index) => (
            <Row
              // The same tool may be recorded twice in a run: its place keeps the two apart.
              // biome-ignore lint/suspicious/noArrayIndexKey: the list is fixed once the run ends
              key={index}
              kind="property"
              title={each.title}
              value={t(`recur.run.decision.${each.decision}`)}
            />
          ))}
        </Group>
      )}
    </>
  );
}

function Replay({ workspaceId, routine, run }: { workspaceId: string; routine: Routine; run: RoutineRun }) {
  const t = useMessages("work");
  const outcome = useOutcome();
  // One key per intent: a repeated click replays once; only a replay that started ends the intent.
  const intent = useRef<string | null>(null);
  const replay = useApiMutation("replayRoutineRun", {
    invalidates: () => [
      { method: "listRoutines" as const, args: { workspaceId } },
      { method: "listRoutineRuns" as const, args: { workspaceId, routineId: routine.id } },
    ],
    onError: (error) => outcome.failed(error),
  });
  return (
    <Button
      variant="primary"
      loading={replay.isPending}
      onClick={() => {
        intent.current ??= crypto.randomUUID();
        replay.mutate(
          { workspaceId, routineId: routine.id, runId: run.id, body: { key: intent.current } },
          {
            onSuccess: () => {
              intent.current = null;
              outcome.done(t("recur.run.replayed", { name: routine.name }));
            },
          },
        );
      }}
    >
      {t("recur.run.replay")}
    </Button>
  );
}
