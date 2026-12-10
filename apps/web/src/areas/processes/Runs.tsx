// The runs of a process, a sub-view: one group of rows, newest first, a page at a time, narrowed to one state.
// Each row opens the run's own page.
import { useApiQuery } from "@vanr/client/react";
import type { ProcessRun, ProcessRunStatus } from "@vanr/contract";
import { Button, Group, GroupActions, GroupLabel, Row } from "@vanr/ui";
import { useId, useState } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { RUN_STATUSES, useDateTime } from "./shared.tsx";

export const RUNS_PAGE = 20;

export function RunsPanel({ workspaceId, processId }: { workspaceId: string; processId: string }) {
  const t = useMessages("processes");
  const id = useId();
  const [status, setStatus] = useState<ProcessRunStatus | "">("");
  // Each page is read with the cursor the page before it gave.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  return (
    <section className="processes__runs" aria-label={t("runs.title")}>
      <div className="processes__runs-head">
        <GroupLabel>{t("runs.title")}</GroupLabel>
        <label className="vr-visually-hidden" htmlFor={`${id}-status`}>
          {t("runs.filter")}
        </label>
        <select
          id={`${id}-status`}
          className="processes__select processes__select--quiet"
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
      <Group list aria-label={t("runs.list")}>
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
      </Group>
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
  if (page.isPending) return <li className="processes__field-row processes__hint">{t("runs.loading")}</li>;
  if (page.data === undefined)
    return (
      <>
        <li className="processes__field-row processes__error" role="alert">
          {describe(page.error)}
        </li>
        <GroupActions>
          <Button variant="quiet" onClick={() => void page.refetch()}>
            {t("runs.retry")}
          </Button>
        </GroupActions>
      </>
    );
  const { runs, nextCursor } = page.data;
  return (
    <>
      {cursor === undefined && runs.length === 0 && (
        <li className="processes__field-row processes__hint">{t("runs.none")}</li>
      )}
      {runs.map((run) => (
        <RunRow key={run.id} workspaceId={workspaceId} run={run} />
      ))}
      {last && nextCursor !== null && (
        <GroupActions>
          <Button variant="quiet" onClick={() => onMore(nextCursor)}>
            {t("runs.more")}
          </Button>
        </GroupActions>
      )}
    </>
  );
}

function RunRow({ workspaceId, run }: { workspaceId: string; run: ProcessRun }) {
  const t = useMessages("processes");
  const date = useDateTime();
  return (
    <Row
      title={date(run.createdAt)}
      detail={`${t(`mode.${run.mode}`)} · ${t("row.version", { n: run.version })} · ${t(`trigger.${run.trigger}`)}`}
      value={t(`run.status.${run.status}`)}
      valueTone={run.status === "waiting" ? "decision" : run.status === "failed" ? "strong" : "muted"}
      link={<AppLink route="processRun" params={{ workspaceId, processId: run.processId, runId: run.id }} />}
    />
  );
}
