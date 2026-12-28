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
