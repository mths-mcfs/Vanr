import "../../styles/control.css";
import "../../styles/connections.css";
import type { AreaModule } from "../../app/areas.ts";
import { ApprovalsScreen } from "./approvals/Approvals.tsx";
import { AccessSection } from "./connections/AccessMatrix.tsx";
import { ConnectorsSection } from "./connections/Connectors.tsx";
import { DataSourcesSection } from "./connections/DataSources.tsx";
import { McpAccessSection } from "./connections/McpAccess.tsx";
import { UsageSection } from "./connections/Usage.tsx";
import { PluginHostScreen } from "./plugins/PluginHostScreen.tsx";
import { PluginsSection } from "./plugins/PluginsSection.tsx";
import { ProposalsScreen } from "./proposals/Proposals.tsx";

export const screens: AreaModule<"control">["screens"] = {
  approvals: ApprovalsScreen,
  proposals: ProposalsScreen,
  pluginView: PluginHostScreen,
};

export const settings: AreaModule<"control">["settings"] = {
  connectors: ConnectorsSection,
  plugins: PluginsSection,
  "data-sources": DataSourcesSection,
  access: AccessSection,
  usage: UsageSection,
  mcp: McpAccessSection,
};
