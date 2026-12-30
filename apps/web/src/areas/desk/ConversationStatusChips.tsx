import { useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { BookOpen, Building2, CircleAlert, CircleCheck, HandHelping, Workflow } from "lucide-react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";

/** A run still in flight: anything but a run that ended. */
const LIVE_RUN: ReadonlySet<T.ProcessRunStatus> = new Set(["queued", "running", "waiting", "paused"]);

export function sectorTone(sectorId: string): UI.SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return UI.SECTOR_TONES[hash % UI.SECTOR_TONES.length] ?? "ink";
}

export function SectorIdentity({
  workspaceId,
  conversation,
}: {
  workspaceId: string;
  conversation: T.DeskConversation;
}) {
  const t = useMessages("desk");
  const r = conversation.runtime;
  const sectorId = r?.sectorId ?? null;
  const sectors = useApiQuery(
    "listSectors",
    { workspaceId, query: {} },
    { enabled: sectorId !== null && !r?.sectorName },
  );
  if (sectorId === null)
    return (
      <UI.IdentityRow
        tile={<UI.Tile tone="ink" icon={Building2} />}
        name={t("sector.none")}
        description={t("sector.noneBody")}
        nameAs="h3"
      />
    );
  const name = r?.sectorName ?? sectors.data?.find((s) => s.id === sectorId)?.name ?? t("sector.unknown");
  const stop = r?.autoReplyStop ?? null;
  const description =
    stop === "sector_archived"
      ? t("sector.archived")
      : stop === "sector_paused"
        ? t("sector.paused")
        : conversation.autoReplyOverride === "off"
          ? t("sector.quiet")
          : conversation.autoReplyOverride === "on"
            ? t("sector.answers")
            : t("sector.answersWithBridge");
  return (
    <UI.IdentityRow
      tile={<UI.Tile tone={sectorTone(sectorId)} icon={Building2} />}
      name={name}
      description={description}
      nameAs="h3"
      link={<AppLink route="sector" params={{ workspaceId, sectorId }} />}
    />
  );
}

export function ConversationStatus({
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
  const decisions = (r.decisions ?? []).filter(
    (decision) =>
      (decision.status === "pending" || decision.status === "resolved") &&
      decision.id !== r.handoffDecisionId &&
      decision.id !== r.gapDecisionId,
  );
  if (!r.handoffDecisionId && !r.gapDecisionId && decisions.length === 0 && !run && !stop) return null;

  return (
    <ul className="desk-did" aria-label={t("state.label")}>
      {r.handoffDecisionId && (
        <li data-tone="decision">
          <AppLink route="decision" params={{ workspaceId, decisionId: r.handoffDecisionId }}>
            <UI.Icon icon={HandHelping} size="sm" />
            {t("state.handoff")}
          </AppLink>
        </li>
      )}
      {r.gapDecisionId && (
        <li data-tone="decision">
          <AppLink route="decision" params={{ workspaceId, decisionId: r.gapDecisionId }}>
            <UI.Icon icon={BookOpen} size="sm" />
            {t("state.gap")}
          </AppLink>
        </li>
      )}
      {decisions.map((decision) => {
        const handoff = decision.kind === "desk_handoff";
        const open = decision.status === "pending";
        return (
          <li key={decision.id} data-tone={open ? "decision" : undefined}>
            <AppLink route="decision" params={{ workspaceId, decisionId: decision.id }}>
              <UI.Icon icon={open ? (handoff ? HandHelping : BookOpen) : CircleCheck} size="sm" />
              {open
                ? t(handoff ? "state.handoff" : "state.gap")
                : t(handoff ? "state.handoffResolved" : "state.gapResolved", { title: decision.title })}
            </AppLink>
          </li>
        );
      })}
      {run && (
        <li data-tone={run.status === "waiting" ? "decision" : undefined}>
          <AppLink route="processRun" params={{ workspaceId, processId: run.processId, runId: run.id }}>
            <UI.Icon
              icon={
                LIVE_RUN.has(run.status) ? Workflow : run.status === "succeeded" ? CircleCheck : CircleAlert
              }
              size="sm"
            />
            {t("state.process", { name: run.processName, status: t(`state.run.${run.status}`) })}
          </AppLink>
        </li>
      )}
      {r.sectorId && (stop === "sector_paused" || stop === "sector_archived") && (
        <li>
          <AppLink route="sector" params={{ workspaceId, sectorId: r.sectorId }}>
            <UI.Icon icon={Building2} size="sm" />
            {stop === "sector_archived"
              ? t("state.sectorArchived", { name })
              : t("state.sectorPaused", { name })}
          </AppLink>
        </li>
      )}
      {stop === "no_sector" && (
        <li>
          <span>
            <UI.Icon icon={Building2} size="sm" />
            {t("state.unbound")}
          </span>
        </li>
      )}
    </ul>
  );
}
