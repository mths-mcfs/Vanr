// The sector's exception chat. Routine work runs through processes and decisions; a channel is where
// people sort out what those could not. A channel has no sector of its own: the sector's channels are
// the ones named after its slug (`#support`, `#support-escalations`).
import { useApiQuery } from "@vanr/client/react";
import type { Channel } from "@vanr/contract";
import { Callout, EmptyState } from "@vanr/ui";
import { Hash, Lock } from "lucide-react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { SectorTabProps } from "./access.ts";
import { sectorChannels } from "./shared.ts";
import { TabState } from "./TabState.tsx";

export function ChatTab({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const list = useApiQuery("listChannels", { workspaceId });
  return (
    <section className="sector-tab" aria-label={t("tab.chat")}>
      <Callout tone="info" title={t("chat.why.title")}>
        {t("chat.why.body")}
      </Callout>
      <TabState query={list} failed={t("chat.failed")}>
        {(all) => {
          const channels = sectorChannels(all, sector.slug);
          return channels.length === 0 ? (
            <EmptyState
              title={t("chat.empty.title")}
              description={t("chat.empty.body", { slug: sector.slug })}
            />
          ) : (
            <ul className="sector-rows" aria-label={t("tab.chat")}>
              {channels.map((channel) => (
                <li key={channel.id}>
                  <ChannelRow workspaceId={workspaceId} channel={channel} />
                </li>
              ))}
            </ul>
          );
        }}
      </TabState>
    </section>
  );
}

function ChannelRow({ workspaceId, channel }: { workspaceId: string; channel: Channel }) {
  const t = useMessages("sectors");
  const Mark = channel.visibility === "public" ? Hash : Lock;
  return (
    <article className="sector-row" aria-label={channel.name}>
      <div className="sector-row__main">
        <AppLink
          className="sector-row__title"
          route="channel"
          params={{ workspaceId, channelId: channel.id }}
        >
          <Mark size={14} aria-hidden="true" />
          {channel.name}
        </AppLink>
        {channel.topic !== "" && <p className="sector-row__detail">{channel.topic}</p>}
      </div>
      <div className="sector-row__side">
        {channel.unreadCount > 0 && (
          <span className="sector-row__detail">{t("chat.unread", { count: channel.unreadCount })}</span>
        )}
      </div>
    </article>
  );
}
