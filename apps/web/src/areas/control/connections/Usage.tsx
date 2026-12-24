// The Usage section of the settings: the workspace's budget this month and what it has spent of it, what
// the Principal Agent and each sector spent this month against their own budgets, where the spend went by
// kind over a period the person picks, and the default monthly budget. The workspace's budget counts all
// of its model spend except the search index's embeddings, which this server pays: the agent's runs and
// the calls made for no agent (search answers, wiki checks, agent drafts), which stop once it is spent.
// A sector spends from its own monthly cap. Only someone who may see usage opens this section; changing
// the default needs `configure` too, and the server decides both.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import { can, type Sector, type UsageReport, type WorkspaceSettings } from "@vanr/contract";
import {
  AgentSigil,
  Button,
  Callout,
  Field,
  Group,
  GroupActions,
  GroupLabel,
  Input,
  Meter,
  Row,
  Select,
  SelectItem,
  Tile,
} from "@vanr/ui";
import { Blocks } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import { AppLink, useRouteParams } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { toneOf } from "../../sectors/shared.ts";
import { decimalMark, formatLimit, readLimit } from "../../work/limits.ts";
import { useMe, useOutcome } from "../shared.tsx";
import { PartError, PartLoading, useForgetReadOnLoss, useLatch } from "./shared.tsx";

// The server's bounds for the default (routes/workspaces.ts, agentBudgetDefaultUsd).
export const DEFAULT_BUDGET = { min: 0, max: 100_000, step: "any" } as const;
/** The one kind the server pays itself: it shows, but the workspace's budget leaves it out. */
const UNBUDGETED = "embedding";
/** The kinds of spend the server reports, each with its own label; any other reads as "other". */
const KINDS = [
  "model",
  "embedding",
  "search",
  "wiki",
  "memory",
  "advisor",
  "issue",
  "delegation",
  "review",
  "chat",
  "routine",
  "assignment",
  "debate",
  "other",
] as const;
/** The periods the spend by kind can cover: this month, or the last days up to today. */
const PERIODS = ["month", "days7", "days30", "days90"] as const;
type Period = (typeof PERIODS)[number];
const DAYS: Record<Exclude<Period, "month">, number> = { days7: 7, days30: 30, days90: 90 };
const READS = ["getUsageReport", "getSettings"] as const;

/** Dollars in the person's language; an amount above zero but under a cent is not shown as zero. */
function useDollars() {
  const { locale } = useLocale();
  const t = useMessages("control");
  return useMemo(() => {
    const format = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
    return (usd: number | null | undefined) => {
      if (typeof usd !== "number" || !Number.isFinite(usd)) return t("use.unknownAmount");
      if (usd > 0 && usd < 0.01) return t("use.underCent", { cent: format.format(0.01) });
      return format.format(usd);
    };
  }, [locale, t]);
}

/** The share spent, in whole percent; a budget not yet spent never reads as 100%. */
const shareOf = (spent: number, budget: number, spentAll: boolean) => {
  const percent = Math.round((spent / budget) * 100);
  return spentAll ? percent : Math.min(percent, 99);
};

/** A spend against its budget: the bar, then the figure and the budget it is out of. */
function Spend({
  spent,
  budget,
  label,
  exhausted,
  note,
}: {
  spent: number;
  budget: number | null;
  label: string;
  exhausted?: boolean;
  /** The quiet note after the figure, in place of "of {budget}". */
  note?: string;
}) {
  const t = useMessages("control");
  const dollars = useDollars();
  if (budget === null || budget <= 0)
    return (
      <>
        {dollars(spent)} <small>{t(budget === null ? "use.noCap" : "use.noBudget")}</small>
      </>
    );
  const spentAll = exhausted ?? (spent > 0 && spent >= budget);
  const of = note ?? t("use.ofBudget", { budget: dollars(budget) });
  return (
    <>
      <Meter
        value={spent}
        max={budget}
        label={label}
        valueText={t("use.meterText", {
          spent: dollars(spent),
          budget: dollars(budget),
          percent: shareOf(spent, budget, spentAll),
        })}
      />
      {dollars(spent)} <small>{of}</small>
    </>
  );
}

export function UsageSection() {
  const t = useMessages("control");
  const { workspaceId } = useRouteParams("settings");
  const report = useApiQuery("getUsageReport", { workspaceId, query: {} });
  const settings = useApiQuery("getSettings", { workspaceId });
  useForgetReadOnLoss(workspaceId, READS, report.error);
  return (
    <>
      {report.isPending ? (
        <PartLoading />
      ) : report.isError ? (
        <PartError title={t("use.failed")} error={report.error} onRetry={() => void report.refetch()} />
      ) : (
        <Month workspaceId={workspaceId} report={report.data} />
      )}
      <Kinds workspaceId={workspaceId} month={report.data} />
      <GroupLabel>{t("use.defaultTitle")}</GroupLabel>
      {settings.isPending ? (
        <PartLoading />
      ) : settings.isError ? (
        <PartError
          title={t("use.settingsFailed")}
          error={settings.error}
          onRetry={() => void settings.refetch()}
        />
      ) : (
        <DefaultBudget
          // A default saved elsewhere starts the field over from it.
          key={`${workspaceId}/${settings.data.agentBudgetDefaultUsd}`}
          workspaceId={workspaceId}
          settings={settings.data}
        />
      )}
    </>
  );
}

/** The month: the workspace's budget, then what the Principal Agent and each sector spent of their own. */
function Month({ workspaceId, report }: { workspaceId: string; report: UsageReport }) {
  const t = useMessages("control");
  const { locale } = useLocale();
  const dollars = useDollars();
  const agents = useApiQuery("listAgents", { workspaceId });
  const sectors = useApiQuery("listSectors", { workspaceId });
  // The report still lists every active agent; the workspace's one is its Principal Agent.
  const principal = agents.data?.find((agent) => agent.isPrimary === true && agent.archivedAt === null);
  const mine = report.agents.find((agent) => agent.agentId === principal?.id);
  const month = new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" }).format(
    new Date(report.since),
  );
  // The cap's own numbers: only the server knows what it counts (an anonymous debate's turns in, every
  // embedding it pays out) and when the next call is refused.
  const { capUsd, countedUsd, exhausted } = report.budget;
  const title = t("use.budgetTitle", { month });
  const live = (sectors.data ?? [])
    .filter((sector) => sector.archivedAt === null)
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <Group aria-label={t("use.title")}>
        <Row
          kind="property"
          title={title}
          valueTone="strong"
          value={<Spend spent={countedUsd} budget={capUsd} exhausted={exhausted} label={title} />}
        />
      </Group>
      {exhausted && <p className="usage-note">{t("use.spentAll")}</p>}
      {(mine !== undefined || live.length > 0) && (
        <Group
          // Each sector's row is its own component, so the group is told it is a list.
          list
          label={t("use.spentThisMonth")}
        >
          {principal !== undefined && mine !== undefined && (
            <Row
              title={principal.name}
              leading={
                <Tile size="sm">
                  <AgentSigil
                    agentId={principal.id}
                    appearance={principal.appearance}
                    name=""
                    aria-hidden="true"
                    size="sm"
                  />
                </Tile>
              }
              valueTone="strong"
              value={
                <Spend
                  spent={mine.costUsd}
                  budget={mine.budgetPerMonthUsd}
                  label={t("use.agentMeter", { agent: principal.name })}
                  note={t(mine.budgetInherited ? "use.agentDefault" : "use.agentOwn", {
                    budget: dollars(mine.budgetPerMonthUsd),
                  })}
                />
              }
              link={<AppLink route="settings" params={{ workspaceId, section: "agent" }} />}
            />
          )}
          {live.map((sector) => (
            <SectorSpend key={`${workspaceId}/${sector.id}`} workspaceId={workspaceId} sector={sector} />
          ))}
        </Group>
      )}
    </>
  );
}

function SectorSpend({ workspaceId, sector }: { workspaceId: string; sector: Sector }) {
  const t = useMessages("control");
  const common = useMessages("common");
  const budget = useApiQuery("getSectorBudget", { workspaceId, sectorId: sector.id });
  let value: ReactNode;
  if (budget.isPending) value = common("state.loading");
  else if (budget.isError) value = t("use.sectorFailed");
  else
    value = (
      <Spend
        spent={budget.data.spentUsd}
        budget={budget.data.limitUsd}
        label={t("use.agentMeter", { agent: sector.name })}
      />
    );
  return (
    <Row
      title={sector.name}
      leading={<Tile size="sm" tone={toneOf(sector.id)} icon={Blocks} />}
      valueTone={budget.data === undefined ? "muted" : "strong"}
      value={value}
      link={<AppLink route="sector" params={{ workspaceId, sectorId: sector.id }} />}
    />
  );
}

/** The first day of a period, as the server reads `since`; this month asks for nothing. */
function sinceOf(period: Period): string | undefined {
  if (period === "month") return undefined;
  const day = new Date();
  day.setUTCDate(day.getUTCDate() - DAYS[period]);
  return day.toISOString().slice(0, 10);
}

/** Where the spend went by kind, over a period: this month (the month's own report) or the last days. */
function Kinds({ workspaceId, month }: { workspaceId: string; month: UsageReport | undefined }) {
  const t = useMessages("control");
  const dollars = useDollars();
  const labelId = useId();
  const [period, setPeriod] = useState<Period>("month");
  const since = sinceOf(period);
  const other = useApiQuery(
    "getUsageReport",
    { workspaceId, query: { since: since ?? "" } },
    { enabled: since !== undefined },
  );
  const report = since === undefined ? month : other.data;
  // The month's own failure already shows above; another period's shows here.
  if (since === undefined && month === undefined) return null;
  let rows: ReactNode;
  if (report === undefined)
    rows = other.isError ? (
      <PartError title={t("use.failed")} error={other.error} onRetry={() => void other.refetch()} />
    ) : (
      <PartLoading />
    );
  else if (report.perKind.length === 0) rows = <p className="usage-note">{t("use.nothingYet")}</p>;
  else
    rows = (
      <Group aria-labelledby={labelId}>
        {report.perKind.map((each) => (
          <Row
            key={each.kind}
            kind="property"
            title={t(`use.kind.${KINDS.find((kind) => kind === each.kind) ?? "other"}`)}
            detail={
              <>
                {t("use.calls", { count: each.calls })}
                {each.kind === UNBUDGETED && <>, {t("use.notCounted")}</>}
              </>
            }
            value={dollars(each.costUsd)}
          />
        ))}
      </Group>
    );
  return (
    <>
      <div className="usage-period">
        <GroupLabel id={labelId}>{t("use.byKind")}</GroupLabel>
        <Select
          size="sm"
          className="usage-period__control"
          value={period}
          aria-label={t("use.period")}
          onValueChange={(next) => {
            const picked = PERIODS.find((each) => each === next);
            if (picked !== undefined) setPeriod(picked);
          }}
        >
          {PERIODS.map((each) => (
            <SelectItem key={each} value={each}>
              {t(`use.period.${each}`)}
            </SelectItem>
          ))}
        </Select>
      </div>
      {rows}
    </>
  );
}

/** The monthly budget the Principal Agent spends from when it has none of its own. Read by whoever sees usage; changed with `configure`. */
function DefaultBudget({ workspaceId, settings }: { workspaceId: string; settings: WorkspaceSettings }) {
  const t = useMessages("control");
  const describe = useErrorMessage("control");
  const outcome = useOutcome();
  const latch = useLatch();
  const { locale } = useLocale();
  const mark = decimalMark(locale);
  const dollars = useDollars();
  const may = can(useMe(workspaceId).role, "configure");
  const [text, setText] = useState(
    settings.agentBudgetDefaultUsd === null ? "" : formatLimit(settings.agentBudgetDefaultUsd, mark),
  );
  const save = useApiMutation("updateSettings", {
    invalidates: () => [
      { method: "getSettings" as const, args: { workspaceId } },
      { method: "getUsageReport" as const, args: { workspaceId } },
    ],
  });
  const value = readLimit(text, DEFAULT_BUDGET, mark);
  const changed = value !== undefined && value !== settings.agentBudgetDefaultUsd;
  const problem =
    text.trim() !== "" && value === undefined
      ? t("use.defaultInvalid", {
          max: dollars(DEFAULT_BUDGET.max),
          example: mark === "," ? "12,50" : "12.50",
        })
      : undefined;
  return (
    <form
      aria-label={t("use.defaultTitle")}
      onSubmit={(event) => {
        event.preventDefault();
        if (!may || value === undefined || !changed) return;
        latch(() =>
          save
            .mutateAsync({ workspaceId, body: { agentBudgetDefaultUsd: value } })
            .then(() => outcome.done(t("use.defaultSaved", { budget: dollars(value) }))),
        );
      }}
    >
      <Group>
        <div className="usage-default">
          <Field
            label={t("use.defaultField")}
            hint={may ? t("use.defaultHint") : t("use.defaultReadOnly")}
            error={problem}
          >
            <Input
              inputMode="decimal"
              value={text}
              readOnly={!may}
              disabled={save.isPending}
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
          {save.isError && (
            <Callout tone="danger" role="alert">
              {describe(save.error)}
            </Callout>
          )}
        </div>
        {may && (
          <GroupActions>
            <Button type="submit" variant="primary" disabled={!changed} loading={save.isPending}>
              {t("use.defaultSave")}
            </Button>
          </GroupActions>
        )}
      </Group>
    </form>
  );
}
