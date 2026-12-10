// The sector's exception chat. Routine work runs through processes and decisions; a channel is where people
// sort out what those could not. The sector's channels are the ones the server ties to it. The sector's page
// gives them one row: it opens the channel when there is one, and their list when there are several. A
// sector with no channel has no row.
import { useApiQuery } from "@vanr/client/react";
import type { Channel } from "@vanr/contract";
import { Group, Row } from "@vanr/ui";
import { Hash, Lock } from "lucide-react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { SectorTabProps } from "./access.ts";
import { sectorChannels } from "./shared.ts";
import { SectorLink, SheetNote, TabState } from "./TabState.tsx";

function useSectorChannels(workspaceId: string, sectorId: string) {
  const list = useApiQuery("listChannels", { workspaceId });
  return {
    ...list,
    data: list.data === undefined ? undefined : sectorChannels(list.data, sectorId),
  };
}

function ChannelName({ channel }: { channel: Channel }) {
  const Mark = channel.visibility === "public" ? Hash : Lock;
  return (
    <span className="sector-channel">
      <Mark size={14} aria-hidden="true" />
      {channel.name}
    </span>
  );
}

/** The row of the sector's first group: its channel, or how many it has. */
export function ChatRow({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const channels = useSectorChannels(workspaceId, sector.id).data ?? [];
  const [only] = channels;
  if (only === undefined) return null;
  return (
    <Row
      kind="property"
      title={t("chat.title")}
      value={
        channels.length === 1 ? (
          <ChannelName channel={only} />
        ) : (
          t("chat.channels", { count: channels.length })
        )
      }
      link={
        channels.length === 1 ? (
          <AppLink route="channel" params={{ workspaceId, channelId: only.id }} />
        ) : (
          <SectorLink workspaceId={workspaceId} sectorId={sector.id} view="chat" />
        )
      }
    />
  );
}

/** The sector's channels, each opening in the chat. */
export function ChatView({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const list = useSectorChannels(workspaceId, sector.id);
  return (
    <TabState query={list} label={t("chat.title")} failed={t("chat.failed")}>
      {(channels) =>
        channels.length === 0 ? (
          <SheetNote label={t("chat.title")}>{t("chat.empty")}</SheetNote>
        ) : (
          <Group label={t("chat.title")}>
            {channels.map((channel) => (
              <Row
                key={channel.id}
                title={<ChannelName channel={channel} />}
                {...(channel.topic !== "" && { detail: channel.topic })}
                {...(channel.unreadCount > 0 && {
                  value: t("chat.unread", { count: channel.unreadCount }),
                  valueTone: "strong" as const,
                })}
                link={<AppLink route="channel" params={{ workspaceId, channelId: channel.id }} />}
              />
            ))}
          </Group>
        )
      }
    </TabState>
  );
}
