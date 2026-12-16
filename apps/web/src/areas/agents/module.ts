// The agents area: the workspace's Principal Agent (its settings section, its page and its memory page are one
// place), the workspace's skills, the runners (a settings section and a page each) and the pairing of a runner
// by code. The team and the creation of an agent are gone: their addresses lead to the Principal Agent's place.
import "../../styles/agents.css";
import type { AreaModule } from "../../app/areas.ts";
import { PairingScreen } from "./Pairing.tsx";
import { MemoryScreen, PrincipalSection, ProfileScreen } from "./Profile.tsx";
import { ProvidersSection } from "./Providers.tsx";
import { RunnerScreen, RunnersSection } from "./Runners.tsx";
import { SkillsScreen } from "./Skills.tsx";

export const screens: AreaModule<"agents">["screens"] = {
  agent: ProfileScreen,
  skills: SkillsScreen,
  agentMemory: MemoryScreen,
  runner: RunnerScreen,
  runnerPairing: PairingScreen,
};

export const settings: AreaModule<"agents">["settings"] = {
  agent: PrincipalSection,
  providers: ProvidersSection,
  runners: RunnersSection,
};
