// The sector's decisions: what waits on a person first, each on the decision rail, then the latest ones
// settled. Each opens on the decision's own page, where it is answered.
import { useApiQuery } from "@vanr/client/react";
import type { DecisionItem } from "@vanr/contract";
import { DecisionRailCard, EmptyState } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import type { SectorTabProps } from "./access.ts";
import { TabState } from "./TabState.tsx";

/** How many settled decisions the tab shows; the rest are on the decisions page. */
const CLOSED_SHOWN = 20;

export function DecisionsTab({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const open = useApiQuery("listDecisions", { workspaceId, query: { sectorId: sector.id, status: "open" } });
  const closed = useApiQuery("listDecisions", {
    workspaceId,
    query: { sectorId: sector.id, status: "closed", limit: CLOSED_SHOWN },
  });
  return (
    <section className="sector-tab" aria-label={t("tab.decisions")}>
      <div className="sector-tab__head">
        <p className="sector-tab__intro">{t("decisions.intro")}</p>
        <AppLink route="decisions" params={{ workspaceId }}>
          {t("decisions.all")}
        </AppLink>
      </div>
      <h3 className="sector-tab__title">{t("decisions.pending")}</h3>
      <TabState query={open} failed={t("decisions.failed")}>
        {(page) =>
          page.decisions.length === 0 ? (
            <EmptyState
              title={t("decisions.pending.empty.title")}
              description={t("decisions.pending.empty.body")}
            />
          ) : (
            <ul className="sector-rows" aria-label={t("decisions.pending")}>
              {page.decisions.map((decision) => (
                <li key={decision.id}>
                  <PendingDecision workspaceId={workspaceId} decision={decision} />
                </li>
              ))}
            </ul>
          )
        }
      </TabState>
      <h3 className="sector-tab__title">{t("decisions.closed")}</h3>
      <TabState query={closed} failed={t("decisions.failed")}>
        {(page) =>
          page.decisions.length === 0 ? (
            <p className="sector-tab__note">{t("decisions.closed.empty")}</p>
          ) : (
            <ul className="sector-rows" aria-label={t("decisions.closed")}>
              {page.decisions.map((decision) => (
                <li key={decision.id}>
                  <ClosedDecision workspaceId={workspaceId} decision={decision} />
                </li>
              ))}
            </ul>
          )
        }
      </TabState>
    </section>
  );
}

function DecisionLink({ workspaceId, decision }: { workspaceId: string; decision: DecisionItem }) {
  return (
    <AppLink route="decision" params={{ workspaceId, decisionId: decision.id }}>
      {decision.title}
    </AppLink>
  );
}

function PendingDecision({ workspaceId, decision }: { workspaceId: string; decision: DecisionItem }) {
  const t = useMessages("sectors");
  const when = useRelativeTime();
  return (
    <DecisionRailCard
      title={<DecisionLink workspaceId={workspaceId} decision={decision} />}
      kind={t(`decisions.kind.${decision.kind}`)}
      meta={
        decision.dueAt === null
          ? t("decisions.opened", { when: when(decision.createdAt) })
          : t("decisions.due", { when: when(decision.dueAt) })
      }
    >
      {decision.summary !== "" && <p className="sector-row__detail">{decision.summary}</p>}
    </DecisionRailCard>
  );
}

function ClosedDecision({ workspaceId, decision }: { workspaceId: string; decision: DecisionItem }) {
  const t = useMessages("sectors");
  const when = useRelativeTime();
  return (
    <article className="sector-row" aria-label={decision.title}>
      <div className="sector-row__main">
        <DecisionLink workspaceId={workspaceId} decision={decision} />
        <p className="sector-row__detail">
          {decision.resolution === null
            ? t(`decisions.kind.${decision.kind}`)
            : t("decisions.choice", { choice: decision.resolution.choice })}
        </p>
      </div>
      <div className="sector-row__side">
        <span className="sector-doc-status" data-status={decision.status}>
          {t(`decisions.status.${decision.status}`)}
        </span>
        <span className="sector-row__detail">{when(decision.resolvedAt ?? decision.updatedAt)}</span>
      </div>
    </article>
  );
}
