// Ctrl+K: one field that leads to any channel, agent or area, does a few things of the frame, and
// hands what was typed to the full search when it is not the name of a place.
import { useApiQuery } from "@vanr/client/react";
import { AgentSigil, Dialog, DialogContent, Icon } from "@vanr/ui";
import { Hash, type LucideIcon, Moon, PanelLeft, Search, Sun } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useGo } from "../app/navigation.tsx";
import { useAppearance } from "../app/theme.tsx";
import { useMessages } from "../i18n/react.tsx";
import { useMediaQuery } from "./hooks.ts";
import { AREA_ROUTES, sectionOf } from "./sections.ts";

type Item = {
  id: string;
  label: string;
  icon: ReactNode;
  run: () => void;
  /** It goes somewhere: focus follows to the screen. */
  leaves: boolean;
};
type Group = { id: "channels" | "agents" | "areas" | "actions"; items: readonly Item[] };

/** How many of each group show: the field is the way to the others. */
const SHOWN = 6;

/** What the search address takes (see areas/files/search). */
const QUERY_MAX = 200;

/** Without accents or case: "agao" finds "Ação". */
const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

type PaletteProps = {
  workspaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  listCollapsed: boolean;
  onToggleList: () => void;
  /** Where focus goes once it closes: the screen it led to, or what it was opened from. */
  focusContent: () => void;
  focusOpener: () => void;
};

export function CommandPalette({ open, onOpenChange, focusContent, focusOpener, ...props }: PaletteProps) {
  const t = useMessages("shell");
  const left = useRef(false);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        bare
        className="palette"
        title={t("palette.title")}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (left.current) focusContent();
          else focusOpener();
          left.current = false;
        }}
      >
        <Commands
          {...props}
          onPick={(item) => {
            left.current = item.leaves;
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
  listCollapsed,
  onToggleList,
  onPick,
}: Pick<PaletteProps, "workspaceId" | "listCollapsed" | "onToggleList"> & { onPick: (item: Item) => void }) {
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
  const dms = useApiQuery("getDms", { workspaceId }).data;
  const agents = useApiQuery("listAgents", { workspaceId }).data;
  const typed = query.trim();

  const groups = useMemo((): readonly Group[] => {
    const icon = (glyph: LucideIcon) => <Icon icon={glyph} size="sm" />;
    const direct = new Set((dms ?? []).map((dm) => dm.channelId));
    const words = plain(typed).split(/\s+/).filter(Boolean);
    const matching = (items: readonly Item[], limit?: number) =>
      items.filter(({ label }) => words.every((word) => plain(label).includes(word))).slice(0, limit);
    const all: readonly Group[] = [
      {
        id: "channels",
        items: matching(
          (channels ?? [])
            .filter((channel) => channel.isMember && !direct.has(channel.id))
            .map((channel) => ({
              id: `channel-${channel.id}`,
              label: channel.name,
              icon: icon(Hash),
              leaves: true,
              run: () => void go("channel", { workspaceId, channelId: channel.id }),
            })),
          SHOWN,
        ),
      },
      {
        id: "agents",
        items: matching(
          (agents ?? [])
            .filter((agent) => agent.archivedAt === null)
            .map((agent) => ({
              id: `agent-${agent.id}`,
              label: agent.name,
              icon: <AgentSigil agentId={agent.id} name="" size="sm" aria-hidden="true" />,
              leaves: true,
              run: () => void go("dmAgent", { workspaceId, agentId: agent.id }),
            })),
          SHOWN,
        ),
      },
      {
        id: "areas",
        items: matching(
          AREA_ROUTES.map((route) => ({
            id: `area-${route}`,
            label: t(`route.${route}`),
            icon: icon(sectionOf(route)?.icon ?? Search),
            leaves: true,
            run: () => void go(route, { workspaceId }),
          })),
        ),
      },
      {
        id: "actions",
        items: matching([
          {
            id: "theme",
            label: t(dark ? "palette.light" : "palette.dark"),
            icon: icon(dark ? Sun : Moon),
            leaves: false,
            run: () => change("theme", dark ? "light" : "dark"),
          },
          {
            id: "list",
            label: t(listCollapsed ? "sidebar.show" : "sidebar.hide"),
            icon: icon(PanelLeft),
            leaves: false,
            run: onToggleList,
          },
        ]),
      },
    ];
    return all.filter(({ items }) => items.length > 0);
  }, [channels, dms, agents, typed, dark, listCollapsed, t, go, workspaceId, change, onToggleList]);

  // Always there, always last: what was typed may be something someone wrote.
  const search: Item = {
    id: "search",
    label: typed === "" ? t("palette.search") : t("palette.searchFor", { query: typed }),
    icon: <Icon icon={Search} size="sm" />,
    leaves: true,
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
