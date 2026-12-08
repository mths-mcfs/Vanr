import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { Building2, HandHelping, Workflow } from "lucide-react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";

/** A run still in flight: anything but a run that ended. */
const LIVE_RUN: ReadonlySet<T.ProcessRunStatus> = new Set(["queued", "running", "waiting", "paused"]);

/**
 * Where the conversation stands outside its messages, as the server reads it for this viewer: an open handoff to a
 * person, the latest process run started from it, and the sector its bridge answers for, or why the bridge won't
 * reply on its own (no sector, or a paused or archived one).
 */
export function ConversationStatusChips({
  workspaceId,
  conversation,
}: {
  workspaceId: string;
  conversation: T.DeskConversation;
}) {
  const t = useMessages("desk");
  const r = conversation.runtime;
  if (!r) return null;
  const run = r.processRun;
  const stop = r.autoReplyStop;
  const name = r.sectorName ?? "";

  return (
    <ul className="desk-list desk-row desk-wrap desk-chips" aria-label={t("chips.label")}>
      {r.handoffDecisionId && (
        <li>
          <AppLink
            className="desk-chip-link"
            route="decision"
            params={{ workspaceId, decisionId: r.handoffDecisionId }}
          >
            <UI.Chip data-tone="warn" icon={<UI.Icon icon={HandHelping} size="sm" />}>
              {t("chips.handoff")}
            </UI.Chip>
          </AppLink>
        </li>
      )}
      {run && (
        <li>
          <AppLink
            className="desk-chip-link"
            route="processRun"
            params={{ workspaceId, processId: run.processId, runId: run.id }}
          >
            <UI.Chip
              data-tone={LIVE_RUN.has(run.status) ? "info" : run.status === "failed" ? "bad" : "ok"}
              icon={<UI.Icon icon={Workflow} size="sm" />}
            >
              {t("chips.process", { name: run.processName, status: t(`chips.run.${run.status}`) })}
            </UI.Chip>
          </AppLink>
        </li>
      )}
      {r.sectorId && (
        <li>
          <AppLink className="desk-chip-link" route="sector" params={{ workspaceId, sectorId: r.sectorId }}>
            <UI.Chip data-tone={stop ? "warn" : undefined} icon={<UI.Icon icon={Building2} size="sm" />}>
              {stop === "sector_archived"
                ? t("chips.sectorArchived", { name })
                : stop === "sector_paused"
                  ? t("chips.sectorPaused", { name })
                  : t("chips.sector", { name })}
            </UI.Chip>
          </AppLink>
        </li>
      )}
      {stop === "no_sector" && (
        <li>
          <UI.Chip data-tone="warn" icon={<UI.Icon icon={Building2} size="sm" />}>
            {t("chips.unbound")}
          </UI.Chip>
        </li>
      )}
    </ul>
  );
}
