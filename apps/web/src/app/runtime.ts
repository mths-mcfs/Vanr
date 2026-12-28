import { QueryClient } from "@tanstack/react-query";
import type { RouterHistory } from "@tanstack/react-router";
import { createWebApi, type WebApi, type WebTransport } from "../api/index.ts";
import { detectLocale, type Locale } from "../i18n/locales.ts";
import type { Clock } from "../platform/clock.tsx";
import type { KeyValueStore } from "../platform/storage.ts";
import type { SocketSource } from "../realtime/connection.ts";
import { href } from "../routes.ts";
import { createDraftStore, type DraftStore } from "../session/drafts.ts";
import { createSessionGate, type SessionGate } from "../session/gate.ts";
import { safeRedirect } from "../session/redirect.ts";
import { createSession, type Session } from "../session/session.ts";
import { type AppRouter, createAppRouter } from "./router.tsx";

export type AppRuntime = {
  api: WebApi;
  queryClient: QueryClient;
  session: Session;
  gate: SessionGate;
  drafts: DraftStore;
  router: AppRouter;
  openSocket: SocketSource;
  clock: Clock;
  store: KeyValueStore;
  language: { current: Locale };
  origin: string;
};

export type RuntimeOptions = {
  transport: (locale: () => Locale) => WebTransport;
  history: RouterHistory;
  store: KeyValueStore;
  tabStore: KeyValueStore;
  openSocket: SocketSource;
  clock: Clock;
  languages: readonly string[];
  origin: string;
  retryDelayMs?: number;
};

export function createRuntime(options: RuntimeOptions): AppRuntime {
  const language = { current: detectLocale({ store: options.store, languages: options.languages }) };
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        ...(options.retryDelayMs !== undefined && { retryDelay: options.retryDelayMs }),
      },
    },
  });
  const drafts = createDraftStore(options.tabStore);
  // Deferred callback because the gate is created before the router, API, and session.
  let sendToSignIn = () => {};
  let renew = () => {};
  let sessionUnknown = () => {};
  const gate = createSessionGate({
    belongings: [drafts],
    onEnded: () => sendToSignIn(),
    renew: () => renew(),
  });
  const api = createWebApi(
    options.transport(() => language.current),
    {
      onUnauthorized: () => gate.ended(),
      onSessionUnknown: () => sessionUnknown(),
      clock: options.clock,
    },
  );
  renew = () => {
    api.renew();
    queryClient.clear();
  };
  const session = createSession({ api, queryClient, gate });
  sessionUnknown = () => session.expire();
  const router = createAppRouter({ session, store: options.store, language }, options.history);
  sendToSignIn = () => {
    const from = router.state.location;
    const back = safeRedirect(`${from.pathname}${from.searchStr}${from.hash === "" ? "" : `#${from.hash}`}`);
    session.forget();
    void router.navigate({
      to: href("login", {}),
      search: { ...(back !== undefined && { redirect: back }), reason: "ended" },
    });
  };
  return {
    api,
    queryClient,
    session,
    gate,
    drafts,
    router,
    openSocket: options.openSocket,
    clock: options.clock,
    store: options.store,
    language,
    origin: options.origin,
  };
}
