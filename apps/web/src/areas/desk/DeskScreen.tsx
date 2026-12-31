import { useParams } from "@tanstack/react-router";
import { useApiQuery } from "@vanr/client/react";
import {
  can,
  DESK_PAUSE_REASONS,
  DESK_PLATFORMS,
  type DeskConversation,
  type DeskPauseReason,
  type DeskPlatform,
} from "@vanr/contract";
import {
  Button,
  EmptyState,
  Group,
  Icon,
  Input,
  Menu,
  MenuContent,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Row,
  Screen,
  Skeleton,
  useToast,
} from "@vanr/ui";
import { Activity, ArrowLeft, ListFilter } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useSearch } from "../../app/navigation.tsx";
import { ScreenError, useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { useSession } from "../../session/react.tsx";
import { DeskHealthPanel } from "./DeskHealthPanel.tsx";
import { PlatformIcon } from "./PlatformIcon.tsx";
import { StreamPane } from "./StreamPane.tsx";
import { type QueueFilters, useDeskQueue } from "./useDeskQueue.ts";

const ALL = "all";

const QueueSearch = z.object({
  view: z.enum(["resolved", "health"]).optional().catch(undefined),
  platform: z.enum(DESK_PLATFORMS).optional().catch(undefined),
  bridgeId: z.string().min(1).max(80).optional().catch(undefined),
  assignee: z.enum(["mine", "unassigned"]).optional().catch(undefined),
  sectorId: z.string().min(1).max(80).optional().catch(undefined),
  pauseReason: z.enum(DESK_PAUSE_REASONS).optional().catch(undefined),
  q: z.string().max(200).optional().catch(undefined),
});
type QueueSearchState = z.infer<typeof QueueSearch>;
const EMPTY_SEARCH: QueueSearchState = {};

function cleanSearch(state: QueueSearchState): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = {};
  if (state.view) next.view = state.view;
  if (state.platform) next.platform = state.platform;
  if (state.bridgeId) next.bridgeId = state.bridgeId;
  if (state.assignee) next.assignee = state.assignee;
  if (state.sectorId) next.sectorId = state.sectorId;
  if (state.pauseReason) next.pauseReason = state.pauseReason;
  if (state.q && state.q.trim() !== "") next.q = state.q.slice(0, 200);
  return next;
}

function linkSearchProp(state: Record<string, string | undefined>) {
  return Object.keys(state).length > 0 ? { search: state } : {};
}

export function DeskScreen() {
  const t = useMessages("desk");
  const describe = useErrorMessage("desk");
  const toast = useToast();
  const go = useGo();
  const { me } = useSession();
  const p: Record<string, unknown> = useParams({ strict: false });
  const workspaceId = typeof p.workspaceId === "string" ? p.workspaceId : "";
  const conversationId = typeof p.conversationId === "string" ? p.conversationId : undefined;
  const role = me?.workspaces.find((w) => w.id === workspaceId)?.role ?? "member";
  const canConfigure = can(role, "configure");
  const urlSearch = useSearch(QueueSearch, EMPTY_SEARCH);
  const view = urlSearch.view;
  const resolved = view === "resolved";
  const healthView = view === "health";

  const [searchDraft, setSearchDraft] = useState(urlSearch.q ?? "");
  const prevUrlQRef = useRef(urlSearch.q);
  const prevWorkspaceRef = useRef(workspaceId);
  const pendingQsRef = useRef<(string | undefined)[]>([]);
  const pendingSearchRef = useRef<QueueSearchState>(urlSearch);
  const pendingKeysRef = useRef<string[]>([]);
  const urlSearchKey = JSON.stringify(cleanSearch(urlSearch));
  const prevUrlSearchKeyRef = useRef(urlSearchKey);
  useEffect(() => {
    if (prevWorkspaceRef.current !== workspaceId) {
      prevWorkspaceRef.current = workspaceId;
      prevUrlQRef.current = urlSearch.q;
      prevUrlSearchKeyRef.current = urlSearchKey;
      pendingSearchRef.current = urlSearch;
      pendingKeysRef.current.length = 0;
      pendingQsRef.current.length = 0;
      setSearchDraft(urlSearch.q ?? "");
      return;
    }
    if (urlSearchKey !== prevUrlSearchKeyRef.current) {
      prevUrlSearchKeyRef.current = urlSearchKey;
      const keyIdx = pendingKeysRef.current.lastIndexOf(urlSearchKey);
      if (keyIdx !== -1) {
        pendingKeysRef.current.splice(0, keyIdx + 1);
        if (pendingKeysRef.current.length === 0) pendingSearchRef.current = urlSearch;
      } else {
        pendingKeysRef.current.length = 0;
        pendingSearchRef.current = urlSearch;
      }
    }
    if (urlSearch.q === prevUrlQRef.current) return;
    prevUrlQRef.current = urlSearch.q;
    const idx = pendingQsRef.current.lastIndexOf(urlSearch.q);
    if (idx !== -1) {
      pendingQsRef.current.splice(0, idx + 1);
      return;
    }
    pendingQsRef.current.length = 0;
    setSearchDraft(urlSearch.q ?? "");
  }, [workspaceId, urlSearch, urlSearchKey]);

  const updateFilters = (patch: Partial<QueueFilters>) => {
    const hasQ = "q" in patch;
    const rawQ = hasQ ? patch.q : searchDraft === "" ? undefined : searchDraft;
    const nextQ = rawQ?.slice(0, 200);
    const merged: QueueSearchState = { ...pendingSearchRef.current, ...patch, q: nextQ };
    const next = cleanSearch(merged);
    pendingSearchRef.current = merged;
    pendingKeysRef.current.push(JSON.stringify(next));
    void go("desk", { workspaceId }, { search: next, replace: true });
  };

  const handleSearchChange = (value: string) => {
    const clamped = value.slice(0, 200);
    setSearchDraft(clamped);
    const normalized = clamped.trim() === "" ? undefined : clamped;
    pendingQsRef.current.push(normalized);
    updateFilters({ q: normalized });
  };

  const filters: QueueFilters = {
    platform: urlSearch.platform,
    bridgeId: urlSearch.bridgeId,
    assignee: urlSearch.assignee,
    sectorId: urlSearch.sectorId,
    pauseReason: urlSearch.pauseReason,
    q: searchDraft === "" ? undefined : searchDraft,
  };
  const convSearch = cleanSearch({
    view,
    platform: urlSearch.platform,
    bridgeId: urlSearch.bridgeId,
    assignee: urlSearch.assignee,
    sectorId: urlSearch.sectorId,
    pauseReason: urlSearch.pauseReason,
    q: searchDraft === "" ? undefined : searchDraft,
  });

  const bridges = useApiQuery("listDeskBridges", { workspaceId }, { enabled: canConfigure }).data;
  const sectors = useApiQuery(
    "listSectors",
    { workspaceId, query: {} },
    { enabled: !healthView && !conversationId },
  ).data;
  const queue = useDeskQueue(workspaceId, resolved, !healthView, filters, (err) => {
    toast.push({ tone: "danger", title: describe(err) });
  });
  const filtered = Boolean(
    filters.platform ||
      filters.bridgeId ||
      filters.assignee ||
      filters.sectorId ||
      filters.pauseReason ||
      (filters.q && filters.q.trim() !== ""),
  );

  if (conversationId)
    return (
      <div className="desk" data-conversation="open">
        <h1 className="vr-visually-hidden">{t("title")}</h1>
        <section className="desk-side" aria-label={t("queue.label")}>
          {queue.waiting.rows.length > 0 && (
            <SideList
              label={t("queue.waiting")}
              rows={queue.waiting.rows}
              nextCursor={queue.waiting.nextCursor}
              loadingMore={queue.waiting.loadingMore}
              busy={queue.waiting.busy}
              onLoadMore={queue.waiting.loadMore}
              waiting
              workspaceId={workspaceId}
              search={convSearch}
            />
          )}
          {queue.rest.rows.length > 0 && (
            <SideList
              label={t(resolved ? "queue.resolved" : "queue.open")}
              rows={queue.rest.rows}
              nextCursor={queue.rest.nextCursor}
              loadingMore={queue.rest.loadingMore}
              busy={queue.rest.busy}
              onLoadMore={queue.rest.loadMore}
              workspaceId={workspaceId}
              search={convSearch}
            />
          )}
        </section>
        <StreamPane
          key={conversationId}
          workspaceId={workspaceId}
          conversationId={conversationId}
          role={role}
          bridges={canConfigure ? bridges : undefined}
          backSearch={convSearch}
        />
      </div>
    );

  if (healthView)
    return (
      <div className="desk">
        <QueueTitle />
        <div className="desk-queue">
          <Screen>
            <div className="desk-queue__tools">
              <AppLink className="desk-queue__back" route="desk" params={{ workspaceId }}>
                <Icon icon={ArrowLeft} size="sm" />
                {t("queue.backToOpen")}
              </AppLink>
            </div>
            <DeskHealthPanel workspaceId={workspaceId} />
          </Screen>
        </div>
      </div>
    );

  const empty = queue.waiting.rows.length === 0 && queue.rest.rows.length === 0;
  const mineActive = filters.assignee === "mine";
  const unassignedActive = filters.assignee === "unassigned";
  const openSearch = cleanSearch({ ...urlSearch, view: undefined, q: filters.q });
  const resolvedSearch = cleanSearch({ ...urlSearch, view: "resolved", q: filters.q });
  return (
    <div className="desk">
      <QueueTitle />
      <section className="desk-queue" aria-label={t("queue.label")}>
        <Screen>
          <div className="desk-queue__tools">
            {resolved && (
              <AppLink
                className="desk-queue__back"
                route="desk"
                params={{ workspaceId }}
                {...linkSearchProp(openSearch)}
              >
                <Icon icon={ArrowLeft} size="sm" />
                {t("queue.backToOpen")}
              </AppLink>
            )}
            <Input
              type="search"
              maxLength={200}
              className="desk-queue__search"
              aria-label={t("queue.search")}
              placeholder={t("queue.search")}
              value={searchDraft}
              onChange={(e) => handleSearchChange(e.target.value)}
            />
            <div className="desk-queue__quick">
              <Button
                size="sm"
                variant={mineActive ? "secondary" : "quiet"}
                aria-pressed={mineActive}
                onClick={() => updateFilters({ assignee: mineActive ? undefined : "mine" })}
              >
                {t("queue.mine")}
              </Button>
              <Button
                size="sm"
                variant={unassignedActive ? "secondary" : "quiet"}
                aria-pressed={unassignedActive}
                onClick={() => updateFilters({ assignee: unassignedActive ? undefined : "unassigned" })}
              >
                {t("queue.unassigned")}
              </Button>
            </div>
            <FilterMenu
              filters={filters}
              updateFilters={updateFilters}
              bridges={canConfigure ? bridges : undefined}
              sectors={sectors}
            />
            <AppLink
              className="desk-queue__health-link"
              route="desk"
              params={{ workspaceId }}
              search={{ view: "health" }}
              exact
            >
              <Icon icon={Activity} size="sm" />
              {t("health.open")}
            </AppLink>
          </div>
          {queue.pending ? (
            <div className="desk-queue__loading" aria-busy="true">
              <Skeleton shape="block" />
            </div>
          ) : queue.error !== undefined ? (
            <ScreenError
              title={t("queue.failed")}
              error={queue.error}
              onRetry={queue.retry}
              namespace="desk"
            />
          ) : empty ? (
            <EmptyState
              title={t(filtered ? "queue.emptyFiltered" : resolved ? "queue.resolvedEmpty" : "queue.empty")}
              {...(canConfigure &&
                !filtered &&
                !resolved &&
                bridges?.length === 0 && {
                  action: (
                    <AppLink
                      className="app-link"
                      route="settings"
                      params={{ workspaceId, section: "bridges" }}
                    >
                      {t("queue.setup")}
                    </AppLink>
                  ),
                })}
            />
          ) : (
            <>
              {queue.waiting.rows.length > 0 && (
                <QueueSection
                  section="waiting"
                  label={t("queue.waiting")}
                  rows={queue.waiting.rows}
                  nextCursor={queue.waiting.nextCursor}
                  loadingMore={queue.waiting.loadingMore}
                  busy={queue.waiting.busy}
                  onLoadMore={queue.waiting.loadMore}
                  waiting
                  workspaceId={workspaceId}
                  search={convSearch}
                />
              )}
              {queue.rest.rows.length > 0 && (
                <QueueSection
                  section={resolved ? "resolved" : "open"}
                  label={t(resolved ? "queue.resolved" : "queue.open")}
                  rows={queue.rest.rows}
                  nextCursor={queue.rest.nextCursor}
                  loadingMore={queue.rest.loadingMore}
                  busy={queue.rest.busy}
                  onLoadMore={queue.rest.loadMore}
                  workspaceId={workspaceId}
                  search={convSearch}
                />
              )}
            </>
          )}
          {!resolved && !queue.pending && queue.error === undefined && (
            <Group className="desk-queue__more">
              <Row
                title={t("queue.resolved")}
                link={<AppLink route="desk" params={{ workspaceId }} search={resolvedSearch} exact />}
              />
            </Group>
          )}
        </Screen>
      </section>
    </div>
  );
}

function QueueTitle() {
  const t = useMessages("desk");
  useDocumentTitle(t("title"));
  return <h1 className="vr-visually-hidden">{t("title")}</h1>;
}

function Channel({ platform }: { platform: DeskPlatform }) {
  const t = useMessages("desk");
  return (
    <span className="desk-channel">
      <PlatformIcon platform={platform} />
      <span className="vr-visually-hidden">{t(`platform.${platform}`)}</span>
    </span>
  );
}

function Unread({ count }: { count: number }) {
  const t = useMessages("desk");
  if (count <= 0) return null;
  return (
    <span className="desk-unread">
      <span className="vr-visually-hidden">{t("queue.unread", { count })}</span>
    </span>
  );
}

function QueueSection({
  section,
  label,
  rows,
  nextCursor,
  loadingMore,
  busy,
  onLoadMore,
  waiting = false,
  workspaceId,
  search,
}: {
  section: "waiting" | "open" | "resolved";
  label: string;
  rows: readonly DeskConversation[];
  nextCursor: string | null;
  loadingMore: boolean;
  busy: boolean;
  onLoadMore: () => Promise<void>;
  waiting?: boolean;
  workspaceId: string;
  search: Record<string, string | undefined>;
}) {
  const t = useMessages("desk");
  return (
    <div className="desk-queue__section" data-section={section}>
      <Group list label={label}>
        {rows.map((c) => (
          <ConversationRow key={c.id} c={c} waiting={waiting} workspaceId={workspaceId} search={search} />
        ))}
      </Group>
      {nextCursor !== null && (
        <div className="desk-queue__load-more">
          <Button
            variant="quiet"
            size="sm"
            loading={loadingMore}
            disabled={busy}
            onClick={() => void onLoadMore()}
          >
            {t("queue.loadMore")}
          </Button>
        </div>
      )}
    </div>
  );
}

function ConversationRow({
  c,
  waiting = false,
  workspaceId,
  search,
}: {
  c: DeskConversation;
  waiting?: boolean;
  workspaceId: string;
  search: Record<string, string | undefined>;
}) {
  const t = useMessages("desk");
  const ago = useRelativeTime();
  const when = c.lastMessageAt ?? c.createdAt;
  return (
    <Row
      className="desk-conversation"
      leading={<Channel platform={c.platform} />}
      title={
        <span className="desk-conversation__who" data-unread={c.unreadCount > 0 || undefined}>
          {c.contactName ?? c.contactHandle}
        </span>
      }
      detail={c.lastMessagePreview ?? c.subject ?? t("queue.noPreview")}
      value={
        <>
          <Unread count={c.unreadCount} />
          <time dateTime={when}>{ago(when)}</time>
        </>
      }
      valueTone={waiting ? "decision" : "muted"}
      link={
        <AppLink
          route="deskConversation"
          params={{ workspaceId, conversationId: c.id }}
          {...linkSearchProp(search)}
        />
      }
    />
  );
}

function SideList({
  label,
  rows,
  nextCursor,
  loadingMore,
  busy,
  onLoadMore,
  waiting = false,
  workspaceId,
  search,
}: {
  label: string;
  rows: readonly DeskConversation[];
  nextCursor: string | null;
  loadingMore: boolean;
  busy: boolean;
  onLoadMore: () => Promise<void>;
  waiting?: boolean;
  workspaceId: string;
  search: Record<string, string | undefined>;
}) {
  const t = useMessages("desk");
  const ago = useRelativeTime();
  return (
    <>
      <h2 className="desk-side__label">{label}</h2>
      <ul className="desk-side__list">
        {rows.map((c) => {
          const when = c.lastMessageAt ?? c.createdAt;
          return (
            <li key={c.id}>
              <AppLink
                className="desk-side__row"
                route="deskConversation"
                params={{ workspaceId, conversationId: c.id }}
                {...linkSearchProp(search)}
                data-unread={c.unreadCount > 0 || undefined}
              >
                <Channel platform={c.platform} />
                <span className="desk-side__name">{c.contactName ?? c.contactHandle}</span>
                <Unread count={c.unreadCount} />
                <time
                  className="desk-side__when"
                  data-tone={waiting ? "decision" : undefined}
                  dateTime={when}
                >
                  {ago(when)}
                </time>
              </AppLink>
            </li>
          );
        })}
      </ul>
      {nextCursor !== null && (
        <div className="desk-side__load-more">
          <Button
            variant="quiet"
            size="sm"
            loading={loadingMore}
            disabled={busy}
            onClick={() => void onLoadMore()}
          >
            {t("queue.loadMore")}
          </Button>
        </div>
      )}
    </>
  );
}

function FilterMenu({
  filters,
  updateFilters,
  bridges,
  sectors,
}: {
  filters: QueueFilters;
  updateFilters: (patch: Partial<QueueFilters>) => void;
  bridges: readonly { id: string; label: string }[] | undefined;
  sectors: readonly { id: string; name: string }[] | undefined;
}) {
  const t = useMessages("desk");
  const bridge = bridges?.find((b) => b.id === filters.bridgeId);
  const sector = sectors?.find((s) => s.id === filters.sectorId);
  const summary = [
    filters.platform ? t(`platform.${filters.platform}`) : null,
    bridge ? bridge.label : null,
    sector ? sector.name : null,
    filters.pauseReason ? t(`pauseReason.${filters.pauseReason}`) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          variant="quiet"
          icon={<Icon icon={ListFilter} size="sm" />}
          aria-label={summary ? `${t("queue.filter")}: ${summary}` : t("queue.filter")}
        >
          {summary || t("queue.filter")}
        </Button>
      </MenuTrigger>
      <MenuContent align="end">
        <MenuLabel>{t("queue.platform")}</MenuLabel>
        <MenuRadioGroup
          value={filters.platform ?? ALL}
          onValueChange={(v) => updateFilters({ platform: v === ALL ? undefined : (v as DeskPlatform) })}
        >
          <MenuRadioItem value={ALL}>{t("queue.allPlatforms")}</MenuRadioItem>
          {DESK_PLATFORMS.map((each) => (
            <MenuRadioItem key={each} value={each}>
              {t(`platform.${each}`)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {bridges && bridges.length > 0 && (
          <>
            <MenuSeparator />
            <MenuLabel>{t("queue.bridge")}</MenuLabel>
            <MenuRadioGroup
              value={filters.bridgeId ?? ALL}
              onValueChange={(v) => updateFilters({ bridgeId: v === ALL ? undefined : v })}
            >
              <MenuRadioItem value={ALL}>{t("queue.allBridges")}</MenuRadioItem>
              {bridges.map((b) => (
                <MenuRadioItem key={b.id} value={b.id}>
                  {b.label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </>
        )}
        {sectors && sectors.length > 0 && (
          <>
            <MenuSeparator />
            <MenuLabel>{t("queue.sector")}</MenuLabel>
            <MenuRadioGroup
              value={filters.sectorId ?? ALL}
              onValueChange={(v) => updateFilters({ sectorId: v === ALL ? undefined : v })}
            >
              <MenuRadioItem value={ALL}>{t("queue.allSectors")}</MenuRadioItem>
              {sectors.map((s) => (
                <MenuRadioItem key={s.id} value={s.id}>
                  {s.name}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </>
        )}
        <MenuSeparator />
        <MenuLabel>{t("queue.pauseReason")}</MenuLabel>
        <MenuRadioGroup
          value={filters.pauseReason ?? ALL}
          onValueChange={(v) =>
            updateFilters({ pauseReason: v === ALL ? undefined : (v as DeskPauseReason) })
          }
        >
          <MenuRadioItem value={ALL}>{t("queue.allPauseReasons")}</MenuRadioItem>
          {DESK_PAUSE_REASONS.map((each) => (
            <MenuRadioItem key={each} value={each}>
              {t(`pauseReason.${each}`)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}
