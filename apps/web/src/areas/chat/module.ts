import "../../styles/chat.css";
import type { AreaModule } from "../../app/areas.ts";
import { ChannelScreen, DmPersonScreen } from "./Conversation.tsx";
import { PrincipalScreen, PrincipalThreadList, PrincipalThreadScreen } from "./Principal.tsx";
import { ChannelList } from "./Sidebar.tsx";
import { ThreadScreen } from "./Thread.tsx";
import { ThreadsScreen } from "./Threads.tsx";

export const screens: AreaModule<"chat">["screens"] = {
  channel: ChannelScreen,
  dmPerson: DmPersonScreen,
  threads: ThreadsScreen,
  thread: ThreadScreen,
  principal: PrincipalScreen,
  principalThread: PrincipalThreadScreen,
};

export const sidebarChannels = ChannelList;
export const sidebarThreads = PrincipalThreadList;
