import { Link, useLocation, useParams, useRouter } from "@tanstack/react-router";
import { type ComponentPropsWithRef, useCallback, useEffect, useMemo, useRef } from "react";
import type { z } from "zod";
import { type ParamsOf, paramNames, ROUTES, type RouteId } from "../routes.ts";
import { addressParts } from "../session/redirect.ts";

type Search = Record<string, string | undefined>;

export type AppLinkProps<Id extends RouteId> = Omit<ComponentPropsWithRef<"a">, "href"> & {
  route: Id;
  params: ParamsOf<Id>;
  search?: Search;
  exact?: boolean;
  /** Explicit active state; when set, requires an exact address and query match. */
  current?: boolean;
};

export function AppLink<Id extends RouteId>({
  route,
  params,
  search,
  exact = false,
  current,
  ...props
}: AppLinkProps<Id>) {
  return (
    <Link
      {...props}
      to={ROUTES[route].path}
      params={params}
      {...(search !== undefined && { search })}
      {...(current === undefined
        ? { activeOptions: { exact, includeSearch: false }, activeProps: { "aria-current": "page" } }
        : {
            activeOptions: { exact: true, includeSearch: true },
            "aria-current": current ? ("page" as const) : undefined,
          })}
    />
  );
}

function useOnScreen(): { readonly current: boolean } {
  const onScreen = useRef(true);
  useEffect(() => {
    onScreen.current = true;
    return () => {
      onScreen.current = false;
    };
  }, []);
  return onScreen;
}

/** Navigates to a route only while the calling component is still mounted. */
export function useGo() {
  const router = useRouter();
  const onScreen = useOnScreen();
  return useCallback(
    async <Id extends RouteId>(
      route: Id,
      params: ParamsOf<Id>,
      options: { search?: Search; replace?: boolean } = {},
    ): Promise<void> => {
      if (!onScreen.current) return;
      await router.navigate({
        to: ROUTES[route].path,
        params,
        ...(options.search !== undefined && { search: options.search }),
        ...(options.replace !== undefined && { replace: options.replace }),
      });
    },
    [router, onScreen],
  );
}

export function useGoToAddress() {
  const router = useRouter();
  const onScreen = useOnScreen();
  return useCallback(
    async (address: string, options: { replace?: boolean } = {}): Promise<void> => {
      const parts = addressParts(address);
      if (parts === undefined || !onScreen.current) return;
      await router.navigate({
        to: parts.path,
        search: parts.search,
        ...(parts.hash !== "" && { hash: parts.hash }),
        ...(options.replace !== undefined && { replace: options.replace }),
      });
    },
    [router, onScreen],
  );
}

export function useRouteParams<Id extends RouteId>(route: Id): ParamsOf<Id> {
  const raw: Record<string, unknown> = useParams({ strict: false });
  return useMemo(() => {
    const params: Record<string, string> = {};
    for (const name of paramNames(ROUTES[route].path)) {
      const value = raw[name];
      if (typeof value !== "string") throw new Error(`route "${route}" is not open: "${name}" is missing`);
      params[name] = value;
    }
    // Every name in the route's path was just read as a string, which is what ParamsOf<Id> lists.
    return params as ParamsOf<Id>;
  }, [raw, route]);
}

export function useSearch<T>(schema: z.ZodType<T>, fallback: T): T {
  const text = useLocation({ select: (location) => location.searchStr });
  return useMemo(() => {
    const parsed = schema.safeParse(Object.fromEntries(new URLSearchParams(text)));
    return parsed.success ? parsed.data : fallback;
  }, [schema, text, fallback]);
}
