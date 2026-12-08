// The sector's processes: each with its state and the version new runs start with. Whoever runs the
// sector pauses or resumes one from here; building and running them happens on the processes' own pages.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Process } from "@vanr/contract";
import { Button, Callout, Chip, EmptyState, StatusBadge } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { SectorTabProps } from "./access.ts";
import { TabState } from "./TabState.tsx";

export function ProcessesTab({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const list = useApiQuery("listProcesses", { workspaceId, query: { sectorId: sector.id } });
  const all = (
    <AppLink route="processes" params={{ workspaceId }}>
      {t("processes.all")}
    </AppLink>
  );
  return (
    <section className="sector-tab" aria-label={t("tab.processes")}>
      <div className="sector-tab__head">
        <p className="sector-tab__intro">{t("processes.intro")}</p>
        {all}
      </div>
      <TabState query={list} failed={t("processes.failed")}>
        {(processes) =>
          processes.length === 0 ? (
            <EmptyState
              title={t("processes.empty.title")}
              description={t("processes.empty.body")}
              action={all}
            />
          ) : (
            <ul className="sector-rows" aria-label={t("tab.processes")}>
              {processes.map((process) => (
                <li key={process.id}>
                  <ProcessRow workspaceId={workspaceId} process={process} canSteer={access.manage} />
                </li>
              ))}
            </ul>
          )
        }
      </TabState>
    </section>
  );
}

function ProcessRow({
  workspaceId,
  process,
  canSteer,
}: {
  workspaceId: string;
  process: Process;
  canSteer: boolean;
}) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const changed = () => [
    { method: "listProcesses" as const, args: { workspaceId } },
    { method: "getProcess" as const, args: { workspaceId, processId: process.id } },
  ];
  const pause = useApiMutation("pauseProcess", { invalidates: changed });
  const resume = useApiMutation("resumeProcess", { invalidates: changed });
  const busy = pause.isPending || resume.isPending;
  const error = pause.error ?? resume.error;
  return (
    <article className="sector-row" aria-label={process.name}>
      <div className="sector-row__main">
        <AppLink
          className="sector-row__title"
          route="process"
          params={{ workspaceId, processId: process.id }}
        >
          {process.name}
        </AppLink>
        {process.description !== "" && <p className="sector-row__detail">{process.description}</p>}
        {process.status === "paused" && process.pausedReason !== null && (
          <p className="sector-row__detail">{t("processes.pausedFor", { reason: process.pausedReason })}</p>
        )}
        {error !== null && <Callout tone="danger">{describe(error)}</Callout>}
      </div>
      <div className="sector-row__side">
        <ProcessStatus process={process} />
        <Chip>
          {process.version === null
            ? t("processes.unpublished")
            : t("processes.version", { version: process.version })}
        </Chip>
        {canSteer && process.status === "active" && (
          <Button
            size="sm"
            loading={busy}
            onClick={() => pause.mutate({ workspaceId, processId: process.id, body: {} })}
          >
            {t("processes.pause")}
          </Button>
        )}
        {canSteer && process.status === "paused" && (
          <Button
            size="sm"
            loading={busy}
            onClick={() => resume.mutate({ workspaceId, processId: process.id })}
          >
            {t("processes.resume")}
          </Button>
        )}
      </div>
    </article>
  );
}

function ProcessStatus({ process }: { process: Process }) {
  const t = useMessages("sectors");
  switch (process.status) {
    case "active":
      return <StatusBadge status="running" label={t("processes.status.active")} />;
    case "paused":
      return <StatusBadge status="paused" label={t("processes.status.paused")} />;
    case "draft":
      return <Chip>{t("processes.status.draft")}</Chip>;
    case "archived":
      return <Chip>{t("processes.status.archived")}</Chip>;
  }
}
