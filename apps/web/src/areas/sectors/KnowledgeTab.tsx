// The sector's knowledge: the wiki pages that belong to it, its policies first, each saying what it is and
// whether agents act on it (official) or it still waits for review (draft); then the bases those pages hold,
// with how many rows each has. Writing and promoting pages happens in the wiki.
import { useApiQuery } from "@vanr/client/react";
import { Group, Row } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import type { SectorTabProps } from "./access.ts";
import { sectorPages } from "./shared.ts";
import { SheetNote, TabState } from "./TabState.tsx";

export function KnowledgeGroup({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const when = useRelativeTime();
  const list = useApiQuery("listWikiPages", { workspaceId });
  // A base belongs to the sector through the page that holds it. Bases that could not be read leave the
  // pages on their own.
  const bases = useApiQuery("listBases", { workspaceId });
  const label = t("knowledge.title");
  return (
    <TabState query={list} label={label} failed={t("knowledge.failed")}>
      {(all) => {
        const pages = sectorPages(all, sector.id);
        const slugs = new Set(pages.map((page) => page.slug));
        const held = (bases.data ?? [])
          .filter((base) => base.page !== null && slugs.has(base.page.slug))
          .sort((a, b) => a.title.localeCompare(b.title));
        return pages.length === 0 ? (
          <SheetNote label={label}>
            {t("knowledge.empty")}{" "}
            <AppLink route="wiki" params={{ workspaceId }}>
              {t("knowledge.wiki")}
            </AppLink>
          </SheetNote>
        ) : (
          <Group label={label}>
            {pages.map((page) => {
              const kind = page.docKind ?? "doc";
              const status = page.docStatus ?? "draft";
              const detail =
                status === "draft" && page.officialVersion != null
                  ? t(`knowledge.detail.${kind}.in_review`, { version: page.officialVersion })
                  : t(`knowledge.detail.${kind}.${status}`);
              return (
                <Row
                  key={page.slug}
                  title={page.title}
                  detail={detail}
                  value={t("knowledge.updated", { when: when(page.updatedAt) })}
                  link={<AppLink route="wikiPage" params={{ workspaceId, pageId: page.slug }} />}
                />
              );
            })}
            {held.map((base) => (
              <Row
                key={base.id}
                title={base.title}
                detail={t("knowledge.base", { count: base.rowCount })}
                value={t("knowledge.base.updated", { when: when(base.updatedAt) })}
                link={<AppLink route="base" params={{ workspaceId, baseId: base.id }} />}
              />
            ))}
          </Group>
        );
      }}
    </TabState>
  );
}
