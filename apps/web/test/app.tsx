import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SocketLike } from "@vanr/client";
import { ManualClock } from "@vanr/client/testing";
import { type CookieJar, FakeServer, newJar, type SeedName } from "../dev/fake-server.ts";
import { IdleWikiSocket } from "../dev/fake-wiki.ts";
import { createFetchTransport } from "../src/api/index.ts";
import { AppProviders } from "../src/app/context.tsx";
import { type AppRuntime, createRuntime } from "../src/app/runtime.ts";
import { type KeyValueStore, memoryStore } from "../src/platform/storage.ts";

export const TEST_NOW = new Date(Date.UTC(2026, 10, 14, 12));

export const newServer = (seed: SeedName = "team") => new FakeServer({ seed, now: () => TEST_NOW });

export type RenderOptions = {
  path: string;
  seed?: SeedName;
  server?: FakeServer;
  signedInAs?: string;
  languages?: readonly string[];
  store?: KeyValueStore;
  tabStore?: KeyValueStore;
  jar?: CookieJar;
  /** The live wiki page's socket; left out, one that never opens (test/live-socket.ts has a live one). */
  wikiSocket?: new (
    url: string,
  ) => WebSocket;
  whiteboardSocket?: (url: string) => SocketLike;
};

export function newTestRuntime(options: RenderOptions) {
  const server = options.server ?? newServer(options.seed);
  const jar = options.jar ?? newJar();
  if (options.signedInAs !== undefined) jar.session = server.sessionFor(options.signedInAs);
  // The client's manual clock starts at zero; the app's day is TEST_NOW.
  const clock = new ManualClock();
  clock.advance(TEST_NOW.getTime());
  const tabStore = options.tabStore ?? memoryStore();
  const runtime: AppRuntime = createRuntime({
    transport: (locale) => createFetchTransport({ fetch: server.fetch(jar), locale }),
    history: createMemoryHistory({ initialEntries: [options.path] }),
    store: options.store ?? memoryStore(),
    tabStore,
    // The number a reconnection draws decides its wait; a fixed one keeps the wait the same.
    openSocket: {
      baseUrl: "https://vanr.test",
      createSocket: server.socketFactory(jar),
      random: () => 0,
      wikiSocket: options.wikiSocket ?? (IdleWikiSocket as unknown as new (url: string) => WebSocket),
      ...(options.whiteboardSocket !== undefined && { whiteboardSocket: options.whiteboardSocket }),
    },
    clock,
    languages: options.languages ?? ["en-US"],
    origin: "https://vanr.test",
    // A failed call is tried again at once instead of after a real wait.
    retryDelayMs: 0,
  });
  return { server, jar, clock, tabStore, runtime };
}

export async function renderApp(options: RenderOptions) {
  const { server, jar, clock, tabStore, runtime } = newTestRuntime(options);
  const user = userEvent.setup();
  // The first render suspends on the route's lazy screen; awaiting act lets it settle.
  const view = await act(async () =>
    render(
      <AppProviders runtime={runtime}>
        <RouterProvider router={runtime.router} />
      </AppProviders>,
    ),
  );
  return {
    ...view,
    user,
    server,
    jar,
    clock,
    runtime,
    tabStore,
    address: () => `${runtime.router.state.location.pathname}${runtime.router.state.location.searchStr}`,
    advance: (ms: number) => act(async () => clock.advance(ms)),
  };
}

export type App = Awaited<ReturnType<typeof renderApp>>;

export async function setViewportWidth(width: number): Promise<void> {
  const api: unknown = Reflect.get(window, "happyDOM");
  if (
    typeof api !== "object" ||
    api === null ||
    !("setViewport" in api) ||
    typeof api.setViewport !== "function"
  ) {
    throw new Error("the test window cannot be resized");
  }
  const resize = api.setViewport.bind(api);
  await act(async () => {
    resize({ width, height: 844 });
  });
}

export async function chooseOption(app: App, combobox: HTMLElement, option: string): Promise<void> {
  await act(async () => {
    combobox.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  await app.user.click(await screen.findByRole("option", { name: option }));
}
