// Discrete metadata strip under the document title: governance status pill,
// subtle watchers / Knowledge CI indicator (hidden when none are active or access is revoked),
// and an authorship provenance toggle that emits zero Yjs updates.
import { useQueryClient } from "@tanstack/react-query";
import { queryKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { WikiPage } from "@vanr/contract";
import { Icon } from "@vanr/ui";
import { Archive, BadgeCheck, Clock, FileText, ShieldCheck, Users } from "lucide-react";
import { useMessages } from "../../../i18n/react.tsx";
import { docStatusOf, isInReview, officialVersionOf } from "./Governance.tsx";

export interface PageStatusStripProps {
  workspaceId: string;
  page: WikiPage;
  denied: boolean;
  isAccessRevoked?: () => boolean;
  showProvenance: boolean;
  provenancePending: boolean;
  provenanceError: boolean;
  provenanceCounts: { human: number; agent: number } | null;
  provenanceHasLiveEdits: boolean;
  onToggleProvenance: () => void;
  onOpenGovernance: (opener: HTMLElement | null) => void;
  onOpenWatchers: (opener: HTMLElement | null) => void;
}

const STATUS_META = {
  official: { tone: "success", icon: BadgeCheck },
  in_review: { tone: "warning", icon: Clock },
  archived: { tone: "neutral", icon: Archive },
  draft: { tone: "neutral", icon: FileText },
} as const;

export function PageStatusStrip({
  workspaceId,
  page,
  denied,
  isAccessRevoked,
  showProvenance,
  provenancePending,
  provenanceError,
  provenanceCounts,
  provenanceHasLiveEdits,
  onToggleProvenance,
  onOpenGovernance,
  onOpenWatchers,
}: PageStatusStripProps) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const queryClient = useQueryClient();
  const client = useVanrClient();
  const watchersArgs = { workspaceId, query: { pageId: page.slug } };
  const watchersKey = queryKey(client, "listWikiWatchers", watchersArgs);
  const watchersEnabled = !denied && isAccessRevoked?.() !== true;
  const watchers = useApiQuery("listWikiWatchers", watchersArgs, {
    enabled: watchersEnabled,
    retry: false,
  });

  const docStatus = docStatusOf(page);
  const officialVersion = officialVersionOf(page);
  const state: keyof typeof STATUS_META =
    docStatus === "official"
      ? "official"
      : isInReview(page) && officialVersion !== null
        ? "in_review"
        : docStatus === "archived"
          ? "archived"
          : "draft";
  const statusLabel =
    state === "official"
      ? t("statusStrip.status.official")
      : state === "in_review" && officialVersion !== null
        ? t("statusStrip.status.inReview", { version: officialVersion })
        : state === "archived"
          ? t("statusStrip.status.archived")
          : t("statusStrip.status.draft");
  const meta = STATUS_META[state];

  const activeWatchers =
    watchersEnabled && !watchers.isError && watchers.data !== undefined
      ? watchers.data.filter((w) => w.status === "active")
      : [];

  return (
    <div className="wiki-status-strip">
      <div className="wiki-status-strip__row" role="toolbar" aria-label={t("statusStrip.label")}>
        <button
          type="button"
          className="wiki-status-strip__pill"
          data-tone={meta.tone}
          data-status={state}
          onClick={(event) => onOpenGovernance(event.currentTarget)}
        >
          <Icon icon={meta.icon} />
          <span>{statusLabel}</span>
        </button>

        {activeWatchers.length > 0 && (
          <button
            type="button"
            className="wiki-status-strip__pill"
            data-tone="neutral"
            data-watchers="active"
            onClick={(event) => {
              const current = queryClient.getQueryState(watchersKey);
              if (
                !watchersEnabled ||
                watchers.isError ||
                isAccessRevoked?.() === true ||
                current?.status === "error" ||
                current?.error != null
              ) {
                return;
              }
              onOpenWatchers(event.currentTarget);
            }}
          >
            <Icon icon={ShieldCheck} />
            <span>{t("statusStrip.watchersActive", { count: activeWatchers.length })}</span>
          </button>
        )}

        <button
          type="button"
          className="wiki-status-strip__pill wiki-status-strip__toggle"
          data-tone={showProvenance ? "info" : "neutral"}
          aria-pressed={showProvenance}
          onClick={onToggleProvenance}
        >
          <Icon icon={Users} />
          <span>{t("provenance.toggle")}</span>
        </button>
      </div>

      {showProvenance && (
        <section className="wiki-provenance__bar" aria-label={t("provenance.region")}>
          {provenancePending ? (
            <span>{common("state.loading")}</span>
          ) : provenanceError ? (
            <span>{t("provenance.failed")}</span>
          ) : provenanceCounts !== null ? (
            <>
              <span className="wiki-provenance__count wiki-provenance__count--person">
                {t("provenance.humanCount", { count: provenanceCounts.human })}
              </span>
              <span className="wiki-provenance__count wiki-provenance__count--agent">
                {t("provenance.agentCount", { count: provenanceCounts.agent })}
              </span>
              {provenanceHasLiveEdits && <span>{t("provenance.liveNote")}</span>}
            </>
          ) : null}
        </section>
      )}
    </div>
  );
}
