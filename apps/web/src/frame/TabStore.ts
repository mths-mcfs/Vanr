// The open tabs of a workspace: where each one leads, never what it is called. They belong to one
// person, as drafts do: gone when they sign out and when someone else signs in on the same browser.
import { z } from "zod";
import { type KeyValueStore, readStored, STORAGE_KEYS, writeStored } from "../platform/storage.ts";
import { fillPath, paramNames, ROUTE_IDS, ROUTES, type RouteId, SETTINGS_SECTIONS } from "../routes.ts";

export type Destination = {
  routeId: RouteId;
  params: Record<string, string>;
  search: Record<string, string>;
};
export type Tab = Destination;

/** Past this many, opening one more closes the oldest. */
export const MAX_TABS = 12;

const Tab = z
  .object({
    routeId: z.enum(ROUTE_IDS),
    params: z.record(z.string(), z.string()),
    search: z.record(z.string(), z.string()),
  })
  .refine(
    ({ routeId, params }) =>
      ROUTES[routeId].access === "member" && paramNames(ROUTES[routeId].path).every((name) => params[name]),
  );
const StoredTabs = z.object({
  owner: z.string().nullable(),
  workspaces: z.record(z.string(), z.array(z.unknown())),
});

/** The part of the query string that makes another place, not another state of the same one. */
const PLACE: Partial<Record<RouteId, string>> = { base: "view" };
/** What the address does once and is over: reopening the tab must not do it again. */
const ONCE: Partial<Record<RouteId, string>> = { notifications: "open" };

/** Two addresses with the same id are the same tab. */
export function tabId({ routeId, params, search }: Destination): string {
  const key = PLACE[routeId];
  return fillPath(ROUTES[routeId].path, params, key === undefined ? {} : { [key]: search[key] });
}

/**
 * An address that is not a place yet: its screen completes it, or leads to another one, as soon as it
 * can. The person may leave before that, so it opens no tab and closes none.
 */
export function isOnItsWay({ routeId, params, search }: Destination): boolean {
  if (routeId === "settings") {
    const { section = "" } = params;
    // A hosted mail sign-in comes back to the connectors and goes on to the data sources.
    const mail = search.mail_connected ?? search.mail_error;
    return !Object.hasOwn(SETTINGS_SECTIONS, section) || (section === "connectors" && mail !== undefined);
  }
  const key = PLACE[routeId];
  return key !== undefined && search[key] === undefined;
}

/**
 * The tabs after the person arrived somewhere: the tab of that place, with its latest state, or a new
 * one at the end. `from` is the tab they were on when the new address only corrects it (a wiki page
 * that changed its name): it is taken over instead, or closed when that place already has a tab.
 */
export function arrive(tabs: readonly Tab[], to: Destination, from?: string): readonly Tab[] {
  const once = ONCE[to.routeId];
  const { [once ?? ""]: _done, ...search } = to.search;
  const tab: Tab = { ...to, search };
  const id = tabId(tab);
  const known = tabs.findIndex((each) => tabId(each) === id);
  const at = known === -1 && from !== undefined ? tabs.findIndex((each) => tabId(each) === from) : known;
  if (at === -1) return [...tabs, tab].slice(-MAX_TABS);
  return tabs.flatMap((each, index) => (index === at ? [tab] : tabId(each) === from ? [] : [each]));
}

export type TabStore = {
  read: (userId: string, workspaceId: string) => readonly Tab[];
  write: (userId: string, workspaceId: string, tabs: readonly Tab[]) => void;
  /** Drops every tab: an explicit sign-out. */
  clear: () => void;
  /** Someone signed in. Tabs opened by anyone else are dropped. */
  claim: (userId: string) => void;
};

export function createTabStore(store: KeyValueStore): TabStore {
  const of = (userId: string) => {
    const stored = readStored(store, STORAGE_KEYS.tabs, StoredTabs);
    return stored?.owner === userId ? stored.workspaces : {};
  };
  return {
    read: (userId, workspaceId) =>
      (of(userId)[workspaceId] ?? []).flatMap((each) => {
        const tab = Tab.safeParse(each);
        return tab.success && tab.data.params.workspaceId === workspaceId ? [tab.data] : [];
      }),
    write: (userId, workspaceId, tabs) =>
      writeStored(store, STORAGE_KEYS.tabs, {
        owner: userId,
        workspaces: { ...of(userId), [workspaceId]: tabs },
      }),
    clear: () => writeStored(store, STORAGE_KEYS.tabs, undefined),
    claim(userId) {
      if (readStored(store, STORAGE_KEYS.tabs, StoredTabs)?.owner !== userId)
        writeStored(store, STORAGE_KEYS.tabs, undefined);
    },
  };
}
