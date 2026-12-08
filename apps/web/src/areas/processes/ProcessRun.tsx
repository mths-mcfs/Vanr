// One run of a process: how it started and where it stands, what it was given and what it gave back, then each
// step in order with how long it took and what it made, and the decision a waiting step is waiting on. A run that
// has not ended can be canceled and a paused one asked to go on, by a lead of its sector or a workspace admin.
import { type KeyPrefix, useApiMutation, useApiQuery } from "@vanr/client/react";
import type { ProcessRun, ProcessRunStep } from "@vanr/contract";
import { Button, Callout, ConfirmDialog } from "@vanr/ui";
import { useState } from "react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { WouldDoTable } from "./Simulate.tsx";
import {
  JsonView,
  RunState,
  runOpen,
  useDateTime,
  useDuration,
  useManagedSectors,
  useOutcome,
} from "./shared.tsx";
import { STEP_KINDS } from "./spec.ts";

export function ProcessRunScreen() {
  const { workspaceId, processId, runId } = useRouteParams("processRun");
  return (
    <RunView key={`${workspaceId}/${runId}`} workspaceId={workspaceId} processId={processId} runId={runId} />
  );
}

function RunView({
  workspaceId,
  processId,
  runId,
}: {
  workspaceId: string;
  processId: string;
  runId: string;
}) {
  const t = useMessages("processes");
  const shell = useMessages("shell");
  const common = useMessages("common");
  const date = useDateTime();
  const outcome = useOutcome(workspaceId, processId);
  const args = { workspaceId, processId, runId };
  const process = useApiQuery("getProcess", { workspaceId, processId });
  const query = useApiQuery("getProcessRun", args);
  const steps = useApiQuery("listProcessRunSteps", args);
  const reads = (): KeyPrefix[] => [
    { method: "getProcessRun", args },
    { method: "listProcessRunSteps", args },
    { method: "listProcessRuns", args: { workspaceId, processId } },
  ];
  const cancel = useApiMutation("cancelProcessRun", { invalidates: reads });
  const resume = useApiMutation("resumeProcessRun", { invalidates: reads });
  const [canceling, setCanceling] = useState(false);
  const access = useManagedSectors(workspaceId, query.data === undefined ? [] : [query.data.sectorId]);
  useDocumentTitle(t("run.name", { id: runId }));

  if (query.isPending) return <ScreenLoading />;
  if (query.data === undefined)
    return (
      <div className="page">
        <h1 className="page__title">{t("run.name", { id: runId })}</h1>
        <ScreenError
          title={t("run.failed")}
          error={query.error}
          onRetry={() => void query.refetch()}
          namespace="processes"
        />
      </div>
    );
  const run = query.data;
  const manage = access.manages(run.sectorId);

  return (
    <div className="page page--wide processes processes--run">
      <nav className="processes__crumbs" aria-label={t("process.crumbs")}>
        <AppLink route="processes" params={{ workspaceId }}>
          {shell("route.processes")}
        </AppLink>
        <span aria-hidden="true"> / </span>
        <AppLink route="process" params={{ workspaceId, processId }}>
          {process.data?.name ?? t("run.process")}
        </AppLink>
      </nav>
      <header className="processes__head">
        <div className="processes__lead">
          <h1 className="page__title">{t("run.name", { id: run.id })}</h1>
          <p className="processes__meta">
            <RunState status={run.status} /> · {t(`mode.${run.mode}`)} ·{" "}
            {t("row.version", { n: run.version })} · {t(`trigger.${run.trigger}`)}
          </p>
        </div>
        <div className="processes__actions" role="toolbar" aria-label={t("run.actions")}>
          {manage && run.status === "paused" && (
            <Button
              variant="primary"
              loading={resume.isPending}
              onClick={() =>
                resume.mutate(args, {
                  onSuccess: () => outcome.done(t("run.resumed")),
                  onError: outcome.failed,
                })
              }
            >
              {t("run.resume")}
            </Button>
          )}
          {manage && runOpen(run.status) && (
            <Button variant="danger" onClick={() => setCanceling(true)}>
              {t("run.cancel")}
            </Button>
          )}
        </div>
      </header>

      <RunFacts workspaceId={workspaceId} run={run} date={date} />

      <section className="processes__card" aria-label={t("run.steps")}>
        <h2 className="processes__card-title">{t("run.steps")}</h2>
        {steps.data === undefined ? (
          steps.isError ? (
            <Callout tone="danger" role="alert">
              {outcome.describe(steps.error)}
            </Callout>
          ) : (
            <p className="page__muted">{t("runs.loading")}</p>
          )
        ) : steps.data.length === 0 ? (
          <p className="page__muted">{t("run.steps.none")}</p>
        ) : (
          <ol className="processes__timeline" aria-label={t("run.steps")}>
            {steps.data.map((step) => (
              <li key={step.id}>
                <StepRow workspaceId={workspaceId} step={step} />
              </li>
            ))}
          </ol>
        )}
      </section>

      <ConfirmDialog
        open={canceling}
        onOpenChange={setCanceling}
        tone="danger"
        title={t("run.cancel.title")}
        description={t("run.cancel.body")}
        confirmLabel={t("run.cancel")}
        cancelLabel={common("action.cancel")}
        confirming={cancel.isPending}
        onConfirm={() =>
          cancel.mutate(args, {
            onSuccess: () => {
              outcome.done(t("run.canceled"));
              setCanceling(false);
            },
            onError: (error) => {
              outcome.failed(error);
              setCanceling(false);
            },
          })
        }
      />
    </div>
  );
}

function RunFacts({
  workspaceId,
  run,
  date,
}: {
  workspaceId: string;
  run: ProcessRun;
  date: (iso: string) => string;
}) {
  const t = useMessages("processes");
  return (
    <section className="processes__card" aria-label={t("run.facts")}>
      <dl className="processes__facts">
        <dt>{t("run.created")}</dt>
        <dd>{date(run.createdAt)}</dd>
        {run.startedAt !== null && (
          <>
            <dt>{t("run.started")}</dt>
            <dd>{date(run.startedAt)}</dd>
          </>
        )}
        {run.finishedAt !== null && (
          <>
            <dt>{t("run.finished")}</dt>
            <dd>{date(run.finishedAt)}</dd>
          </>
        )}
        <dt>{t("run.cost")}</dt>
        <dd>{t("run.costValue", { cost: run.costUsd.toFixed(4) })}</dd>
      </dl>
      {run.wait !== null && (
        <Callout tone="decision" title={t("run.waiting")}>
          {run.wait.kind === "decision" ? (
            <AppLink route="decision" params={{ workspaceId, decisionId: run.wait.decisionItemId }}>
              {t("run.wait.decision")}
            </AppLink>
          ) : run.wait.kind === "event" ? (
            t("run.wait.event", { event: run.wait.eventType })
          ) : (
            t("run.wait.until", { when: date(run.wait.until) })
          )}
        </Callout>
      )}
      {run.error !== null && (
        <Callout tone="danger" title={t("run.error")}>
          {run.errorCode !== null && <code>{run.errorCode}</code>} {run.error}
        </Callout>
      )}
      <h3 className="processes__card-title">{t("run.input")}</h3>
      <JsonView value={run.input} label={t("run.input")} />
      {run.output !== null && (
        <>
          <h3 className="processes__card-title">{t("run.output")}</h3>
          <JsonView value={run.output} label={t("run.output")} />
        </>
      )}
      {run.wouldDo !== null && (
        <>
          <h3 className="processes__card-title">{t("sim.wouldDo")}</h3>
          {run.wouldDo.length === 0 ? (
            <p className="page__muted">{t("sim.wouldDo.none")}</p>
          ) : (
            <WouldDoTable writes={run.wouldDo} />
          )}
        </>
      )}
    </section>
  );
}

function StepRow({ workspaceId, step }: { workspaceId: string; step: ProcessRunStep }) {
  const t = useMessages("processes");
  const duration = useDuration();
  const kind = STEP_KINDS.find((each) => each === step.kind);
  const took =
    step.startedAt !== null && step.finishedAt !== null
      ? Date.parse(step.finishedAt) - Date.parse(step.startedAt)
      : null;
  return (
    <article className="processes__timeline-item" data-status={step.status} aria-label={step.stepId}>
      <p>
        <span className="processes__timeline-name">{step.stepId}</span>{" "}
        <span className="processes__kind">{kind === undefined ? step.kind : t(`kind.${kind}`)}</span>{" "}
        <span className="processes__timeline-status">{t(`step.status.${step.status}`)}</span>
        {step.attempt > 1 && (
          <span className="processes__meta"> · {t("step.attempt", { n: step.attempt })}</span>
        )}
        {took !== null && <span className="processes__meta"> · {duration(took)}</span>}
      </p>
      {step.decisionItemId !== null && (
        <AppLink route="decision" params={{ workspaceId, decisionId: step.decisionItemId }}>
          {step.status === "waiting" ? t("step.decision.waiting") : t("step.decision")}
        </AppLink>
      )}
      {step.error !== null && <p className="processes__error">{step.error}</p>}
      {step.output !== null && (
        <details>
          <summary>{t("step.output")}</summary>
          <JsonView value={step.output} label={t("step.outputOf", { step: step.stepId })} />
        </details>
      )}
    </article>
  );
}
