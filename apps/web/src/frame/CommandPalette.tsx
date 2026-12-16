// Mod+K, or the "search or ask" field of the top bar: accent-folded fuzzy search across channels,
// projects, the Principal Agent, workspace areas and frame actions via MiniSearch, always falling
// back to full workspace search.
import { useApiQuery } from "@vanr/client/react";
import type { Role } from "@vanr/contract";
import { AgentSigil, Dialog, DialogContent, Icon } from "@vanr/ui";
import {
  Bell,
  FolderKanban,
  Hash,
  Keyboard,
  type LucideIcon,
  Moon,
  PanelLeft,
  Search,
  Sun,
} from "lucide-react";
import MiniSearch from "minisearch";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useGo } from "../app/navigation.tsx";
import { useAppearance } from "../app/theme.tsx";
import { useMessages } from "../i18n/react.tsx";
import { useMediaQuery } from "./hooks.ts";
import { placeOf, visibleAreaRoutesFor } from "./sections.ts";

type FocusTarget = "content" | "opener" | "dialog";
type GroupId = "channels" | "projects" | "agents" | "areas" | "actions";

type Item = {
  id: string;
  group: GroupId;
  label: string;
  icon: ReactNode;
  run: () => void;
  /** Where focus goes once the palette closes. */
  focusAfter: FocusTarget;
};

type Group = { id: GroupId; items: readonly Item[] };

const GROUP_ORDER: readonly GroupId[] = ["channels", "projects", "agents", "areas", "actions"];
const LIMITED_GROUPS: ReadonlySet<GroupId> = new Set(["channels", "projects", "agents"]);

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

export type PaletteIndex<T extends { id: string; label: string }> = {
  rank: (query: string) => readonly { item: T; score: number }[];
};

/** Builds a reusable MiniSearch index over `items` for accent-folded exact, prefix and fuzzy ranking. */
export function createPaletteIndex<T extends { id: string; label: string }>(
  items: readonly T[],
): PaletteIndex<T> {
  let built: { byId: Map<string, T>; index: MiniSearch<{ id: string; label: string }> } | null = null;
  const ensure = () => {
    if (built !== null) return built;
    const byId = new Map<string, T>();
    const docs: { id: string; label: string }[] = [];
    for (const item of items) {
      byId.set(item.id, item);
      docs.push({ id: item.id, label: item.label });
    }
    const index = new MiniSearch<{ id: string; label: string }>({
      fields: ["label"],
      storeFields: ["id"],
      tokenize,
      processTerm: foldText,
    });
    index.addAll(docs);
    built = { byId, index };
    return built;
  };

  return {
    rank(query: string) {
      const trimmed = query.trim();
      if (trimmed === "") return items.map((item) => ({ item, score: 0 }));
      if (tokenize(trimmed).length === 0) return [];
      const { byId, index } = ensure();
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
    },
  };
}

/** Indexes items with MiniSearch and ranks matches by accent-folded exact, prefix and fuzzy relevance. */
export function rankPaletteItems<T extends { id: string; label: string }>(
  items: readonly T[],
  query: string,
): readonly { item: T; score: number }[] {
  const trimmed = query.trim();
  if (trimmed === "") return items.map((item) => ({ item, score: 0 }));
  if (tokenize(trimmed).length === 0) return [];
  return createPaletteIndex(items).rank(trimmed);
}

type PaletteProps = {
  workspaceId: string;
  role: Role;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  listCollapsed: boolean;
  onToggleList: () => void;
  onOpenShortcuts: () => void;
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

function Commands({
  workspaceId,
  role,
  listCollapsed,
  onToggleList,
  onOpenShortcuts,
  onPick,
}: Pick<PaletteProps, "workspaceId" | "role" | "listCollapsed" | "onToggleList" | "onOpenShortcuts"> & {
  onPick: (item: Item) => void;
}) {
  const t = useMessages("shell");
  const go = useGo();
  const { appearance, change } = useAppearance();
  const prefersDark = useMediaQuery("(prefers-color-scheme: dark)");
  const dark = appearance.theme === "system" ? prefersDark : appearance.theme === "dark";
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const base = useId();
  const list = useRef<HTMLDivElement>(null);

  const channels = useApiQuery("listChannels", { workspaceId }).data;
  const projectsQuery = useApiQuery("listProjects", { workspaceId });
  const projects =
    projectsQuery.isSuccess && !projectsQuery.isFetching && !projectsQuery.isError
      ? projectsQuery.data
      : undefined;
  const dms = useApiQuery("getDms", { workspaceId }).data;
  const agents = useApiQuery("listAgents", { workspaceId }).data;
  const typed = query.trim();

  const allItems = useMemo((): readonly Item[] => {
    const icon = (glyph: LucideIcon) => <Icon icon={glyph} size="sm" />;
    const direct = new Set((dms ?? []).map((dm) => dm.channelId));

    const channelItems: Item[] = (channels ?? [])
      .filter((channel) => channel.isMember && !direct.has(channel.id))
      .map((channel) => ({
        id: `channel-${channel.id}`,
        group: "channels" as const,
        label: channel.name,
        icon: icon(Hash),
        focusAfter: "content" as const,
        run: () => void go("channel", { workspaceId, channelId: channel.id }),
      }));

    const projectItems: Item[] = (projects ?? [])
      .filter((project) => project.archivedAt === null)
      .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
      .map((project) => ({
        id: `project-${project.id}`,
        group: "projects" as const,
        label: project.name,
        icon: icon(FolderKanban),
        focusAfter: "content" as const,
        run: () => void go("project", { workspaceId, projectId: project.id }),
      }));

    // The workspace's one agent, talked to in its own place.
    const agentItems: Item[] = (agents ?? [])
      .filter((agent) => agent.isPrimary === true && agent.archivedAt === null)
      .map((agent) => ({
        id: `agent-${agent.id}`,
        group: "agents" as const,
        label: agent.name,
        icon: <AgentSigil agentId={agent.id} name="" size="sm" aria-hidden="true" />,
        focusAfter: "content" as const,
        run: () => void go("principal", { workspaceId }),
      }));

    const areaItems: Item[] = visibleAreaRoutesFor(role).map((route) => ({
      id: `area-${route}`,
      group: "areas" as const,
      label: t(`route.${route}`),
      icon: icon(placeOf(route)?.icon ?? Bell),
      focusAfter: "content" as const,
      run: () => void go(route, { workspaceId }),
    }));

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

    return [...channelItems, ...projectItems, ...agentItems, ...areaItems, ...actionItems];
  }, [
    channels,
    projects,
    dms,
    agents,
    dark,
    listCollapsed,
    role,
    t,
    go,
    workspaceId,
    change,
    onToggleList,
    onOpenShortcuts,
  ]);

  const paletteIndex = useMemo(() => createPaletteIndex(allItems), [allItems]);

  const groups = useMemo((): readonly Group[] => {
    const ranked = paletteIndex.rank(typed);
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
  }, [paletteIndex, typed]);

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
