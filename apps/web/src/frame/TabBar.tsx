// The open tabs, over the screen of the one that is open. A tab knows where it leads and nothing else:
// what it is called and whether it has something unread is read from the lists the app already keeps.
import { useApiQuery } from "@vanr/client/react";
import { AgentSigil, Icon } from "@vanr/ui";
import { Hash, Settings, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { AppLink } from "../app/navigation.tsx";
import { useLookup, useMessages } from "../i18n/react.tsx";
import { sectionOf } from "./sections.ts";
import { type Tab, tabId } from "./TabStore.ts";

type TabBarProps = {
  tabs: readonly Tab[];
  active: string | undefined;
  /** What the open screens called themselves, by tab: for what no list names. */
  heard: ReadonlyMap<string, string>;
  onClose: (id: string) => void;
};

export function TabBar({ tabs, active, heard, onClose }: TabBarProps) {
  const t = useMessages("shell");
  const list = useRef<HTMLDivElement>(null);
  const ids = tabs.map(tabId);
  // One tab stop for the whole strip: the tab the arrows reached, or the open one.
  const [reached, setReached] = useState<string>();
  const stop = reached !== undefined && ids.includes(reached) ? reached : (active ?? ids[0]);
  const focusTab = (index: number) => {
    const links = list.current?.querySelectorAll<HTMLElement>('[role="tab"]');
    links?.item((index + links.length) % links.length)?.focus();
  };
  const close = (id: string) => {
    const at = ids.indexOf(id);
    const inside = list.current?.contains(document.activeElement) ?? false;
    onClose(id);
    // The closed tab leaves with the focus: its neighbour takes it.
    if (inside) requestAnimationFrame(() => focusTab(Math.min(at, ids.length - 2)));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>, id: string) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const at = ids.indexOf(id);
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: ids.length - 1 }[event.key];
    if (to !== undefined) focusTab(to);
    else if (event.key === " ") event.currentTarget.click();
    else if (event.key === "Delete" && canClose(tabs, id)) close(id);
    else return;
    event.preventDefault();
  };
  // The open tab stays in sight, also when the names of the others arrive and push it along.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a tab more or less is other elements to follow.
  useEffect(() => {
    const strip = list.current;
    if (strip === null) return;
    const follow = new ResizeObserver(() => {
      const open = strip.querySelector("[data-selected]");
      open?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    for (const tab of strip.children) follow.observe(tab);
    return () => follow.disconnect();
  }, [active, ids.join()]);
  return (
    <div
      className="tabs"
      role="tablist"
      aria-label={t("tabs.label")}
      ref={list}
      onBlur={() => setReached(undefined)}
    >
      {tabs.map((tab) => {
        const id = tabId(tab);
        return (
          <TabItem
            key={id}
            tab={tab}
            selected={id === active}
            stop={id === stop}
            heard={heard.get(id)}
            onFocus={() => setReached(id)}
            onKeyDown={(event) => onKeyDown(event, id)}
            onClose={canClose(tabs, id) ? () => close(id) : undefined}
          />
        );
      })}
    </div>
  );
}

/** The last tab closes to Home, so Home alone has nowhere to close to. */
const canClose = (tabs: readonly Tab[], id: string) =>
  tabs.length > 1 || tabs.some((tab) => tabId(tab) === id && tab.routeId !== "home");

function TabItem({
  tab,
  selected,
  stop,
  heard,
  onFocus,
  onKeyDown,
  onClose,
}: {
  tab: Tab;
  selected: boolean;
  stop: boolean;
  heard: string | undefined;
  onFocus: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onClose: (() => void) | undefined;
}) {
  const t = useMessages("shell");
  const { title, unread } = useTabFace(tab, heard);
  return (
    <div className="tab" role="presentation" data-selected={selected || undefined}>
      <AppLink
        className="tab__link"
        role="tab"
        route={tab.routeId}
        params={tab.params as never}
        search={tab.search}
        aria-selected={selected}
        aria-controls="content"
        aria-label={unread > 0 ? t("tabs.unread", { title, count: unread }) : title}
        aria-keyshortcuts={onClose === undefined ? undefined : "Delete"}
        tabIndex={stop ? 0 : -1}
        title={title}
        draggable={false}
        onFocus={onFocus}
        onKeyDown={onKeyDown}
        onAuxClick={(event) => {
          if (event.button !== 1 || onClose === undefined) return;
          event.preventDefault();
          onClose();
        }}
      >
        <TabIcon tab={tab} />
        <span className="tab__title">{title}</span>
        {unread > 0 && <span className="tab__unread" />}
      </AppLink>
      {onClose !== undefined && (
        <button
          type="button"
          className="tab__close"
          // The keyboard closes a tab with Delete, on the tab itself.
          tabIndex={-1}
          aria-hidden="true"
          title={t("tabs.close", { title })}
          onClick={onClose}
        >
          <Icon icon={X} size="sm" />
        </button>
      )}
    </div>
  );
}

function TabIcon({ tab }: { tab: Tab }) {
  if (tab.routeId === "channel") return <Icon icon={Hash} size="sm" />;
  const { agentId } = tab.params;
  if (agentId !== undefined && tab.routeId !== "agentMemory")
    return <AgentSigil className="tab__sigil" agentId={agentId} name="" size="sm" aria-hidden="true" />;
  return <Icon icon={sectionOf(tab.routeId)?.icon ?? Settings} size="sm" />;
}

/** The name of a tab and how much is unread in it. */
function useTabFace(tab: Tab, heard: string | undefined): { title: string; unread: number } {
  const t = useMessages("shell");
  const lookup = useLookup("shell");
  const { routeId, params, search } = tab;
  const workspaceId = params.workspaceId ?? "";
  const chat = routeId === "channel" || routeId === "dmPerson" || routeId === "dmAgent";
  const ofBase = routeId === "base" || routeId === "baseRow";
  const channels = useApiQuery("listChannels", { workspaceId }, { enabled: chat }).data;
  const dms = useApiQuery("getDms", { workspaceId }, { enabled: chat }).data;
  const agents = useApiQuery("listAgents", { workspaceId }, { enabled: params.agentId !== undefined }).data;
  const people = useApiQuery("getPeople", { workspaceId }, { enabled: routeId === "dmPerson" }).data;
  const pages = useApiQuery("listWikiPages", { workspaceId }, { enabled: routeId === "wikiPage" }).data;
  const base = useApiQuery("getBase", { workspaceId, baseId: params.baseId ?? "" }, { enabled: ofBase }).data;
  const deskConversation = useApiQuery(
    "getDeskConversation",
    { workspaceId, conversationId: params.conversationId ?? "" },
    { enabled: routeId === "deskConversation" },
  ).data;

  // A conversation is named by the lists alone: once the person loses it, its tab says nothing of it.
  const fallback = (chat ? undefined : heard) ?? lookup(`route.${routeId}`) ?? "";
  const room = channels?.find((channel) => channel.id === params.channelId);
  const dm = dms?.find(
    (each) =>
      (routeId === "channel" && each.channelId === params.channelId) ||
      (routeId === "dmPerson" && each.with.type === "person" && each.with.id === params.userId) ||
      (routeId === "dmAgent" && each.with.type === "agent" && each.with.id === params.agentId),
  );
  const agent = agents?.find((each) => each.id === params.agentId)?.name;
  switch (routeId) {
    case "channel":
      return {
        title: dm?.with.name ?? room?.name ?? fallback,
        unread: dm?.unread ?? (room?.isMember ? room.unreadCount : 0),
      };
    case "dmAgent":
      return { title: agent ?? dm?.with.name ?? fallback, unread: dm?.unread ?? 0 };
    case "dmPerson":
      return {
        title: dm?.with.name ?? people?.find((person) => person.userId === params.userId)?.name ?? fallback,
        unread: dm?.unread ?? 0,
      };
    case "agent":
      return { title: agent ?? fallback, unread: 0 };
    case "issue":
      return { title: t("tabs.issue", { number: params.issueSeq ?? "" }), unread: 0 };
    case "wikiPage":
      // Once the list is here it alone names the page: one that left it is one the person may have lost.
      return {
        title:
          pages === undefined
            ? fallback
            : (pages.find((page) => page.slug === params.pageId)?.title ?? lookup("route.wikiPage") ?? ""),
        unread: 0,
      };
    case "base":
    case "baseRow": {
      if (base === undefined) return { title: fallback, unread: 0 };
      const view =
        base.views.length > 1 ? base.views.find((each) => each.id === search.view)?.name : undefined;
      return {
        title: view === undefined ? base.title : t("tabs.view", { base: base.title, view }),
        unread: 0,
      };
    }
    case "settings":
      return { title: lookup(`settings.${params.section}`) ?? fallback, unread: 0 };
    case "deskConversation":
      return {
        title: deskConversation?.contactName ?? deskConversation?.contactHandle ?? fallback,
        unread: deskConversation?.unreadCount ?? 0,
      };
    default:
      return { title: fallback, unread: 0 };
  }
}
