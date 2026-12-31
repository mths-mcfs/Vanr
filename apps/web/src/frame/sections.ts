import { can, type Role } from "@vanr/contract";
import {
  BookOpen,
  ListChecks,
  type LucideIcon,
  MessageSquareQuote,
  MessagesSquare,
  Network,
  Scale,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import type { RouteId, SettingsSection } from "../routes.ts";

export type PlaceId =
  | "scout"
  | "decisions"
  | "debates"
  | "sectors"
  | "conversations"
  | "work"
  | "knowledge"
  | "settings";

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
  readonly icon: LucideIcon;
  readonly route: AreaRoute | "settings";
  readonly inside: readonly RouteId[];
};

export const PLACES: readonly Place[] = [
  { id: "scout", icon: Sparkles, route: "home", inside: ["home", "principal", "principalThread"] },
  {
    id: "decisions",
    icon: Scale,
    route: "decisions",
    inside: ["decisions", "decision", "approvals", "proposals"],
  },
  {
    id: "debates",
    icon: MessageSquareQuote,
    route: "debates",
    inside: ["debates", "debate"],
  },
  {
    id: "sectors",
    icon: Network,
    route: "sectors",
    inside: ["sectors", "sector", "processes", "process", "processRun", "routines"],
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

export const SETTINGS_PLACE: Place = {
  id: "settings",
  icon: SlidersHorizontal,
  route: "settings",
  inside: ["settings", "runner", "skills", "agent", "agentMemory", "notificationSettings", "pluginView"],
};

const ALL_PLACES = [...PLACES, SETTINGS_PLACE];

export function placeOf(routeId: RouteId | undefined): Place | undefined {
  if (routeId === undefined) return undefined;
  return ALL_PLACES.find(({ inside }) => inside.includes(routeId));
}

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

export const SETTINGS_SECTION_PERMISSION: { readonly [S in SettingsSection]: Parameters<typeof can>[1] } = {
  general: "read",
  profile: "read",
  members: "read",
  storage: "configure",
  agent: "manage_agents",
  providers: "manage_credentials",
  runners: "read",
  connectors: "configure",
  plugins: "configure",
  "data-sources": "configure",
  bridges: "configure",
  access: "manage_agents",
  usage: "view_usage",
  mcp: "read",
};

export function canOpenSettingsSection(role: Role, section: SettingsSection): boolean {
  return can(role, SETTINGS_SECTION_PERMISSION[section]);
}

const SETTINGS_ORDER: readonly SettingsSection[] = [
  "agent",
  "providers",
  "general",
  "members",
  "connectors",
  "plugins",
  "usage",
  "runners",
  "storage",
  "data-sources",
  "bridges",
  "access",
  "mcp",
];

const MEMBER_HIDDEN_SETTINGS: ReadonlySet<SettingsSection> = new Set(["runners", "mcp"]);

export function canSeeSkillsInNav(role: Role): boolean {
  return can(role, "configure");
}

export function visibleAreaRoutesFor(role: Role): readonly AreaRoute[] {
  return canSeeSkillsInNav(role) ? AREA_ROUTES : AREA_ROUTES.filter((route) => route !== "skills");
}

export function visibleSettingsFor(role: Role): SettingsSection[] {
  return SETTINGS_ORDER.filter(
    (section) =>
      canOpenSettingsSection(role, section) &&
      (can(role, "configure") || !MEMBER_HIDDEN_SETTINGS.has(section)),
  );
}
