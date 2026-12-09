// The workspace's processes, one group per sector: each row says when the process runs and how it last went, and
// "waits for you" when a run stops on a decision. The ones in use or the archived ones, through one compact
// control; a search once the list is long. A new process is made at `?new=1`, offered only to a person who
// manages a sector.
import { useApiQuery } from "@vanr/client/react";
import type { Process, ProcessRun } from "@vanr/contract";
import { Button, Group, Input, Row, type RowValueTone, Screen, Select, SelectItem } from "@vanr/ui";
import { Plus } from "lucide-react";
import { useId, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { NAME_MAX, NewProcess, PageTitle } from "./NewProcess.tsx";
import { useManagedSectors, useSectors } from "./shared.tsx";
import { type ProcessTrigger, readSpec } from "./spec.ts";

const SHELVES = ["live", "archived"] as const;
type Shelf = (typeof SHELVES)[number];
/** The search shows from this many processes on the shelf: below it the whole list fits at a glance. */
const SEARCH_FROM = 8;
/** Runs read per process to find its last live one: a dry run says nothing about how the process goes. */
const RECENT_RUNS = 5;

const ScreenSearch = z.object({
  new: z.literal("1").optional(),
  archived: z.literal("1").optional(),
  /** The sector a new process starts in. */
  sector: z.string().min(1).optional(),
});
const LIST: z.infer<typeof ScreenSearch> = {};

export function ProcessesScreen() {
  const { workspaceId } = useRouteParams("processes");
  return <ProcessesView key={workspaceId} workspaceId={workspaceId} />;
}

function ProcessesView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("processes");
  const search = useSearch(ScreenSearch, LIST);
  const go = useGo();
  const sectors = useSectors(workspaceId);
  const access = useManagedSectors(
    workspaceId,
    sectors.live.map((sector) => sector.id),
  );
  const mayCreate = sectors.live.some((sector) => access.manages(sector.id));
  const toList = () => void go("processes", { workspaceId });

  if (search.new === "1") {
    // Whether the person may make one is known once the sectors and their leads are read.
    if (sectors.query.isPending || !access.settled)
      return (
        <>
          <PageTitle>{t("new.title")}</PageTitle>
          <ScreenLoading />
        </>
      );
    // Anyone who may not make a process and opens the form's address gets the list.
    if (mayCreate) return <NewProcess workspaceId={workspaceId} preset={search.sector} onCancel={toList} />;
  }
  return (
    <ProcessList
      workspaceId={workspaceId}
      shelf={search.archived === "1" ? "archived" : "live"}
      mayCreate={mayCreate}
      sectors={sectors}
    />
  );
}

function ProcessList({
  workspaceId,
  shelf,
  mayCreate,
  sectors,
}: {
  workspaceId: string;
  shelf: Shelf;
  mayCreate: boolean;
  sectors: ReturnType<typeof useSectors>;
}) {
  const t = useMessages("processes");
  const shell = useMessages("shell");
  const go = useGo();
  const [text, setText] = useState("");
  useDocumentTitle(shell("route.processes"));
  const list = useApiQuery("listProcesses", {
    workspaceId,
    query: shelf === "archived" ? { archived: "1" } : {},
  });

  const title = <PageTitle>{shell("route.processes")}</PageTitle>;
  if (list.data === undefined || sectors.query.isPending) {
    return (
      <>
        {title}
        {list.isError ? (
          <ScreenError
            title={t("list.failed")}
            error={list.error}
            onRetry={() => void list.refetch()}
            namespace="processes"
          />
        ) : (
          <ScreenLoading />
        )}
      </>
    );
  }

  // The server lists the archived ones with the rest when asked for them; the shelf shows one kind.
  const onShelf = list.data.filter((process) => (shelf === "archived") === (process.status === "archived"));
  const searchable = onShelf.length >= SEARCH_FROM || text !== "";
  const needle = searchable ? text.trim().toLocaleLowerCase() : "";
  const shown = onShelf.filter(
    (process) =>
      needle === "" ||
      [process.name, process.description, sectors.name(process.sectorId)]
        .join("\n")
        .toLocaleLowerCase()
        .includes(needle),
  );
  const groups = bySector(
    shown,
    (sectors.query.data ?? []).map((sector) => sector.id),
  );

  return (
    <Screen className="processes-list">
      {title}
      <div className="processes-list__bar">
        <Select
          className="processes-list__shelf"
          aria-label={t("list.shelf")}
          value={shelf}
          onValueChange={(value) =>
            void go("processes", { workspaceId }, { search: value === "archived" ? { archived: "1" } : {} })
          }
        >
          {SHELVES.map((each) => (
            <SelectItem key={each} value={each}>
              {t(`list.shelf.${each}`)}
            </SelectItem>
          ))}
        </Select>
        {searchable && (
          <Input
            type="search"
            className="processes-list__search"
            aria-label={t("list.search")}
            placeholder={t("list.search")}
            value={text}
            maxLength={NAME_MAX}
            onChange={(event) => setText(event.target.value)}
          />
        )}
        {mayCreate && (
          <Button
            variant="primary"
            className="processes-list__new"
            icon={<Plus size={16} aria-hidden="true" />}
            onClick={() => void go("processes", { workspaceId }, { search: { new: "1" } })}
          >
            {t("list.new")}
          </Button>
        )}
      </div>
      {onShelf.length === 0 ? (
        <p className="processes__note processes-list__note">
          {shelf === "archived"
            ? t("list.empty.archived")
            : t(mayCreate ? "list.empty.creator" : "list.empty.member")}
        </p>
      ) : shown.length === 0 ? (
        <p className="processes__note processes-list__note">{t("list.noMatch")}</p>
      ) : (
        groups.map(([sectorId, processes]) => (
          <Group key={sectorId} label={sectors.name(sectorId)} list>
            {processes.map((process) => (
              <ProcessRow key={process.id} workspaceId={workspaceId} process={process} />
            ))}
          </Group>
        ))
      )}
    </Screen>
  );
}

/** The processes by sector, the sectors in the order the workspace lists them and any other after them. */
function bySector(processes: readonly Process[], order: readonly string[]): [string, Process[]][] {
  const groups = new Map<string, Process[]>(order.map((sectorId) => [sectorId, []]));
  for (const process of processes) {
    const group = groups.get(process.sectorId);
    if (group === undefined) groups.set(process.sectorId, [process]);
    else group.push(process);
  }
  return [...groups].filter(([, each]) => each.length > 0);
}

/**
 * A process as one row: its name, when it runs, and how it stands. The list does not carry the published
 * triggers nor the runs, so each published process reads its version and its last runs.
 */
function ProcessRow({ workspaceId, process }: { workspaceId: string; process: Process }) {
  const published = process.version;
  const version = useApiQuery(
    "getProcessVersion",
    published === null ? undefined : { workspaceId, processId: process.id, n: String(published) },
    { enabled: published !== null },
  );
  const runs = useApiQuery(
    "listProcessRuns",
    published === null ? undefined : { workspaceId, processId: process.id, query: { limit: RECENT_RUNS } },
    { enabled: published !== null },
  );
  const detail = useWhenItRuns(process, version.data?.spec);
  const state = useStanding(process, runs.data?.runs);
  // The link is named by the process alone; when it runs and how it stands describe it.
  const id = useId();
  const described = [detail !== "" && `${id}-detail`, state !== undefined && `${id}-value`].filter(Boolean);
  return (
    <Row
      title={<span id={`${id}-title`}>{process.name}</span>}
      detail={<span id={`${id}-detail`}>{detail}</span>}
      {...(state !== undefined && {
        value: <span id={`${id}-value`}>{state.text}</span>,
        valueTone: state.tone,
      })}
      link={
        <AppLink
          route="process"
          params={{ workspaceId, processId: process.id }}
          aria-labelledby={`${id}-title`}
          {...(described.length > 0 && { "aria-describedby": described.join(" ") })}
        />
      }
    />
  );
}

/**
 * The middle of a row: what the value beside it does not already say. Why a paused process was held, when someone
 * gave a reason (a pause from the screens gives none); otherwise when it runs, from its published version, or from
 * its draft before the first publish.
 */
function useWhenItRuns(process: Process, published: unknown): string {
  const t = useMessages("processes");
  if (process.status === "paused" && process.pausedReason !== null && process.pausedReason.trim() !== "")
    return process.pausedReason;
  const trigger = (each: ProcessTrigger) =>
    each.kind === "event" ? t("row.when.event", { event: each.event }) : t(`row.when.${each.kind}`);
  const spec = readSpec(process.version === null ? process.draftSpec : published);
  return (spec?.triggers ?? []).map(trigger).join(" · ");
}

/** How the process stands: a run waiting on a decision first, then held or unpublished, then its last run. */
function useStanding(
  process: Process,
  runs: readonly ProcessRun[] | undefined,
): { text: string; tone: RowValueTone } | undefined {
  const t = useMessages("processes");
  const when = useRelativeTime();
  const muted = (text: string) => ({ text, tone: "muted" as const });
  const live = runs?.filter((run) => run.mode === "live");
  if (live?.some((run) => run.status === "waiting" && run.wait?.kind === "decision"))
    return { text: t("row.last.decision"), tone: "decision" };
  if (process.status === "paused") return muted(t("row.state.paused"));
  if (process.version === null) return muted(t("row.state.draft"));
  if (live === undefined) return undefined;
  const last = live[0];
  if (last === undefined) return muted(t("row.last.none"));
  const at = when(last.finishedAt ?? last.createdAt);
  switch (last.status) {
    case "queued":
    case "running":
      return muted(t("row.last.running"));
    case "waiting":
      return muted(t("row.last.waiting"));
    case "paused":
      return muted(t("row.last.paused"));
    case "succeeded":
      return muted(t("row.last.succeeded", { when: at }));
    case "failed":
      return muted(t("row.last.failed", { when: at }));
    case "canceled":
      return muted(t("row.last.canceled", { when: at }));
  }
}
