// How the router finds an area's screens. Each area is one module, fetched on the first visit to
// any of its routes, so each area is its own chunk.
import type { ComponentType } from "react";
import type { Area, RouteId, RouteIdOf, SettingsSection } from "../routes.ts";
import { ROUTES, SETTINGS_SECTIONS } from "../routes.ts";

/** The screens an area has built, by route id. A route left out shows the "not in this build" screen. */
export type AreaScreens<A extends Area> = { readonly [Id in RouteIdOf<A>]?: ComponentType };

/** What `areas/<area>/module.ts` exports. */
export type AreaModule<A extends Area> = {
  readonly screens: AreaScreens<A>;
  /** Chat only: the list of channels and direct messages in the sidebar. */
  readonly sidebarChannels?: ComponentType;
  /** Chat only: the Principal Agent's threads, in the sidebar while its place is open. */
  readonly sidebarThreads?: ComponentType;
  /** The settings sections the area fills (see SETTINGS_SECTIONS in src/routes.ts). */
  readonly settings?: { readonly [Section in SettingsSection]?: ComponentType };
};

const MODULES: { readonly [A in Area]: () => Promise<AreaModule<A>> } = {
  account: () => import("../areas/account/module.ts"),
  shell: () => import("../areas/shell/module.ts"),
  chat: () => import("../areas/chat/module.ts"),
  desk: () => import("../areas/desk/module.ts"),
  agents: () => import("../areas/agents/module.ts"),
  wiki: () => import("../areas/wiki/module.ts"),
  files: () => import("../areas/files/module.ts"),
  work: () => import("../areas/work/module.ts"),
  debates: () => import("../areas/debates/module.ts"),
  control: () => import("../areas/control/module.ts"),
  sectors: () => import("../areas/sectors/module.ts"),
  processes: () => import("../areas/processes/module.ts"),
  decisions: () => import("../areas/decisions/module.ts"),
};

/** The screen an area built for a route, or undefined when it has none yet. */
export async function loadScreen(id: RouteId): Promise<ComponentType | undefined> {
  const module: AreaModule<Area> = await MODULES[ROUTES[id].area]();
  const screens: Readonly<Partial<Record<RouteId, ComponentType>>> = module.screens;
  return screens[id];
}

/**
 * Sidebar slots filled by areas. Chat provides its channels and threads; wiki loads its page tree
 * through its lightweight `sidebar-slot.ts` entry so the editor bundle stays out of the Knowledge
 * column on Drive, Bases and Search.
 */
export type SidebarSlot = "sidebarChannels" | "sidebarThreads" | "sidebarWiki";

const SIDEBAR_SLOTS: { readonly [S in SidebarSlot]: () => Promise<ComponentType | undefined> } = {
  sidebarChannels: async () => (await MODULES.chat()).sidebarChannels,
  sidebarThreads: async () => (await MODULES.chat()).sidebarThreads,
  sidebarWiki: async () => (await import("../areas/wiki/sidebar-slot.ts")).WikiSidebar,
};

/** A list an area built for the sidebar, or undefined while it has not built it. */
export async function loadSidebarSlot(slot: SidebarSlot): Promise<ComponentType | undefined> {
  return SIDEBAR_SLOTS[slot]();
}

/** The content an area built for a settings section, or undefined when it has none yet. */
export async function loadSettingsSection(section: SettingsSection): Promise<ComponentType | undefined> {
  const module: AreaModule<Area> = await MODULES[SETTINGS_SECTIONS[section]]();
  return module.settings?.[section];
}
