import { Button, Icon } from "@vanr/ui";
import { ChevronRight, Code2, Database, Puzzle, Search, Terminal, TriangleAlert } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import type { LiveStep } from "./live.ts";
import {
  type CodeRunCardData,
  type ParsedToolCard,
  type PluginStructuredCardData,
  type PreviewTable,
  parseToolCards,
  type QueryBaseCardData,
  type RawToolCardData,
  type SearchCardData,
} from "./tool-cards.ts";

const RAW_PREVIEW_LIMIT = 4000;

function RawToggle({ raw }: { raw: string }) {
  const t = useMessages("chat");
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const isLong = raw.length > RAW_PREVIEW_LIMIT;
  const display = isLong && !expanded ? `${raw.slice(0, RAW_PREVIEW_LIMIT)}…` : raw;
  return (
    <div className="chat-tool-card__raw">
      <Button
        size="sm"
        variant="ghost"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={ChevronRight} size="sm" className="chat-step__chevron" />
        {open ? t("toolCard.hideRaw") : t("toolCard.showRaw")}
      </Button>
      {open && (
        <>
          <pre id={id} className="chat-tool-card__pre">
            {display === "" ? t("step.noOutput") : display}
          </pre>
          {isLong && (
            <Button size="sm" variant="ghost" onClick={() => setExpanded((value) => !value)}>
              {expanded ? t("toolCard.showLessRaw") : t("toolCard.showFullRaw")}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

function Facts({ facts }: { facts: readonly (string | false)[] }) {
  const shown = facts.filter((fact): fact is string => fact !== false);
  return <span className="chat-tool-card__facts">{shown.join(" · ")}</span>;
}

function DataTable({ table, label }: { table: PreviewTable; label: string }) {
  const t = useMessages("chat");
  if (table.columns.length === 0 || table.rows.length === 0) return null;
  const hiddenCols = table.totalColumns - table.columns.length;
  const cols = keyEntries(table.columns, (column) => column);
  return (
    <>
      <div className="chat-table-wrap">
        <table className="chat-table" aria-label={label}>
          <thead>
            <tr>
              {cols.map((col) => (
                <th key={col.key} scope="col">
                  {col.item}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, rowIndex) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: preview snapshot rows never reorder.
              <tr key={rowIndex}>
                {cols.map((col, colIndex) => (
                  <td key={col.key}>{row[colIndex] ?? ""}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {hiddenCols > 0 && (
        <p className="chat-tool-card__meta">{t("toolCard.moreColumns", { count: hiddenCols })}</p>
      )}
    </>
  );
}

function QueryBaseCard({ card }: { card: QueryBaseCardData }) {
  const t = useMessages("chat");
  const count = card.totalRows ?? card.table.parsedRowCount;
  const shown = card.table.rows.length;
  const more = card.nextCursor !== null || card.truncated || count > shown;
  const title = card.detail ? `${t("toolCard.queryBase")} · ${card.detail}` : t("toolCard.queryBase");
  return (
    <article className="chat-tool-card" data-tool="query_base" aria-label={title}>
      <header className="chat-tool-card__head">
        <Icon icon={Database} size="sm" />
        <span className="chat-tool-card__title">{t("toolCard.queryBase")}</span>
        {card.detail !== null && card.detail !== "" && (
          <span className="chat-tool-card__detail">{card.detail}</span>
        )}
        <Facts facts={[t("toolCard.rowsCount", { count }), card.truncated && t("toolCard.truncated")]} />
      </header>
      {card.freshness !== null && <p className="chat-tool-card__notice">{card.freshness}</p>}
      {shown === 0 ? (
        <p className="chat-tool-card__empty">{t("toolCard.noRows")}</p>
      ) : (
        <DataTable table={card.table} label={title} />
      )}
      {more && shown > 0 && (
        <p className="chat-tool-card__meta">
          {t("toolCard.showingRows", { shown, total: Math.max(count, shown) })}
        </p>
      )}
      <RawToggle raw={card.raw} />
    </article>
  );
}

function CodeRunCard({ card }: { card: CodeRunCardData }) {
  const t = useMessages("chat");
  const title = card.detail ? `${t("toolCard.codeRun")} · ${card.detail}` : t("toolCard.codeRun");
  const extraLogs = card.totalLogs - card.logs.length;
  return (
    <article
      className="chat-tool-card"
      data-tool="code_run"
      data-error={card.isError || undefined}
      aria-label={title}
    >
      <header className="chat-tool-card__head">
        <Icon icon={Code2} size="sm" />
        <span className="chat-tool-card__title">{t("toolCard.codeRun")}</span>
        {card.detail !== null && card.detail !== "" && (
          <span className="chat-tool-card__detail">{card.detail}</span>
        )}
        <Facts
          facts={[
            card.isError ? t("step.failed") : t("step.done"),
            card.truncated && t("toolCard.truncated"),
          ]}
        />
      </header>
      {card.untrustedSource !== null && (
        <p className="chat-tool-card__notice">
          <Icon icon={TriangleAlert} size="sm" />
          {t("toolCard.untrusted", { source: card.untrustedSource })}
        </p>
      )}
      {card.isError && card.errorHeadline !== null && (
        <div className="chat-tool-card__error" role="alert">
          <p className="chat-tool-card__error-head">
            {card.errorKind !== null ? `${card.errorKind}: ` : ""}
            {card.errorHeadline}
          </p>
          {card.errorStack !== null && <pre className="chat-tool-card__pre">{card.errorStack}</pre>}
        </div>
      )}
      {!card.isError && card.resultTable !== null ? (
        <DataTable table={card.resultTable} label={title} />
      ) : (
        !card.isError &&
        card.resultText !== null && <pre className="chat-tool-card__pre">{card.resultText}</pre>
      )}
      {card.logs.length > 0 && (
        <section className="chat-tool-card__logs" aria-label={t("toolCard.console")}>
          <p className="chat-tool-card__subhead">
            <Icon icon={Terminal} size="sm" />
            {t("toolCard.consoleCount", { count: card.totalLogs })}
          </p>
          <ul className="chat-tool-card__log-list">
            {card.logs.map((entry, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: immutable log snapshot lines.
              <li key={index} className="chat-tool-card__log" data-level={entry.level}>
                <span className="chat-tool-card__log-level">{entry.level}</span>
                <span>{entry.text}</span>
              </li>
            ))}
          </ul>
          {extraLogs > 0 && (
            <p className="chat-tool-card__meta">{t("toolCard.moreLogs", { count: extraLogs })}</p>
          )}
        </section>
      )}
      <RawToggle raw={card.raw} />
    </article>
  );
}

function SearchResultsCard({ card }: { card: SearchCardData }) {
  const t = useMessages("chat");
  const title = card.detail ? `${t("toolCard.search")} · ${card.detail}` : t("toolCard.search");
  const more = card.totalHits - card.hits.length;
  return (
    <article className="chat-tool-card" data-tool="search" aria-label={title}>
      <header className="chat-tool-card__head">
        <Icon icon={Search} size="sm" />
        <span className="chat-tool-card__title">{t("toolCard.search")}</span>
        {card.detail !== null && card.detail !== "" && (
          <span className="chat-tool-card__detail">{card.detail}</span>
        )}
        <Facts
          facts={[
            t("toolCard.hitsCount", { count: card.totalHits }),
            card.truncated && t("toolCard.truncated"),
          ]}
        />
      </header>
      {card.empty || card.hits.length === 0 ? (
        <p className="chat-tool-card__empty">{t("toolCard.noHits")}</p>
      ) : (
        <ul className="chat-tool-card__hits" aria-label={title}>
          {card.hits.map((hit) => (
            <li key={`${hit.rank}-${hit.title}`} className="chat-tool-card__hit">
              <div className="chat-tool-card__hit-head">
                <span className="chat-tool-card__hit-kind">{hit.sourceKind}</span>
                {hit.href !== null ? (
                  <a
                    href={hit.href}
                    className="chat-tool-card__hit-link"
                    {...(!hit.internal && { target: "_blank", rel: "noopener noreferrer nofollow" })}
                  >
                    {hit.title}
                  </a>
                ) : (
                  <span className="chat-tool-card__hit-title">{hit.title}</span>
                )}
                <span className="chat-tool-card__hit-date">{hit.date}</span>
              </div>
              {hit.snippet !== "" && <p className="chat-tool-card__hit-snippet">{hit.snippet}</p>}
            </li>
          ))}
        </ul>
      )}
      {more > 0 && <p className="chat-tool-card__meta">{t("toolCard.moreHits", { count: more })}</p>}
      <RawToggle raw={card.raw} />
    </article>
  );
}

function RawToolCard({ card }: { card: RawToolCardData }) {
  const t = useMessages("chat");
  const [expanded, setExpanded] = useState(false);
  const toolLabel =
    card.tool === "query_base"
      ? t("toolCard.queryBase")
      : card.tool === "code_run"
        ? t("toolCard.codeRun")
        : card.tool === "search"
          ? t("toolCard.search")
          : card.tool;
  const title = card.detail ? `${toolLabel} · ${card.detail}` : toolLabel;
  const isLong = card.raw.length > RAW_PREVIEW_LIMIT;
  const display = isLong && !expanded ? `${card.raw.slice(0, RAW_PREVIEW_LIMIT)}…` : card.raw;
  return (
    <article
      className="chat-tool-card"
      data-tool={card.tool}
      data-error={card.isError || undefined}
      data-raw="true"
      aria-label={title}
    >
      <header className="chat-tool-card__head">
        <Icon icon={card.isError ? TriangleAlert : Terminal} size="sm" />
        <span className="chat-tool-card__title">{toolLabel}</span>
        {card.detail !== null && card.detail !== "" && (
          <span className="chat-tool-card__detail">{card.detail}</span>
        )}
        <Facts
          facts={[
            card.isError ? t("step.failed") : t("step.done"),
            card.truncated && t("toolCard.truncated"),
          ]}
        />
      </header>
      <pre className="chat-tool-card__pre">{display === "" ? t("step.noOutput") : display}</pre>
      {isLong && (
        <div className="chat-tool-card__raw">
          <Button size="sm" variant="ghost" onClick={() => setExpanded((value) => !value)}>
            {expanded ? t("toolCard.showLessRaw") : t("toolCard.showFullRaw")}
          </Button>
        </div>
      )}
    </article>
  );
}

function keyEntries<T>(items: readonly T[], baseOf: (item: T) => string): { key: string; item: T }[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = baseOf(item);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: `${base}#${count}`, item };
  });
}

function PluginStructuredCard({ card }: { card: PluginStructuredCardData }) {
  const t = useMessages("chat");
  const { card: spec } = card;
  const label = card.detail ? `${spec.title} · ${card.detail}` : spec.title;
  return (
    <article
      className="chat-tool-card chat-tool-card--plugin"
      data-tool={card.tool}
      data-tone={spec.tone ?? "neutral"}
      aria-label={label}
    >
      <header className="chat-tool-card__head">
        <Icon icon={Puzzle} size="sm" />
        <span className="chat-tool-card__title">{spec.title}</span>
        {spec.subtitle && <span className="chat-tool-card__facts">{spec.subtitle}</span>}
        {card.truncated && <span className="chat-tool-card__facts">{t("toolCard.truncated")}</span>}
      </header>
      {spec.metrics && spec.metrics.length > 0 && (
        <div className="chat-tool-card__metrics">
          {keyEntries(spec.metrics, (m) => `${m.label}:${m.value}`).map(({ key, item: metric }) => (
            <div key={key} className="chat-tool-card__metric" data-tone={metric.tone ?? "neutral"}>
              <span className="chat-tool-card__metric-label">{metric.label}</span>
              <span className="chat-tool-card__metric-value">{metric.value}</span>
              {metric.delta && <span className="chat-tool-card__metric-delta">{metric.delta}</span>}
            </div>
          ))}
        </div>
      )}
      {spec.fields && spec.fields.length > 0 && (
        <dl className="chat-tool-card__fields">
          {keyEntries(spec.fields, (f) => `${f.label}:${f.value}`).map(({ key, item: field }) => (
            <div key={key} className="chat-tool-card__field">
              <dt>{field.label}</dt>
              <dd>{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {card.table !== null && card.table.rows.length > 0 && (
        <>
          <DataTable table={card.table} label={spec.title} />
          {card.table.parsedRowCount > card.table.rows.length && (
            <p className="chat-tool-card__meta">
              {t("toolCard.showingRows", {
                shown: card.table.rows.length,
                total: card.table.parsedRowCount,
              })}
            </p>
          )}
        </>
      )}
      {spec.callout && <p className="chat-tool-card__callout">{spec.callout}</p>}
      {spec.links && spec.links.length > 0 && (
        <ul className="chat-tool-card__links">
          {keyEntries(spec.links, (l) => `${l.label}:${l.href}`).map(({ key, item: link }) => {
            const internal = link.href.startsWith("/");
            return (
              <li key={key}>
                <a
                  href={link.href}
                  className="chat-tool-card__hit-link"
                  {...(!internal && { target: "_blank", rel: "noopener noreferrer nofollow" })}
                >
                  {link.label}
                </a>
              </li>
            );
          })}
        </ul>
      )}
      <RawToggle raw={card.raw} />
    </article>
  );
}

export function PluginCardView({ card }: { card: PluginStructuredCardData }) {
  return <PluginStructuredCard card={card} />;
}

function ToolCard({ card }: { card: ParsedToolCard }) {
  switch (card.kind) {
    case "query_base":
      return <QueryBaseCard card={card} />;
    case "code_run":
      return <CodeRunCard card={card} />;
    case "search":
      return <SearchResultsCard card={card} />;
    case "plugin_card":
      return <PluginStructuredCard card={card} />;
    case "raw":
      return <RawToolCard card={card} />;
  }
}

export function ToolOutputCards({ steps }: { steps: readonly LiveStep[] }) {
  const t = useMessages("chat");
  const cards = useMemo(() => parseToolCards(steps), [steps]);
  if (cards.length === 0) return null;
  return (
    <section className="chat-tool-cards" aria-label={t("toolCard.group")}>
      {cards.map((card) => (
        <ToolCard key={card.key} card={card} />
      ))}
    </section>
  );
}
