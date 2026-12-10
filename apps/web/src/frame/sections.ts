// The places of the rail and the routes inside each one. Six places at the top, in the order a person
// reaches for them: the Principal Agent (its face, first), what waits for a decision, the sectors that
// run the business, the conversations, the work and the knowledge. Settings sit at the foot of the rail.
// Every member route is inside one place, except the inbox, which the bell in the top bar leads to.

import { can, type Role } from "@vanr/contract";
import {
  BookOpen,
  ListChecks,
  type LucideIcon,
  MessagesSquare,
  Network,
  Scale,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import type { RouteId, SettingsSection } from "../routes.ts";

export type PlaceId = "scout" | "decisions" | "sectors" | "conversations" | "work" | "knowledge" | "settings";

/** A route that takes no parameter but the workspace: what a place or a column item can lead to. */
export type AreaRoute =
  | "home"
  | "principal"
  | "notifications"
  | "notificationSettings"
  | "decisions"
  | "approvals"
  | "proposals"
  | "sectors"
  | "processes"
  | "routines"
  | "debates"
  | "threads"
  | "desk"
  | "issues"
  | "assignments"
  | "calendar"
  | "wiki"
  | "files"
  | "bases"
  | "search"
  | "skills";

export type Place = {
  readonly id: PlaceId;
  /** Drawn on the rail. The Principal Agent's place draws its face instead, once it is known. */
  readonly icon: LucideIcon;
  /** Where the rail leads. */
  readonly route: AreaRoute | "settings";
  /** Every route inside the place: the rail marks the place as open on each one. */
  readonly inside: readonly RouteId[];
};

/** The six places at the top of the rail. */
export const PLACES: readonly Place[] = [
  { id: "scout", icon: Sparkles, route: "home", inside: ["home", "principal", "principalThread"] },
  {
    id: "decisions",
    icon: Scale,
    route: "decisions",
    inside: ["decisions", "decision", "approvals", "proposals"],
  },
  {
    id: "sectors",
    icon: Network,
    route: "sectors",
    inside: ["sectors", "sector", "processes", "process", "processRun", "routines", "debates", "debate"],
  },
  {
    id: "conversations",
    icon: MessagesSquare,
    route: "threads",
    inside: ["channel", "dmPerson", "threads", "thread", "desk", "deskConversation"],
  },
  {
    id: "work",
    icon: ListChecks,
    route: "issues",
    inside: ["issues", "issue", "assignments", "assignment", "calendar"],
  },
  {
    id: "knowledge",
    icon: BookOpen,
    route: "wiki",
    inside: ["wiki", "wikiPage", "files", "bases", "base", "baseRow", "search"],
  },
];

/** The place at the foot of the rail, above the person. */
export const SETTINGS_PLACE: Place = {
  id: "settings",
  icon: SlidersHorizontal,
  route: "settings",
  inside: ["settings", "runner", "skills", "agent", "agentMemory", "notificationSettings"],
};

const ALL_PLACES = [...PLACES, SETTINGS_PLACE];

/** The place a route is in; the inbox is in none. */
export function placeOf(routeId: RouteId | undefined): Place | undefined {
  if (routeId === undefined) return undefined;
  return ALL_PLACES.find(({ inside }) => inside.includes(routeId));
}

/** Every route the command palette offers by name, in the order of the rail. */
export const AREA_ROUTES: readonly AreaRoute[] = [
  "home",
  "principal",
  "decisions",
  "approvals",
  "proposals",
  "sectors",
  "processes",
  "routines",
  "debates",
  "threads",
  "desk",
  "issues",
  "assignments",
  "calendar",
  "wiki",
  "files",
  "bases",
  "notifications",
  "skills",
  "notificationSettings",
];

/**
 * The settings sections of the workspace in the order the column lists them, the agent first, and who
 * may open each one: the same rules as the settings screen (areas/shell/Settings.tsx) and the server.
 */
export const SETTINGS_ORDER: readonly (readonly [SettingsSection, Parameters<typeof can>[1]])[] = [
  ["agent", "manage_agents"],
  ["general", "read"],
  ["members", "read"],
  ["connectors", "configure"],
  ["usage", "view_usage"],
  ["runners", "read"],
  ["storage", "configure"],
  ["data-sources", "configure"],
  ["bridges", "configure"],
  ["access", "manage_agents"],
  ["mcp", "read"],
];

/** The workspace's settings sections a role may open, in the column's order. */
export function settingsFor(role: Role): SettingsSection[] {
  return SETTINGS_ORDER.flatMap(([section, permission]) => (can(role, permission) ? [section] : []));
}
