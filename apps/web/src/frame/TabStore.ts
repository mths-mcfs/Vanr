// The open tabs of a workspace: where each one leads, never what it is called. They belong to one
// person, as drafts do: gone when they sign out and when someone else signs in on the same browser.
import { z } from "zod";
import { type KeyValueStore, readStored, STORAGE_KEYS, writeStored } from "../platform/storage.ts";
import { fillPath, paramNames, ROUTE_IDS, ROUTES, type RouteId } from "../routes.ts";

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
 * The tabs after the person arrived somewhere: the tab of that place, with its latest state, or a new
 * one at the end. `from` is the tab they were on when the new address only corrects or completes it
 * (a redirect, the view a base opened with): it is taken over instead, or closed when that place
 * already has a tab. `closed` is the tab that opening `from` closed for lack of room: the limit is
 * then decided again with it, unless another one closed since.
 */
export function arrive(
  open: readonly Tab[],
  to: Destination,
  from?: string,
  closed?: Tab,
): { tabs: readonly Tab[]; closed: Tab | undefined } {
  const tabs = closed !== undefined && open.length === MAX_TABS ? [closed, ...open] : open;
  const once = ONCE[to.routeId];
  const { [once ?? ""]: _done, ...search } = to.search;
  const tab: Tab = { ...to, search };
  const id = tabId(tab);
  const known = tabs.findIndex((each) => tabId(each) === id);
  const at = known === -1 && from !== undefined ? tabs.findIndex((each) => tabId(each) === from) : known;
  const next =
    at === -1
      ? [...tabs, tab]
      : tabs.flatMap((each, index) => (index === at ? [tab] : tabId(each) === from ? [] : [each]));
  return { tabs: next.slice(-MAX_TABS), closed: next.length > MAX_TABS ? next[0] : undefined };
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
