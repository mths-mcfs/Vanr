import { useApiQuery } from "@vanr/client/react";
import * as UI from "@vanr/ui";
import type { ReactNode } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { faqEntries } from "./deskRuntime.ts";

/** The official external FAQ the bound sector's channel answers from, page by page as the compiler joins them. */
export function FaqPreview({ workspaceId, sectorId }: { workspaceId: string; sectorId: string | null }) {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const ago = useRelativeTime();
  const resources = useApiQuery(
    "getDeskSectorResources",
    { workspaceId, sectorId: sectorId ?? "" },
    { enabled: sectorId !== null },
  );
  const wikiLink = (
    <AppLink className="app-link" route="wiki" params={{ workspaceId }}>
      {t("deskRuntime.faq.wikiLink")}
    </AppLink>
  );

  let body: ReactNode;
  if (sectorId === null) body = <p className="desk-sm desk-muted">{t("deskRuntime.faq.needsSector")}</p>;
  else if (resources.isPending)
    body = (
      <div aria-busy="true">
        <UI.Skeleton />
      </div>
    );
  else if (resources.isError)
    body = (
      <UI.ErrorState
        title={t("deskRuntime.faq.failed")}
        description={describe(resources.error)}
        action={<UI.Button onClick={() => void resources.refetch()}>{common("action.retry")}</UI.Button>}
      />
    );
  else {
    const { compiledAt, pages } = resources.data.faq;
    body =
      pages.length === 0 ? (
        <UI.Callout tone="info" title={t("deskRuntime.faq.emptyTitle")} actions={wikiLink}>
          <p>{t("deskRuntime.faq.emptyBody")}</p>
        </UI.Callout>
      ) : (
        <>
          <p className="desk-sm desk-muted">
            {t("deskRuntime.faq.summary", { count: pages.length })} ·{" "}
            <time dateTime={compiledAt}>{t("deskRuntime.faq.compiled", { when: ago(compiledAt) })}</time>
          </p>
          <ul className="desk-list desk-grid desk-faq" aria-label={t("deskRuntime.faq.listLabel")}>
            {faqEntries(pages).map((e) => (
              <li key={e.id} className="desk-faq__item desk-grid">
                <span className="desk-strong">{e.title}</span>
                {e.snippet && <span className="desk-sm desk-muted">{e.snippet}</span>}
              </li>
            ))}
          </ul>
          {wikiLink}
        </>
      );
  }

  return (
    <section className="desk-grid" aria-label={t("deskRuntime.faq.section")}>
      <div className="desk-row desk-wrap desk-between">
        <h3 className="desk-strong desk-section-title">{t("deskRuntime.faq.section")}</h3>
        {sectorId !== null && resources.isSuccess && (
          <UI.Button
            size="sm"
            variant="ghost"
            loading={resources.isFetching}
            onClick={() => void resources.refetch()}
          >
            {t("deskRuntime.faq.refresh")}
          </UI.Button>
        )}
      </div>
      <p className="desk-sm desk-muted">{t("deskRuntime.faq.lead")}</p>
      {body}
    </section>
  );
}
