// The seven places of the rail and the areas under each one. Home, Desk and Agents are areas
// themselves; the others gather a few, which the list column links to.
import {
  BookOpen,
  Bot,
  Headset,
  House,
  ListChecks,
  type LucideIcon,
  MessageCircle,
  ShieldCheck,
} from "lucide-react";
import type { RouteId } from "../routes.ts";

type AreaRoute =
  | "home"
  | "notifications"
  | "approvals"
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
  | "agents"
  | "proposals";

export type SectionId = "home" | "chat" | "desk" | "agents" | "work" | "knowledge" | "control";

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
  {
    id: "control",
    icon: ShieldCheck,
    route: "approvals",
    areas: ["approvals", "proposals"],
    inside: [],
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
