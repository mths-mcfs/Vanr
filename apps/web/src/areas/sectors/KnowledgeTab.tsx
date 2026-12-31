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
  const bases = useApiQuery("listBases", { workspaceId });
  const label = t("knowledge.title");
  return (
    <TabState query={list} label={label} failed={t("knowledge.failed")}>
      {(all) => {
        const pages = sectorPages(all, sector.id);
        const slugs = new Set(pages.map((page) => page.slug));
        const held = (bases.data ?? [])
          .filter((base) => base.sectorId === sector.id || (base.page !== null && slugs.has(base.page.slug)))
          .sort((a, b) => a.title.localeCompare(b.title));
        if (pages.length === 0 && bases.data === undefined) {
          return (
            <TabState query={bases} label={label} failed={t("knowledge.basesFailed")}>
              {() => null}
            </TabState>
          );
        }
        if (pages.length === 0 && held.length === 0) {
          return (
            <SheetNote label={label}>
              {t("knowledge.empty")}{" "}
              <AppLink route="wiki" params={{ workspaceId }}>
                {t("knowledge.wiki")}
              </AppLink>
            </SheetNote>
          );
        }
        return (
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
