// Floating autocomplete menu for `@` entity mentions and `[[` wiki links: groups results by kind,
// supports keyboard selection without stealing editor focus, disambiguates duplicate page titles
// with `[[slug|title]]`, and offers quick subpage creation.
import {
  WIKI_MENTION_SEARCH_KINDS,
  type WikiMentionCandidate,
  type WikiMentionKind,
  type WikiMentionSearchKind,
} from "@vanr/contract";
import { resolveTarget } from "@vanr/engine/wiki/links";
import { Icon } from "@vanr/ui";
import {
  Bot,
  CircleDot,
  FilePlus,
  FileText,
  Layers,
  type LucideIcon,
  Rows3,
  Table2,
  User,
} from "lucide-react";
import { type RefObject, useLayoutEffect, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { fold } from "./slash.ts";

export type PageSummaryCandidate = {
  slug: string;
  title: string;
  folder: string;
  altTitles: readonly string[];
  id?: string;
  parentId?: string | null;
  icon?: string | null;
  excerpt?: string;
  restricted?: boolean;
};

export type MentionMenuItem =
  | {
      kind: "page";
      slug: string;
      title: string;
      folder: string;
      icon?: string | null;
    }
  | {
      kind: "entity";
      candidate: WikiMentionCandidate & { kind: WikiMentionKind };
    }
  | {
      kind: "createSubpage";
      title: string;
    };

export type MentionMenuAnchor = {
  left: number;
  top: number;
  bottom: number;
};

export type MentionMenuProps = {
  mode: "link" | "mention";
  items: readonly MentionMenuItem[];
  active: number;
  loading?: boolean;
  creating?: boolean;
  anchor: MentionMenuAnchor;
  containerRef: RefObject<HTMLDivElement | null>;
  menuRef: RefObject<HTMLDivElement | null>;
  onActiveChange: (index: number) => void;
  onSelect: (item: MentionMenuItem) => void;
};

const LINK_HITS = 8;
const VIEWPORT_PAD = 8;
const VERTICAL_GAP = 6;

const KIND_ICON: Record<WikiMentionSearchKind, LucideIcon> = {
  page: FileText,
  person: User,
  agent: Bot,
  sector: Layers,
  base: Table2,
  row: Rows3,
  issue: CircleDot,
};

const KIND_LABEL_KEY: Record<
  WikiMentionSearchKind,
  | "mention.kind.page"
  | "mention.kind.person"
  | "mention.kind.agent"
  | "mention.kind.sector"
  | "mention.kind.base"
  | "mention.kind.row"
  | "mention.kind.issue"
> = {
  page: "mention.kind.page",
  person: "mention.kind.person",
  agent: "mention.kind.agent",
  sector: "mention.kind.sector",
  base: "mention.kind.base",
  row: "mention.kind.row",
  issue: "mention.kind.issue",
};

/**
 * Formats a `[[...]]` wiki link for a chosen page. Always emits `[[slug|title]]` when the title
 * is ambiguous across readable pages (duplicate titles, alias/slug collisions, or special chars)
 * so backlinks and rename rewriting stay unambiguous (F9).
 */
export function formatPageWikiLink(
  target: { slug: string; title: string },
  pages: readonly PageSummaryCandidate[],
  options?: {
    embed?: boolean;
    rest?: string;
    extraPages?: readonly { slug: string; title: string; folder?: string }[];
  },
): string {
  const bySlug = new Map<
    string,
    { slug: string; title: string; folder: string; aliases: readonly string[]; restricted?: boolean }
  >();
  for (const page of pages) {
    bySlug.set(page.slug, {
      slug: page.slug,
      title: page.title,
      folder: page.folder,
      aliases: page.altTitles,
      restricted: page.restricted,
    });
  }
  for (const extra of options?.extraPages ?? []) {
    if (!bySlug.has(extra.slug)) {
      bySlug.set(extra.slug, {
        slug: extra.slug,
        title: extra.title,
        folder: extra.folder ?? "",
        aliases: [],
      });
    }
  }
  if (!bySlug.has(target.slug)) {
    bySlug.set(target.slug, {
      slug: target.slug,
      title: target.title,
      folder: "",
      aliases: [],
    });
  }

  const all = [...bySlug.values()];
  const foldedTitle = fold(target.title);
  const lowerTitle = target.title.toLowerCase();
  const sameTitleCount = all.filter((page) => fold(page.title) === foldedTitle).length;
  const collidesOther = all.some(
    (page) =>
      page.slug !== target.slug &&
      (page.slug.toLowerCase() === lowerTitle || page.aliases.some((alias) => fold(alias) === foldedTitle)),
  );
  const resolved = resolveTarget(target.title, all);
  const hasSpecialChars = /[|#[\]]/.test(target.title);
  const ambiguous =
    sameTitleCount > 1 ||
    collidesOther ||
    hasSpecialChars ||
    (resolved !== undefined && resolved.slug !== target.slug);

  const prefix = options?.embed ? "!" : "";
  const rest = options?.rest ?? "";
  if (ambiguous) {
    if (rest.startsWith("|")) return `${prefix}[[${target.slug}${rest}]]`;
    return `${prefix}[[${target.slug}${rest}|${target.title}]]`;
  }
  return `${prefix}[[${target.title}${rest}]]`;
}

/** Builds ranked page items plus an optional "Create subpage" option for the `[[` trigger. */
export function buildLinkMenuItems(
  query: string,
  pages: readonly PageSummaryCandidate[],
  allowCreate = true,
): MentionMenuItem[] {
  const base = (query.split(/[|#]/)[0] ?? "").trim();
  const wanted = fold(base);
  const scored: { page: PageSummaryCandidate; rank: number; order: number }[] = [];
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (page === undefined) continue;
    if (wanted === "") {
      scored.push({ page, rank: 2, order: i });
      continue;
    }
    const foldedTitle = fold(page.title);
    const fields = [page.title, ...page.altTitles, `${page.folder}/${page.title}`, page.slug];
    if (!fields.some((name) => fold(name).includes(wanted))) continue;
    const rank = foldedTitle === wanted ? 0 : foldedTitle.startsWith(wanted) ? 1 : 2;
    scored.push({ page, rank, order: i });
  }
  scored.sort((a, b) => a.rank - b.rank || a.order - b.order);

  const items: MentionMenuItem[] = scored.slice(0, LINK_HITS).map(({ page }) => ({
    kind: "page",
    slug: page.slug,
    title: page.title,
    folder: page.folder,
    icon: page.icon ?? null,
  }));

  if (allowCreate && base !== "" && !pages.some((page) => fold(page.title) === wanted)) {
    items.push({ kind: "createSubpage", title: base });
  }
  return items;
}

/** Groups `@` search candidates by entity kind and appends "Create subpage" when no page matches exactly. */
export function buildMentionMenuItems(
  query: string,
  candidates: readonly WikiMentionCandidate[],
  pages: readonly PageSummaryCandidate[],
  allowCreate = true,
): MentionMenuItem[] {
  const grouped = new Map<WikiMentionSearchKind, MentionMenuItem[]>();
  for (const kind of WIKI_MENTION_SEARCH_KINDS) grouped.set(kind, []);

  for (const candidate of candidates) {
    if (candidate.kind === "page") {
      const slug = candidate.slug?.trim() ?? "";
      if (slug === "") continue;
      grouped.get("page")?.push({
        kind: "page",
        slug,
        title: candidate.label,
        folder: candidate.folder ?? candidate.subtitle ?? "",
        icon: candidate.icon ?? null,
      });
    } else {
      grouped.get(candidate.kind)?.push({
        kind: "entity",
        candidate: candidate as WikiMentionCandidate & { kind: WikiMentionKind },
      });
    }
  }

  const items: MentionMenuItem[] = [];
  for (const kind of WIKI_MENTION_SEARCH_KINDS) {
    const group = grouped.get(kind);
    if (group !== undefined) items.push(...group);
  }

  const trimmed = query.trim();
  if (allowCreate && trimmed !== "") {
    const wanted = fold(trimmed);
    const hasExactPage =
      pages.some((page) => fold(page.title) === wanted) ||
      items.some((item) => item.kind === "page" && fold(item.title) === wanted);
    if (!hasExactPage) {
      items.push({ kind: "createSubpage", title: trimmed });
    }
  }
  return items;
}

function computeMenuPosition(
  anchor: MentionMenuAnchor,
  container: DOMRect | undefined,
  width: number,
  height: number,
): { left: number; top: number } {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" ? window.innerHeight : 768;
  const maxLeft = Math.max(VIEWPORT_PAD, vw - width - VIEWPORT_PAD);
  const clampedViewportLeft = Math.max(VIEWPORT_PAD, Math.min(maxLeft, anchor.left));

  const maxTop = Math.max(VIEWPORT_PAD, vh - height - VIEWPORT_PAD);
  const belowTop = anchor.bottom + VERTICAL_GAP;
  const preferredTop =
    belowTop + height <= vh - VIEWPORT_PAD
      ? belowTop
      : anchor.top - height - VERTICAL_GAP >= VIEWPORT_PAD
        ? anchor.top - height - VERTICAL_GAP
        : belowTop;
  const clampedViewportTop = Math.max(VIEWPORT_PAD, Math.min(maxTop, preferredTop));

  return {
    left: clampedViewportLeft - (container?.left ?? 0),
    top: clampedViewportTop - (container?.top ?? 0),
  };
}

function itemGroupKind(item: MentionMenuItem): WikiMentionSearchKind | null {
  if (item.kind === "page") return "page";
  if (item.kind === "entity") return item.candidate.kind;
  return null;
}

function itemKey(item: MentionMenuItem): string {
  if (item.kind === "page") return `page:${item.slug}`;
  if (item.kind === "entity") return `${item.candidate.kind}:${item.candidate.id}`;
  return `create:${item.title}`;
}

export function MentionMenu({
  mode,
  items,
  active,
  loading = false,
  creating = false,
  anchor,
  containerRef,
  menuRef,
  onActiveChange,
  onSelect,
}: MentionMenuProps) {
  const t = useMessages("wiki");
  const [position, setPosition] = useState<{ left: number; top: number }>(() =>
    computeMenuPosition(anchor, containerRef.current?.getBoundingClientRect(), 280, 240),
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-clamp menu position whenever rendered item count or loading changes height.
  useLayoutEffect(() => {
    const update = () => {
      const rect = menuRef.current?.getBoundingClientRect();
      const width = rect && rect.width > 0 ? rect.width : 280;
      const height = rect && rect.height > 0 ? rect.height : 240;
      setPosition(computeMenuPosition(anchor, containerRef.current?.getBoundingClientRect(), width, height));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [anchor, containerRef, menuRef, items.length, loading]);

  if (items.length === 0 && !loading && mode === "link") return null;

  let lastGroup: WikiMentionSearchKind | null = null;
  return (
    <div
      ref={menuRef}
      className="wiki-menu wiki-mention-menu"
      role="listbox"
      aria-label={t(mode === "mention" ? "mention.label" : "link.label")}
      aria-busy={loading || undefined}
      style={position}
    >
      {items.length === 0 ? (
        <div className="wiki-menu__empty" role="status">
          {t(loading ? "mention.searching" : "mention.empty")}
        </div>
      ) : (
        items.map((item, index) => {
          const groupKind = mode === "mention" ? itemGroupKind(item) : null;
          const showGroup = groupKind !== null && groupKind !== lastGroup;
          if (groupKind !== null) lastGroup = groupKind;

          const label =
            item.kind === "page"
              ? item.title
              : item.kind === "entity"
                ? item.candidate.label
                : t("mention.createSubpage", { title: item.title });
          const hint =
            item.kind === "page"
              ? item.folder
              : item.kind === "entity"
                ? (item.candidate.subtitle ?? "")
                : "";
          const emoji = item.kind === "page" && item.icon ? item.icon : null;
          const icon =
            item.kind === "page"
              ? FileText
              : item.kind === "entity"
                ? KIND_ICON[item.candidate.kind]
                : FilePlus;

          return (
            <div key={itemKey(item)} className="wiki-menu__entry" role="presentation">
              {showGroup && (
                <div className="wiki-menu__group" role="presentation">
                  {t(KIND_LABEL_KEY[groupKind])}
                </div>
              )}
              <button
                type="button"
                role="option"
                aria-selected={index === active}
                disabled={creating && item.kind === "createSubpage"}
                className="wiki-menu__item"
                onMouseDown={(event) => {
                  event.preventDefault();
                  if (creating && item.kind === "createSubpage") return;
                  onSelect(item);
                }}
                onMouseEnter={() => onActiveChange(index)}
              >
                {emoji !== null ? (
                  <span className="wiki-menu__emoji" aria-hidden="true">
                    {emoji}
                  </span>
                ) : (
                  <Icon icon={icon} />
                )}
                <span className="wiki-menu__label">{label}</span>
                {hint !== "" && <span className="wiki-menu__hint">{hint}</span>}
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}
