// Automatic collapsible Backlinks section rendered at the bottom of a wiki page.
// Reuses the page's inboundLinks and summary cache immediately, enriches snippets from the shared
// `getWikiPagePanel` query only when expanded, and stays hidden when the page has zero backlinks.
import { useApiQuery } from "@vanr/client/react";
import type { WikiPageSummary } from "@vanr/contract";
import { Icon } from "@vanr/ui";
import { ChevronDown, ChevronRight, FileText, Link2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { plainSnippet } from "../shared.tsx";

export type BacklinksFooterProps = {
  workspaceId: string;
  slug: string;
  inboundLinks: readonly { slug: string; title: string }[];
  pages: readonly WikiPageSummary[];
};

export function BacklinksFooter({ workspaceId, slug, inboundLinks, pages }: BacklinksFooterProps) {
  const t = useMessages("wiki");
  const listId = useId();
  const [expanded, setExpanded] = useState(false);

  // Reset expansion state if reused across slugs without remounting.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset disclosure when switching pages.
  useEffect(() => setExpanded(false), [slug]);

  const panel = useApiQuery(
    "getWikiPagePanel",
    { workspaceId, pageId: slug },
    { enabled: expanded && inboundLinks.length > 0 },
  );

  const items = useMemo(() => {
    const summaryBySlug = new Map(pages.map((page) => [page.slug, page]));
    const detailBySlug = new Map((panel.data?.inboundLinks ?? []).map((item) => [item.slug, item]));
    return inboundLinks.map((link) => {
      const summary = summaryBySlug.get(link.slug);
      const detail = detailBySlug.get(link.slug);
      const rawSnippet = detail?.snippet ?? summary?.excerpt ?? "";
      return {
        slug: link.slug,
        title: detail?.title ?? link.title,
        folder: summary?.folder ?? "",
        icon: summary?.icon ?? null,
        snippet: rawSnippet !== "" ? plainSnippet(rawSnippet).trim() : "",
        count: detail?.count ?? 1,
      };
    });
  }, [inboundLinks, pages, panel.data?.inboundLinks]);

  if (items.length === 0) return null;

  return (
    <section className="wiki-backlinks" aria-label={t("backlinks.region")}>
      <button
        type="button"
        className="wiki-backlinks__toggle"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded((open) => !open)}
      >
        <Icon icon={expanded ? ChevronDown : ChevronRight} />
        <Icon icon={Link2} />
        <span className="wiki-backlinks__heading">{t("backlinks.heading", { count: items.length })}</span>
      </button>
      {expanded && (
        <ul id={listId} className="wiki-backlinks__list">
          {items.map((item) => (
            <li key={item.slug} className="wiki-backlinks__item">
              <AppLink
                route="wikiPage"
                params={{ workspaceId, pageId: item.slug }}
                className="wiki-backlinks__link"
              >
                <span className="wiki-backlinks__row">
                  {item.icon ? (
                    <span className="wiki-backlinks__emoji" aria-hidden="true">
                      {item.icon}
                    </span>
                  ) : (
                    <Icon icon={FileText} />
                  )}
                  <span className="wiki-backlinks__title">{item.title}</span>
                  {item.folder !== "" && <span className="wiki-backlinks__meta">{item.folder}</span>}
                  {item.count > 1 && <span className="wiki-backlinks__count">×{item.count}</span>}
                </span>
                {item.snippet !== "" && <span className="wiki-backlinks__snippet">{item.snippet}</span>}
              </AppLink>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
