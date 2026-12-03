// Small pieces the frame needs from the browser and the router.
import { useLocation, useMatches } from "@tanstack/react-router";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useRuntime } from "../app/context.tsx";
import { useGoToAddress } from "../app/navigation.tsx";
import { fillPath, href, paramNames, ROUTE_IDS, ROUTES, type RouteId } from "../routes.ts";
import { arrive, type Destination, isOnItsWay, type Tab, tabId } from "./TabStore.ts";

/** What a screen may ask of the frame around it. */
export type FrameLayout = {
  /** The list column is out of sight: collapsed beside the content, or a closed drawer. */
  listCollapsed: boolean;
  /** Collapses or expands the list column; on a narrow window, opens or closes its drawer. */
  toggleList: () => void;
  /** Opens the floating panel on a run, live or ended. */
  openRunPanel: (runId: string) => void;
  closeRunPanel: () => void;
};

export const FrameLayoutContext = createContext<FrameLayout | null>(null);

export function useFrameLayout(): FrameLayout {
  const value = useContext(FrameLayoutContext);
  if (value === null) throw new Error("useFrameLayout must be used inside the workspace frame");
  return value;
}

/** At this width and above the sidebar sits beside the content; below it, it is a drawer. */
export const DOCKED_SIDEBAR_QUERY = "(min-width: 900px)";

/** Whether a media query matches, following the window. True where the browser cannot say. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const list = window.matchMedia(query);
      list.addEventListener("change", notify);
      return () => list.removeEventListener("change", notify);
    },
    () => (typeof window.matchMedia === "function" ? window.matchMedia(query).matches : true),
    () => true,
  );
}

const trim = (path: string) => (path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path);

/** The id of the open route in the route table, or undefined on an address outside it. */
export function useCurrentRouteId(): RouteId | undefined {
  const fullPath = useMatches({ select: (matches) => matches.at(-1)?.fullPath });
  if (typeof fullPath !== "string") return undefined;
  return ROUTE_IDS.find((id) => ROUTES[id].path === trim(fullPath));
}

/** The open address as a destination, or undefined outside the route table. */
function useDestination(): Destination | undefined {
  const routeId = useCurrentRouteId();
  // The match and not the location: while the next screen loads, the location is already ahead of it.
  const address = useMatches({
    select: (matches) => JSON.stringify([matches.at(-1)?.params ?? {}, matches.at(-1)?.search ?? {}]),
  });
  return useMemo(() => {
    if (routeId === undefined) return undefined;
    const [raw, query]: [Record<string, unknown>, Record<string, unknown>] = JSON.parse(address);
    const params: Record<string, string> = {};
    for (const name of paramNames(ROUTES[routeId].path)) {
      const value = raw[name];
      if (typeof value !== "string" || value === "") return undefined;
      params[name] = value;
    }
    const search = Object.fromEntries(
      Object.entries(query).flatMap(([key, value]) =>
        typeof value === "string" && value !== "" ? [[key, value]] : [],
      ),
    );
    return { routeId, params, search };
  }, [routeId, address]);
}

export const addressOf = (tab: Tab) => fillPath(ROUTES[tab.routeId].path, tab.params, tab.search);

/** The open tabs of the workspace. Arriving at a place opens its tab, or goes back to it. */
export function useTabs(userId: string, workspaceId: string) {
  const { tabs: store, router } = useRuntime();
  const goToAddress = useGoToAddress();
  const here = useDestination();
  const [tabs, setTabs] = useState(() => store.read(userId, workspaceId));
  const last = useRef<{ id: string; index: number | undefined } | null>(null);
  const save = useCallback(
    (next: readonly Tab[]) => {
      store.write(userId, workspaceId, next);
      setTabs(next);
    },
    [store, userId, workspaceId],
  );
  const onItsWay = here !== undefined && isOnItsWay(here);
  // Before the paint, so a tab never shows up a frame after its screen.
  useLayoutEffect(() => {
    if (here === undefined || here.params.workspaceId !== workspaceId) return;
    if (onItsWay) {
      last.current = null;
      return;
    }
    const id = tabId(here);
    const { location } = router.state;
    // The place in the history is this screen's only while the router is not on its way to another.
    const settled = trim(location.pathname) === fillPath(ROUTES[here.routeId].path, here.params);
    const index = settled ? location.state.__TSR_index : undefined;
    const before = last.current;
    // The address took the place of the one before it in the history.
    const from = index !== undefined && before?.index === index ? before.id : undefined;
    last.current = { id, index };
    save(arrive(store.read(userId, workspaceId), here, from));
  }, [here, onItsWay, store, userId, workspaceId, router, save]);
  const active = here === undefined || onItsWay ? undefined : tabId(here);
  const close = useCallback(
    (id: string) => {
      // Read again: another window of the same person may have opened some since.
      const open = store.read(userId, workspaceId);
      const at = open.findIndex((tab) => tabId(tab) === id);
      const rest = open.filter((_, index) => index !== at);
      save(rest);
      if (id !== active) return;
      const next = rest[at] ?? rest[at - 1];
      void goToAddress(next === undefined ? href("home", { workspaceId }) : addressOf(next));
    },
    [store, userId, workspaceId, active, save, goToAddress],
  );
  return { tabs, active, close };
}

/** Runs `handler` every time the address changes (not on the first render). */
export function useOnNavigate(handler: () => void): void {
  const address = useLocation({ select: (location) => location.href });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the address is the trigger; the handler is read fresh.
  useEffect(() => {
    return () => handler();
  }, [address]);
}

const isCommand = (event: KeyboardEvent, key: string) =>
  event.key.toLowerCase() === key && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;

/** Ctrl+K or Command+K, wherever the focus is. */
export function useCommandKey(run: () => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isCommand(event, "k")) return;
      event.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [run]);
}

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (target instanceof HTMLElement && target.isContentEditable) || target.closest(EDITABLE) !== null;
}

/** Ctrl+B or Command+B, except where it means bold: in anything being written, or taken by someone else. */
export function useListKey(run: () => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || !isCommand(event, "b")) return;
      if (isEditable(event.target) || isEditable(document.activeElement)) return;
      event.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [run]);
}
