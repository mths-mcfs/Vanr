// The agents area: the workspace's Principal Agent in its settings section, an agent's page and memory,
// the workspace's skills, the runners (a settings section and a page each) and the pairing of a runner by
// code. The team and the creation of an agent are gone: their addresses lead to the Principal Agent's settings.
import "../../styles/agents.css";
import type { AreaModule } from "../../app/areas.ts";
import { MemoryScreen } from "./Memory.tsx";
import { PairingScreen } from "./Pairing.tsx";
import { PrincipalSection, ProfileScreen } from "./Profile.tsx";
import { RunnerScreen, RunnersSection } from "./Runners.tsx";
import { SkillsScreen } from "./Skills.tsx";
import { ToPrincipalSettings } from "./ToPrincipalSettings.tsx";

export const screens: AreaModule<"agents">["screens"] = {
  agents: ToPrincipalSettings,
  agentNew: ToPrincipalSettings,
  agent: ProfileScreen,
  skills: SkillsScreen,
  agentMemory: MemoryScreen,
  runner: RunnerScreen,
  runnerPairing: PairingScreen,
};

export const settings: AreaModule<"agents">["settings"] = {
  agent: PrincipalSection,
  runners: RunnersSection,
};
