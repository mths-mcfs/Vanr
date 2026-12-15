// Lazy-loaded local cross-Base BI analytics drawer/panel.
// Loads 1 or 2 workspace Bases strictly via authorized row cursors up to BI_ROW_CAP, runs bounded pure-TS
// joins/filters/aggregations in-browser, explicitly flags partial results, and exports CSV/XLSX.
import { useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Base, BaseLinkedRow, BaseRow } from "@vanr/contract";
import { Button, Callout, Dialog, DialogContent, EmptyState, Icon } from "@vanr/ui";
import { BarChart3, Download, Plus, Table2, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ScreenError, ScreenLoading } from "../../../app/screens.tsx";
import { numberFormat } from "../../../i18n/format.ts";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useActorName } from "../shared.tsx";
import {
  BI_AGG_FNS,
  BI_FILTER_OPS,
  BI_MAX_JOIN_OUTPUT,
  BI_PAGE_SIZE,
  BI_PREVIEW_CAP,
  BI_ROW_CAP,
  BI_XLSX_MIME,
  type BiAggFn,
  type BiColumn,
  type BiDataset,
  type BiFilter,
  type BiFilterOp,
  type BiJoinType,
  type BiResult,
  type BiValue,
  biExportFileName,
  biResultToCsv,
  biResultToXlsx,
  columnsForDatasets,
  pickDefaultJoinKeys,
  runBiQuery,
} from "./bi-engine.ts";
import { downloadBytes, downloadText } from "./data.ts";

export interface BiQueryPanelProps {
  workspaceId: string;
  currentBase: Base;
  activeTableId?: string;
  onClose: () => void;
}

const CHART_HEIGHT = 280;
const CHART_BAR_CAP = 50;

type Client = ReturnType<typeof useVanrClient>;

async function loadBaseDataset(
  client: Client,
  workspaceId: string,
  baseId: string,
  requestedTableId: string | null,
  cached: Base | null,
  signal: AbortSignal,
): Promise<{ base: Base; dataset: BiDataset }> {
  const base =
    cached && cached.id === baseId ? cached : await client.api.getBase({ workspaceId, baseId }, { signal });
  const table =
    (requestedTableId ? base.tables.find((t) => t.id === requestedTableId) : undefined) ?? base.tables[0];
  if (!table) {
    return {
      base,
      dataset: {
        baseId: base.id,
        tableId: "",
        title: base.title,
        defs: [],
        rows: [],
        linked: {},
        total: 0,
        loaded: 0,
        truncated: false,
      },
    };
  }

  const rows: BaseRow[] = [];
  const linked: Record<string, BaseLinkedRow> = {};
  let cursor: string | null = null;
  let total = 0;
  let hasMore = false;

  while (rows.length < BI_ROW_CAP) {
    const remaining = BI_ROW_CAP - rows.length;
    const limit = Math.min(BI_PAGE_SIZE, remaining);
    const page = await client.api.createBaseTableQuery(
      { workspaceId, baseId: base.id, tableId: table.id, body: { limit, cursor } },
      { signal },
    );
    total = Math.max(total, page.total);
    if (page.linked) Object.assign(linked, page.linked);
    for (const r of page.rows) {
      if (rows.length >= BI_ROW_CAP) break;
      rows.push(r);
    }
    cursor = page.nextCursor;
    if (cursor === null || page.rows.length === 0) {
      hasMore = false;
      break;
    }
    if (rows.length >= BI_ROW_CAP) {
      hasMore = true;
      break;
    }
  }

  const truncated = hasMore || total > rows.length;
  const displayTitle = base.tables.length > 1 ? `${base.title} · ${table.name}` : base.title;
  return {
    base,
    dataset: {
      baseId: base.id,
      tableId: table.id,
      title: displayTitle,
      titlePropId: table.titlePropId,
      defs: table.defs,
      rows,
      linked,
      total: Math.max(total, rows.length),
      loaded: rows.length,
      truncated,
    },
  };
}

function useLoadedDataset(
  workspaceId: string,
  baseId: string | null,
  requestedTableId: string | null,
  cached: Base | null,
) {
  const client = useVanrClient();
  const [state, setState] = useState<{
    status: "idle" | "loading" | "ready" | "error";
    workspaceId: string;
    baseId: string | null;
    requestedTableId: string | null;
    base: Base | null;
    data: BiDataset | null;
    error: unknown;
  }>({
    status: baseId ? "loading" : "idle",
    workspaceId,
    baseId,
    requestedTableId,
    base: null,
    data: null,
    error: null,
  });

  useEffect(() => {
    if (!baseId) {
      setState({
        status: "idle",
        workspaceId,
        baseId: null,
        requestedTableId: null,
        base: null,
        data: null,
        error: null,
      });
      return;
    }
    const controller = new AbortController();
    setState((prev) => ({
      status: "loading",
      workspaceId,
      baseId,
      requestedTableId,
      base: prev.workspaceId === workspaceId && prev.base?.id === baseId ? prev.base : null,
      data: null,
      error: null,
    }));
    loadBaseDataset(client, workspaceId, baseId, requestedTableId, cached, controller.signal)
      .then(({ base, dataset }) => {
        if (!controller.signal.aborted) {
          setState({
            status: "ready",
            workspaceId,
            baseId,
            requestedTableId,
            base,
            data: dataset,
            error: null,
          });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            status: "error",
            workspaceId,
            baseId,
            requestedTableId,
            base: null,
            data: null,
            error,
          });
        }
      });
    return () => controller.abort();
  }, [client, workspaceId, baseId, requestedTableId, cached]);

  if (!baseId) {
    return { status: "idle" as const, base: null, data: null, error: null };
  }
  const matchesRequest =
    state.workspaceId === workspaceId &&
    state.baseId === baseId &&
    state.requestedTableId === requestedTableId &&
    (state.data === null || state.data.baseId === baseId);
  if (!matchesRequest) {
    return {
      status: "loading" as const,
      base: state.workspaceId === workspaceId && state.base?.id === baseId ? state.base : null,
      data: null,
      error: null,
    };
  }
  return { status: state.status, base: state.base, data: state.data, error: state.error };
}

const BI_NUMBER: Intl.NumberFormatOptions = { maximumFractionDigits: 2 };

function formatCell(value: BiValue | undefined, locale: string, emptyLabel: string): string {
  if (value === null || value === undefined || value === "") return emptyLabel;
  if (typeof value === "number") {
    return numberFormat(locale, BI_NUMBER).format(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  return value;
}

export default function BiQueryPanel({
  workspaceId,
  currentBase,
  activeTableId,
  onClose,
}: BiQueryPanelProps) {
  const t = useMessages("files");
  const common = useMessages("common");
  const { locale } = useLocale();
  const names = useActorName(workspaceId);
  const idPrefix = useId();

  const basesQuery = useApiQuery("listBases", { workspaceId });
  const baseChoices = useMemo(() => {
    const list = basesQuery.data ?? [];
    if (list.some((b) => b.id === currentBase.id)) return list;
    return [
      {
        id: currentBase.id,
        title: currentBase.title,
        icon: currentBase.icon,
        kind: currentBase.kind,
        tableId: currentBase.tableId,
        page: currentBase.page,
        rowCount: currentBase.rowCount,
        createdBy: currentBase.createdBy,
        updatedAt: currentBase.updatedAt,
      },
      ...list,
    ];
  }, [basesQuery.data, currentBase]);

  const [primaryId, setPrimaryId] = useState(currentBase.id);
  const [primaryTableId, setPrimaryTableId] = useState<string>(
    activeTableId ?? currentBase.tables[0]?.id ?? "",
  );
  const [secondaryId, setSecondaryId] = useState<string>("");
  const [secondaryTableId, setSecondaryTableId] = useState<string>("");
  const [joinType, setJoinType] = useState<BiJoinType>("inner");
  const [leftKey, setLeftKey] = useState<string>("");
  const [rightKey, setRightKey] = useState<string>("");
  const [filters, setFilters] = useState<BiFilter[]>([]);
  const [groupBy, setGroupBy] = useState<string>("");
  const [aggFn, setAggFn] = useState<BiAggFn | "">("");
  const [aggCol, setAggCol] = useState<string>("");
  const [sortCol, setSortCol] = useState<string>("");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [mode, setMode] = useState<"table" | "chart">("table");

  const primaryState = useLoadedDataset(workspaceId, primaryId, primaryTableId || null, currentBase);
  const secondaryState = useLoadedDataset(
    workspaceId,
    secondaryId || null,
    secondaryTableId || null,
    currentBase,
  );
  const primary = primaryState.data;
  const secondary = secondaryId ? secondaryState.data : null;
  const primaryReady = primaryState.status === "ready" && primary !== null && primary.baseId === primaryId;
  const secondaryReady =
    secondaryId === ""
      ? secondary === null
      : secondaryState.status === "ready" && secondary !== null && secondary.baseId === secondaryId;

  const loading =
    primaryState.status === "loading" || (secondaryId !== "" && secondaryState.status === "loading");
  const loadError = primaryState.error ?? secondaryState.error;

  const allColumns = useMemo<BiColumn[]>(
    () => (primary ? columnsForDatasets(primary, secondary) : []),
    [primary, secondary],
  );
  const primaryColumns = useMemo(() => allColumns.filter((c) => c.source === "primary"), [allColumns]);
  const secondaryColumns = useMemo(() => allColumns.filter((c) => c.source === "secondary"), [allColumns]);

  // Coordinate default join keys as a single matched pair (preferring relation links, then matching names).
  useEffect(() => {
    if (!primaryReady || !secondaryReady || !primary || !secondary) return;
    const picked = pickDefaultJoinKeys(primary, secondary, leftKey, rightKey);
    if (picked.leftKey !== leftKey) setLeftKey(picked.leftKey);
    if (picked.rightKey !== rightKey) setRightKey(picked.rightKey);
  }, [primaryReady, secondaryReady, primary, secondary, leftKey, rightKey]);

  // Prune stale column references when switching/clearing secondary Base or changing tables,
  // while preserving every still-valid primary selection.
  useEffect(() => {
    if (loading || !primaryReady || !secondaryReady || !primary) return;
    const validKeys = new Set(allColumns.map((c) => c.key));
    setFilters((prev) => {
      const next = prev.filter((f) => validKeys.has(f.column));
      return next.length === prev.length ? prev : next;
    });
    if (groupBy !== "" && !validKeys.has(groupBy)) setGroupBy("");
    if (aggFn !== "" && aggFn !== "count") {
      if (!validKeys.has(aggCol)) {
        const numeric = allColumns.find((c) => c.type === "number") ?? allColumns[0];
        setAggCol(numeric?.key ?? "");
      }
    } else if (aggCol !== "" && !validKeys.has(aggCol)) {
      setAggCol("");
    }
  }, [loading, primaryReady, secondaryReady, primary, allColumns, groupBy, aggFn, aggCol]);

  const result: BiResult | null = useMemo(() => {
    if (!primary) return null;
    const useJoin = secondary !== null && leftKey !== "" && rightKey !== "";
    const aggregations =
      aggFn !== ""
        ? [{ fn: aggFn, ...(aggFn !== "count" && aggCol ? { column: aggCol } : {}) }]
        : groupBy !== ""
          ? [{ fn: "count" as const }]
          : [];
    return runBiQuery({
      primary,
      join: useJoin ? { dataset: secondary, type: joinType, leftKey, rightKey } : null,
      filters,
      groupBy: groupBy || null,
      aggregations,
      sort: sortCol ? { column: sortCol, dir: sortDir } : null,
      names,
    });
  }, [
    primary,
    secondary,
    joinType,
    leftKey,
    rightKey,
    filters,
    groupBy,
    aggFn,
    aggCol,
    sortCol,
    sortDir,
    names,
  ]);

  // Prune stale sortCol once active datasets settle while keeping valid primary or aggregate sorts.
  useEffect(() => {
    if (loading || !primaryReady || !secondaryReady || !result || sortCol === "") return;
    if (!result.columns.some((c) => c.key === sortCol)) setSortCol("");
  }, [loading, primaryReady, secondaryReady, result, sortCol]);

  const chartSeries = useMemo(() => {
    if (!result || result.rows.length === 0) return null;
    const numericCol =
      result.columns.find((c) => c.source === "agg") ?? result.columns.find((c) => c.type === "number");
    if (!numericCol) return null;
    const labelCol = result.columns.find((c) => c.key !== numericCol.key) ?? result.columns[0];
    if (!labelCol) return null;
    const data = result.rows.slice(0, CHART_BAR_CAP).map((row, idx) => {
      const rawNum = row[numericCol.key];
      const value = typeof rawNum === "number" && Number.isFinite(rawNum) ? rawNum : 0;
      const rawLabel = row[labelCol.key];
      const label =
        rawLabel === null || rawLabel === undefined || rawLabel === ""
          ? `${t("bi.emptyValue")} #${idx + 1}`
          : String(rawLabel);
      return { label, value };
    });
    return { numericCol, labelCol, data };
  }, [result, t]);

  const previewRows = result ? result.rows.slice(0, BI_PREVIEW_CAP) : [];

  const exportFileStem = useMemo(() => {
    const raw = secondary
      ? `${primary?.title ?? "base"}-${secondary.title}-bi`
      : `${primary?.title ?? "base"}-bi`;
    return (
      raw
        .replace(/[^\p{L}\p{N} _-]+/gu, "")
        .trim()
        .slice(0, 60) || "bi-query"
    );
  }, [primary?.title, secondary]);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="lg"
        className="bases-bi__dialog"
        title={t("bi.title")}
        description={t("bi.lead", { cap: BI_ROW_CAP })}
        closeLabel={common("action.close")}
      >
        <div className="bases-bi">
          <section className="bases-bi__section" aria-label={t("bi.sources")}>
            <div className="bases-bi__grid">
              <div className="bases-bi__field">
                <label className="bases-bi__field" htmlFor={`${idPrefix}-primary`}>
                  <span className="bases-bi__label">{t("bi.primaryBase")}</span>
                  <select
                    id={`${idPrefix}-primary`}
                    className="bases__select bases__select--field"
                    value={primaryId}
                    onChange={(event) => {
                      const next = event.target.value;
                      setPrimaryId(next);
                      setPrimaryTableId(next === currentBase.id ? (activeTableId ?? "") : "");
                      setLeftKey("");
                      setRightKey("");
                      setFilters([]);
                      setGroupBy("");
                      setSortCol("");
                      if (secondaryId === next) {
                        setSecondaryId("");
                        setSecondaryTableId("");
                      }
                    }}
                  >
                    {baseChoices.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.title}
                      </option>
                    ))}
                  </select>
                </label>
                {primaryState.base && primaryState.base.tables.length > 1 && (
                  <label className="bases-bi__field" htmlFor={`${idPrefix}-primary-table`}>
                    <span className="bases-bi__label">{t("bi.primaryTable")}</span>
                    <select
                      id={`${idPrefix}-primary-table`}
                      className="bases__select bases__select--field"
                      value={primary?.tableId ?? primaryTableId}
                      onChange={(event) => {
                        setPrimaryTableId(event.target.value);
                        setLeftKey("");
                        setRightKey("");
                      }}
                    >
                      {primaryState.base.tables.map((tbl) => (
                        <option key={tbl.id} value={tbl.id}>
                          {tbl.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              <div className="bases-bi__field">
                <label className="bases-bi__field" htmlFor={`${idPrefix}-secondary`}>
                  <span className="bases-bi__label">{t("bi.secondaryBase")}</span>
                  <select
                    id={`${idPrefix}-secondary`}
                    className="bases__select bases__select--field"
                    value={secondaryId}
                    onChange={(event) => {
                      setSecondaryId(event.target.value);
                      setSecondaryTableId("");
                      setLeftKey("");
                      setRightKey("");
                    }}
                  >
                    <option value="">{t("bi.noSecondary")}</option>
                    {baseChoices.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.title}
                      </option>
                    ))}
                  </select>
                </label>
                {secondaryId !== "" && secondaryState.base && secondaryState.base.tables.length > 1 && (
                  <label className="bases-bi__field" htmlFor={`${idPrefix}-secondary-table`}>
                    <span className="bases-bi__label">{t("bi.secondaryTable")}</span>
                    <select
                      id={`${idPrefix}-secondary-table`}
                      className="bases__select bases__select--field"
                      value={secondary?.tableId ?? secondaryTableId}
                      onChange={(event) => {
                        setSecondaryTableId(event.target.value);
                        setLeftKey("");
                        setRightKey("");
                      }}
                    >
                      {secondaryState.base.tables.map((tbl) => (
                        <option key={tbl.id} value={tbl.id}>
                          {tbl.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            </div>

            {secondaryId !== "" && primary && secondary && (
              <div className="bases-bi__grid bases-bi__grid--three">
                <label className="bases-bi__field" htmlFor={`${idPrefix}-join-type`}>
                  <span className="bases-bi__label">{t("bi.joinType")}</span>
                  <select
                    id={`${idPrefix}-join-type`}
                    className="bases__select bases__select--field"
                    value={joinType}
                    onChange={(event) => setJoinType(event.target.value as BiJoinType)}
                  >
                    <option value="inner">{t("bi.join.inner")}</option>
                    <option value="left">{t("bi.join.left")}</option>
                  </select>
                </label>

                <label className="bases-bi__field" htmlFor={`${idPrefix}-left-key`}>
                  <span className="bases-bi__label">{t("bi.leftKey")}</span>
                  <select
                    id={`${idPrefix}-left-key`}
                    className="bases__select bases__select--field"
                    value={leftKey}
                    onChange={(event) => setLeftKey(event.target.value)}
                  >
                    {primaryColumns.map((col) => (
                      <option key={col.key} value={col.key}>
                        {col.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="bases-bi__field" htmlFor={`${idPrefix}-right-key`}>
                  <span className="bases-bi__label">{t("bi.rightKey")}</span>
                  <select
                    id={`${idPrefix}-right-key`}
                    className="bases__select bases__select--field"
                    value={rightKey}
                    onChange={(event) => setRightKey(event.target.value)}
                  >
                    {secondaryColumns.map((col) => (
                      <option key={col.key} value={col.key}>
                        {col.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </section>

          {allColumns.length > 0 && (
            <>
              <section className="bases-bi__section" aria-label={t("bi.filters")}>
                <div className="bases-bi__section-head">
                  <span className="bases-bi__label">{t("bi.filters")}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Icon icon={Plus} />}
                    onClick={() =>
                      setFilters((prev) => [
                        ...prev,
                        { column: allColumns[0]?.key ?? "", op: "=", value: "" },
                      ])
                    }
                  >
                    {t("bi.addFilter")}
                  </Button>
                </div>
                {filters.length > 0 && (
                  <ul className="bases__conditions">
                    {filters.map((filter, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: transient query filters have no server id.
                      <li key={index} className="bases__condition">
                        <select
                          className="bases__select"
                          aria-label={t("bi.filterColumn", { n: index + 1 })}
                          value={filter.column}
                          onChange={(event) =>
                            setFilters((prev) =>
                              prev.map((item, i) =>
                                i === index ? { ...item, column: event.target.value } : item,
                              ),
                            )
                          }
                        >
                          {allColumns.map((col) => (
                            <option key={col.key} value={col.key}>
                              {col.label}
                            </option>
                          ))}
                        </select>
                        <select
                          className="bases__select"
                          aria-label={t("bi.filterOp", { n: index + 1 })}
                          value={filter.op}
                          onChange={(event) =>
                            setFilters((prev) =>
                              prev.map((item, i) =>
                                i === index ? { ...item, op: event.target.value as BiFilterOp } : item,
                              ),
                            )
                          }
                        >
                          {BI_FILTER_OPS.map((op) => (
                            <option key={op} value={op}>
                              {op}
                            </option>
                          ))}
                        </select>
                        <input
                          className="bases__input bases__input--boxed bases-bi__filter-value"
                          aria-label={t("bi.filterValue", { n: index + 1 })}
                          value={filter.value}
                          onChange={(event) =>
                            setFilters((prev) =>
                              prev.map((item, i) =>
                                i === index ? { ...item, value: event.target.value } : item,
                              ),
                            )
                          }
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Icon icon={Trash2} />}
                          aria-label={t("filter.remove")}
                          onClick={() => setFilters((prev) => prev.filter((_, i) => i !== index))}
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="bases-bi__section" aria-label={t("bi.aggregate")}>
                <div className="bases-bi__grid bases-bi__grid--four">
                  <label className="bases-bi__field" htmlFor={`${idPrefix}-group`}>
                    <span className="bases-bi__label">{t("bi.groupBy")}</span>
                    <select
                      id={`${idPrefix}-group`}
                      className="bases__select bases__select--field"
                      value={groupBy}
                      onChange={(event) => {
                        setGroupBy(event.target.value);
                        setSortCol("");
                      }}
                    >
                      <option value="">{t("bi.none")}</option>
                      {allColumns.map((col) => (
                        <option key={col.key} value={col.key}>
                          {col.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="bases-bi__field" htmlFor={`${idPrefix}-agg`}>
                    <span className="bases-bi__label">{t("bi.aggregation")}</span>
                    <select
                      id={`${idPrefix}-agg`}
                      className="bases__select bases__select--field"
                      value={aggFn}
                      onChange={(event) => {
                        setAggFn(event.target.value as BiAggFn | "");
                        setSortCol("");
                      }}
                    >
                      <option value="">{t("bi.none")}</option>
                      {BI_AGG_FNS.map((fn) => (
                        <option key={fn} value={fn}>
                          {t(`chart.agg.${fn}`)}
                        </option>
                      ))}
                    </select>
                  </label>

                  {aggFn !== "" && aggFn !== "count" && (
                    <label className="bases-bi__field" htmlFor={`${idPrefix}-measure`}>
                      <span className="bases-bi__label">{t("bi.measure")}</span>
                      <select
                        id={`${idPrefix}-measure`}
                        className="bases__select bases__select--field"
                        value={aggCol}
                        onChange={(event) => setAggCol(event.target.value)}
                      >
                        {allColumns.map((col) => (
                          <option key={col.key} value={col.key}>
                            {col.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  <label className="bases-bi__field" htmlFor={`${idPrefix}-sort`}>
                    <span className="bases-bi__label">{t("bi.sortBy")}</span>
                    <div className="bases-bi__sort-pair">
                      <select
                        id={`${idPrefix}-sort`}
                        className="bases__select bases__select--field"
                        value={sortCol}
                        onChange={(event) => setSortCol(event.target.value)}
                      >
                        <option value="">{t("bi.none")}</option>
                        {(result?.columns ?? allColumns).map((col) => (
                          <option key={col.key} value={col.key}>
                            {col.label}
                          </option>
                        ))}
                      </select>
                      {sortCol !== "" && (
                        <select
                          aria-label={t("bi.sortDir")}
                          className="bases__select bases__select--field"
                          value={sortDir}
                          onChange={(event) => setSortDir(event.target.value as "asc" | "desc")}
                        >
                          <option value="asc">{t("sort.asc")}</option>
                          <option value="desc">{t("sort.desc")}</option>
                        </select>
                      )}
                    </div>
                  </label>
                </div>
              </section>
            </>
          )}

          {result?.truncated && (
            <Callout tone="warning" role="status" title={t("bi.partialTitle")}>
              <ul className="bases-bi__partial-list">
                {result.partialSources.map((src) => (
                  <li key={src.baseId}>
                    {t("bi.partialDetail", { title: src.title, loaded: src.loaded, total: src.total })}
                  </li>
                ))}
                {result.joinTruncated && <li>{t("bi.joinTruncated", { cap: BI_MAX_JOIN_OUTPUT })}</li>}
              </ul>
            </Callout>
          )}

          {loading ? (
            <ScreenLoading />
          ) : loadError ? (
            <ScreenError title={t("bi.failed")} error={loadError} namespace="files" />
          ) : result ? (
            <section className="bases-bi__results" aria-label={t("bi.results")}>
              <div className="bases-bi__result-bar">
                <div className="bases-bi__result-meta">
                  <span className="files__meta">
                    {t("bi.resultCount", { count: result.totalResultRows })}
                  </span>
                  {result.truncated && <span className="bases-bi__badge">{t("bi.partialBadge")}</span>}
                </div>
                <div className="files__actions">
                  <Button
                    size="sm"
                    variant={mode === "table" ? "primary" : "ghost"}
                    icon={<Icon icon={Table2} />}
                    onClick={() => setMode("table")}
                  >
                    {t("bi.viewTable")}
                  </Button>
                  <Button
                    size="sm"
                    variant={mode === "chart" ? "primary" : "ghost"}
                    icon={<Icon icon={BarChart3} />}
                    disabled={chartSeries === null}
                    onClick={() => setMode("chart")}
                  >
                    {t("bi.viewChart")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Icon icon={Download} />}
                    disabled={result.columns.length === 0}
                    onClick={() =>
                      downloadText(biExportFileName(exportFileStem, result, "csv"), biResultToCsv(result))
                    }
                  >
                    {t("bi.exportCsv")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Icon icon={Download} />}
                    disabled={result.columns.length === 0}
                    onClick={() =>
                      downloadBytes(
                        biExportFileName(exportFileStem, result, "xlsx"),
                        biResultToXlsx(result, primary?.title ?? "BI Query"),
                        BI_XLSX_MIME,
                      )
                    }
                  >
                    {t("bi.exportXlsx")}
                  </Button>
                </div>
              </div>

              {result.rows.length === 0 ? (
                <EmptyState className="page__narrow" title={t("bi.empty")} />
              ) : mode === "chart" && chartSeries !== null ? (
                <div className="bases-bi__chart">
                  <p className="files__meta">
                    {t("chart.by", {
                      measure: chartSeries.numericCol.label,
                      prop: chartSeries.labelCol.label,
                    })}
                  </p>
                  <ResponsiveContainer
                    width="100%"
                    height={CHART_HEIGHT}
                    initialDimension={{ width: 640, height: CHART_HEIGHT }}
                  >
                    <BarChart data={chartSeries.data}>
                      <CartesianGrid vertical={false} stroke="var(--vr-line)" />
                      <XAxis
                        dataKey="label"
                        tick={{ fill: "var(--vr-fg-muted)" }}
                        axisLine={{ stroke: "var(--vr-line-control)" }}
                        tickLine={false}
                        interval="preserveStartEnd"
                      />
                      <YAxis
                        type="number"
                        width="auto"
                        tick={{ fill: "var(--vr-fg-muted)" }}
                        axisLine={false}
                        tickLine={false}
                      />
                      <Tooltip
                        isAnimationActive={false}
                        cursor={{ fill: "var(--vr-bg-hover)", stroke: "var(--vr-line-control)" }}
                        contentStyle={{
                          background: "var(--vr-bg-overlay)",
                          border: "var(--vr-border) solid var(--vr-line-control)",
                          borderRadius: "var(--vr-radius-2)",
                        }}
                        labelStyle={{ color: "var(--vr-fg)" }}
                        itemStyle={{ color: "var(--vr-fg)" }}
                      />
                      <Bar
                        dataKey="value"
                        name={chartSeries.numericCol.label}
                        fill="var(--vr-accent)"
                        maxBarSize={56}
                        isAnimationActive={false}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <div className="bases__scroll bases-bi__table-wrap">
                  <table className="bases__grid bases-bi__table">
                    <thead>
                      <tr>
                        {result.columns.map((col) => (
                          <th
                            key={col.key}
                            scope="col"
                            className={col.type === "number" ? "bases__num" : undefined}
                          >
                            {col.label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {previewRows.map((row, rIdx) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: aggregated/joined BI rows are positional.
                        <tr key={rIdx}>
                          {result.columns.map((col) => (
                            <td key={col.key} className={col.type === "number" ? "bases__num" : undefined}>
                              {formatCell(row[col.key], locale, t("bi.emptyValue"))}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {result.totalResultRows > BI_PREVIEW_CAP && (
                    <p className="files__meta">
                      {t("bi.previewCapped", { shown: BI_PREVIEW_CAP, total: result.totalResultRows })}
                    </p>
                  )}
                </div>
              )}
            </section>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
