// The navigation of a workspace: the rail, and beside it the list column with the areas of the open
// place, what waits on the person, their conversations, and every other area at the end.
import { useApiQuery } from "@vanr/client/react";
import type { Me, WorkspaceSummary } from "@vanr/contract";
import { Button, Icon } from "@vanr/ui";
import { Plus, Search } from "lucide-react";
import { type ComponentType, Suspense, use } from "react";
import { loadSidebarChannels } from "../app/areas.ts";
import { AppLink } from "../app/navigation.tsx";
import { useMessages } from "../i18n/react.tsx";
import { useCurrentRouteId } from "./hooks.ts";
import { Rail } from "./Rail.tsx";
import { Shortcut } from "./Shortcut.tsx";
import { SECTIONS, sectionOf } from "./sections.ts";
import { WaitingList } from "./WaitingList.tsx";
import { type NavCount, navCountState } from "./waiting.ts";

type AreaId = (typeof SECTIONS)[number]["areas"][number];

export type SidebarProps = {
  me: Me;
  workspace: WorkspaceSummary;
  /** Counts shown beside an area, when there is something waiting. */
  counts: Partial<Record<AreaId, NavCount | "loading" | "failed">>;
  onRetryCounts: () => void;
  /** The list column is collapsed: only the rail shows. */
  collapsed: boolean;
  onSearch: () => void;
  /** Moves focus to the open screen: where it goes after a menu sent the person somewhere. */
  focusContent: () => void;
};

// One promise for the life of the page, so `use` sees a stable value.
let sidebarChannelsPromise: Promise<ComponentType | undefined> | undefined;

/** The chat area's channel list, once chat has built one; until then, a plain statement. */
function SidebarChannels() {
  const t = useMessages("shell");
  sidebarChannelsPromise ??= loadSidebarChannels();
  const List = use(sidebarChannelsPromise);
  return List === undefined ? <p className="side__quiet">{t("channels.reserved")}</p> : <List />;
}

function AreaLink({ area, workspaceId, count: raw }: { area: AreaId; workspaceId: string; count: NavCount }) {
  const t = useMessages("shell");
  const label = t(`route.${area}`);
  const { count, atLeast, active } = navCountState(raw);
  const ariaLabel = !active
    ? undefined
    : atLeast
      ? count === 0
        ? t("nav.countUnchecked", { label })
        : t("nav.countAtLeast", { label, count })
      : t("nav.count", { label, count });
  const badge = !active
    ? null
    : atLeast && count === 0
      ? "…"
      : count > 99
        ? "99+"
        : atLeast
          ? `${count}+`
          : count;
  return (
    <AppLink
      className="side__link"
      route={area}
      params={{ workspaceId }}
      {...(ariaLabel !== undefined && { "aria-label": ariaLabel })}
    >
      <span>{label}</span>
      {badge !== null && <span className="side__count">{badge}</span>}
    </AppLink>
  );
}

export function Sidebar({
  me,
  workspace,
  counts,
  onRetryCounts,
  collapsed,
  onSearch,
  focusContent,
}: SidebarProps) {
  const t = useMessages("shell");
  const common = useMessages("common");
  const workspaceId = workspace.id;
  const section = sectionOf(useCurrentRouteId());
  const here = section?.areas ?? [];
  const elsewhere = SECTIONS.flatMap(({ areas }) => areas).filter((area) => !here.includes(area));
  const channels = useApiQuery("listChannels", { workspaceId }).data ?? [];
  const dms = useApiQuery("getDms", { workspaceId }).data ?? [];
  const deskConversations =
    useApiQuery("listDeskConversations", { workspaceId, query: { status: "open" } }, { staleTime: 30_000 })
      .data ?? [];
  const deskUnread = deskConversations.reduce((sum, conversation) => sum + conversation.unreadCount, 0);
  const direct = new Set(dms.map((dm) => dm.channelId));
  const unread =
    dms.reduce((sum, dm) => sum + dm.unread, 0) +
    channels.reduce(
      (sum, channel) => sum + (channel.isMember && !direct.has(channel.id) ? channel.unreadCount : 0),
      0,
    );
  const countOf = (area: AreaId): NavCount => {
    const count = counts[area];
    return count === undefined || count === "loading" || count === "failed" ? 0 : count;
  };
  const links = (areas: readonly AreaId[]) =>
    areas.map((area) => (
      <li key={area}>
        <AreaLink area={area} workspaceId={workspaceId} count={countOf(area)} />
      </li>
    ));
  return (
    <div className="side">
      <Rail
        me={me}
        workspace={workspace}
        counts={{
          home: countOf("notifications"),
          chat: unread,
          desk: deskUnread,
          decisions: countOf("decisions"),
        }}
        focusContent={focusContent}
      />
      {!collapsed && (
        <div className="side__list">
          <div className="side__head">
            <button type="button" className="side__search" onClick={onSearch}>
              <Icon icon={Search} size="sm" />
              <span>{t("search.open")}</span>
              <Shortcut letter="K" />
            </button>
            <Button
              variant="ghost"
              icon={<Icon icon={Plus} />}
              aria-label={t("tabs.new")}
              onClick={onSearch}
            />
          </div>
          <div className="side__scroll">
            {section !== undefined && here.length > 0 && (
              <nav aria-label={t(`rail.${section.id}`)}>
                <ul className="side__group">{links(here)}</ul>
              </nav>
            )}
            {Object.values(counts).includes("failed") ? (
              <p className="side__quiet" role="alert">
                {t("nav.countsFailed")}{" "}
                <button type="button" className="app-link-button" onClick={onRetryCounts}>
                  {common("action.retry")}
                </button>
              </p>
            ) : (
              Object.values(counts).includes("loading") && (
                <p className="vr-visually-hidden" role="status">
                  {common("state.loading")}
                </p>
              )
            )}
            <Suspense fallback={null}>
              <WaitingList workspaceId={workspaceId} />
            </Suspense>
            <section className="side__band" aria-label={t("channels.title")}>
              <Suspense fallback={null}>
                <SidebarChannels />
              </Suspense>
            </section>
            <nav className="side__band" aria-labelledby="side-areas">
              <h2 className="side__band-title" id="side-areas">
                {t("nav.more")}
              </h2>
              <ul className="side__group side__group--pairs">{links(elsewhere)}</ul>
            </nav>
          </div>
        </div>
      )}
    </div>
  );
}
