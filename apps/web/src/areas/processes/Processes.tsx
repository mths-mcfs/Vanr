// The workspace's processes: the live ones or the archived ones, narrowed to a sector or by words. Each row says
// its sector, its state and the version runs start with. A new process starts blank or from plain words, offered
// only to a person who manages a sector.
import { useApiQuery } from "@vanr/client/react";
import type { Process } from "@vanr/contract";
import { Button, EmptyState, Field, Input, Tabs, TabsList, TabsTrigger } from "@vanr/ui";
import { Plus } from "lucide-react";
import { useId, useState } from "react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { NAME_MAX, NewProcessDialog } from "./NewProcess.tsx";
import { ProcessState, useManagedSectors, useSectors } from "./shared.tsx";

const SHELVES = ["live", "archived"] as const;
type Shelf = (typeof SHELVES)[number];

export function ProcessesScreen() {
  const { workspaceId } = useRouteParams("processes");
  return <ProcessesView key={workspaceId} workspaceId={workspaceId} />;
}

function ProcessesView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("processes");
  const shell = useMessages("shell");
  const id = useId();
  const sectors = useSectors(workspaceId);
  const access = useManagedSectors(
    workspaceId,
    sectors.live.map((sector) => sector.id),
  );
  const mayCreate = sectors.live.some((sector) => access.manages(sector.id));
  const [shelf, setShelf] = useState<Shelf>("live");
  const [sectorId, setSectorId] = useState("");
  const [text, setText] = useState("");
  const [creating, setCreating] = useState(false);
  useDocumentTitle(shell("route.processes"));
  const list = useApiQuery("listProcesses", {
    workspaceId,
    query: {
      ...(sectorId === "" ? {} : { sectorId }),
      ...(shelf === "archived" ? { archived: "1" as const } : {}),
    },
  });

  const start = mayCreate ? (
    <Button variant="primary" icon={<Plus size={16} />} onClick={() => setCreating(true)}>
      {t("list.new")}
    </Button>
  ) : undefined;
  const needle = text.trim().toLocaleLowerCase();
  const matches = (process: Process) =>
    needle === "" ||
    [process.name, process.description, sectors.name(process.sectorId)]
      .join("\n")
      .toLocaleLowerCase()
      .includes(needle);
  // The server lists the archived ones with the rest when asked for them; the shelf shows one kind.
  const onShelf = (process: Process) => (shelf === "archived") === (process.status === "archived");
  const shown = (list.data ?? []).filter((process) => onShelf(process) && matches(process));

  return (
    <div className="page page--wide processes">
      <header className="processes__head">
        <div className="processes__lead">
          <h1 className="page__title">{shell("route.processes")}</h1>
          <p className="page__muted">{t("list.intro")}</p>
        </div>
        {start}
      </header>
      <div className="processes__tools">
        <Field label={t("list.search")} className="processes__search">
          <Input
            type="search"
            value={text}
            maxLength={NAME_MAX}
            onChange={(event) => setText(event.target.value)}
          />
        </Field>
        <Field label={t("list.sector")} controlId={`${id}-sector`}>
          <select
            id={`${id}-sector`}
            className="processes__select"
            value={sectorId}
            onChange={(event) => setSectorId(event.target.value)}
          >
            <option value="">{t("list.sector.all")}</option>
            {sectors.live.map((sector) => (
              <option key={sector.id} value={sector.id}>
                {sector.name}
              </option>
            ))}
          </select>
        </Field>
        <Tabs
          value={shelf}
          onValueChange={(value) => setShelf(SHELVES.find((each) => each === value) ?? "live")}
        >
          <TabsList aria-label={t("list.shelf")}>
            {SHELVES.map((each) => (
              <TabsTrigger key={each} value={each}>
                {t(`list.shelf.${each}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      {list.isPending ? (
        <ScreenLoading />
      ) : list.isError && list.data === undefined ? (
        <ScreenError
          title={t("list.failed")}
          error={list.error}
          onRetry={() => void list.refetch()}
          namespace="processes"
        />
      ) : (list.data ?? []).length === 0 && needle === "" && sectorId === "" && shelf === "live" ? (
        <EmptyState
          className="page__narrow"
          title={t("list.empty.title")}
          description={t("list.empty.body")}
          action={start}
        />
      ) : shown.length === 0 ? (
        <p className="processes__note">{t("list.noMatch")}</p>
      ) : (
        <ul className="processes__list" aria-label={t(`list.shelf.${shelf}`)}>
          {shown.map((process) => (
            <li key={process.id}>
              <ProcessRow
                workspaceId={workspaceId}
                process={process}
                sector={sectors.name(process.sectorId)}
              />
            </li>
          ))}
        </ul>
      )}
      {creating && mayCreate && (
        <NewProcessDialog
          workspaceId={workspaceId}
          sectorId={sectorId === "" ? undefined : sectorId}
          onClose={() => setCreating(false)}
        />
      )}
    </div>
  );
}

function ProcessRow({
  workspaceId,
  process,
  sector,
}: {
  workspaceId: string;
  process: Process;
  sector: string;
}) {
  const t = useMessages("processes");
  const when = useRelativeTime();
  return (
    <article className="processes__row-card" aria-label={process.name}>
      <div className="processes__row-head">
        <AppLink
          className="processes__row-title"
          route="process"
          params={{ workspaceId, processId: process.id }}
        >
          {process.name}
        </AppLink>
        <ProcessState process={process} />
      </div>
      {process.description !== "" && <p className="processes__row-text">{process.description}</p>}
      <p className="processes__meta">
        {sector} ·{" "}
        {process.version === null ? t("row.unpublished") : t("row.version", { n: process.version })}
        {process.draftSpec !== null && process.version !== null && ` · ${t("row.draft")}`} ·{" "}
        {t("row.updated", { when: when(process.updatedAt) })}
      </p>
      {process.status === "paused" && process.pausedReason !== null && (
        <p className="processes__row-text">{t("row.paused", { reason: process.pausedReason })}</p>
      )}
    </article>
  );
}
