import { useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { Building2, HandHelping, Workflow } from "lucide-react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";

/** A run still in flight: anything but a run that ended. */
const LIVE_RUN: ReadonlySet<T.ProcessRunStatus> = new Set(["queued", "running", "waiting", "paused"]);

/**
 * Where the conversation stands outside its messages: an open handoff to a person, a process the desk started,
 * and the sector the bridge answers for (or that it has none, so it never replies on its own).
 */
export function ConversationStatusChips({
  workspaceId,
  conversation,
  bridge,
}: {
  workspaceId: string;
  conversation: T.DeskConversation;
  /** Known only to whoever may configure bridges. */
  bridge: T.DeskBridge | undefined;
}) {
  const t = useMessages("desk");
  const sectorId = bridge?.sectorId ?? null;
  const intakeProcessId = bridge?.intakeProcessId ?? null;

  const handoffs = useApiQuery("listDecisions", {
    workspaceId,
    query: { status: "open", kind: "desk_handoff", ...(sectorId && { sectorId }) },
  });
  const handoff = handoffs.data?.decisions.find(
    (d) => d.subjectKind === "desk_conversation" && d.subjectId === conversation.id,
  );

  const sector = useApiQuery("listSectors", { workspaceId }, { enabled: sectorId !== null }).data?.find(
    (s) => s.id === sectorId,
  );
  const process = useApiQuery(
    "getProcess",
    { workspaceId, processId: intakeProcessId ?? "" },
    { enabled: intakeProcessId !== null },
  ).data;
  const runs = useApiQuery(
    "listProcessRuns",
    { workspaceId, processId: intakeProcessId ?? "", query: {} },
    { enabled: intakeProcessId !== null },
  );
  const run = runs.data?.runs.find((r) => r.trigger === "desk" && r.input.conversationId === conversation.id);
  const loading = handoffs.isPending || (intakeProcessId !== null && runs.isPending);

  const unbound = bridge !== undefined && sectorId === null;
  if (!handoff && !run && !sectorId && !unbound) return null;

  return (
    <ul
      className="desk-list desk-row desk-wrap desk-chips"
      aria-label={t("chips.label")}
      aria-busy={loading || undefined}
    >
      {handoff && (
        <li>
          <AppLink
            className="desk-chip-link"
            route="decision"
            params={{ workspaceId, decisionId: handoff.id }}
          >
            <UI.Chip data-tone="warn" icon={<UI.Icon icon={HandHelping} size="sm" />}>
              {t("chips.handoff")}
            </UI.Chip>
          </AppLink>
        </li>
      )}
      {run && intakeProcessId && (
        <li>
          <AppLink
            className="desk-chip-link"
            route="processRun"
            params={{ workspaceId, processId: intakeProcessId, runId: run.id }}
          >
            <UI.Chip
              data-tone={LIVE_RUN.has(run.status) ? "info" : run.status === "failed" ? "bad" : "ok"}
              icon={<UI.Icon icon={Workflow} size="sm" />}
            >
              {t("chips.process", {
                name: process?.name ?? t("chips.processUnnamed"),
                status: t(`chips.run.${run.status}`),
              })}
            </UI.Chip>
          </AppLink>
        </li>
      )}
      {sectorId && (
        <li>
          <AppLink className="desk-chip-link" route="sector" params={{ workspaceId, sectorId }}>
            <UI.Chip icon={<UI.Icon icon={Building2} size="sm" />}>
              {t("chips.sector", { name: sector?.name ?? t("bridges.sectorUnknown") })}
            </UI.Chip>
          </AppLink>
        </li>
      )}
      {unbound && (
        <li>
          <UI.Chip data-tone="warn" icon={<UI.Icon icon={Building2} size="sm" />}>
            {t("chips.unbound")}
          </UI.Chip>
        </li>
      )}
    </ul>
  );
}
