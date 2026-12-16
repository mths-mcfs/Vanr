// A base: its title, a switch between its views, what the open view shows (filter, sort, group, visible
// properties, in drawers opened from the "more" menu), its rows in the view's shape and the row open
// beside it (`?row=`). A change to a view shows at once and is then saved for everyone; a change to the
// properties saves the table's schema.
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { isApiError } from "@vanr/client";
import { queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type {
  Base as BaseData,
  BasePropDef,
  BaseRow,
  BaseTable,
  BaseView,
  BaseViewConfig,
  BaseViewType,
} from "@vanr/contract";
import {
  Button,
  Callout,
  ConfirmDialog,
  EmptyState,
  Icon,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Screen,
  useToast,
} from "@vanr/ui";
import {
  BarChart3,
  CalendarDays,
  ChartColumn,
  ChevronDown,
  ClipboardList,
  Download,
  FileSpreadsheet,
  FoldHorizontal,
  LayoutGrid,
  List,
  type LucideIcon,
  Plus,
  SquareKanban,
  Table2,
  Trash2,
  UnfoldHorizontal,
  Upload,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../../app/screens.tsx";
import { DOCKED_SIDEBAR_QUERY, useFrameLayout, useMediaQuery } from "../../../frame/hooks.ts";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { href } from "../../../routes.ts";
import { TITLE_MAX, useActorName, useRefetch } from "../shared.tsx";
import { MoreMenu, ScreenBar } from "./bar.tsx";
import { downloadBlob, downloadText, PAGE, useRows, useSaveRow, useTotals } from "./data.ts";
import { FormView } from "./FormView.tsx";
import { type CellContext, chartOf, flatFilter, isDated, type Move, viewName } from "./model.ts";
import { PropertyDialog } from "./PropertyDialog.tsx";
import { RowPanel } from "./Row.tsx";
import { type Panel, panelsOf, useFilterSummary, ViewPanel } from "./toolbar.tsx";
import { GalleryView, ListView, TableView, type ViewProps } from "./views.tsx";

// Each brings a library of its own, so it loads with the first view that needs it.
const BoardView = lazy(() => import("./BoardView.tsx"));
const ChartView = lazy(() => import("./ChartView.tsx"));
const CalendarView = lazy(() => import("./CalendarView.tsx"));
const BiQueryPanel = lazy(() => import("./BiQueryPanel.tsx"));

const VIEW_TYPES: readonly BaseViewType[] = [
  "table",
  "board",
  "list",
  "gallery",
  "calendar",
  "chart",
  "form",
];
/** A timeline has no screen yet, and shows as the grid. */
const VIEW_ICON: Partial<Record<BaseViewType, LucideIcon>> = {
  board: SquareKanban,
  list: List,
  gallery: LayoutGrid,
  calendar: CalendarDays,
  chart: ChartColumn,
  form: ClipboardList,
};
/** The views that don't show the rows page by page: they ask for what they show, or for nothing. */
const OWN_DATA: ReadonlySet<BaseViewType> = new Set(["calendar", "chart", "form"]);
const BaseAddress = z.object({ view: z.string().min(1).optional(), row: z.string().min(1).optional() });
type BaseAddress = z.infer<typeof BaseAddress>;
const EMPTY: BaseAddress = {};

const isLost = (error: unknown) => isApiError(error) && (error.status === 403 || error.status === 404);

export function BaseScreen() {
  const t = useMessages("files");
  const { workspaceId, baseId } = useRouteParams("base");
  const address = useSearch(BaseAddress, EMPTY);
  const base = useApiQuery("getBase", { workspaceId, baseId });
  useDocumentTitle(base.data?.title ?? t("bases.title"));
  if (base.isPending && base.data === undefined) {
    return (
      <>
        <h1 className="vr-visually-hidden">{t("bases.title")}</h1>
        <ScreenLoading />
      </>
    );
  }
  if (base.data === undefined || (base.isError && isLost(base.error))) {
    return (
      <>
        <h1 className="vr-visually-hidden">{t("bases.title")}</h1>
        <ScreenError
          title={t("base.failed")}
          error={base.error}
          onRetry={() => void base.refetch()}
          namespace="files"
        />
      </>
    );
  }
  const view = base.data.views.find((each) => each.id === address.view) ?? base.data.views[0];
  const table = base.data.tables.find((each) => each.id === view?.tableId);
  if (view === undefined || table === undefined) {
    return (
      <Screen>
        <h1 className="vr-visually-hidden">{base.data.title}</h1>
        <p className="bases__note">{t("base.noTable")}</p>
      </Screen>
    );
  }
  return <Loaded workspaceId={workspaceId} base={base.data} view={view} table={table} address={address} />;
}

function Loaded({
  workspaceId,
  base,
  view: saved,
  table,
  address,
}: {
  workspaceId: string;
  base: BaseData;
  view: BaseView;
  table: BaseTable;
  address: BaseAddress;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const { locale } = useLocale();
  const client = useVanrClient();
  const queries = useQueryClient();
  const refetch = useRefetch();
  const go = useGo();
  const { listCollapsed, toggleList } = useFrameLayout();
  const listDocked = useMediaQuery(DOCKED_SIDEBAR_QUERY);
  const describe = useErrorMessage("files");
  const names = useActorName(workspaceId);
  const files = useApiQuery("listFiles", { workspaceId });
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query.trim());
  // A form that doesn't know whether its row was saved shows every row in its place: a grid of no one's,
  // whose settings are never saved.
  const [checking, setChecking] = useState<string | null>(null);
  const check = (id: string | null) => {
    setQuery("");
    setChecking(id);
  };
  if (checking !== null && checking !== saved.id) check(null);
  const view = useMemo<BaseView>(
    () =>
      checking === saved.id
        ? { ...saved, name: viewName(saved, (type) => t(`view.type.${type}`)), type: "table", config: {} }
        : saved,
    [checking, saved, t],
  );
  const ownData = OWN_DATA.has(view.type);
  const saveRow = useSaveRow(workspaceId, base.id);
  const saveRowRef = useRef(saveRow);
  useLayoutEffect(() => {
    saveRowRef.current = saveRow;
  });
  const [panel, setPanel] = useState<Panel | null>(null);
  const [editing, setEditing] = useState<BasePropDef | "new" | null>(null);
  // These views need no rows here, only one for the formula of a property to be tried on.
  const rows = useRows(workspaceId, base, table, view, search, {
    enabled: !ownData || editing !== null,
    limit: ownData ? 1 : PAGE,
  });
  const chart = chartOf(table, view.config);
  const totals = useTotals(workspaceId, base, table, view, search, chart, view.type === "chart");
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [biOpen, setBiOpen] = useState(false);
  const [imported, setImported] = useState<{
    baseId: string;
    tableId: string;
    created: number;
    skipped: number;
  } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const xlsxPicker = useRef<HTMLInputElement>(null);
  const importSeq = useRef(0);
  const appliedImportSeq = useRef(0);
  const writes = useRef(0);
  const viewWrites = useRef<Promise<unknown>>(Promise.resolve());
  // Each opening of the property dialog: a save that answers after it closed or another opened
  // doesn't close or mark the newer one.
  const opening = useRef(0);
  const toast = useToast();
  const baseKey = queryKey(client, "getBase", { workspaceId, baseId: base.id });
  const rowsStale = useMemo(
    () =>
      (["createBaseTableQuery", "createBaseTableAggregate"] as const).map((method) => ({
        method,
        args: { workspaceId, tableId: table.id },
      })),
    [workspaceId, table.id],
  );
  const openRowRef = useRef(address.row);
  useEffect(() => {
    const previous = openRowRef.current;
    openRowRef.current = address.row;
    if (previous !== undefined && address.row === undefined) void refetch(rowsStale);
  }, [address.row, refetch, rowsStale]);
  const open = useCallback(
    (next: BaseAddress) =>
      void go("base", { workspaceId, baseId: base.id }, { search: { view: next.view, row: next.row } }),
    [go, workspaceId, base.id],
  );

  // The address says which view is open, also for the one a base opens with: another view is then
  // another place, with a tab of its own.
  // On the way to another screen the address is already that one's, and is left alone.
  const here = href("base", { workspaceId, baseId: base.id });
  const settled = useLocation({ select: (location) => location.pathname === here });
  useEffect(() => {
    if (!settled || address.view !== undefined) return;
    const search = { view: view.id, row: address.row };
    void go("base", { workspaceId, baseId: base.id }, { search, replace: true });
  }, [settled, address.view, address.row, view.id, go, workspaceId, base.id]);

  const all = useMemo(() => rows.data?.pages.flatMap((page) => page.rows) ?? [], [rows.data]);
  // A linked base owns no rows: until its view is counted, it has no number to show.
  const count =
    (view.type === "chart" ? totals.data?.total : ownData ? undefined : rows.data?.pages[0]?.total) ??
    (base.kind === "linked" ? undefined : base.rowCount);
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
  const conditions =
    flatFilter(view.config.filter).conditions.length + (view.config.quickFilters?.length ?? 0);
  const filtered = conditions > 0 || search !== "";
  const summary = useFilterSummary(table, view.config);

  const setConfig = (config: BaseViewConfig) => {
    if (checking !== null) return;
    // A refresh of the base already on its way would bring back the old setting: it is dropped.
    void queries.cancelQueries({ queryKey: baseKey, exact: true });
    queries.setQueryData<BaseData>(baseKey, (old) =>
      old === undefined
        ? old
        : { ...old, views: old.views.map((each) => (each.id === view.id ? { ...each, config } : each)) },
    );
    // The view's writes go one after the other, so the server keeps the newest; only the newest one
    // brings the saved view back.
    writes.current += 1;
    const mine = writes.current;
    const write = () =>
      client.api
        .updateBaseView({ workspaceId, baseId: base.id, viewId: view.id, body: { config } })
        .catch((error: unknown) => {
          toast.push({ tone: "danger", title: t("base.viewSaveFailed"), description: describe(error) });
        });
    viewWrites.current = viewWrites.current.then(write, write).finally(() => {
      if (writes.current === mine) void queries.invalidateQueries({ queryKey: baseKey, exact: true });
    });
  };

  const saveSchema = useApiMutation("setBaseTableSchema", {
    invalidates: () => [{ method: "getBase", args: { workspaceId, baseId: base.id } }, ...rowsStale],
  });
  const writeDefs = (defs: BasePropDef[]) => {
    const mine = opening.current;
    saveSchema.mutate(
      { workspaceId, baseId: base.id, tableId: table.id, body: { defs, parentVersion: table.schemaVersion } },
      {
        onSuccess: () => {
          if (opening.current !== mine) return;
          setEditing(null);
          setSchemaError(null);
        },
        onError: (error) => {
          if (opening.current === mine) setSchemaError(describe(error));
        },
      },
    );
  };
  const edit = useCallback((next: BasePropDef | "new" | null) => {
    opening.current += 1;
    setEditing(next);
  }, []);
  /** The property as it is now, when someone changed or deleted it since the dialog opened; else null. */
  const changedSince = (snapshot: BasePropDef) => {
    const current = table.defs.find((each) => each.id === snapshot.id);
    if (JSON.stringify(current) === JSON.stringify(snapshot)) return null;
    return current ?? "deleted";
  };
  const showChange = (change: BasePropDef | "deleted") => {
    if (change === "deleted") {
      toast.push({ tone: "warning", title: t("property.deletedMeanwhile") });
      edit(null);
      return;
    }
    setSchemaError(t("property.changed"));
    edit(change);
  };

  const newRow = useApiMutation("createBaseTableRow", {
    invalidates: () => rowsStale,
    onSuccess: (row) => {
      if (view.type !== "table") open({ view: view.id, row: row.id });
    },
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

  const rename = useApiMutation("updateBase", {
    invalidates: () => [
      { method: "getBase", args: { workspaceId, baseId: base.id } },
      { method: "listBases", args: { workspaceId } },
    ],
  });
  const remove = useApiMutation("deleteBase", {
    invalidates: () => [{ method: "listBases", args: { workspaceId } }],
    onSuccess: () => void go("bases", { workspaceId }),
  });
  const addView = useApiMutation("createBaseView", {
    invalidates: () => [{ method: "getBase", args: { workspaceId, baseId: base.id } }],
    onSuccess: (created) => open({ view: created.id }),
  });
  const removeView = useApiMutation("deleteBaseView", {
    invalidates: () => [{ method: "getBase", args: { workspaceId, baseId: base.id } }],
    onSuccess: () => open({}),
  });
  const exportCsv = useApiMutation("exportBaseTable", {
    onSuccess: (file) => downloadText(file.fileName, file.csv),
  });
  const exportXlsx = useApiMutation("exportBaseTableXlsx", {
    onSuccess: async (download) => {
      try {
        downloadBlob(download.fileName ?? `${base.title}.xlsx`, await download.blob());
      } catch (error) {
        toast.push({ tone: "danger", title: t("base.exportXlsx"), description: describe(error) });
      }
    },
  });
  const applyImportResult = (
    seq: number,
    targetBaseId: string,
    targetTableId: string,
    result: { created: number; skipped: number },
  ) => {
    // Ignore out-of-order completion from an earlier import submission so a delayed response
    // never overwrites the status banner of a newer completed import.
    if (seq < appliedImportSeq.current) return;
    appliedImportSeq.current = seq;
    setImported({
      baseId: targetBaseId,
      tableId: targetTableId,
      created: result.created,
      skipped: result.skipped,
    });
  };
  const importCsv = useApiMutation("importBaseTable", {
    invalidates: () => [...rowsStale, { method: "getBase", args: { workspaceId, baseId: base.id } }],
  });
  const importXlsx = useApiMutation("importBaseTableXlsx", {
    invalidates: () => [...rowsStale, { method: "getBase", args: { workspaceId, baseId: base.id } }],
  });

  const createView = (type: BaseViewType) => {
    const group =
      table.defs.find((def) => def.type === "status") ?? table.defs.find((def) => def.type === "select");
    const date = table.defs.find((def) => def.type === "date") ?? table.defs.find(isDated);
    addView.mutate({
      workspaceId,
      baseId: base.id,
      body: {
        tableId: table.id,
        name: t(`view.type.${type}`),
        type,
        ...(type === "board" && group !== undefined && { config: { groupBy: { prop: group.id } } }),
        ...(type === "chart" && {
          config: { chart: { kind: "column", x: group?.id ?? null, agg: "count" } },
        }),
        ...(type === "calendar" && date !== undefined && { config: { dateProp: date.id } }),
      },
    });
  };

  const onOpen = useCallback((row: BaseRow) => open({ view: view.id, row: row.id }), [open, view.id]);
  const onSave = useCallback(
    (row: BaseRow, propId: string, value: unknown) =>
      void saveRowRef.current(row, { props: { [propId]: value } }),
    [],
  );
  const onMove = useCallback(
    (row: BaseRow, { position, ...patch }: Move) => void saveRowRef.current(row, patch, { position }),
    [],
  );

  const first = rows.data?.pages[0];
  const total = Math.max(first?.total ?? 0, all.length);
  const counts = first !== undefined && first.total > all.length ? first.groups : undefined;
  const viewTitle = useMemo(() => viewName(view, (type) => t(`view.type.${type}`)), [view, t]);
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
      onEditProperty: edit,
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
      edit,
      viewTitle,
    ],
  );
  const failure = [
    rename,
    remove,
    addView,
    removeView,
    exportCsv,
    exportXlsx,
    importCsv,
    importXlsx,
    newRow,
  ].find((each) => each.isError);
  const importedResult =
    imported !== null && imported.baseId === base.id && imported.tableId === table.id ? imported : null;

  const named = (each: BaseView) => viewName(each, (type) => t(`view.type.${type}`));
  const clearFilters = () => {
    setQuery("");
    setConfig({ ...view.config, filter: null, quickFilters: [] });
  };
  const exportBody = checking === null ? { viewId: view.id } : {};

  return (
    <Screen width="full" className="bases bases--base">
      <ScreenBar
        start={
          <div className="bases__identity">
            {renaming === null ? (
              <h1 className="bases__name">
                <button
                  type="button"
                  className="bases__rename"
                  aria-label={t("base.rename", { title: base.title })}
                  onClick={() => setRenaming(base.title)}
                >
                  {base.title}
                </button>
              </h1>
            ) : (
              <>
                {/* The page keeps its heading while its name is being edited. */}
                <h1 className="vr-visually-hidden">{base.title}</h1>
                <Input
                  autoFocus
                  size="sm"
                  className="bases__name-field"
                  aria-label={t("base.name")}
                  value={renaming}
                  maxLength={TITLE_MAX}
                  onChange={(event) => setRenaming(event.target.value)}
                  onBlur={() => setRenaming(null)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setRenaming(null);
                    if (event.key === "Enter" && renaming.trim() !== "") {
                      if (renaming.trim() !== base.title) {
                        rename.mutate({ workspaceId, baseId: base.id, body: { title: renaming.trim() } });
                      }
                      setRenaming(null);
                    }
                  }}
                />
              </>
            )}
            <p className="bases__sentence">
              {count !== undefined && t("bases.rows", { count })}
              {base.kind === "linked" && ` ${t("base.linkedNote")}`}
              {table.recalc.pending && <span role="status"> {t("base.recalc")}</span>}
            </p>
          </div>
        }
      >
        <Menu>
          <MenuTrigger asChild>
            <Button
              size="sm"
              variant="quiet"
              className="bases__switch"
              icon={<Icon icon={VIEW_ICON[view.type] ?? Table2} size="sm" />}
              aria-label={t("view.switch", { name: named(view) })}
            >
              <span className="bases__switch-label">
                {named(view)}
                <Icon icon={ChevronDown} size="sm" />
              </span>
            </Button>
          </MenuTrigger>
          <MenuContent align="end" className="bases__menu">
            <MenuLabel>{t("view.list")}</MenuLabel>
            <MenuRadioGroup value={view.id}>
              {base.views.map((each) => (
                <MenuRadioItem
                  key={each.id}
                  value={each.id}
                  // Also the open view: choosing it ends a form's look at every row.
                  onSelect={() => {
                    if (checking !== null) check(null);
                    open({ view: each.id });
                  }}
                >
                  <span className="bases__menu-choice">
                    <Icon icon={VIEW_ICON[each.type] ?? Table2} size="sm" />
                    {named(each)}
                  </span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
            <MenuSeparator />
            <MenuLabel>{t("view.new")}</MenuLabel>
            {VIEW_TYPES.map((type) => (
              <MenuItem
                key={type}
                icon={<Icon icon={VIEW_ICON[type] ?? Table2} size="sm" />}
                disabled={addView.isPending}
                onSelect={() => createView(type)}
              >
                {t(`view.type.${type}`)}
              </MenuItem>
            ))}
            {base.views.length > 1 && (
              <>
                <MenuSeparator />
                <MenuItem
                  tone="danger"
                  icon={<Icon icon={Trash2} size="sm" />}
                  disabled={removeView.isPending}
                  onSelect={() => removeView.mutate({ workspaceId, baseId: base.id, viewId: view.id })}
                >
                  {t("view.delete", { name: named(view) })}
                </MenuItem>
              </>
            )}
          </MenuContent>
        </Menu>
        {view.type !== "form" && (
          <Input
            type="search"
            size="sm"
            className="bases__search"
            aria-label={t("base.search")}
            placeholder={t("base.search")}
            value={query}
            maxLength={TITLE_MAX}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
        <Button
          variant="primary"
          icon={<Icon icon={Plus} />}
          loading={newRow.isPending}
          onClick={() => addRow()}
        >
          {t("row.new")}
        </Button>
        <MoreMenu>
          {(checking === null ? panelsOf(view.type) : []).map((each) => (
            <MenuItem key={each} onSelect={() => setPanel(each)}>
              {each === "filter" && conditions > 0
                ? t("panel.filterCount", { count: conditions })
                : t(`panel.${each}`)}
            </MenuItem>
          ))}
          <MenuItem icon={<Icon icon={BarChart3} />} onSelect={() => setBiOpen(true)}>
            {t("base.bi")}
          </MenuItem>
          <MenuSeparator />
          {/* On a narrow window the list is a drawer over the sheet: there is no room to win back. */}
          {listDocked && (
            <MenuItem
              icon={<Icon icon={listCollapsed ? FoldHorizontal : UnfoldHorizontal} />}
              onSelect={toggleList}
            >
              {t(listCollapsed ? "base.showList" : "base.expand")}
            </MenuItem>
          )}
          <MenuItem
            icon={<Icon icon={Download} />}
            disabled={exportCsv.isPending}
            onSelect={() =>
              exportCsv.mutate({ workspaceId, baseId: base.id, tableId: table.id, body: exportBody })
            }
          >
            {t("base.export")}
          </MenuItem>
          <MenuItem
            icon={<Icon icon={FileSpreadsheet} />}
            disabled={exportXlsx.isPending}
            onSelect={() =>
              exportXlsx.mutate({ workspaceId, baseId: base.id, tableId: table.id, query: exportBody })
            }
          >
            {t("base.exportXlsx")}
          </MenuItem>
          {base.kind === "database" && (
            <>
              <MenuItem
                icon={<Icon icon={Upload} />}
                disabled={importCsv.isPending}
                onSelect={() => picker.current?.click()}
              >
                {t("base.import")}
              </MenuItem>
              <MenuItem
                icon={<Icon icon={Upload} />}
                disabled={importXlsx.isPending}
                onSelect={() => xlsxPicker.current?.click()}
              >
                {t("base.importXlsx")}
              </MenuItem>
            </>
          )}
          {base.deletable && (
            <>
              <MenuSeparator />
              <MenuItem tone="danger" icon={<Icon icon={Trash2} />} onSelect={() => setDeleting(true)}>
                {t("base.delete")}
              </MenuItem>
            </>
          )}
        </MoreMenu>
        {base.kind === "database" && (
          <>
            <input
              ref={picker}
              type="file"
              accept=".csv,text/csv"
              hidden
              aria-label={t("base.import")}
              onChange={async (event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file !== undefined) {
                  const seq = ++importSeq.current;
                  const targetBaseId = base.id;
                  const targetTableId = table.id;
                  try {
                    const csv = await file.text();
                    const result = await importCsv.mutateAsync({
                      workspaceId,
                      baseId: targetBaseId,
                      tableId: targetTableId,
                      body: { csv },
                    });
                    applyImportResult(seq, targetBaseId, targetTableId, result);
                  } catch {
                    // Mutation error state is rendered via `failure`.
                  }
                }
              }}
            />
            <input
              ref={xlsxPicker}
              type="file"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              hidden
              aria-label={t("base.importXlsx")}
              onChange={async (event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file !== undefined) {
                  const seq = ++importSeq.current;
                  const targetBaseId = base.id;
                  const targetTableId = table.id;
                  try {
                    const result = await importXlsx.mutateAsync({
                      workspaceId,
                      baseId: targetBaseId,
                      tableId: targetTableId,
                      body: file,
                    });
                    applyImportResult(seq, targetBaseId, targetTableId, result);
                  } catch {
                    // Mutation error state is rendered via `failure`.
                  }
                }
              }}
            />
          </>
        )}
      </ScreenBar>
      {importedResult !== null && (
        <p className="bases__note" role="status">
          {t("base.imported", { created: importedResult.created, skipped: importedResult.skipped })}
        </p>
      )}
      {failure?.error != null && (
        <p className="bases__error" role="alert">
          {describe(failure.error)}
        </p>
      )}
      {checking === null && saved.type !== "form" && summary.length > 0 && (
        <p className="bases__note bases__filtered">
          <span>{t("base.filtered", { filters: summary.join(", ") })}</span>
          <Button size="sm" variant="quiet" onClick={() => setPanel("filter")}>
            {t("base.editFilters")}
          </Button>
          <Button size="sm" variant="quiet" onClick={clearFilters}>
            {t("base.clearFilters")}
          </Button>
        </p>
      )}
      {checking !== null && (
        <Callout
          role="status"
          title={t("form.checking")}
          actions={
            <Button size="sm" variant="quiet" onClick={() => check(null)}>
              {t("form.back")}
            </Button>
          }
        />
      )}
      {ownData ? (
        <Suspense fallback={<ScreenLoading />}>
          {view.type === "chart" ? (
            <ChartView {...viewProps} chart={chart} totals={totals} />
          ) : view.type === "calendar" ? (
            <CalendarView key={view.id} {...viewProps} base={base} search={search} />
          ) : (
            <FormView
              key={view.id}
              {...viewProps}
              base={base}
              stale={rowsStale}
              onCheck={() => check(view.id)}
            />
          )}
        </Suspense>
      ) : rows.isPending ? (
        <ScreenLoading />
      ) : rows.isError ? (
        <ScreenError
          title={t("base.rowsFailed")}
          error={rows.error}
          onRetry={() => void rows.refetch()}
          namespace="files"
        />
      ) : all.length === 0 && filtered ? (
        <EmptyState
          title={t("base.none")}
          action={
            <Button variant="quiet" onClick={clearFilters}>
              {t("base.clearFilters")}
            </Button>
          }
        />
      ) : all.length === 0 &&
        view.type !== "table" &&
        (view.config.groupBy == null || view.config.groupBy.hideEmpty === true) ? (
        <EmptyState title={t("base.empty.title")} description={t("base.empty.body")} />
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
          {/* An empty grid still shows its columns, where a property is added. */}
          {all.length === 0 && view.type === "table" && view.config.groupBy == null && (
            <EmptyState title={t("base.empty.title")} description={t("base.empty.body")} />
          )}
          {rows.hasNextPage && (
            <Button
              variant="quiet"
              className="bases__more"
              loading={rows.isFetchingNextPage}
              onClick={() => void rows.fetchNextPage()}
            >
              {t("base.more")}
            </Button>
          )}
        </>
      )}
      {panel !== null && (
        <ViewPanel
          panel={panel}
          table={table}
          type={view.type}
          config={view.config}
          onChange={setConfig}
          onEditProperty={(def) => {
            setPanel(null);
            edit(def);
          }}
          onClose={() => setPanel(null)}
        />
      )}
      {biOpen && (
        <Suspense fallback={<ScreenLoading />}>
          <BiQueryPanel
            key={`${base.id}:${table.id}`}
            workspaceId={workspaceId}
            currentBase={base}
            activeTableId={table.id}
            onClose={() => setBiOpen(false)}
          />
        </Suspense>
      )}
      {editing !== null && (
        <PropertyDialog
          // A property shown again after someone changed it starts from their version.
          key={editing === "new" ? "new" : JSON.stringify(editing)}
          workspaceId={workspaceId}
          base={base}
          table={table}
          def={editing === "new" ? null : editing}
          sample={all[0] ?? null}
          names={names}
          saving={saveSchema.isPending}
          error={schemaError}
          onClose={() => {
            edit(null);
            setSchemaError(null);
          }}
          onSave={(def) => {
            // Someone changed or deleted this property while the dialog was open: theirs is shown instead.
            const change = editing === "new" ? null : changedSince(editing);
            if (change !== null) return showChange(change);
            writeDefs(
              editing === "new"
                ? [...table.defs, def]
                : table.defs.map((each) => (each.id === def.id ? def : each)),
            );
          }}
          {...(editing !== "new" && {
            onDelete: () => {
              const change = changedSince(editing);
              if (change !== null) return showChange(change);
              writeDefs(table.defs.filter((each) => each.id !== editing.id));
            },
          })}
        />
      )}
      {address.row !== undefined && (
        <RowPanel
          workspaceId={workspaceId}
          base={base}
          table={table}
          rowId={address.row}
          onClose={() => open({ view: view.id })}
        />
      )}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t("base.deleteTitle", { title: base.title })}
        description={t("base.deleteBody")}
        confirmLabel={t("base.delete")}
        cancelLabel={common("action.cancel")}
        tone="danger"
        confirming={remove.isPending}
        onConfirm={() => remove.mutate({ workspaceId, baseId: base.id })}
      />
    </Screen>
  );
}
