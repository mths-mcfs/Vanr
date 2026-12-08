// The queue: everything that waits on a person, in one list, newest first. Open or closed, one kind or
// all, one sector or all; the knowledge coverage above follows the same sector. A page holds 50 items and
// "Load more" adds the next one after it.
import { useApiQuery } from "@vanr/client/react";
import type { CoverageWindow, DecisionKind } from "@vanr/contract";
import {
  Button,
  Chip,
  EmptyState,
  ErrorState,
  Field,
  Select,
  SelectItem,
  Skeleton,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@vanr/ui";
import { useState } from "react";
import { useRouteParams } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { CoveragePanel } from "./Coverage.tsx";
import { ItemCard } from "./ItemCard.tsx";
import { DECISION_KINDS } from "./payload.ts";
import { useSectors } from "./shared.tsx";

export const PAGE_SIZE = 50;
const STATUSES = ["open", "closed"] as const;
type Status = (typeof STATUSES)[number];
/** The select's value for "every sector": a sector id is never empty. */
const ALL = "all";

type Filter = { status: Status; kind: DecisionKind | null; sectorId: string | null };

export function DecisionsScreen() {
  const { workspaceId } = useRouteParams("decisions");
  return <QueueView key={workspaceId} workspaceId={workspaceId} />;
}

function QueueView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("decisions");
  const shell = useMessages("shell");
  useDocumentTitle(shell("route.decisions"));
  const sectors = useSectors(workspaceId);
  const [filter, setFilter] = useState<Filter>({ status: "open", kind: null, sectorId: null });
  const [window, setWindow] = useState<CoverageWindow>("7d");
  const change = (next: Partial<Filter>) => setFilter((current) => ({ ...current, ...next }));
  const sectorName = (id: string | null) =>
    id === null ? t("filter.sector.all") : (sectors.byId(id)?.name ?? t("filter.sector.unknown"));

  return (
    <div className="page page--wide decisions">
      <header className="decisions__head">
        <h1 className="page__title">{shell("route.decisions")}</h1>
        <p className="page__muted">{t("queue.intro")}</p>
      </header>
      <CoveragePanel
        workspaceId={workspaceId}
        sectorId={filter.sectorId}
        window={window}
        onWindowChange={setWindow}
      />
      <div className="decisions__tools">
        <Tabs
          value={filter.status}
          onValueChange={(value) => change({ status: STATUSES.find((each) => each === value) ?? "open" })}
        >
          <TabsList aria-label={t("filter.status")}>
            {STATUSES.map((each) => (
              <TabsTrigger key={each} value={each}>
                {t(`filter.status.${each}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <Field label={t("filter.sector")} className="decisions__sector">
          <Select
            value={filter.sectorId ?? ALL}
            onValueChange={(value) => change({ sectorId: value === ALL ? null : value })}
            size="sm"
          >
            <SelectItem value={ALL}>{sectorName(null)}</SelectItem>
            {sectors.list.map((sector) => (
              <SelectItem key={sector.id} value={sector.id}>
                {sector.name}
              </SelectItem>
            ))}
          </Select>
        </Field>
      </div>
      <fieldset className="decisions__kinds">
        <legend className="vr-visually-hidden">{t("filter.kind")}</legend>
        {DECISION_KINDS.map((kind) => (
          <Chip
            key={kind}
            selected={filter.kind === kind}
            onSelectedChange={(on) => change({ kind: on ? kind : null })}
          >
            {t(`kind.${kind}`)}
          </Chip>
        ))}
      </fieldset>
      <Pages
        key={`${filter.status}|${filter.kind ?? ""}|${filter.sectorId ?? ""}`}
        workspaceId={workspaceId}
        filter={filter}
        sectors={sectors}
      />
    </div>
  );
}

/** The pages loaded so far: the first, then one more per "Load more", each from the cursor before it. */
function Pages({
  workspaceId,
  filter,
  sectors,
}: {
  workspaceId: string;
  filter: Filter;
  sectors: ReturnType<typeof useSectors>;
}) {
  const t = useMessages("decisions");
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  return (
    <ul className="decisions__list" aria-label={t(`list.${filter.status}`)}>
      {cursors.map((cursor, index) => (
        <QueuePage
          key={cursor ?? "first"}
          workspaceId={workspaceId}
          filter={filter}
          cursor={cursor}
          sectors={sectors}
          first={index === 0}
          onMore={index === cursors.length - 1 ? (next) => setCursors((current) => [...current, next]) : null}
        />
      ))}
    </ul>
  );
}

function QueuePage({
  workspaceId,
  filter,
  cursor,
  sectors,
  first,
  onMore,
}: {
  workspaceId: string;
  filter: Filter;
  cursor: string | null;
  sectors: ReturnType<typeof useSectors>;
  first: boolean;
  onMore: ((cursor: string) => void) | null;
}) {
  const t = useMessages("decisions");
  const describe = useErrorMessage("decisions");
  const page = useApiQuery("listDecisions", {
    workspaceId,
    query: {
      status: filter.status,
      limit: PAGE_SIZE,
      ...(filter.kind !== null && { kind: filter.kind }),
      ...(filter.sectorId !== null && { sectorId: filter.sectorId }),
      ...(cursor !== null && { cursor }),
    },
  });
  if (page.isPending)
    return (
      <li className="decisions__loading" aria-busy="true">
        <span className="vr-visually-hidden" role="status">
          {t("list.loading")}
        </span>
        <Skeleton shape="block" />
      </li>
    );
  if (page.data === undefined)
    return (
      <li>
        <ErrorState
          title={t("list.failed")}
          description={describe(page.error)}
          action={<Button onClick={() => void page.refetch()}>{t("action.retry")}</Button>}
        />
      </li>
    );
  const { decisions, nextCursor } = page.data;
  return (
    <>
      {first && decisions.length === 0 && (
        <li>
          <EmptyState
            title={filter.status === "open" ? t("list.empty.open") : t("list.empty.closed")}
            description={t("list.empty.body")}
          />
        </li>
      )}
      {decisions.map((item) => (
        <li key={item.id}>
          <ItemCard workspaceId={workspaceId} item={item} sectors={sectors} />
        </li>
      ))}
      {onMore !== null && nextCursor !== null && (
        <li className="decisions__more">
          <Button onClick={() => onMore(nextCursor)}>{t("list.more")}</Button>
        </li>
      )}
    </>
  );
}
