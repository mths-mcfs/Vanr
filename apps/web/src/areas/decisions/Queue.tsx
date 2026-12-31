import { useApiQuery } from "@vanr/client/react";
import { can, type DecisionItem, type DecisionKind } from "@vanr/contract";
import { Button, ErrorState, Group, GroupActions, Row, Screen, Select, SelectItem, Skeleton } from "@vanr/ui";
import { type ReactNode, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { BatchBar, type BatchFeedback } from "./BatchBar.tsx";
import { type QueueBatchSelection, QueueItem } from "./DecisionGroup.tsx";
import {
  batchCompatibilityKey,
  batchIneligibleReason,
  DECISION_KINDS,
  MAX_BATCH_SELECTION,
} from "./payload.ts";
import { ItemTile, type Processes, type Sectors, useMe, useProcesses, useSectors } from "./shared.tsx";

export const PAGE_SIZE = 50;

const ALL = "__all__";

const Address = z.object({
  status: z.enum(["open", "closed"]).optional(),
  sector: z.string().min(1).optional(),
  kind: z.enum(DECISION_KINDS).optional(),
  urgent: z.enum(["1", "true"]).optional(),
  order: z.enum(["oldest", "newest"]).optional(),
});
type Address = z.infer<typeof Address>;
const EVERYTHING: Address = {};

type View = "waiting" | "decided";
type QueueOrder = "oldest" | "newest";
type Filter = {
  view: View;
  kind: DecisionKind | null;
  sectorId: string | null;
  urgent: boolean;
  order: QueueOrder;
};

type SearchPatch = {
  status?: "open" | "closed";
  sector?: string | null;
  kind?: DecisionKind | null;
  urgent?: boolean;
  order?: QueueOrder | null;
};

const defaultOrderFor = (view: View): QueueOrder => (view === "waiting" ? "oldest" : "newest");

function nextQueueSearch(current: Filter, patch: SearchPatch): Record<string, string> {
  const status = patch.status ?? (current.view === "decided" ? "closed" : "open");
  const nextView: View = status === "closed" ? "decided" : "waiting";
  const statusChanged = patch.status !== undefined && nextView !== current.view;
  const sector = patch.sector === undefined ? current.sectorId : patch.sector;
  const kind = patch.kind === undefined ? current.kind : patch.kind;
  const urgent = patch.urgent === undefined ? current.urgent : patch.urgent;
  const order =
    patch.order !== undefined ? patch.order : statusChanged ? defaultOrderFor(nextView) : current.order;
  const search: Record<string, string> = {};
  if (nextView === "decided") search.status = "closed";
  if (sector !== null) search.sector = sector;
  if (kind !== null) search.kind = kind;
  if (urgent) search.urgent = "1";
  if (order !== null && order !== defaultOrderFor(nextView)) search.order = order;
  return search;
}

export function DecisionsScreen() {
  const { workspaceId } = useRouteParams("decisions");
  const address = useSearch(Address, EVERYTHING);
  const view: View = address.status === "closed" ? "decided" : "waiting";
  const filter: Filter = {
    view,
    kind: address.kind ?? null,
    sectorId: address.sector ?? null,
    urgent: address.urgent === "1" || address.urgent === "true",
    order: address.order ?? defaultOrderFor(view),
  };
  return <QueueView workspaceId={workspaceId} filter={filter} />;
}

function QueueView({ workspaceId, filter }: { workspaceId: string; filter: Filter }) {
  const shell = useMessages("shell");
  useDocumentTitle(shell("route.decisions"));
  const sectors = useSectors(workspaceId);
  const processes = useProcesses(workspaceId);
  const statusRef = useRef<HTMLButtonElement>(null);
  const listKey = `${workspaceId}|${filter.view}|${filter.kind ?? ""}|${filter.sectorId ?? ""}|${filter.urgent ? "1" : ""}|${filter.order}`;
  return (
    <Screen width="narrow" className="decisions">
      <h1 className="vr-visually-hidden">{shell("route.decisions")}</h1>
      <QueueFilters workspaceId={workspaceId} filter={filter} sectors={sectors} statusRef={statusRef} />
      <QueueList
        key={listKey}
        workspaceId={workspaceId}
        filter={filter}
        sectors={sectors}
        processes={processes}
        onClearFocus={() => statusRef.current?.focus()}
      />
    </Screen>
  );
}

function QueueList({
  workspaceId,
  filter,
  sectors,
  processes,
  onClearFocus,
}: {
  workspaceId: string;
  filter: Filter;
  sectors: Sectors;
  processes: Processes;
  onClearFocus: () => void;
}) {
  const t = useMessages("decisions");
  const me = useMe(workspaceId);
  const isAdmin = can(me.role, "configure");
  const [count, setCount] = useState(1);
  const countRef = useRef(count);
  countRef.current = count;
  const snapshotsRef = useRef<
    Map<number, { items: readonly DecisionItem[]; isLast: boolean; fetching: boolean }>
  >(new Map());
  const [selectedMap, setSelectedMap] = useState<Map<string, DecisionItem>>(() => new Map());
  const [feedback, setFeedback] = useState<BatchFeedback | null>(null);
  const selected = useMemo(() => [...selectedMap.values()], [selectedMap]);
  const activeKey = useMemo(
    () => (selected[0] === undefined ? null : batchCompatibilityKey(selected[0], isAdmin)),
    [selected, isAdmin],
  );

  const onSnapshot = useCallback(
    (
      depth: number,
      snapshot: { items: readonly DecisionItem[]; isLast: boolean; fetching: boolean } | null,
    ) => {
      const snaps = snapshotsRef.current;
      if (snapshot === null) {
        snaps.delete(depth);
        return;
      }
      snaps.set(depth, snapshot);
      const visible = new Map<string, DecisionItem>();
      let complete = false;
      for (let d = 0; d < countRef.current; d++) {
        const snap = snaps.get(d);
        if (snap === undefined || snap.fetching) break;
        for (const row of snap.items) visible.set(row.id, row);
        if (snap.isLast || d === countRef.current - 1) {
          complete = true;
          break;
        }
      }
      setSelectedMap((prev) => {
        if (prev.size === 0) return prev;
        let next: Map<string, DecisionItem> | null = null;
        for (const [id, picked] of prev) {
          const fresh = visible.get(id);
          const drop =
            fresh !== undefined
              ? fresh.status !== "pending" || fresh.updatedAt !== picked.updatedAt
              : complete;
          if (!drop) continue;
          if (next === null) next = new Map(prev);
          next.delete(id);
        }
        return next ?? prev;
      });
    },
    [],
  );

  const toggleBatch = (target: DecisionItem) => {
    setFeedback(null);
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (next.delete(target.id)) return next;
      if (next.size >= MAX_BATCH_SELECTION) return prev;
      const first = next.values().next().value as DecisionItem | undefined;
      if (
        batchIneligibleReason(target) !== null ||
        (first !== undefined &&
          batchCompatibilityKey(target, isAdmin) !== batchCompatibilityKey(first, isAdmin))
      )
        return prev;
      return next.set(target.id, target);
    });
  };

  const batchFor = (item: DecisionItem): QueueBatchSelection => {
    const isSelected = selectedMap.has(item.id);
    const disabledReason =
      batchIneligibleReason(item) ??
      (!isSelected && activeKey !== null && batchCompatibilityKey(item, isAdmin) !== activeKey
        ? "heterogeneous"
        : !isSelected && selected.length >= MAX_BATCH_SELECTION
          ? "limit_reached"
          : null);
    return { active: selected.length > 0, selected: isSelected, disabledReason, onToggle: toggleBatch };
  };

  const pages = (
    <QueuePage
      workspaceId={workspaceId}
      filter={filter}
      cursor={null}
      sectors={sectors}
      processes={processes}
      left={count - 1}
      depth={0}
      onMore={() => setCount((current) => current + 1)}
      onClearFocus={onClearFocus}
      onSnapshot={filter.view === "waiting" ? onSnapshot : undefined}
      batchFor={filter.view === "waiting" ? batchFor : undefined}
    />
  );
  return filter.view === "waiting" ? (
    <>
      <BatchBar
        workspaceId={workspaceId}
        selected={selected}
        feedback={feedback}
        onClear={() => {
          setSelectedMap(new Map());
          setFeedback(null);
        }}
        onDone={(resolvedIds, nextFeedback) => {
          setFeedback(nextFeedback);
          setSelectedMap((prev) => {
            const next = new Map(prev);
            for (const id of resolvedIds) next.delete(id);
            return next;
          });
        }}
      />
      <ul className="decisions-list" aria-label={t("view.waiting")}>
        {pages}
      </ul>
    </>
  ) : (
    <Group list aria-label={t("view.decided")}>
      {pages}
    </Group>
  );
}

function QueueFilters({
  workspaceId,
  filter,
  sectors,
  statusRef,
}: {
  workspaceId: string;
  filter: Filter;
  sectors: Sectors;
  statusRef: RefObject<HTMLButtonElement | null>;
}) {
  const t = useMessages("decisions");
  const go = useGo();
  const sortedSectors = useMemo(
    () => [...sectors.list].sort((a, b) => a.name.localeCompare(b.name)),
    [sectors.list],
  );
  const update = (patch: SearchPatch) =>
    void go("decisions", { workspaceId }, { search: nextQueueSearch(filter, patch) });

  return (
    <fieldset className="decisions-bar" aria-label={t("filter.bar")}>
      <Select
        ref={statusRef}
        aria-label={t("filter.status")}
        value={filter.view === "decided" ? "closed" : "open"}
        onValueChange={(value) => {
          if (value === "open" || value === "closed") update({ status: value });
        }}
      >
        <SelectItem value="open">{t("view.waiting")}</SelectItem>
        <SelectItem value="closed">{t("view.decided")}</SelectItem>
      </Select>
      <Select
        aria-label={t("filter.sector")}
        value={filter.sectorId ?? ALL}
        onValueChange={(value) => update({ sector: value === ALL ? null : value })}
      >
        <SelectItem value={ALL}>{t("filter.sector.all")}</SelectItem>
        {sortedSectors.map((sector) => (
          <SelectItem key={sector.id} value={sector.id}>
            {sector.name}
          </SelectItem>
        ))}
        {filter.sectorId !== null && sectors.byId(filter.sectorId) === undefined && (
          <SelectItem value={filter.sectorId}>{t("filter.sector.unknown")}</SelectItem>
        )}
      </Select>
      <Select
        aria-label={t("filter.kind")}
        value={filter.kind ?? ALL}
        onValueChange={(value) => {
          if (value === ALL) {
            update({ kind: null });
            return;
          }
          const picked = DECISION_KINDS.find((candidate) => candidate === value);
          if (picked !== undefined) update({ kind: picked });
        }}
      >
        <SelectItem value={ALL}>{t("filter.kind.all")}</SelectItem>
        {DECISION_KINDS.map((kind) => (
          <SelectItem key={kind} value={kind}>
            {t(`kind.${kind}`)}
          </SelectItem>
        ))}
      </Select>
      <Select
        aria-label={t("filter.urgency")}
        value={filter.urgent ? "urgent" : ALL}
        onValueChange={(value) => update({ urgent: value === "urgent" })}
      >
        <SelectItem value={ALL}>{t("filter.urgency.all")}</SelectItem>
        <SelectItem value="urgent">{t("filter.urgency.urgent")}</SelectItem>
      </Select>
      <Select
        className="decisions-bar__order"
        aria-label={t("filter.order")}
        value={filter.order}
        onValueChange={(value) => {
          if (value === "oldest" || value === "newest") update({ order: value });
        }}
      >
        <SelectItem value="oldest">{t("filter.order.oldest")}</SelectItem>
        <SelectItem value="newest">{t("filter.order.newest")}</SelectItem>
      </Select>
    </fieldset>
  );
}

function QueuePage({
  workspaceId,
  filter,
  cursor,
  sectors,
  processes,
  left,
  depth,
  onMore,
  onClearFocus,
  onSnapshot,
  batchFor,
}: {
  workspaceId: string;
  filter: Filter;
  cursor: string | null;
  sectors: Sectors;
  processes: Processes;
  left: number;
  depth: number;
  onMore: () => void;
  onClearFocus: () => void;
  onSnapshot?: (
    depth: number,
    snapshot: { items: readonly DecisionItem[]; isLast: boolean; fetching: boolean } | null,
  ) => void;
  batchFor?: (item: DecisionItem) => QueueBatchSelection;
}) {
  const t = useMessages("decisions");
  const describe = useErrorMessage("decisions");
  const waiting = filter.view === "waiting";
  const page = useApiQuery("listDecisions", {
    workspaceId,
    query: {
      status: waiting ? "open" : "closed",
      order: filter.order,
      limit: PAGE_SIZE,
      ...(filter.kind !== null && { kind: filter.kind }),
      ...(filter.sectorId !== null && { sectorId: filter.sectorId }),
      ...(filter.urgent && { urgent: "1" as const }),
      ...(cursor !== null && { cursor }),
    },
  });
  useEffect(() => {
    if (onSnapshot === undefined || page.data === undefined) return;
    onSnapshot(depth, {
      items: page.data.decisions,
      isLast: page.data.nextCursor === null,
      fetching: page.isFetching,
    });
    return () => onSnapshot(depth, null);
  }, [depth, onSnapshot, page.data, page.isFetching]);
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
  const narrowed = filter.sectorId !== null || filter.kind !== null || filter.urgent;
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
        depth={depth + 1}
        onMore={onMore}
        onClearFocus={onClearFocus}
        onSnapshot={onSnapshot}
        batchFor={batchFor}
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
      {cursor === null && decisions.length === 0 && (
        <Empty workspaceId={workspaceId} view={filter.view} narrowed={narrowed} onClearFocus={onClearFocus} />
      )}
      {decisions.map((item) =>
        waiting ? (
          <li key={item.id}>
            <QueueItem
              workspaceId={workspaceId}
              item={item}
              sectors={sectors}
              processes={processes}
              batch={batchFor?.(item)}
            />
          </li>
        ) : (
          <DecidedRow key={item.id} workspaceId={workspaceId} item={item} sectors={sectors} />
        ),
      )}
      {more}
    </>
  );
}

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

function Empty({
  workspaceId,
  view,
  narrowed,
  onClearFocus,
}: {
  workspaceId: string;
  view: View;
  narrowed: boolean;
  onClearFocus: () => void;
}) {
  const t = useMessages("decisions");
  return (
    <li className="decisions-empty">
      <p>
        {narrowed
          ? t("list.empty.narrowed")
          : view === "waiting"
            ? t("list.empty.waiting")
            : t("list.empty.decided")}
      </p>
      {narrowed ? (
        <AppLink
          route="decisions"
          params={{ workspaceId }}
          search={view === "decided" ? { status: "closed" } : {}}
          onClick={onClearFocus}
        >
          {t("filter.clear")}
        </AppLink>
      ) : (
        view === "waiting" && (
          <AppLink route="decisions" params={{ workspaceId }} search={{ status: "closed" }}>
            {t("list.empty.seeDecided")}
          </AppLink>
        )
      )}
    </li>
  );
}
