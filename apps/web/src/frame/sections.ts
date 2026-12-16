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
  | "myWork"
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
    inside: ["myWork", "issues", "issue", "project", "assignments", "assignment", "calendar"],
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
  "myWork",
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
 * Who may open each settings section. A section the role may not open is left out of the column, and
 * its address shows why instead of its content. The server enforces the same rules on every call.
 */
export const SETTINGS_SECTION_PERMISSION: { readonly [S in SettingsSection]: Parameters<typeof can>[1] } = {
  general: "read",
  profile: "read",
  members: "read",
  storage: "configure",
  agent: "manage_agents",
  providers: "manage_credentials",
  runners: "read",
  connectors: "configure",
  "data-sources": "configure",
  bridges: "configure",
  access: "manage_agents",
  usage: "view_usage",
  mcp: "read",
};

export function canOpenSettingsSection(role: Role, section: SettingsSection): boolean {
  return can(role, SETTINGS_SECTION_PERMISSION[section]);
}

/** The workspace's settings sections in the order the column lists them, the agent first. */
const SETTINGS_ORDER: readonly SettingsSection[] = [
  "agent",
  "providers",
  "general",
  "members",
  "connectors",
  "usage",
  "runners",
  "storage",
  "data-sources",
  "bridges",
  "access",
  "mcp",
];

/**
 * Operational sections omitted from sidebar and command palette navigation for plain members, while their
 * direct routes stay open through `canOpenSettingsSection` (for personal MCP tokens and paired runners).
 */
const MEMBER_HIDDEN_SETTINGS: ReadonlySet<SettingsSection> = new Set(["runners", "mcp"]);

/** Whether `role` sees Skills in the Settings sidebar and Command Palette (direct `/skills` stays open). */
export function canSeeSkillsInNav(role: Role): boolean {
  return can(role, "configure");
}

/** Command palette area routes visible to `role`. */
export function visibleAreaRoutesFor(role: Role): readonly AreaRoute[] {
  return canSeeSkillsInNav(role) ? AREA_ROUTES : AREA_ROUTES.filter((route) => route !== "skills");
}

/** The workspace's settings sections shown in navigation for `role`, in the column's order. */
export function visibleSettingsFor(role: Role): SettingsSection[] {
  return SETTINGS_ORDER.filter(
    (section) =>
      canOpenSettingsSection(role, section) &&
      (can(role, "configure") || !MEMBER_HIDDEN_SETTINGS.has(section)),
  );
}
