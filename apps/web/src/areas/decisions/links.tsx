// Where an item came from, as links: its sector, the process that waits on it, the conversation it was
// raised in, the debate, the desk conversation, the approvals list. Only what the item names is shown.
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
  if (item.processRunId !== null)
    links.push({
      key: "process",
      node: (
        <AppLink route="processes" params={{ workspaceId }}>
          {t("link.process")}
        </AppLink>
      ),
    });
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
