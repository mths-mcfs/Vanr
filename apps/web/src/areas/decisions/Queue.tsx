// The decisions that wait for the person, one group each, decided in place; or the ones already decided,
// one row each. Which of the two is open, and the sector or kind it is narrowed to, live in the address
// (`?status=closed`, `?sector=`, `?kind=`), so the shell's column and other screens link straight to them.
// No count and no statistics: the rail's badge already says how many wait. A page holds 50 items and
// "Load more" adds the next one after it.
import { useApiQuery } from "@vanr/client/react";
import type { DecisionItem, DecisionKind } from "@vanr/contract";
import { Button, ErrorState, Group, GroupActions, Row, Screen, Skeleton } from "@vanr/ui";
import { type ReactNode, useState } from "react";
import { z } from "zod";
import { AppLink, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { QueueItem } from "./DecisionGroup.tsx";
import { DECISION_KINDS } from "./payload.ts";
import { ItemTile, type Processes, type Sectors, useProcesses, useSectors } from "./shared.tsx";

export const PAGE_SIZE = 50;

const Address = z.object({
  status: z.enum(["open", "closed"]).optional(),
  sector: z.string().min(1).optional(),
  kind: z.enum(DECISION_KINDS).optional(),
});
type Address = z.infer<typeof Address>;
const EVERYTHING: Address = {};

type View = "waiting" | "decided";
type Filter = { view: View; kind: DecisionKind | null; sectorId: string | null };

export function DecisionsScreen() {
  const { workspaceId } = useRouteParams("decisions");
  const address = useSearch(Address, EVERYTHING);
  const filter: Filter = {
    view: address.status === "closed" ? "decided" : "waiting",
    kind: address.kind ?? null,
    sectorId: address.sector ?? null,
  };
  return (
    <QueueView
      key={`${workspaceId}|${filter.view}|${filter.kind ?? ""}|${filter.sectorId ?? ""}`}
      workspaceId={workspaceId}
      filter={filter}
    />
  );
}

function QueueView({ workspaceId, filter }: { workspaceId: string; filter: Filter }) {
  const t = useMessages("decisions");
  const shell = useMessages("shell");
  useDocumentTitle(shell("route.decisions"));
  const sectors = useSectors(workspaceId);
  const processes = useProcesses(workspaceId);
  const [count, setCount] = useState(1);
  const pages = (
    <QueuePage
      workspaceId={workspaceId}
      filter={filter}
      cursor={null}
      sectors={sectors}
      processes={processes}
      left={count - 1}
      onMore={() => setCount((current) => current + 1)}
    />
  );
  return (
    <Screen width="narrow" className="decisions">
      <h1 className="vr-visually-hidden">{shell("route.decisions")}</h1>
      {filter.view === "waiting" ? (
        <ul className="decisions-list" aria-label={t("view.waiting")}>
          {pages}
        </ul>
      ) : (
        <Group list aria-label={t("view.decided")}>
          {pages}
        </Group>
      )}
    </Screen>
  );
}

/**
 * One page of the queue, and the pages after it. Each page reads from the cursor the page before it answers
 * now, not the one it answered when it was added: after a refetch (an item resolved, dismissed or queued)
 * the chain walks again from the first page, so no row shows twice and none is skipped.
 */
function QueuePage({
  workspaceId,
  filter,
  cursor,
  sectors,
  processes,
  left,
  onMore,
}: {
  workspaceId: string;
  filter: Filter;
  cursor: string | null;
  sectors: Sectors;
  processes: Processes;
  /** How many more pages to chain after this one; the last page offers "Load more". */
  left: number;
  onMore: () => void;
}) {
  const t = useMessages("decisions");
  const describe = useErrorMessage("decisions");
  const waiting = filter.view === "waiting";
  const page = useApiQuery("listDecisions", {
    workspaceId,
    query: {
      status: waiting ? "open" : "closed",
      limit: PAGE_SIZE,
      ...(filter.kind !== null && { kind: filter.kind }),
      ...(filter.sectorId !== null && { sectorId: filter.sectorId }),
      ...(cursor !== null && { cursor }),
    },
  });
  if (page.isPending)
    return (
      <li className="decisions-state" aria-busy="true">
        <span className="vr-visually-hidden" role="status">
          {t("list.loading")}
        </span>
        <Skeleton shape="block" className="decisions-skeleton" />
      </li>
    );
  if (page.data === undefined)
    return (
      <li className="decisions-state">
        <ErrorState
          title={t("list.failed")}
          description={describe(page.error)}
          action={<Button onClick={() => void page.refetch()}>{t("action.retry")}</Button>}
        />
      </li>
    );
  const { decisions, nextCursor } = page.data;
  const more: ReactNode =
    nextCursor === null ? null : left > 0 ? (
      <QueuePage
        key={nextCursor}
        workspaceId={workspaceId}
        filter={filter}
        cursor={nextCursor}
        sectors={sectors}
        processes={processes}
        left={left - 1}
        onMore={onMore}
      />
    ) : waiting ? (
      <li className="decisions-more">
        <Button variant="quiet" onClick={onMore}>
          {t("list.more")}
        </Button>
      </li>
    ) : (
      <GroupActions>
        <Button variant="quiet" onClick={onMore}>
          {t("list.more")}
        </Button>
      </GroupActions>
    );
  return (
    <>
      {cursor === null && decisions.length === 0 && <Empty workspaceId={workspaceId} view={filter.view} />}
      {decisions.map((item) =>
        waiting ? (
          <li key={item.id}>
            <QueueItem workspaceId={workspaceId} item={item} sectors={sectors} processes={processes} />
          </li>
        ) : (
          <DecidedRow key={item.id} workspaceId={workspaceId} item={item} sectors={sectors} />
        ),
      )}
      {more}
    </>
  );
}

/** A decided item: what was asked, its sector, how it ended and when, leading to its page. */
function DecidedRow({
  workspaceId,
  item,
  sectors,
}: {
  workspaceId: string;
  item: DecisionItem;
  sectors: Sectors;
}) {
  const t = useMessages("decisions");
  const when = useRelativeTime();
  const sector = sectors.byId(item.sectorId)?.name;
  return (
    <Row
      leading={<ItemTile item={item} size="sm" />}
      title={item.title}
      detail={sector ?? t(`kind.${item.kind}`)}
      value={
        <>
          {t(`status.${item.status}`)}
          {item.resolvedAt !== null && <small>· {when(item.resolvedAt)}</small>}
        </>
      }
      link={<AppLink route="decision" params={{ workspaceId, decisionId: item.id }} />}
    />
  );
}

/** One sentence, and the one way on: from an empty wait, to what was already decided. */
function Empty({ workspaceId, view }: { workspaceId: string; view: View }) {
  const t = useMessages("decisions");
  return (
    <li className="decisions-empty">
      <p>{view === "waiting" ? t("list.empty.waiting") : t("list.empty.decided")}</p>
      {view === "waiting" && (
        <AppLink route="decisions" params={{ workspaceId }} search={{ status: "closed" }}>
          {t("list.empty.seeDecided")}
        </AppLink>
      )}
    </li>
  );
}
