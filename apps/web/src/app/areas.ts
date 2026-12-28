import type { ComponentType } from "react";
import type { Area, RouteId, RouteIdOf, SettingsSection } from "../routes.ts";
import { ROUTES, SETTINGS_SECTIONS } from "../routes.ts";

export type AreaScreens<A extends Area> = { readonly [Id in RouteIdOf<A>]?: ComponentType };

export type AreaModule<A extends Area> = {
  readonly screens: AreaScreens<A>;
  readonly sidebarChannels?: ComponentType;
  readonly sidebarThreads?: ComponentType;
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

export async function loadScreen(id: RouteId): Promise<ComponentType | undefined> {
  const module: AreaModule<Area> = await MODULES[ROUTES[id].area]();
  const screens: Readonly<Partial<Record<RouteId, ComponentType>>> = module.screens;
  return screens[id];
}

/** Wiki loads its tree via sidebar-slot.ts so the editor bundle stays out of Drive, Bases, and Search. */
export type SidebarSlot = "sidebarChannels" | "sidebarThreads" | "sidebarWiki";

const SIDEBAR_SLOTS: { readonly [S in SidebarSlot]: () => Promise<ComponentType | undefined> } = {
  sidebarChannels: async () => (await MODULES.chat()).sidebarChannels,
  sidebarThreads: async () => (await MODULES.chat()).sidebarThreads,
  sidebarWiki: async () => (await import("../areas/wiki/sidebar-slot.ts")).WikiSidebar,
};

export async function loadSidebarSlot(slot: SidebarSlot): Promise<ComponentType | undefined> {
  return SIDEBAR_SLOTS[slot]();
}

export async function loadSettingsSection(section: SettingsSection): Promise<ComponentType | undefined> {
  const module: AreaModule<Area> = await MODULES[SETTINGS_SECTIONS[section]]();
  return module.settings?.[section];
}
