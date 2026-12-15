// A chart of a view: its rows grouped by one property and counted, or added up over a number, always by
// the server, over every row the view keeps. The values are also a list: the donut's legend, and what a
// screen reader gets from the other kinds.
import { filterKind } from "@vanr/engine/bases/view";
import type { PropDef } from "@vanr/engine/props";
import { EmptyState } from "@vanr/ui";
import type { ReactElement } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ScreenError, ScreenLoading } from "../../../app/screens.tsx";
import { numberFormat as cachedNumberFormat } from "../../../i18n/format.ts";
import { useMessages } from "../../../i18n/react.tsx";
import type { useTotals } from "./data.ts";
import { type Chart, chartReady, formatDay, formatNumber, optionName } from "./model.ts";
import type { ViewProps } from "./views.tsx";

/** The groups the server answers with at most. */
const GROUPS_MAX = 100;
const HEIGHT = 320;
const BAR_ROW = 32;
/** A donut's slices, in order; amber is left to what waits on a person's decision. */
export const SLICES = [
  "var(--vr-agent-cobalt-ink)",
  "var(--vr-agent-teal-ink)",
  "var(--vr-agent-rose-ink)",
  "var(--vr-agent-moss-ink)",
  "var(--vr-agent-violet-ink)",
  "var(--vr-agent-clay-ink)",
  "var(--vr-agent-ink-ink)",
] as const;

/** The color of a group in a donut, by its place in the chart. */
const sliceOf = (index: number) => SLICES[index % SLICES.length];

type Point = { key: string; label: string; value: number | null; text: string };

/** A slice is a share of the whole: nothing, or less than nothing, has none. */
const hasSlice = (point: Point) => (point.value ?? 0) > 0;

/** An average without its endless decimals; a percentage or a currency is rounded by its own format. */
const AVERAGE: Intl.NumberFormatOptions = {
  maximumFractionDigits: 2,
  maximumSignificantDigits: 3,
  roundingPriority: "morePrecision",
};

export default function ChartView({
  chart,
  totals,
  context,
  name,
}: Pick<ViewProps, "context" | "name"> & { chart: Chart; totals: ReturnType<typeof useTotals> }) {
  const t = useMessages("files");
  if (!chartReady(chart)) return <p className="page__muted">{t("chart.needsNumber")}</p>;
  if (totals.isPending) return <ScreenLoading />;
  if (totals.isError) {
    return (
      <ScreenError
        title={t("chart.failed")}
        error={totals.error}
        onRetry={() => void totals.refetch()}
        namespace="files"
      />
    );
  }
  if (totals.data.total === 0) return <EmptyState className="page__narrow" title={t("chart.empty")} />;

  const numberFormat = chart.y?.numberFormat ?? "plain";
  const format = (n: number) =>
    chart.agg === "avg" && numberFormat === "plain"
      ? cachedNumberFormat(context.locale, AVERAGE).format(n)
      : formatNumber(n, numberFormat, context.locale);
  const groupName = (key: string | null): string => {
    const { x } = chart;
    if (x === undefined) return t("chart.all");
    if (key === null) return t("board.none", { prop: x.name });
    switch (filterKind(x as PropDef)) {
      case "checkbox":
        return key === "true" ? t("board.checked") : t("board.unchecked");
      case "person": {
        const [type, ...id] = key.split(":");
        return context.names({ type: type === "agent" ? "agent" : "person", id: id.join(":") });
      }
      case "date":
        return formatDay(key, context.locale);
      case "number":
        return formatNumber(Number(key), x.numberFormat, context.locale);
      default:
        return optionName(x, key);
    }
  };
  const points = totals.data.groups.map(({ key, value }): Point => {
    const n = typeof value === "number" ? value : null;
    return {
      key: key ?? "",
      label: groupName(key),
      value: n,
      text: n !== null ? format(n) : t(value === null ? "chart.noValue" : "chart.tooLarge"),
    };
  });
  const measure =
    chart.y === undefined
      ? t("chart.agg.count")
      : t("chart.measure", { agg: t(`chart.agg.${chart.agg}`), prop: chart.y.name });

  if (chart.kind === "number") {
    return (
      <section className="bases__chart" aria-label={name}>
        <p className="bases__figure">{points[0]?.text}</p>
        <p className="files__meta">{measure}</p>
      </section>
    );
  }
  return (
    <section className="bases__chart" aria-label={name}>
      <p className="files__meta">
        {chart.x === undefined ? measure : t("chart.by", { measure, prop: chart.x.name })}
      </p>
      <ResponsiveContainer
        width="100%"
        height={chart.kind === "bar" ? Math.max(HEIGHT, points.length * BAR_ROW) : HEIGHT}
        initialDimension={{ width: 640, height: HEIGHT }}
      >
        {drawing(chart.kind, points, measure, format)}
      </ResponsiveContainer>
      <ul
        className={chart.kind === "donut" ? "bases__legend" : "vr-visually-hidden"}
        aria-label={t("chart.values")}
      >
        {points.map((point, index) => (
          <li key={point.key}>
            {chart.kind === "donut" && (
              <svg className="bases__swatch" viewBox="0 0 1 1" aria-hidden="true">
                <rect width="1" height="1" fill={sliceOf(index)} />
              </svg>
            )}
            {point.label}: <strong>{point.text}</strong>
          </li>
        ))}
      </ul>
      {chart.kind === "donut" && points.some((point) => !hasSlice(point)) && (
        <p className="files__meta">{t("chart.noSlice")}</p>
      )}
      {points.length >= GROUPS_MAX && (
        <p className="files__meta">{t("chart.truncated", { count: GROUPS_MAX })}</p>
      )}
    </section>
  );
}

function drawing(
  kind: Exclude<Chart["kind"], "number">,
  points: Point[],
  measure: string,
  format: (n: number) => string,
): ReactElement {
  const tip = (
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
      formatter={(value) => (typeof value === "number" ? format(value) : value)}
    />
  );
  const line = { stroke: "var(--vr-line-control)" };
  const grid = { stroke: "var(--vr-line)" };
  const tick = { fill: "var(--vr-fg-muted)" };
  const names = {
    tick,
    dataKey: "label",
    axisLine: line,
    tickLine: false,
    interval: "preserveStartEnd",
  } as const;
  const values = { tick, type: "number", axisLine: false, tickLine: false, tickFormatter: format } as const;
  const mark = { dataKey: "value", name: measure, isAnimationActive: false } as const;
  switch (kind) {
    case "bar":
      return (
        <BarChart layout="vertical" data={points}>
          <CartesianGrid horizontal={false} {...grid} />
          <XAxis {...values} />
          <YAxis type="category" width={140} {...names} interval={0} />
          {tip}
          <Bar {...mark} fill="var(--vr-accent)" maxBarSize={BAR_ROW} />
        </BarChart>
      );
    case "column":
      return (
        <BarChart data={points}>
          <CartesianGrid vertical={false} {...grid} />
          <XAxis {...names} />
          <YAxis width="auto" {...values} />
          {tip}
          <Bar {...mark} fill="var(--vr-accent)" maxBarSize={64} />
        </BarChart>
      );
    case "line":
      return (
        <LineChart data={points}>
          <CartesianGrid vertical={false} {...grid} />
          <XAxis {...names} />
          <YAxis width="auto" {...values} />
          {tip}
          <Line
            {...mark}
            stroke="var(--vr-accent)"
            strokeWidth={2}
            dot={{ fill: "var(--vr-accent)", r: 3 }}
            activeDot={{ fill: "var(--vr-accent)", stroke: "var(--vr-bg-canvas)", strokeWidth: 2, r: 4 }}
          />
        </LineChart>
      );
    case "donut":
      return (
        <PieChart>
          {tip}
          <Pie
            {...mark}
            data={points.map((point, index) => ({ ...point, fill: sliceOf(index) })).filter(hasSlice)}
            nameKey="label"
            innerRadius="60%"
            outerRadius="95%"
            stroke="var(--vr-bg-canvas)"
            strokeWidth={2}
          />
        </PieChart>
      );
  }
}
