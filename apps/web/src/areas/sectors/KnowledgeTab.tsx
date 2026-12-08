// The sector's local knowledge: the wiki pages that belong to it, its policies first. Each says whether
// it is official (agents act on it) or still a draft. Writing and promoting pages happens in the wiki.
import { useApiQuery } from "@vanr/client/react";
import type { WikiPageSummary } from "@vanr/contract";
import { Chip, EmptyState } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import type { SectorTabProps } from "./access.ts";
import { sectorPages } from "./shared.ts";
import { TabState } from "./TabState.tsx";

export function KnowledgeTab({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const list = useApiQuery("listWikiPages", { workspaceId });
  const wiki = (
    <AppLink route="wiki" params={{ workspaceId }}>
      {t("knowledge.wiki")}
    </AppLink>
  );
  return (
    <section className="sector-tab" aria-label={t("tab.knowledge")}>
      <div className="sector-tab__head">
        <p className="sector-tab__intro">{t("knowledge.intro")}</p>
        {wiki}
      </div>
      <TabState query={list} failed={t("knowledge.failed")}>
        {(all) => {
          const pages = sectorPages(all, sector.id);
          return pages.length === 0 ? (
            <EmptyState
              title={t("knowledge.empty.title")}
              description={t("knowledge.empty.body")}
              action={wiki}
            />
          ) : (
            <ul className="sector-rows" aria-label={t("tab.knowledge")}>
              {pages.map((page) => (
                <li key={page.slug}>
                  <PageRow workspaceId={workspaceId} page={page} />
                </li>
              ))}
            </ul>
          );
        }}
      </TabState>
    </section>
  );
}

function PageRow({ workspaceId, page }: { workspaceId: string; page: WikiPageSummary }) {
  const t = useMessages("sectors");
  const when = useRelativeTime();
  const status = page.docStatus ?? "draft";
  return (
    <article className="sector-row" aria-label={page.title}>
      <div className="sector-row__main">
        <AppLink className="sector-row__title" route="wikiPage" params={{ workspaceId, pageId: page.slug }}>
          {page.title}
        </AppLink>
        {page.excerpt !== "" && <p className="sector-row__detail">{page.excerpt}</p>}
        <p className="sector-row__detail">{t("knowledge.updated", { when: when(page.updatedAt) })}</p>
      </div>
      <div className="sector-row__side">
        <Chip>{t(`knowledge.kind.${page.docKind ?? "doc"}`)}</Chip>
        <span className="sector-doc-status" data-status={status}>
          {t(`knowledge.status.${status}`)}
        </span>
      </div>
    </article>
  );
}
