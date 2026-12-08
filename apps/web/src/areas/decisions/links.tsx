// Where an item came from, as links: its sector, the process run that waits on it, the conversation it was
// raised in, the debate, the desk conversation, the approvals list. Only what the item names is shown. A process
// step's item (a Business CI gap, a `debate_check` objection) links to its run: it has no page of its own.
import type { DecisionItem } from "@vanr/contract";
import type { ReactNode } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { KindView } from "./payload.ts";

export function OriginLinks({
  workspaceId,
  item,
  view,
}: {
  workspaceId: string;
  item: DecisionItem;
  view: KindView;
}) {
  const t = useMessages("decisions");
  const links: { key: string; node: ReactNode }[] = [];
  if (item.sectorId !== null)
    links.push({
      key: "sector",
      node: (
        <AppLink route="sector" params={{ workspaceId, sectorId: item.sectorId }}>
          {t("link.sector")}
        </AppLink>
      ),
    });
  if (item.processRunId !== null) {
    const processId =
      typeof item.payload.processId === "string" && item.payload.processId !== ""
        ? item.payload.processId
        : null;
    links.push({
      key: "process",
      node:
        processId !== null ? (
          <AppLink route="processRun" params={{ workspaceId, processId, runId: item.processRunId }}>
            {t("link.process")}
          </AppLink>
        ) : (
          <AppLink route="processes" params={{ workspaceId }}>
            {t("link.process")}
          </AppLink>
        ),
    });
  }
  if (view.kind === "knowledge_gap" && view.channelId !== null)
    links.push({
      key: "channel",
      node: (
        <AppLink route="channel" params={{ workspaceId, channelId: view.channelId }}>
          {t("link.channel")}
        </AppLink>
      ),
    });
  if (item.subjectKind === "debate" && item.subjectId !== null)
    links.push({
      key: "debate",
      node: (
        <AppLink route="debate" params={{ workspaceId, debateId: item.subjectId }}>
          {t("link.debate")}
        </AppLink>
      ),
    });
  if (item.subjectKind === "desk_conversation" && item.subjectId !== null)
    links.push({
      key: "desk",
      node: (
        <AppLink route="deskConversation" params={{ workspaceId, conversationId: item.subjectId }}>
          {t("link.desk")}
        </AppLink>
      ),
    });
  if (item.kind === "action_approval")
    links.push({
      key: "approvals",
      node: (
        <AppLink route="approvals" params={{ workspaceId }}>
          {t("link.approvals")}
        </AppLink>
      ),
    });
  if (links.length === 0) return null;
  return (
    <nav className="decision-links" aria-label={t("link.title")}>
      <ul>
        {links.map((link) => (
          <li key={link.key}>{link.node}</li>
        ))}
      </ul>
    </nav>
  );
}
