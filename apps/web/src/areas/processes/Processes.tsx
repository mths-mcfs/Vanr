import type { ResultOf } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import type { ProcessRun } from "@vanr/contract";
import { processTriggerSchema } from "@vanr/core/process-spec";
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
type ProcessListItem = ResultOf<"listProcesses">[number];
const triggersSchema = z.array(processTriggerSchema);
const SEARCH_FROM = 8;
const RECENT_RUNS = 5;

const ScreenSearch = z.object({
  new: z.literal("1").optional(),
  archived: z.literal("1").optional(),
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
    if (sectors.query.isPending || !access.settled)
      return (
        <>
          <PageTitle>{t("new.title")}</PageTitle>
          <ScreenLoading />
        </>
      );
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

function bySector(
  processes: readonly ProcessListItem[],
  order: readonly string[],
): [string, ProcessListItem[]][] {
  const groups = new Map<string, ProcessListItem[]>(order.map((sectorId) => [sectorId, []]));
  for (const process of processes) {
    const group = groups.get(process.sectorId);
    if (group === undefined) groups.set(process.sectorId, [process]);
    else group.push(process);
  }
  return [...groups].filter(([, each]) => each.length > 0);
}

function ProcessRow({ workspaceId, process }: { workspaceId: string; process: ProcessListItem }) {
  const published = process.version;
  const needVersion = process.publishedTriggers === undefined && published !== null;
  const needRuns = process.lastRunSummary === undefined && published !== null;
  const version = useApiQuery(
    "getProcessVersion",
    needVersion ? { workspaceId, processId: process.id, n: String(published) } : undefined,
    { enabled: needVersion },
  );
  const runs = useApiQuery(
    "listProcessRuns",
    needRuns ? { workspaceId, processId: process.id, query: { limit: RECENT_RUNS } } : undefined,
    { enabled: needRuns },
  );
  const detail = useWhenItRuns(process, version.data?.spec);
  const state = useStanding(process, runs.data?.runs);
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

function useWhenItRuns(process: ProcessListItem, published: unknown): string {
  const t = useMessages("processes");
  if (process.status === "paused" && process.pausedReason !== null && process.pausedReason.trim() !== "")
    return process.pausedReason;
  const trigger = (each: ProcessTrigger) =>
    each.kind === "event" ? t("row.when.event", { event: each.event }) : t(`row.when.${each.kind}`);
  if (process.version === null) return (readSpec(process.draftSpec)?.triggers ?? []).map(trigger).join(" · ");
  if (process.publishedTriggers !== undefined) {
    const parsed = triggersSchema.safeParse(process.publishedTriggers);
    return (parsed.success ? parsed.data : []).map(trigger).join(" · ");
  }
  return (readSpec(published)?.triggers ?? []).map(trigger).join(" · ");
}

function useStanding(
  process: ProcessListItem,
  runs: readonly ProcessRun[] | undefined,
): { text: string; tone: RowValueTone } | undefined {
  const t = useMessages("processes");
  const when = useRelativeTime();
  const muted = (text: string) => ({ text, tone: "muted" as const });
  const summary =
    process.lastRunSummary !== undefined
      ? {
          hasDecision: process.lastRunSummary.waitingDecisionCount > 0,
          lastRun: process.lastRunSummary.lastRun,
        }
      : runs === undefined
        ? undefined
        : {
            hasDecision: runs.some(
              (run) => run.mode === "live" && run.status === "waiting" && run.wait?.kind === "decision",
            ),
            lastRun: runs.find((run) => run.mode === "live") ?? null,
          };
  if (summary?.hasDecision) return { text: t("row.last.decision"), tone: "decision" };
  if (process.status === "paused") return muted(t("row.state.paused"));
  if (process.version === null) return muted(t("row.state.draft"));
  if (summary === undefined) return undefined;
  if (summary.lastRun === null) return muted(t("row.last.none"));
  const at = when(summary.lastRun.finishedAt ?? summary.lastRun.createdAt);
  switch (summary.lastRun.status) {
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
