// The sector's decisions: what waits on a person first, each on the decision rail, then the settled ones.
// Both come newest raised first, the order the server pages them in, with more on request. Each opens on
// the decision's own page, where it is answered. The server lists a sector's decisions only to its members.
import { type QueryClient, useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { queryKey, shouldRetry, useVanrClient } from "@vanr/client/react";
import type { DecisionItem } from "@vanr/contract";
import { Button, Callout, DecisionRailCard, EmptyState } from "@vanr/ui";
import { type ReactNode, useEffect } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import type { SectorTabProps } from "./access.ts";
import { MembersOnly, TabState } from "./TabState.tsx";

/** How many decisions a list asks for at a time; the next ones come with "Show more". */
const PAGE = 20;

type Status = "open" | "closed";
type AccessScope = "member" | "outside";

/**
 * Tracks a monotonic generation per QueryClient + viewer + sector so an access transition
 * ("outside" <-> "member") never reuses an earlier cached response from the previous scope.
 */
const scopeGenerations = new WeakMap<QueryClient, Map<string, { scope: AccessScope; gen: number }>>();

function scopeGeneration(queryClient: QueryClient, key: string, scope: AccessScope): number {
  let bySector = scopeGenerations.get(queryClient);
  if (bySector === undefined) {
    bySector = new Map();
    scopeGenerations.set(queryClient, bySector);
  }
  const previous = bySector.get(key);
  if (previous === undefined) {
    bySector.set(key, { scope, gen: 0 });
    return 0;
  }
  if (previous.scope !== scope) {
    const next = { scope, gen: previous.gen + 1 };
    bySector.set(key, next);
    return next.gen;
  }
  return previous.gen;
}

export function DecisionsTab({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const queryClient = useQueryClient();
  const outside = access.known && !access.member;
  const scope: AccessScope = outside ? "outside" : "member";
  const generation = scopeGeneration(queryClient, `${workspaceId}:${sector.id}:${access.me}`, scope);
  return (
    <section className="sector-tab" aria-label={t("tab.decisions")}>
      <div className="sector-tab__head">
        <p className="sector-tab__intro">{t("decisions.intro")}</p>
        <AppLink route="decisions" params={{ workspaceId }}>
          {t("decisions.all")}
        </AppLink>
      </div>
      <h3 className="sector-tab__title">{t("decisions.pending")}</h3>
      <DecisionList
        workspaceId={workspaceId}
        sectorId={sector.id}
        status="open"
        scope={scope}
        generation={generation}
        label={t("decisions.pending")}
        empty={
          outside ? (
            <MembersOnly body={t("decisions.forbidden")} />
          ) : (
            <EmptyState
              title={t("decisions.pending.empty.title")}
              description={t("decisions.pending.empty.body")}
            />
          )
        }
        row={(decision) => <PendingDecision workspaceId={workspaceId} decision={decision} />}
      />
      <DecisionList
        workspaceId={workspaceId}
        sectorId={sector.id}
        status="closed"
        scope={scope}
        generation={generation}
        label={t("decisions.closed")}
        heading={
          <>
            <h3 className="sector-tab__title">{t("decisions.closed")}</h3>
            <p className="sector-tab__note">{t("decisions.closed.order")}</p>
          </>
        }
        hideHeadingWhenEmpty={outside}
        empty={outside ? null : <p className="sector-tab__note">{t("decisions.closed.empty")}</p>}
        row={(decision) => <ClosedDecision workspaceId={workspaceId} decision={decision} />}
      />
    </section>
  );
}

/** One status's decisions, newest raised first as the server pages them, a page at a time. */
function DecisionList({
  workspaceId,
  sectorId,
  status,
  scope,
  generation,
  label,
  heading,
  hideHeadingWhenEmpty = false,
  empty,
  row,
}: {
  workspaceId: string;
  sectorId: string;
  status: Status;
  /** Separates member and outsider caches so revoking sector access immediately clears sector-only items. */
  scope: AccessScope;
  /** Monotonic transition counter so returning to a prior scope waits for a fresh response. */
  generation: number;
  label: string;
  heading?: ReactNode;
  hideHeadingWhenEmpty?: boolean;
  empty: ReactNode;
  row: (decision: DecisionItem) => ReactNode;
}) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const query = { sectorId, status, limit: PAGE };
  const baseKey = [...queryKey(client, "listDecisions", { workspaceId, query }), "pages"] as const;
  useEffect(() => {
    if (generation === 0) return;
    queryClient.removeQueries({
      queryKey: [
        ...queryKey(client, "listDecisions", { workspaceId, query: { sectorId, status, limit: PAGE } }),
        "pages",
      ],
      predicate: (entry) => entry.queryKey.at(-1) !== generation,
    });
  }, [client, generation, queryClient, sectorId, status, workspaceId]);
  const pages = useInfiniteQuery({
    queryKey: [...baseKey, scope, generation],
    queryFn: ({ pageParam, signal }) =>
      client.call(
        "listDecisions",
        { workspaceId, query: pageParam === undefined ? query : { ...query, cursor: pageParam } },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    retry: shouldRetry,
  });
  const decisions = pages.data?.pages.flatMap((page) => page.decisions);
  // A later page that failed keeps the ones already shown, with the reason under them.
  const moreFailed = pages.isError && pages.data !== undefined;
  return (
    <TabState
      query={{ data: decisions, error: pages.error, isError: pages.isError, refetch: pages.refetch }}
      failed={t("decisions.failed")}
    >
      {(list) =>
        list.length === 0 ? (
          <>
            {!hideHeadingWhenEmpty && heading}
            {empty}
          </>
        ) : (
          <>
            {heading}
            <ul className="sector-rows" aria-label={label}>
              {list.map((decision) => (
                <li key={decision.id}>{row(decision)}</li>
              ))}
            </ul>
            {moreFailed && <Callout tone="danger">{describe(pages.error)}</Callout>}
            {pages.hasNextPage && (
              <div>
                <Button
                  size="sm"
                  loading={pages.isFetchingNextPage}
                  onClick={() => {
                    if (!pages.isFetchingNextPage) void pages.fetchNextPage();
                  }}
                >
                  {t("decisions.more")}
                </Button>
              </div>
            )}
          </>
        )
      }
    </TabState>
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
