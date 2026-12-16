// Lazy-loaded Base view embedded inside a wiki page. Imports `files.css` on demand so cold-opening
// a wiki page with a ```base block renders tables, boards, lists, galleries, charts, calendars, and
// forms with full Bases styling without pulling `files.css` into pages without embeds.
import "../../../styles/files.css";
import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Base as BaseData, BaseRow, BaseTable, BaseView, BaseViewType } from "@vanr/contract";
import { Button, EmptyState, Icon } from "@vanr/ui";
import {
  CalendarDays,
  ChartColumn,
  ClipboardList,
  ExternalLink,
  LayoutGrid,
  List,
  type LucideIcon,
  SquareKanban,
  Table2,
} from "lucide-react";
import { lazy, Suspense, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { AppLink, useGo } from "../../../app/navigation.tsx";
import { ScreenLoading, useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useActorName } from "../shared.tsx";
import { PAGE, useRows, useSaveRow, useTotals } from "./data.ts";
import { FormView } from "./FormView.tsx";
import { type CellContext, chartOf, type Move, viewName } from "./model.ts";
import { GalleryView, ListView, TableView, type ViewProps } from "./views.tsx";

const BoardView = lazy(() => import("./BoardView.tsx"));
const ChartView = lazy(() => import("./ChartView.tsx"));
const CalendarView = lazy(() => import("./CalendarView.tsx"));

const VIEW_ICON: Partial<Record<BaseViewType, LucideIcon>> = {
  board: SquareKanban,
  list: List,
  gallery: LayoutGrid,
  calendar: CalendarDays,
  chart: ChartColumn,
  form: ClipboardList,
};

const OWN_DATA: ReadonlySet<BaseViewType> = new Set(["calendar", "chart", "form"]);

const isLost = (error: unknown) => isApiError(error) && (error.status === 403 || error.status === 404);

export type EmbeddedBaseViewProps = {
  workspaceId: string;
  baseId: string;
  viewId: string;
  editable: boolean;
  onReconfigure?: () => void;
};

function UnavailableState({
  message,
  editable,
  onReconfigure,
  onRetry,
  openBase,
}: {
  message: string;
  editable: boolean;
  onReconfigure?: () => void;
  onRetry?: () => void;
  openBase?: { workspaceId: string; baseId: string };
}) {
  const t = useMessages("wiki");
  return (
    <div className="wiki-base-embed__state" role="note">
      <p className="wiki-base-embed__message">{message}</p>
      <div className="wiki-base-embed__actions">
        {onRetry !== undefined && (
          <Button size="sm" variant="quiet" onClick={onRetry}>
            {t("baseEmbed.retry")}
          </Button>
        )}
        {openBase !== undefined && (
          <AppLink
            route="base"
            params={openBase}
            className="vr-button vr-button--quiet vr-button--sm wiki-base-embed__open"
          >
            <span>{t("baseEmbed.openBase")}</span>
            <Icon icon={ExternalLink} size="sm" />
          </AppLink>
        )}
        {editable && onReconfigure !== undefined && (
          <Button size="sm" variant="quiet" onClick={onReconfigure}>
            {t("baseEmbed.changeView")}
          </Button>
        )}
      </div>
    </div>
  );
}

export default function EmbeddedBaseView({
  workspaceId,
  baseId,
  viewId,
  editable,
  onReconfigure,
}: EmbeddedBaseViewProps) {
  const t = useMessages("wiki");
  const base = useApiQuery("getBase", { workspaceId, baseId });

  if (base.isPending && base.data === undefined) {
    return (
      <div className="wiki-base-embed__state" role="status">
        <p className="wiki-base-embed__message">{t("baseEmbed.loading")}</p>
      </div>
    );
  }

  if (base.data === undefined || (base.isError && isLost(base.error))) {
    const status = isApiError(base.error) ? base.error.status : undefined;
    if (status === 403) {
      return (
        <UnavailableState
          message={t("baseEmbed.forbidden")}
          editable={editable}
          onReconfigure={onReconfigure}
        />
      );
    }
    if (status === 404) {
      return (
        <UnavailableState
          message={t("baseEmbed.notFound")}
          editable={editable}
          onReconfigure={onReconfigure}
        />
      );
    }
    return (
      <UnavailableState
        message={t("baseEmbed.loadFailed")}
        editable={editable}
        onReconfigure={onReconfigure}
        onRetry={() => void base.refetch()}
      />
    );
  }

  // Strictly match the configured viewId; never silently fall back to `base.data.views[0]`.
  const view = base.data.views.find((each) => each.id === viewId);
  const table = view !== undefined ? base.data.tables.find((each) => each.id === view.tableId) : undefined;
  if (view === undefined || table === undefined) {
    return (
      <UnavailableState
        message={
          base.data.title !== ""
            ? t("baseEmbed.viewMissingNamed", { title: base.data.title })
            : t("baseEmbed.viewMissing")
        }
        editable={editable}
        onReconfigure={onReconfigure}
        openBase={{ workspaceId, baseId: base.data.id }}
      />
    );
  }

  return (
    <LoadedEmbeddedBase
      workspaceId={workspaceId}
      base={base.data}
      view={view}
      table={table}
      editable={editable}
      onReconfigure={onReconfigure}
    />
  );
}

function LoadedEmbeddedBase({
  workspaceId,
  base,
  view,
  table,
  editable,
  onReconfigure,
}: {
  workspaceId: string;
  base: BaseData;
  view: BaseView;
  table: BaseTable;
  editable: boolean;
  onReconfigure?: () => void;
}) {
  const t = useMessages("wiki");
  const filesT = useMessages("files");
  const describe = useErrorMessage("files");
  const { locale } = useLocale();
  const go = useGo();
  const names = useActorName(workspaceId);
  const needsFiles = useMemo(() => table.defs.some((def) => def.type === "file"), [table.defs]);
  const files = useApiQuery("listFiles", { workspaceId }, { enabled: needsFiles });
  const ownData = OWN_DATA.has(view.type);

  const rows = useRows(workspaceId, base, table, view, "", {
    enabled: !ownData,
    limit: PAGE,
  });
  const chart = useMemo(() => chartOf(table, view.config), [table, view.config]);
  const totals = useTotals(workspaceId, base, table, view, "", chart, view.type === "chart");

  const saveRow = useSaveRow(workspaceId, base.id);
  const saveRowRef = useRef(saveRow);
  useLayoutEffect(() => {
    saveRowRef.current = saveRow;
  });

  const rowsStale = useMemo(
    () =>
      (["createBaseTableQuery", "createBaseTableAggregate"] as const).map((method) => ({
        method,
        args: { workspaceId, tableId: table.id },
      })),
    [workspaceId, table.id],
  );

  const newRow = useApiMutation("createBaseTableRow", {
    invalidates: () => rowsStale,
  });
  const createRow = newRow.mutate;
  const addRow = useCallback(
    (props?: Record<string, unknown>) =>
      createRow({
        workspaceId,
        baseId: base.id,
        tableId: table.id,
        body: props === undefined ? {} : { props },
      }),
    [createRow, workspaceId, base.id, table.id],
  );

  const openBase = useCallback(
    () => void go("base", { workspaceId, baseId: base.id }, { search: { view: view.id } }),
    [go, workspaceId, base.id, view.id],
  );
  const onOpen = useCallback(
    (row: BaseRow) =>
      void go("base", { workspaceId, baseId: base.id }, { search: { view: view.id, row: row.id } }),
    [go, workspaceId, base.id, view.id],
  );
  const onSave = useCallback(
    (row: BaseRow, propId: string, value: unknown) =>
      void saveRowRef.current(row, { props: { [propId]: value } }),
    [],
  );
  const onMove = useCallback(
    (row: BaseRow, { position, ...patch }: Move) => void saveRowRef.current(row, patch, { position }),
    [],
  );
  const onEditProperty = useCallback(() => openBase(), [openBase]);

  const all = useMemo(() => rows.data?.pages.flatMap((page) => page.rows) ?? [], [rows.data]);
  const first = rows.data?.pages[0];
  const total = Math.max(first?.total ?? 0, all.length);
  const counts = first !== undefined && first.total > all.length ? first.groups : undefined;
  const linked = useMemo(
    () => Object.assign({}, ...(rows.data?.pages ?? []).map((page) => page.linked ?? {})),
    [rows.data],
  );
  const fileTitles = useMemo(
    () => new Map((files.data ?? []).map((file) => [file.id, file.title])),
    [files.data],
  );
  const context = useMemo<CellContext>(
    () => ({ names, locale, files: (id) => fileTitles.get(id) ?? id, linked }),
    [names, locale, fileTitles, linked],
  );
  const viewTitle = useMemo(() => viewName(view, (type) => filesT(`view.type.${type}`)), [view, filesT]);
  const viewProps = useMemo<ViewProps>(
    () => ({
      workspaceId,
      table,
      view,
      rows: all,
      total,
      counts,
      context,
      relationTargets: base.relationTargets,
      onOpen,
      onSave,
      onMove,
      onNewRow: addRow,
      onEditProperty,
      name: viewTitle,
    }),
    [
      workspaceId,
      table,
      view,
      all,
      total,
      counts,
      context,
      base.relationTargets,
      onOpen,
      onSave,
      onMove,
      addRow,
      onEditProperty,
      viewTitle,
    ],
  );

  const count =
    (view.type === "chart" ? totals.data?.total : ownData ? undefined : rows.data?.pages[0]?.total) ??
    (base.kind === "linked" ? undefined : base.rowCount);

  return (
    <section
      className="wiki-base-embed__card bases"
      aria-label={`${base.title}: ${viewTitle}`}
      data-view-type={view.type}
    >
      <header className="wiki-base-embed__head">
        <div className="wiki-base-embed__title-group">
          <Icon icon={VIEW_ICON[view.type] ?? Table2} size="sm" />
          <span className="wiki-base-embed__title">{base.title}</span>
          <span className="wiki-base-embed__sep" aria-hidden="true">
            /
          </span>
          <span className="wiki-base-embed__view">{viewTitle}</span>
          {count !== undefined && (
            <span className="wiki-base-embed__count">{filesT("bases.rows", { count })}</span>
          )}
        </div>
        <div className="wiki-base-embed__actions">
          {editable && onReconfigure !== undefined && (
            <Button size="sm" variant="quiet" onClick={onReconfigure}>
              {t("baseEmbed.changeView")}
            </Button>
          )}
          <AppLink
            route="base"
            params={{ workspaceId, baseId: base.id }}
            search={{ view: view.id }}
            className="vr-button vr-button--quiet vr-button--sm wiki-base-embed__open"
          >
            <span>{t("baseEmbed.openBase")}</span>
            <Icon icon={ExternalLink} size="sm" />
          </AppLink>
        </div>
      </header>
      <div className="wiki-base-embed__body">
        {newRow.isError && (
          <p className="bases__error" role="alert">
            {describe(newRow.error)}
          </p>
        )}
        {ownData ? (
          <Suspense fallback={<ScreenLoading />}>
            {view.type === "chart" ? (
              <ChartView {...viewProps} chart={chart} totals={totals} />
            ) : view.type === "calendar" ? (
              <CalendarView key={view.id} {...viewProps} base={base} search="" />
            ) : (
              <FormView key={view.id} {...viewProps} base={base} stale={rowsStale} onCheck={openBase} />
            )}
          </Suspense>
        ) : rows.isPending ? (
          <ScreenLoading />
        ) : rows.isError ? (
          <UnavailableState
            message={filesT("base.rowsFailed")}
            editable={editable}
            onReconfigure={onReconfigure}
            onRetry={() => void rows.refetch()}
          />
        ) : all.length === 0 &&
          view.type !== "table" &&
          (view.config.groupBy == null || view.config.groupBy.hideEmpty === true) ? (
          <EmptyState title={filesT("base.empty.title")} description={filesT("base.empty.body")} />
        ) : (
          <>
            {view.type === "board" ? (
              <Suspense fallback={<ScreenLoading />}>
                <BoardView key={view.id} {...viewProps} />
              </Suspense>
            ) : view.type === "list" ? (
              <ListView {...viewProps} />
            ) : view.type === "gallery" ? (
              <GalleryView {...viewProps} />
            ) : (
              <TableView {...viewProps} />
            )}
            {all.length === 0 && view.type === "table" && view.config.groupBy == null && (
              <EmptyState title={filesT("base.empty.title")} description={filesT("base.empty.body")} />
            )}
            {rows.hasNextPage && (
              <Button
                variant="quiet"
                className="bases__more"
                loading={rows.isFetchingNextPage}
                onClick={() => void rows.fetchNextPage()}
              >
                {filesT("base.more")}
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
