import { useApiQuery } from "@vanr/client/react";
import * as UI from "@vanr/ui";
import type { ReactNode } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { faqEntries } from "./deskRuntime.ts";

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
  const wikiLink = (
    <AppLink className="app-link" route="wiki" params={{ workspaceId }}>
      {t("deskRuntime.faq.wikiLink")}
    </AppLink>
  );

  let body: ReactNode;
  if (sectorId === null) body = <p className="desk-sm desk-muted">{t("deskRuntime.faq.needsSector")}</p>;
  else if (faq.isPending)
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
    const entries = faqEntries(faq.data.text).slice(0, count);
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
          <ul className="desk-list desk-grid desk-faq" aria-label={t("deskRuntime.faq.listLabel")}>
            {entries.map((e, i) => (
              <li key={faq.data.pageIds[i] ?? e.title} className="desk-faq__item desk-grid">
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
