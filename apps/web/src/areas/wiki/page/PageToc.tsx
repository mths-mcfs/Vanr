// Automatic table of contents for a wiki page.
// Shown beside the reading column on wide viewports when the page has at least two headings and the
// About side panel is closed. Tracks the active section via IntersectionObserver (with safe fallback
// when unavailable) and lets readers jump smoothly to any heading or collapse the index.
import { headings as extractMarkdownHeadings } from "@vanr/engine/wiki/links";
import { Button, Icon } from "@vanr/ui";
import { ChevronRight, List } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";

export interface TocHeading {
  level: number;
  text: string;
  /** 0-based occurrence among headings sharing the same normalized text (matches `scrollToHeading`). */
  nth: number;
  /** Stable identifier for React keys and active-section tracking. */
  id: string;
}

export const TOC_MIN_HEADINGS = 2;
const TOC_MAX_LEVEL = 4;

/** Extracts H1–H4 headings from Markdown using the engine's `cleanHeading` / code-skipping parser. */
export function extractTocHeadingsFromMarkdown(markdown: string): TocHeading[] {
  const seen = new Map<string, number>();
  const items: TocHeading[] = [];
  for (const heading of extractMarkdownHeadings(markdown)) {
    if (heading.level < 1 || heading.level > TOC_MAX_LEVEL) continue;
    const text = heading.text.trim();
    if (text === "") continue;
    const norm = text.toLowerCase();
    const nth = seen.get(norm) ?? 0;
    seen.set(norm, nth + 1);
    items.push({ level: heading.level, text, nth, id: `${heading.level}:${norm}:${nth}` });
  }
  return items;
}

export function sameTocHeadings(a: readonly TocHeading[], b: readonly TocHeading[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.id !== b[i]?.id || a[i]?.text !== b[i]?.text) return false;
  }
  return true;
}

function matchHeadingElements(
  container: HTMLElement | null,
  headings: readonly TocHeading[],
): Map<Element, string> {
  const map = new Map<Element, string>();
  if (container === null || headings.length === 0) return map;
  const prose = container.querySelector(".wiki-prose");
  if (prose === null) return map;
  const elements = prose.querySelectorAll("h1, h2, h3, h4");
  const byKey = new Map<string, string>();
  for (const item of headings) byKey.set(`${item.text.toLowerCase()}\0${item.nth}`, item.id);
  const seen = new Map<string, number>();
  for (const el of elements) {
    const text = (el.textContent ?? "").trim().toLowerCase();
    if (text === "") continue;
    const nth = seen.get(text) ?? 0;
    seen.set(text, nth + 1);
    const id = byKey.get(`${text}\0${nth}`);
    if (id !== undefined) map.set(el, id);
  }
  return map;
}

export function PageToc({
  headings,
  scrollContainerRef,
  contentRef,
  readyKey = 0,
  onSelect,
}: {
  headings: readonly TocHeading[];
  scrollContainerRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  /** Increments when the editor mounts or swaps sources so heading DOM elements are re-observed. */
  readyKey?: number;
  onSelect: (heading: TocHeading) => void;
}) {
  const t = useMessages("wiki");
  const [collapsed, setCollapsed] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(() => headings[0]?.id ?? null);

  useEffect(() => {
    setActiveId((current) =>
      current !== null && headings.some((item) => item.id === current) ? current : (headings[0]?.id ?? null),
    );
  }, [headings]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `readyKey` re-attaches the observer once the editor populates `.wiki-prose`.
  useEffect(() => {
    if (collapsed || headings.length < TOC_MIN_HEADINGS) return;
    if (typeof IntersectionObserver === "undefined") return;
    const elementToId = matchHeadingElements(contentRef.current, headings);
    if (elementToId.size === 0) return;

    const visible = new Set<string>();
    const root = scrollContainerRef.current;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = elementToId.get(entry.target);
          if (id === undefined) continue;
          if (entry.isIntersecting) visible.add(id);
          else visible.delete(id);
        }
        if (visible.size > 0) {
          const first = headings.find((item) => visible.has(item.id));
          if (first !== undefined) setActiveId(first.id);
          return;
        }
        // Between headings in a tall section: pick the last heading scrolled above the top band.
        const rootTop = root?.getBoundingClientRect().top ?? 0;
        let passed: string | null = null;
        for (const [el, id] of elementToId) {
          if (el.getBoundingClientRect().top <= rootTop + 120) passed = id;
        }
        if (passed !== null) setActiveId(passed);
      },
      {
        root: root ?? null,
        rootMargin: "0px 0px -70% 0px",
        threshold: [0, 1],
      },
    );

    for (const el of elementToId.keys()) observer.observe(el);
    return () => observer.disconnect();
  }, [collapsed, contentRef, headings, readyKey, scrollContainerRef]);

  if (headings.length < TOC_MIN_HEADINGS) return null;

  const minLevel = headings.reduce((min, item) => Math.min(min, item.level), TOC_MAX_LEVEL);

  return (
    <aside className="wiki-toc" data-collapsed={collapsed || undefined}>
      <div className="wiki-toc__head">
        {!collapsed && <span className="wiki-toc__title">{t("side.outline")}</span>}
        <Button
          size="sm"
          variant="ghost"
          className="wiki-toc__toggle"
          icon={<Icon icon={collapsed ? List : ChevronRight} />}
          aria-expanded={!collapsed}
          aria-label={collapsed ? t("toc.expand") : t("toc.collapse")}
          title={collapsed ? t("toc.expand") : t("toc.collapse")}
          onClick={() => setCollapsed((current) => !current)}
        />
      </div>
      {!collapsed && (
        <nav className="wiki-toc__nav" aria-label={t("toc.label")}>
          <ol className="wiki-toc__list">
            {headings.map((item) => {
              const depth = Math.min(Math.max(item.level - minLevel, 0), 3);
              const isActive = activeId === item.id;
              return (
                <li key={item.id} className="wiki-toc__entry" data-depth={depth}>
                  <button
                    type="button"
                    className="wiki-toc__item"
                    aria-current={isActive ? "location" : undefined}
                    onClick={() => {
                      setActiveId(item.id);
                      onSelect(item);
                    }}
                  >
                    {item.text}
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
      )}
    </aside>
  );
}
