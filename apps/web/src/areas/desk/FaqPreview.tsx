import { useApiQuery } from "@vanr/client/react";
import * as UI from "@vanr/ui";
import type { ReactNode } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { faqEntries, faqTitles } from "./deskRuntime.ts";

/** The official external FAQ the bound sector's channel answers from, as the runtime caches it. */
export function FaqPreview({ workspaceId, sectorId }: { workspaceId: string; sectorId: string | null }) {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const ago = useRelativeTime();
  const faq = useApiQuery(
    "getWikiFaq",
    { workspaceId, query: { sectorId: sectorId ?? "" } },
    { enabled: sectorId !== null },
  );
  // The pages' titles, to split the compiled text at each page and never at a heading inside a page's body.
  const pages = useApiQuery(
    "listWikiPages",
    { workspaceId },
    { enabled: (faq.data?.pageIds.length ?? 0) > 0 },
  );
  const wikiLink = (
    <AppLink className="app-link" route="wiki" params={{ workspaceId }}>
      {t("deskRuntime.faq.wikiLink")}
    </AppLink>
  );

  let body: ReactNode;
  if (sectorId === null) body = <p className="desk-sm desk-muted">{t("deskRuntime.faq.needsSector")}</p>;
  else if (faq.isPending || (faq.isSuccess && faq.data.pageIds.length > 0 && pages.isPending))
    body = (
      <div aria-busy="true">
        <UI.Skeleton />
      </div>
    );
  else if (faq.isError)
    body = (
      <UI.ErrorState
        title={t("deskRuntime.faq.failed")}
        description={describe(faq.error)}
        action={<UI.Button onClick={() => void faq.refetch()}>{common("action.retry")}</UI.Button>}
      />
    );
  else {
    const count = faq.data.pageIds.length;
    const titles = faqTitles(pages.data ?? [], sectorId);
    // Unless the pages read now are exactly the compiled ones (a list that failed, a page changed since), the
    // whole compiled text shows instead.
    const entries = titles.length === count ? faqEntries(faq.data.text, titles) : null;
    body =
      count === 0 ? (
        <UI.Callout tone="info" title={t("deskRuntime.faq.emptyTitle")} actions={wikiLink}>
          <p>{t("deskRuntime.faq.emptyBody")}</p>
        </UI.Callout>
      ) : (
        <>
          <p className="desk-sm desk-muted">
            {t("deskRuntime.faq.summary", { count })} ·{" "}
            <time dateTime={faq.data.compiledAt}>
              {t("deskRuntime.faq.compiled", { when: ago(faq.data.compiledAt) })}
            </time>
          </p>
          {entries ? (
            <ul className="desk-list desk-grid desk-faq" aria-label={t("deskRuntime.faq.listLabel")}>
              {entries.map((e, i) => (
                <li key={faq.data.pageIds[i] ?? e.title} className="desk-faq__item desk-grid">
                  <span className="desk-strong">{e.title}</span>
                  {e.snippet && <span className="desk-sm desk-muted">{e.snippet}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <figure className="desk-fieldset desk-grid">
              <figcaption className="desk-sm desk-muted">{t("deskRuntime.faq.fullText")}</figcaption>
              <pre className="desk-faq desk-faq__text desk-sm">{faq.data.text}</pre>
            </figure>
          )}
          {wikiLink}
        </>
      );
  }

  return (
    <section className="desk-grid" aria-label={t("deskRuntime.faq.section")}>
      <div className="desk-row desk-wrap desk-between">
        <h3 className="desk-strong desk-section-title">{t("deskRuntime.faq.section")}</h3>
        {sectorId !== null && faq.isSuccess && (
          <UI.Button size="sm" variant="ghost" loading={faq.isFetching} onClick={() => void faq.refetch()}>
            {t("deskRuntime.faq.refresh")}
          </UI.Button>
        )}
      </div>
      <p className="desk-sm desk-muted">{t("deskRuntime.faq.lead")}</p>
      {body}
    </section>
  );
}
