// The control center: the approvals the agent asks for, with the "always allow" rules, and the
// proposals it makes to its instructions and the workspace's memory. Each approval is also an item of
// the decision queue (areas/decisions), where the shell sends whoever has one to answer; this list
// stays for the decided ones and the rules, under the Decisions place. The cards the conversation
// shows (a question, a missing connector permission, the receipt of what the agent changed) are in
// cards.ts. The settings sections it fills are the workspace's connections.
import "../../styles/control.css";
import "../../styles/connections.css";
import type { AreaModule } from "../../app/areas.ts";
import { ApprovalsScreen } from "./approvals/Approvals.tsx";
import { AccessSection } from "./connections/AccessMatrix.tsx";
import { ConnectorsSection } from "./connections/Connectors.tsx";
import { DataSourcesSection } from "./connections/DataSources.tsx";
import { McpAccessSection } from "./connections/McpAccess.tsx";
import { UsageSection } from "./connections/Usage.tsx";
import { ProposalsScreen } from "./proposals/Proposals.tsx";

export const screens: AreaModule<"control">["screens"] = {
  approvals: ApprovalsScreen,
  proposals: ProposalsScreen,
};

export const settings: AreaModule<"control">["settings"] = {
  connectors: ConnectorsSection,
  "data-sources": DataSourcesSection,
  access: AccessSection,
  usage: UsageSection,
  mcp: McpAccessSection,
};
