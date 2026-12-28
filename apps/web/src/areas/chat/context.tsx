import { useApiQuery } from "@vanr/client/react";
import type { Channel, DirectoryMember, Sector } from "@vanr/contract";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { mayStopRun } from "../../frame/RunControls.tsx";
import { useDirectory, useMe } from "../control/cards.ts";
import type { Directory, Me } from "../control/shared.tsx";
import type { MentionLookup } from "./body.tsx";
import { useChannelSector } from "./sector.tsx";

export type Conversation = {
  workspaceId: string;
  channelId: string;
  me: Me;
  directory: Directory;
  people: readonly DirectoryMember[];
  channels: readonly Channel[];
  channelsLoading: boolean;
  readableChannels: ReadonlySet<string>;
  member: boolean;
  sector: Sector | null;
  mention: MentionLookup;
  mayStop: (agentId: string, initiatedBy: string | null) => boolean;
};

const ConversationContext = createContext<Conversation | null>(null);

export function useConversation(): Conversation {
  const value = useContext(ConversationContext);
  if (value === null) throw new Error("useConversation must be used inside <ConversationProvider>");
  return value;
}

export function ConversationProvider({
  workspaceId,
  channelId,
  member,
  children,
}: {
  workspaceId: string;
  channelId: string;
  member: boolean;
  children: ReactNode;
}) {
  const signedIn = useMe(workspaceId);
  const me = useMemo(
    () => ({ userId: signedIn.userId, role: signedIn.role }),
    [signedIn.userId, signedIn.role],
  );
  const directory = useDirectory(workspaceId);
  const listed = useApiQuery("getChannelDirectory", { workspaceId, channelId });
  const channels = useApiQuery("listChannels", { workspaceId });
  const people = listed.data;
  const channelList = channels.data;
  const channelsLoading = channels.isPending;
  const sector = useChannelSector(
    workspaceId,
    channelList?.find((channel) => channel.id === channelId),
  );
  const value = useMemo((): Conversation => {
    const byHandle = new Map(
      (people ?? []).flatMap((entry) =>
        entry.handle === null ? [] : [[entry.handle.toLowerCase(), entry] as const],
      ),
    );
    return {
      workspaceId,
      channelId,
      me,
      directory,
      people: people ?? [],
      channels: channelList ?? [],
      channelsLoading,
      readableChannels: new Set((channelList ?? []).map((channel) => channel.id)),
      member,
      sector,
      mention: (handle) => {
        const found = byHandle.get(handle.toLowerCase());
        return found === undefined ? undefined : { name: found.name, kind: found.type };
      },
      mayStop: (agentId, initiatedBy) =>
        mayStopRun(me, { ownerUserId: directory.agentOwner(agentId), initiatedBy }),
    };
  }, [workspaceId, channelId, me, directory, people, channelList, channelsLoading, member, sector]);
  return <ConversationContext.Provider value={value}>{children}</ConversationContext.Provider>;
}
