// Small pieces the frame needs from the browser and the router.
import { useLocation, useMatches } from "@tanstack/react-router";
import { createContext, useContext, useEffect, useSyncExternalStore } from "react";
import { ROUTE_IDS, ROUTES, type RouteId } from "../routes.ts";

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

/** At this width and above the context column sits beside the sheet; below it, it is a drawer. */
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

/** A string parameter of the open route, path or query, or undefined. */
export function useCurrentParam(name: string): string | undefined {
  return useMatches({
    select: (matches) => {
      const match = matches.at(-1);
      const params: Record<string, unknown> = match?.params ?? {};
      const search: Record<string, unknown> = match?.search ?? {};
      const value = params[name] ?? search[name];
      return typeof value === "string" ? value : undefined;
    },
  });
}

/** Runs `handler` every time the address changes (not on the first render). */
export function useOnNavigate(handler: () => void): void {
  const address = useLocation({ select: (location) => location.href });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the address is the trigger; the handler is read fresh.
  useEffect(() => {
    return () => handler();
  }, [address]);
}

export { type FrameHotkeyActions, useFrameHotkeys } from "./hotkeys.ts";
