// What opens under a routine: the process it starts and the domain events it waits for, what it costs, its last
// ten runs (read every 3 seconds while one is going)
// with a way into the conversation each happened in, what a test would have done and a replay of a real one,
// its versions with a way back to an older one, and, for a webhook, its address and its secret, shown once
// when it is made.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Routine, RoutineRun, RoutineRunStatus, RoutineVersion } from "@vanr/contract";
import { Button, Chip, ConfirmDialog, Dialog, DialogContent, type WorkStatus } from "@vanr/ui";
import { lazy, type ReactNode, Suspense, useRef, useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useLocale, useLookup, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { type Actors, useOutcome, useSeesUsage } from "../issues/shared.tsx";
import { PartError, PartLoading, Standing } from "../parts.tsx";
import { onDomainEvent, startsProcess, useRoutineProcesses } from "./processes.ts";
import { useTriggerText } from "./words.ts";

const RoutineGraph = lazy(() => import("./RoutineGraph.tsx"));

const RUNS_SHOWN = 10;
const RUNS_REFRESH_MS = 3_000;
const RUN_BADGE: Partial<Record<RoutineRunStatus, WorkStatus>> = {
  running: "running",
  ok: "done",
  silent: "done",
  failed: "failed",
  skipped: "paused",
};
const unfinished = (run: RoutineRun) =>
  run.status === "pending" || run.status === "queued" || run.status === "running";

export function RoutineDetails({
  workspaceId,
  routine,
  mayEdit,
  actors,
}: {
  workspaceId: string;
  routine: Routine;
  mayEdit: boolean;
  actors: Actors;
}) {
  const t = useMessages("work");
  const [view, setView] = useState<"list" | "graph">("list");
  // What a routine costs is usage: shown only to whoever may see the workspace's usage.
  const seesUsage = useSeesUsage(workspaceId);
  return (
    <div className="work-routine__details">
      <div className="work-routine__view">
        <fieldset className="work-choice" aria-label={t("view.mode")}>
          <button
            type="button"
            className="work-choice__option"
            aria-pressed={view === "list"}
            onClick={() => setView("list")}
          >
            {t("view.list")}
          </button>
          <button
            type="button"
            className="work-choice__option"
            aria-pressed={view === "graph"}
            onClick={() => setView("graph")}
          >
            {t("view.graph")}
          </button>
        </fieldset>
      </div>
      {view === "graph" && (
        <Suspense fallback={<PartLoading />}>
          <RoutineGraph workspaceId={workspaceId} routine={routine} actors={actors} />
        </Suspense>
      )}
      <div className="work-routine__list" hidden={view === "graph"}>
        <section className="work-section" aria-label={t("recur.instruction")}>
          <h3 className="work-subhead">{t("recur.instruction")}</h3>
          <p className="work-routine__full">{routine.prompt}</p>
        </section>
        <Linked workspaceId={workspaceId} routine={routine} actors={actors} />
        {seesUsage && <Cost workspaceId={workspaceId} routineId={routine.id} />}
        <Runs workspaceId={workspaceId} routine={routine} mayEdit={mayEdit} />
        <Versions workspaceId={workspaceId} routine={routine} mayEdit={mayEdit} actors={actors} />
        {routine.triggers.some((trigger) => trigger.kind === "webhook") && (
          <Webhook workspaceId={workspaceId} routine={routine} mayEdit={mayEdit} />
        )}
      </div>
    </div>
  );
}

/** The process the routine starts, with its sector and the run's input, and the domain events that fire it. */
function Linked({ workspaceId, routine, actors }: { workspaceId: string; routine: Routine; actors: Actors }) {
  const t = useMessages("work");
  const triggerText = useTriggerText();
  const target = routine.target;
  const processes = useRoutineProcesses(workspaceId, startsProcess(target));
  const events = routine.triggers.filter(onDomainEvent);
  if (!startsProcess(target) && events.length === 0) return null;
  const process = startsProcess(target) ? processes.process(target.processId) : undefined;
  const inputs = startsProcess(target) ? Object.entries(target.inputMapping) : [];
  return (
    <section className="work-section work-linked" aria-label={t("recur.linked")}>
      <h3 className="work-subhead">{t("recur.linked")}</h3>
      {startsProcess(target) && (
        <dl className="work-facts">
          <dt>{t("recur.linked.process")}</dt>
          <dd>{process?.name ?? (processes.settled ? t("recur.process.hidden") : "…")}</dd>
          {process !== undefined && (
            <>
              <dt>{t("recur.linked.sector")}</dt>
              <dd>{processes.sectorName(process.sectorId) ?? t("recur.process.sectorHidden")}</dd>
              <dt>{t("recur.linked.status")}</dt>
              <dd>
                <Chip>{t(`recur.process.status.${process.status}`)}</Chip>
              </dd>
            </>
          )}
          <dt>{t("recur.linked.input")}</dt>
          <dd>
            {inputs.length === 0 ? (
              t("recur.linked.noInput")
            ) : (
              <ul className="work-linked__list">
                {inputs.map(([field, path]) => (
                  <li key={field}>
                    <code>{field}</code> ← <code>{path}</code>
                  </li>
                ))}
              </ul>
            )}
          </dd>
        </dl>
      )}
      {events.length > 0 && (
        <>
          <h4 className="work-linked__head">{t("recur.linked.events")}</h4>
          <ul className="work-linked__list">
            {events.map((trigger) => (
              <li key={JSON.stringify(trigger)}>
                {triggerText(trigger)} <code>{trigger.event}</code>
                {trigger.filter !== undefined && (
                  <span className="page__muted">
                    {" "}
                    {[
                      ...(trigger.filter.authors ?? []).map((each) => {
                        const [type, id = ""] = each.split(":");
                        return actors.name({ type: type === "agent" ? "agent" : "person", id });
                      }),
                      ...(trigger.filter.labels ?? []),
                      ...(trigger.filter.match === undefined ? [] : [`/${trigger.filter.match}/`]),
                    ].join(" · ")}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function Cost({ workspaceId, routineId }: { workspaceId: string; routineId: string }) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const estimate = useApiQuery("estimateRoutine", { workspaceId, routineId });
  const usd = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 2 });
  let body: ReactNode;
  if (estimate.isPending) body = <PartLoading />;
  else if (estimate.isError && estimate.data === undefined)
    body = (
      <PartError
        title={t("recur.cost.failed")}
        error={estimate.error}
        onRetry={() => void estimate.refetch()}
      />
    );
  else {
    const { upToUsd, recent } = estimate.data;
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
    body = <p>{parts.length === 0 ? t("recur.cost.unknown") : parts.join(" ")}</p>;
  }
  return (
    <section className="work-section" aria-label={t("recur.cost")}>
      <h3 className="work-subhead">{t("recur.cost")}</h3>
      {body}
    </section>
  );
}

function Runs({
  workspaceId,
  routine,
  mayEdit,
}: {
  workspaceId: string;
  routine: Routine;
  mayEdit: boolean;
}) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const runs = useApiQuery(
    "listRoutineRuns",
    { workspaceId, routineId: routine.id },
    {
      refetchInterval: (query) =>
        routine.running || (query.state.data ?? []).some(unfinished) ? RUNS_REFRESH_MS : false,
    },
  );
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const lookup = useLookup("work");
  // The server's key read in the person's language; its own words when the key isn't one known here.
  const summaryOf = (run: RoutineRun) =>
    (run.summaryKey === null
      ? undefined
      : lookup(`summary.${run.summaryKey}`, run.summaryVars ?? undefined)) ??
    run.summary ??
    "";
  let body: ReactNode;
  if (runs.isPending) body = <PartLoading />;
  else if (runs.isError && runs.data === undefined)
    body = (
      <PartError title={t("recur.runs.failed")} error={runs.error} onRetry={() => void runs.refetch()} />
    );
  else if (runs.data.length === 0) body = <p className="page__muted">{t("recur.runs.none")}</p>;
  else {
    body = (
      <ol className="work-runs" aria-label={t("recur.runs")}>
        {runs.data.slice(0, RUNS_SHOWN).map((run) => {
          const late =
            run.scheduledFor !== null && run.startedAt !== null
              ? Math.round((Date.parse(run.startedAt) - Date.parse(run.scheduledFor)) / 60_000)
              : 0;
          return (
            <li key={run.id} className={`work-run work-run--${run.status}`}>
              <Standing badge={RUN_BADGE[run.status]} label={t(`recur.status.${run.status}`)} />
              <time dateTime={run.at}>{when.format(new Date(run.at))}</time>
              {run.trigger !== null && <span className="page__muted">{t(`recur.via.${run.trigger}`)}</span>}
              {run.version !== null && (
                <span className="page__muted">{t("recur.run.version", { n: run.version })}</span>
              )}
              {run.attempt > 1 && (
                <span className="page__muted">{t("recur.run.attempt", { count: run.attempt })}</span>
              )}
              {late >= 2 && <span className="page__muted">{t("recur.run.late", { minutes: late })}</span>}
              {run.status === "queued" && run.notBefore !== null && (
                <span className="page__muted">
                  {t("recur.run.queued", { when: when.format(new Date(run.notBefore)) })}
                </span>
              )}
              {summaryOf(run) !== "" && <p className="work-run__summary">{summaryOf(run)}</p>}
              {run.wouldDo !== null && run.wouldDo.length > 0 && (
                <div className="work-run__would">
                  <h4 className="work-run__would-head">{t("recur.run.wouldDo")}</h4>
                  <ul>
                    {run.wouldDo.map((each, index) => (
                      // The same tool may be recorded twice in a run: its place keeps the two apart.
                      // biome-ignore lint/suspicious/noArrayIndexKey: the list is fixed once the run ends
                      <li key={index}>
                        {each.title}{" "}
                        <span className="page__muted">{t(`recur.run.decision.${each.decision}`)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {run.channelId !== null &&
                (run.threadId !== null ? (
                  <AppLink
                    className="app-link"
                    route="thread"
                    params={{ workspaceId, threadId: run.threadId }}
                  >
                    {t("recur.run.session")}
                  </AppLink>
                ) : (
                  <AppLink
                    className="app-link"
                    route="channel"
                    params={{ workspaceId, channelId: run.channelId }}
                  >
                    {t("recur.run.session")}
                  </AppLink>
                ))}
              {mayEdit && run.trigger !== "test" && !unfinished(run) && (
                <Replay workspaceId={workspaceId} routine={routine} run={run} />
              )}
            </li>
          );
        })}
      </ol>
    );
  }
  return (
    <section className="work-section" aria-label={t("recur.runs")}>
      <h3 className="work-subhead">{t("recur.runs")}</h3>
      {body}
    </section>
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
      size="sm"
      variant="ghost"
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

function Versions({
  workspaceId,
  routine,
  mayEdit,
  actors,
}: {
  workspaceId: string;
  routine: Routine;
  mayEdit: boolean;
  actors: Actors;
}) {
  const t = useMessages("work");
  const versions = useApiQuery("listRoutineVersions", { workspaceId, routineId: routine.id });
  let body: ReactNode;
  if (versions.isPending) body = <PartLoading />;
  else if (versions.isError && versions.data === undefined)
    body = (
      <PartError
        title={t("recur.versions.failed")}
        error={versions.error}
        onRetry={() => void versions.refetch()}
      />
    );
  else
    body = (
      <ol className="work-versions" aria-label={t("recur.versions")}>
        {[...versions.data]
          .sort((a, b) => b.n - a.n)
          .map((version) => (
            <VersionRow
              key={version.n}
              workspaceId={workspaceId}
              routine={routine}
              version={version}
              mayEdit={mayEdit}
              actors={actors}
            />
          ))}
      </ol>
    );
  return (
    <section className="work-section" aria-label={t("recur.versions")}>
      <h3 className="work-subhead">{t("recur.versions")}</h3>
      {body}
    </section>
  );
}

function VersionRow({
  workspaceId,
  routine,
  version,
  mayEdit,
  actors,
}: {
  workspaceId: string;
  routine: Routine;
  version: RoutineVersion;
  mayEdit: boolean;
  actors: Actors;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const ago = useRelativeTime();
  const outcome = useOutcome();
  // The current version the confirmation opened over is the one the restore goes over.
  const [confirming, setConfirming] = useState<number | null>(null);
  const restore = useApiMutation("restoreRoutineVersion", {
    invalidates: () => [
      { method: "listRoutines" as const, args: { workspaceId } },
      { method: "listRoutineVersions" as const, args: { workspaceId, routineId: routine.id } },
    ],
  });
  const current = version.n === routine.version;
  return (
    <li className={current ? "work-version is-current" : "work-version"}>
      <span className="work-version__n">{t("recur.versionN", { n: version.n })}</span>
      {current && <Chip>{t("recur.versions.current")}</Chip>}
      <span className="page__muted">
        {t("recur.versions.by", { who: actors.name(version.author), when: ago(version.createdAt) })}
      </span>
      {version.restoredFrom !== null && (
        <span className="page__muted">{t("recur.versions.restoredFrom", { n: version.restoredFrom })}</span>
      )}
      {mayEdit && !current && (
        <ConfirmDialog
          open={confirming !== null}
          onOpenChange={(open) => setConfirming(open ? routine.version : null)}
          trigger={
            <Button size="sm" variant="ghost">
              {t("recur.versions.restore", { n: version.n })}
            </Button>
          }
          title={t("recur.versions.restoreTitle", { n: version.n })}
          description={t("recur.versions.restoreBody")}
          confirmLabel={t("recur.versions.restore", { n: version.n })}
          cancelLabel={common("action.cancel")}
          confirming={restore.isPending}
          onConfirm={() =>
            restore.mutate(
              {
                workspaceId,
                routineId: routine.id,
                n: String(version.n),
                query: { version: confirming ?? routine.version },
              },
              {
                onSuccess: (saved) => {
                  setConfirming(null);
                  outcome.done(t("recur.versions.restored", { name: saved.name, n: saved.version }));
                },
                onError: (error) => {
                  setConfirming(null);
                  outcome.failed(error);
                },
              },
            )
          }
        />
      )}
    </li>
  );
}

function Webhook({
  workspaceId,
  routine,
  mayEdit,
}: {
  workspaceId: string;
  routine: Routine;
  mayEdit: boolean;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const outcome = useOutcome();
  const [secret, setSecret] = useState<string | null>(null);
  const make = useApiMutation("createRoutineWebhookSecret", {
    invalidates: () => [{ method: "listRoutines", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });
  return (
    <section className="work-section" aria-label={t("recur.webhook")}>
      <h3 className="work-subhead">{t("recur.webhook")}</h3>
      {routine.webhookUrl !== null && <code className="work-code">{routine.webhookUrl}</code>}
      {!routine.webhookHasSecret && <p className="work-note">{t("recur.webhook.noSecret")}</p>}
      {mayEdit && (
        <Button
          size="sm"
          loading={make.isPending}
          onClick={() =>
            make.mutate(
              { workspaceId, routineId: routine.id },
              { onSuccess: (made) => setSecret(made.secret) },
            )
          }
        >
          {t(routine.webhookHasSecret ? "recur.webhook.replace" : "recur.webhook.make")}
        </Button>
      )}
      {secret !== null && (
        <Dialog open onOpenChange={(next) => !next && setSecret(null)}>
          <DialogContent
            title={t("recur.webhook.title")}
            description={t("recur.webhook.once")}
            closeLabel={common("action.close")}
            footer={
              <Button
                variant="primary"
                onClick={() =>
                  void navigator.clipboard.writeText(secret).then(
                    () => outcome.done(t("recur.webhook.copied")),
                    (error: unknown) => outcome.failed(error),
                  )
                }
              >
                {t("recur.webhook.copy")}
              </Button>
            }
          >
            <code className="work-code">{secret}</code>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
