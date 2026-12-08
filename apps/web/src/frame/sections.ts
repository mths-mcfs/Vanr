// The nine places of the rail and the areas under each one. Home, the Principal Agent, Desk and
// Agents are areas themselves; the others gather a few, which the list column links to. The
// Principal Agent comes right after Home: it is where the workspace is set up and asked about.
// Decisions and Sectors follow: the queue of what waits on a person and the parts of the business
// are where work is run from, and chat is where the exceptions are talked through.
import {
  Blocks,
  BookOpen,
  Bot,
  Headset,
  House,
  ListChecks,
  type LucideIcon,
  MessageCircle,
  Scale,
  Sparkles,
} from "lucide-react";
import type { RouteId } from "../routes.ts";

type AreaRoute =
  | "home"
  | "principal"
  | "notifications"
  | "decisions"
  | "approvals"
  | "proposals"
  | "sectors"
  | "processes"
  | "threads"
  | "desk"
  | "assignments"
  | "issues"
  | "routines"
  | "calendar"
  | "wiki"
  | "files"
  | "bases"
  | "debates"
  | "agents";

export type SectionId =
  | "home"
  | "agent"
  | "decisions"
  | "sectors"
  | "chat"
  | "desk"
  | "agents"
  | "work"
  | "knowledge";

type Section = {
  readonly id: SectionId;
  readonly icon: LucideIcon;
  /** Where the rail leads. Chat leads to a channel once there is one (see Rail.tsx). */
  readonly route: AreaRoute;
  /** The areas the list column links to. */
  readonly areas: readonly AreaRoute[];
  /** Every other route that is inside the section. */
  readonly inside: readonly RouteId[];
};

export const SECTIONS: readonly Section[] = [
  {
    id: "home",
    icon: House,
    route: "home",
    areas: ["notifications"],
    inside: ["home", "notificationSettings", "search"],
  },
  {
    id: "agent",
    icon: Sparkles,
    route: "principal",
    areas: [],
    inside: ["principal", "principalThread"],
  },
  {
    id: "decisions",
    icon: Scale,
    route: "decisions",
    // The approvals list stays for its "always allow" rules and the gate's numbers.
    areas: ["decisions", "approvals", "proposals"],
    inside: ["decision"],
  },
  {
    id: "sectors",
    icon: Blocks,
    route: "sectors",
    areas: ["sectors", "processes"],
    inside: ["sector", "process", "processRun"],
  },
  {
    id: "chat",
    icon: MessageCircle,
    route: "threads",
    areas: ["threads"],
    inside: ["channel", "dmPerson", "dmAgent", "thread"],
  },
  {
    id: "desk",
    icon: Headset,
    route: "desk",
    areas: [],
    inside: ["desk", "deskConversation"],
  },
  {
    id: "agents",
    icon: Bot,
    route: "agents",
    areas: [],
    inside: ["agents", "agentNew", "agent", "agentMemory", "skills", "runner"],
  },
  {
    id: "work",
    icon: ListChecks,
    route: "assignments",
    areas: ["assignments", "issues", "routines", "calendar"],
    inside: ["assignment", "issue"],
  },
  {
    id: "knowledge",
    icon: BookOpen,
    route: "wiki",
    areas: ["wiki", "files", "bases", "debates"],
    inside: ["wikiPage", "base", "baseRow", "debate"],
  },
];

/** Every area, in the order of the rail: what the sidebar and the command palette lead to. */
export const AREA_ROUTES: readonly AreaRoute[] = SECTIONS.flatMap(({ route, areas }) =>
  areas.some((area) => area === route) ? areas : [route, ...areas],
);

/** The section a route is in; settings are in none. */
export function sectionOf(routeId: RouteId | undefined): Section | undefined {
  if (routeId === undefined) return undefined;
  return SECTIONS.find(({ areas, inside }) => [...areas, ...inside].includes(routeId));
}
