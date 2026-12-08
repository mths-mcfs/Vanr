// The runs of a process, newest first, a page at a time, narrowed to one state. Each opens its own page.
import { useApiQuery } from "@vanr/client/react";
import type { ProcessRun, ProcessRunStatus } from "@vanr/contract";
import { Button, Callout } from "@vanr/ui";
import { useId, useState } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { RUN_STATUSES, RunState, useDateTime } from "./shared.tsx";

export const RUNS_PAGE = 20;

export function RunsPanel({ workspaceId, processId }: { workspaceId: string; processId: string }) {
  const t = useMessages("processes");
  const id = useId();
  const [status, setStatus] = useState<ProcessRunStatus | "">("");
  // Each page is read with the cursor the page before it gave.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  return (
    <section className="processes__runs" aria-label={t("runs.title")}>
      <div className="processes__row">
        <label className="processes__label" htmlFor={`${id}-status`}>
          {t("runs.filter")}
        </label>
        <select
          id={`${id}-status`}
          className="processes__select"
          value={status}
          onChange={(event) => {
            setStatus(RUN_STATUSES.find((each) => each === event.target.value) ?? "");
            setCursors([undefined]);
          }}
        >
          <option value="">{t("runs.filter.all")}</option>
          {RUN_STATUSES.map((each) => (
            <option key={each} value={each}>
              {t(`run.status.${each}`)}
            </option>
          ))}
        </select>
      </div>
      <ul className="processes__run-list" aria-label={t("runs.list")}>
        {cursors.map((cursor, index) => (
          <RunsPage
            key={cursor ?? "first"}
            workspaceId={workspaceId}
            processId={processId}
            status={status}
            cursor={cursor}
            last={index === cursors.length - 1}
            onMore={(next) => setCursors((all) => [...all, next])}
          />
        ))}
      </ul>
    </section>
  );
}

function RunsPage({
  workspaceId,
  processId,
  status,
  cursor,
  last,
  onMore,
}: {
  workspaceId: string;
  processId: string;
  status: ProcessRunStatus | "";
  cursor: string | undefined;
  last: boolean;
  onMore: (cursor: string) => void;
}) {
  const t = useMessages("processes");
  const describe = useErrorMessage("processes");
  const page = useApiQuery("listProcessRuns", {
    workspaceId,
    processId,
    query: {
      limit: RUNS_PAGE,
      ...(status === "" ? {} : { status }),
      ...(cursor === undefined ? {} : { cursor }),
    },
  });
  if (page.isPending) return <li className="page__muted">{t("runs.loading")}</li>;
  if (page.data === undefined)
    return (
      <li>
        <Callout
          tone="danger"
          role="alert"
          actions={<Button onClick={() => void page.refetch()}>{t("runs.retry")}</Button>}
        >
          {describe(page.error)}
        </Callout>
      </li>
    );
  const { runs, nextCursor } = page.data;
  return (
    <>
      {cursor === undefined && runs.length === 0 && <li className="page__muted">{t("runs.none")}</li>}
      {runs.map((run) => (
        <li key={run.id}>
          <RunRow workspaceId={workspaceId} run={run} />
        </li>
      ))}
      {last && nextCursor !== null && (
        <li>
          <Button onClick={() => onMore(nextCursor)}>{t("runs.more")}</Button>
        </li>
      )}
    </>
  );
}

function RunRow({ workspaceId, run }: { workspaceId: string; run: ProcessRun }) {
  const t = useMessages("processes");
  const date = useDateTime();
  return (
    <article className="processes__run" aria-label={t("run.name", { id: run.id })}>
      <AppLink
        className="processes__row-title"
        route="processRun"
        params={{ workspaceId, processId: run.processId, runId: run.id }}
      >
        {t("run.name", { id: run.id })}
      </AppLink>
      <RunState status={run.status} />
      <span className="processes__meta">
        {t(`mode.${run.mode}`)} · {t("row.version", { n: run.version })} · {t(`trigger.${run.trigger}`)} ·{" "}
        {date(run.createdAt)}
      </span>
    </article>
  );
}
