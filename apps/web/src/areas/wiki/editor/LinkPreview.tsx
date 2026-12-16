// Hover and keyboard-focus preview card for resolved `wiki_link` page links.
// Uses the already-loaded page summary cache (zero extra fetches), clamps inside the viewport,
// closes on Escape/blur/mouseleave, and never mutates Yjs.
import { Icon } from "@vanr/ui";
import { FileText } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { plainSnippet } from "../shared.tsx";
import type { PageSummaryCandidate } from "./MentionMenu.tsx";
import type { AnchorRect } from "./plugins.ts";

export type LinkPreviewProps = {
  page: PageSummaryCandidate;
  pages: readonly PageSummaryCandidate[];
  anchorRect: AnchorRect;
  containerRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
};

const MAX_ANCESTOR_DEPTH = 20;
const VIEWPORT_PAD = 8;
const VERTICAL_GAP = 8;
const EXCERPT_MAX = 180;

export function buildPreviewBreadcrumb(
  page: PageSummaryCandidate,
  pages: readonly PageSummaryCandidate[],
): string {
  if (page.parentId != null) {
    const byId = new Map<string, PageSummaryCandidate>();
    for (const each of pages) {
      if (each.id !== undefined) byId.set(each.id, each);
    }
    const chain: string[] = [];
    const seen = new Set<string>();
    if (page.id !== undefined) seen.add(page.id);
    let current: string | null = page.parentId;
    while (current !== null && !seen.has(current) && chain.length < MAX_ANCESTOR_DEPTH) {
      seen.add(current);
      const parent = byId.get(current);
      if (parent === undefined) break;
      chain.unshift(parent.title);
      current = parent.parentId ?? null;
    }
    if (chain.length > 0) return chain.join(" / ");
  }
  return page.folder;
}

function computePreviewPosition(
  anchor: AnchorRect,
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

export function LinkPreview({ page, pages, anchorRect, containerRef, onClose }: LinkPreviewProps) {
  const t = useMessages("wiki");
  const cardRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>(() =>
    computePreviewPosition(anchorRect, containerRef.current?.getBoundingClientRect(), 300, 120),
  );

  const breadcrumb = useMemo(() => buildPreviewBreadcrumb(page, pages), [page, pages]);
  const summary = useMemo(() => {
    const clean = plainSnippet(page.excerpt ?? "").trim();
    if (clean.length <= EXCERPT_MAX) return clean;
    return `${clean.slice(0, EXCERPT_MAX - 1).trimEnd()}…`;
  }, [page.excerpt]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure and clamp when previewing a different page.
  useLayoutEffect(() => {
    const update = () => {
      const measured = cardRef.current?.getBoundingClientRect();
      const width = measured && measured.width > 0 ? measured.width : 300;
      const height = measured && measured.height > 0 ? measured.height : 120;
      setPosition(
        computePreviewPosition(anchorRect, containerRef.current?.getBoundingClientRect(), width, height),
      );
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [anchorRect, containerRef, page.slug]);

  return (
    <div
      ref={cardRef}
      className="wiki-link-preview"
      role="tooltip"
      aria-label={t("preview.label")}
      style={position}
    >
      <div className="wiki-link-preview__head">
        {page.icon ? (
          <span className="wiki-link-preview__emoji" aria-hidden="true">
            {page.icon}
          </span>
        ) : (
          <Icon icon={FileText} />
        )}
        <span className="wiki-link-preview__title">{page.title}</span>
      </div>
      {breadcrumb !== "" && <div className="wiki-link-preview__crumb">{breadcrumb}</div>}
      <p className="wiki-link-preview__excerpt">{summary !== "" ? summary : t("preview.empty")}</p>
    </div>
  );
}
