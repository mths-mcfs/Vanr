// Mod+K: accent-folded fuzzy search across open tabs, channels, agents, workspace areas and frame
// actions via MiniSearch, always falling back to full workspace search.
import { useQueries } from "@tanstack/react-query";
import { queryKey, shouldRetry, useApiQuery, useVanrClient } from "@vanr/client/react";
import { AgentSigil, Dialog, DialogContent, Icon } from "@vanr/ui";
import { Hash, Keyboard, type LucideIcon, Moon, PanelLeft, Search, Settings, Sun } from "lucide-react";
import MiniSearch from "minisearch";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useGo, useGoToAddress } from "../app/navigation.tsx";
import { useAppearance } from "../app/theme.tsx";
import { useLookup, useMessages } from "../i18n/react.tsx";
import { href } from "../routes.ts";
import { addressOf, useMediaQuery } from "./hooks.ts";
import { AREA_ROUTES, sectionOf } from "./sections.ts";
import { type Tab, tabId } from "./TabStore.ts";

type FocusTarget = "content" | "opener" | "dialog";
type GroupId = "tabs" | "channels" | "agents" | "areas" | "actions";

type Item = {
  id: string;
  group: GroupId;
  label: string;
  icon: ReactNode;
  run: () => void;
  /** Where focus goes once the palette closes. */
  focusAfter: FocusTarget;
  /** Target address for deduplicating open tabs against channels, agents and areas. */
  address?: string;
};

type Group = { id: GroupId; items: readonly Item[] };

const GROUP_ORDER: readonly GroupId[] = ["tabs", "channels", "agents", "areas", "actions"];
const LIMITED_GROUPS: ReadonlySet<GroupId> = new Set(["tabs", "channels", "agents"]);

/** How many of each group show: the field is the way to the others. */
const SHOWN = 6;

/** What the search address takes (see areas/files/search). */
const QUERY_MAX = 200;

/** NFD accent folding + lowercasing: "acoes" matches "Ações", "reuniao" matches "Reunião". */
export function foldText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

const tokenize = (text: string): string[] =>
  foldText(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

const fuzzyTolerance = (term: string): number =>
  term.length >= 4 ? Math.min(2, Math.floor(term.length * 0.25)) : 0;

/** Indexes items with MiniSearch and ranks matches by accent-folded exact, prefix and fuzzy relevance. */
export function rankPaletteItems<T extends { id: string; label: string }>(
  items: readonly T[],
  query: string,
): readonly { item: T; score: number }[] {
  const trimmed = query.trim();
  if (trimmed === "") return items.map((item) => ({ item, score: 0 }));
  if (tokenize(trimmed).length === 0) return [];

  const byId = new Map(items.map((item) => [item.id, item]));
  const index = new MiniSearch<{ id: string; label: string }>({
    fields: ["label"],
    storeFields: ["id"],
    tokenize,
    processTerm: foldText,
  });
  index.addAll(items.map(({ id, label }) => ({ id, label })));

  return index
    .search(trimmed, {
      prefix: true,
      fuzzy: fuzzyTolerance,
      combineWith: "AND",
      weights: { prefix: 0.6, fuzzy: 0.25 },
    })
    .flatMap((result) => {
      const item = byId.get(String(result.id));
      return item === undefined ? [] : [{ item, score: result.score }];
    });
}

type PaletteProps = {
  workspaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  listCollapsed: boolean;
  onToggleList: () => void;
  onOpenShortcuts: () => void;
  tabs: readonly Tab[];
  activeTab: string | undefined;
  heard: ReadonlyMap<string, string>;
  /** Where focus goes once it closes: the screen it led to, or what it was opened from. */
  focusContent: () => void;
  focusOpener: () => void;
};

export function CommandPalette({ open, onOpenChange, focusContent, focusOpener, ...props }: PaletteProps) {
  const t = useMessages("shell");
  const focusAfter = useRef<FocusTarget>("opener");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        bare
        className="palette"
        title={t("palette.title")}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (focusAfter.current === "content") focusContent();
          else if (focusAfter.current === "opener") focusOpener();
          focusAfter.current = "opener";
        }}
      >
        <Commands
          {...props}
          onPick={(item) => {
            focusAfter.current = item.focusAfter;
            onOpenChange(false);
            item.run();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function tabIcon(tab: Tab): ReactNode {
  if (tab.routeId === "channel") return <Icon icon={Hash} size="sm" />;
  const { agentId } = tab.params;
  if (agentId !== undefined && tab.routeId !== "agentMemory") {
    return <AgentSigil agentId={agentId} name="" size="sm" aria-hidden="true" />;
  }
  return <Icon icon={sectionOf(tab.routeId)?.icon ?? Settings} size="sm" />;
}

function Commands({
  workspaceId,
  listCollapsed,
  onToggleList,
  onOpenShortcuts,
  tabs,
  activeTab,
  heard,
  onPick,
}: Pick<
  PaletteProps,
  "workspaceId" | "listCollapsed" | "onToggleList" | "onOpenShortcuts" | "tabs" | "activeTab" | "heard"
> & { onPick: (item: Item) => void }) {
  const t = useMessages("shell");
  const lookup = useLookup("shell");
  const go = useGo();
  const goToAddress = useGoToAddress();
  const { appearance, change } = useAppearance();
  const prefersDark = useMediaQuery("(prefers-color-scheme: dark)");
  const dark = appearance.theme === "system" ? prefersDark : appearance.theme === "dark";
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const base = useId();
  const list = useRef<HTMLDivElement>(null);

  const otherTabs = useMemo(() => tabs.filter((tab) => tabId(tab) !== activeTab), [tabs, activeTab]);
  const hasPersonDmTab = otherTabs.some((tab) => tab.routeId === "dmPerson");
  const hasWikiPageTab = otherTabs.some((tab) => tab.routeId === "wikiPage");
  const baseIds = useMemo(
    () => [
      ...new Set(
        otherTabs.flatMap((tab) =>
          (tab.routeId === "base" || tab.routeId === "baseRow") && tab.params.baseId
            ? [tab.params.baseId]
            : [],
        ),
      ),
    ],
    [otherTabs],
  );

  const client = useVanrClient();
  const channels = useApiQuery("listChannels", { workspaceId }).data;
  const dms = useApiQuery("getDms", { workspaceId }).data;
  const agents = useApiQuery("listAgents", { workspaceId }).data;
  const people = useApiQuery("getPeople", { workspaceId }, { enabled: hasPersonDmTab }).data;
  const wikiPages = useApiQuery("listWikiPages", { workspaceId }, { enabled: hasWikiPageTab }).data;
  const baseQueries = useQueries({
    queries: baseIds.map((baseId) => ({
      queryKey: queryKey(client, "getBase", { workspaceId, baseId }),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        client.call("getBase", { workspaceId, baseId }, { signal }),
      retry: shouldRetry,
    })),
  });
  const basesById = useMemo(() => {
    const map = new Map<string, NonNullable<(typeof baseQueries)[number]["data"]>>();
    for (let i = 0; i < baseIds.length; i++) {
      const id = baseIds[i];
      const data = baseQueries[i]?.data;
      if (id !== undefined && data !== undefined) map.set(id, data);
    }
    return map;
  }, [baseIds, baseQueries]);
  const typed = query.trim();

  const allItems = useMemo((): readonly Item[] => {
    const icon = (glyph: LucideIcon) => <Icon icon={glyph} size="sm" />;
    const direct = new Set((dms ?? []).map((dm) => dm.channelId));

    const tabLabel = (tab: Tab): string => {
      const id = tabId(tab);
      const { routeId, params } = tab;
      const isChat = routeId === "channel" || routeId === "dmPerson" || routeId === "dmAgent";
      const fallback = (isChat ? undefined : heard.get(id)) ?? lookup(`route.${routeId}`) ?? "";
      const room = channels?.find((channel) => channel.id === params.channelId);
      const dm = dms?.find(
        (each) =>
          (routeId === "channel" && each.channelId === params.channelId) ||
          (routeId === "dmPerson" && each.with.type === "person" && each.with.id === params.userId) ||
          (routeId === "dmAgent" && each.with.type === "agent" && each.with.id === params.agentId),
      );
      const agentName = agents?.find((each) => each.id === params.agentId)?.name;
      switch (routeId) {
        case "channel":
          return dm?.with.name ?? room?.name ?? fallback;
        case "dmAgent":
          return agentName ?? dm?.with.name ?? fallback;
        case "dmPerson":
          return dm?.with.name ?? people?.find((person) => person.userId === params.userId)?.name ?? fallback;
        case "agent":
          return agentName ?? fallback;
        case "issue":
          return t("tabs.issue", { number: params.issueSeq ?? "" });
        case "wikiPage":
          return wikiPages === undefined
            ? fallback
            : (wikiPages.find((page) => page.slug === params.pageId)?.title ??
                lookup("route.wikiPage") ??
                "");
        case "base":
        case "baseRow": {
          const baseData = params.baseId === undefined ? undefined : basesById.get(params.baseId);
          if (baseData === undefined) return fallback;
          const view =
            baseData.views.length > 1
              ? baseData.views.find((each) => each.id === tab.search.view)?.name
              : undefined;
          return view === undefined ? baseData.title : t("tabs.view", { base: baseData.title, view });
        }
        case "settings":
          return lookup(`settings.${params.section}`) ?? fallback;
        default:
          return fallback;
      }
    };

    const tabItems: Item[] = otherTabs.flatMap((tab) => {
      const label = tabLabel(tab);
      if (label === "") return [];
      const address = addressOf(tab);
      return [
        {
          id: `tab-${tabId(tab)}`,
          group: "tabs" as const,
          label,
          icon: tabIcon(tab),
          focusAfter: "content" as const,
          address,
          run: () => void goToAddress(address),
        },
      ];
    });
    const tabAddresses = new Set(tabItems.map((item) => item.address).filter(Boolean));

    const channelItems: Item[] = (channels ?? [])
      .filter((channel) => channel.isMember && !direct.has(channel.id))
      .flatMap((channel) => {
        const address = href("channel", { workspaceId, channelId: channel.id });
        if (tabAddresses.has(address)) return [];
        return [
          {
            id: `channel-${channel.id}`,
            group: "channels" as const,
            label: channel.name,
            icon: icon(Hash),
            focusAfter: "content" as const,
            address,
            run: () => void go("channel", { workspaceId, channelId: channel.id }),
          },
        ];
      });

    // The Principal Agent is talked to in its own place; an older agent keeps its direct message.
    const agentItems: Item[] = (agents ?? [])
      .filter((agent) => agent.archivedAt === null)
      .flatMap((agent) => {
        const principal = agent.isPrimary === true;
        const address = principal
          ? href("principal", { workspaceId })
          : href("dmAgent", { workspaceId, agentId: agent.id });
        if (tabAddresses.has(address)) return [];
        return [
          {
            id: `agent-${agent.id}`,
            group: "agents" as const,
            label: agent.name,
            icon: <AgentSigil agentId={agent.id} name="" size="sm" aria-hidden="true" />,
            focusAfter: "content" as const,
            address,
            run: principal
              ? () => void go("principal", { workspaceId })
              : () => void go("dmAgent", { workspaceId, agentId: agent.id }),
          },
        ];
      });

    const areaItems: Item[] = AREA_ROUTES.flatMap((route) => {
      const address = href(route, { workspaceId });
      if (tabAddresses.has(address)) return [];
      return [
        {
          id: `area-${route}`,
          group: "areas" as const,
          label: t(`route.${route}`),
          icon: icon(sectionOf(route)?.icon ?? Search),
          focusAfter: "content" as const,
          address,
          run: () => void go(route, { workspaceId }),
        },
      ];
    });

    const actionItems: Item[] = [
      {
        id: "theme",
        group: "actions",
        label: t(dark ? "palette.light" : "palette.dark"),
        icon: icon(dark ? Sun : Moon),
        focusAfter: "opener",
        run: () => change("theme", dark ? "light" : "dark"),
      },
      {
        id: "list",
        group: "actions",
        label: t(listCollapsed ? "sidebar.show" : "sidebar.hide"),
        icon: icon(PanelLeft),
        focusAfter: "opener",
        run: onToggleList,
      },
      {
        id: "shortcuts",
        group: "actions",
        label: t("shortcuts.title"),
        icon: icon(Keyboard),
        focusAfter: "dialog",
        run: onOpenShortcuts,
      },
    ];

    return [...tabItems, ...channelItems, ...agentItems, ...areaItems, ...actionItems];
  }, [
    otherTabs,
    heard,
    channels,
    dms,
    agents,
    people,
    wikiPages,
    basesById,
    dark,
    listCollapsed,
    t,
    lookup,
    go,
    goToAddress,
    workspaceId,
    change,
    onToggleList,
    onOpenShortcuts,
  ]);

  const groups = useMemo((): readonly Group[] => {
    const ranked = rankPaletteItems(allItems, typed);
    const byGroup = new Map<GroupId, { items: Item[]; topScore: number }>();
    for (const { item, score } of ranked) {
      const bucket = byGroup.get(item.group);
      if (bucket === undefined) {
        byGroup.set(item.group, { items: [item], topScore: score });
      } else {
        if (!LIMITED_GROUPS.has(item.group) || bucket.items.length < SHOWN) bucket.items.push(item);
        if (score > bucket.topScore) bucket.topScore = score;
      }
    }

    const order =
      typed === ""
        ? GROUP_ORDER
        : [...GROUP_ORDER].sort(
            (a, b) => (byGroup.get(b)?.topScore ?? -1) - (byGroup.get(a)?.topScore ?? -1),
          );

    return order.flatMap((id) => {
      const bucket = byGroup.get(id);
      return bucket === undefined || bucket.items.length === 0 ? [] : [{ id, items: bucket.items }];
    });
  }, [allItems, typed]);

  // Always there, always last: what was typed may be something someone wrote.
  const search: Item = {
    id: "search",
    group: "actions",
    label: typed === "" ? t("palette.search") : t("palette.searchFor", { query: typed }),
    icon: <Icon icon={Search} size="sm" />,
    focusAfter: "content",
    run: () => void go("search", { workspaceId }, typed === "" ? {} : { search: { q: typed } }),
  };
  const items = [...groups.flatMap((group) => group.items), search];
  const current = items[Math.min(at, items.length - 1)] ?? search;
  const optionId = (item: Item) => `${base}-${item.id}`;

  useEffect(() => {
    list.current
      ?.querySelector(`#${CSS.escape(`${base}-${current.id}`)}`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [base, current.id]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    const index = items.indexOf(current);
    if (event.key === "ArrowDown") setAt((index + 1) % items.length);
    else if (event.key === "ArrowUp") setAt((index - 1 + items.length) % items.length);
    else if (event.key === "Enter") onPick(current);
    else return;
    event.preventDefault();
  };
  const option = (item: Item) => (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the field keeps the focus and answers the keys.
    // biome-ignore lint/a11y/useFocusableInteractive: the field points at it with aria-activedescendant.
    <div
      key={item.id}
      id={optionId(item)}
      role="option"
      aria-selected={item === current}
      className="palette__item"
      onMouseMove={() => setAt(items.indexOf(item))}
      onClick={() => onPick(item)}
    >
      {item.icon}
      <span>{item.label}</span>
    </div>
  );
  return (
    <>
      <div className="palette__field">
        <Icon icon={Search} />
        <input
          // biome-ignore lint/a11y/noAutofocus: the dialog is this field.
          autoFocus
          type="text"
          role="combobox"
          aria-label={t("palette.title")}
          aria-expanded="true"
          aria-controls={`${base}-list`}
          aria-activedescendant={optionId(current)}
          aria-autocomplete="list"
          autoComplete="off"
          maxLength={QUERY_MAX}
          spellCheck={false}
          placeholder={t("palette.placeholder")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setAt(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div
        className="palette__list"
        id={`${base}-list`}
        role="listbox"
        aria-label={t("palette.results")}
        ref={list}
      >
        {groups.length === 0 && <p className="palette__none">{t("palette.none")}</p>}
        {groups.map((group) => (
          // biome-ignore lint/a11y/useSemanticElements: a group of options inside a listbox.
          <div key={group.id} role="group" aria-labelledby={`${base}-${group.id}-title`}>
            <p className="palette__group" id={`${base}-${group.id}-title`}>
              {t(`palette.${group.id}`)}
            </p>
            {group.items.map(option)}
          </div>
        ))}
        <div className="palette__search">{option(search)}</div>
      </div>
    </>
  );
}
