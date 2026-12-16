// The frame of a workspace. The page and the rail are one darker plane; everything else is one card on
// it, holding the context column of the open place, the top bar and the sheet where the open screen
// renders. There are no tabs: a person moves with the rail, the column, the links of a screen, the
// command palette and the browser's own back and forward. The frame owns the one real-time connection
// and the data the rail, the column and the top bar show; a screen reaches the frame with
// `useFrameLayout` and puts its actions in the top bar with `TopBarAction` and `TopBarMore`.

import { Outlet, useParams } from "@tanstack/react-router";
import { useApiQuery } from "@vanr/client/react";
import type { Me, WorkspaceSummary } from "@vanr/contract";
import { AgentLookProvider, Banner, Button, Dialog, DialogContent, Drawer, DrawerContent } from "@vanr/ui";
import {
  lazy,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { useRuntime } from "../app/context.tsx";
import { AppLink, useGo } from "../app/navigation.tsx";
import { StandalonePage } from "../app/Standalone.tsx";
import { ScreenLoading, TitleScopeProvider } from "../app/screens.tsx";
import { useAppearance } from "../app/theme.tsx";
import { useMessages } from "../i18n/react.tsx";
import { readStored, STORAGE_KEYS, writeStored } from "../platform/storage.ts";
import {
  useInvalidateOn,
  useRealtimeStatus,
  useReconnectNow,
  WorkspaceRealtime,
} from "../realtime/react.tsx";
import { useSession } from "../session/react.tsx";
import { rememberWorkspace } from "../session/session.ts";
import { Column } from "./Column.tsx";
import {
  DOCKED_SIDEBAR_QUERY,
  FrameLayoutContext,
  useCurrentRouteId,
  useFrameHotkeys,
  useMediaQuery,
  useOnNavigate,
} from "./hooks.ts";
import { Rail } from "./Rail.tsx";
import { ShortcutsDialog } from "./ShortcutsDialog.tsx";
import { TopBar, TopBarSlotsContext } from "./TopBar.tsx";
import { type NavCount, useWaitingDecisions } from "./waiting.ts";

const FloatingRunPanel = lazy(() => import("./FloatingRunPanel.tsx"));
const defaultCommandPaletteLoader = () =>
  import("./CommandPalette.tsx").then((module) => ({ default: module.CommandPalette }));
let CommandPalette = lazy(defaultCommandPaletteLoader);

/** Replaces the lazy CommandPalette loader so tests can hold the chunk pending. */
export function setCommandPaletteLoaderForTest(loader = defaultCommandPaletteLoader) {
  CommandPalette = lazy(loader);
}

/** How long the frame's own answers are reused before asking again. */
const AGENTS_FRESH_MS = 30_000;
const OVERVIEW_FRESH_MS = 15_000;
const RUN_PANEL = "run-panel";

const SidebarChoice = z.enum(["shown", "hidden"]);

interface DesktopHostState {
  readonly active: boolean;
  readonly platform: string | null;
}

function readDesktopHost(): DesktopHostState {
  if (typeof document === "undefined") return { active: false, platform: null };
  const root = document.documentElement;
  const active = root.dataset.vanrDesktop === "1";
  const platform = active ? (root.dataset.vanrPlatform ?? null) : null;
  return { active, platform };
}

function useDesktopHost(): DesktopHostState {
  const [host, setHost] = useState<DesktopHostState>(() => readDesktopHost());
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => {
      const next = readDesktopHost();
      setHost((prev) => (prev.active === next.active && prev.platform === next.platform ? prev : next));
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-vanr-desktop", "data-vanr-platform"],
    });
    return () => observer.disconnect();
  }, []);
  return host;
}

export function Frame() {
  const params: Record<string, unknown> = useParams({ strict: false });
  const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : "";
  const { me } = useSession();
  // The guard already sent a visitor to sign in; while the session is being dropped there is nothing to draw.
  if (me === undefined || me === null) return null;
  const workspace = me.workspaces.find((candidate) => candidate.id === workspaceId);
  if (workspace === undefined) return <NoAccess />;
  return (
    <WorkspaceRealtime workspaceId={workspace.id}>
      <AgentLooks workspaceId={workspace.id}>
        <FrameBody me={me} workspace={workspace} />
      </AgentLooks>
    </WorkspaceRealtime>
  );
}

/** Every sigil in the workspace draws an agent's stored look, as the person chose to see agents. */
function AgentLooks({ workspaceId, children }: { workspaceId: string; children: ReactNode }) {
  const agents = useApiQuery("listAgents", { workspaceId }, { staleTime: AGENTS_FRESH_MS });
  const agentOf = useMemo(() => {
    const byId = new Map((agents.data ?? []).map((agent) => [agent.id, agent]));
    return (agentId: string) => byId.get(agentId);
  }, [agents.data]);
  const { appearance } = useAppearance();
  return (
    <AgentLookProvider
      agentOf={agentOf}
      face={appearance.faces}
      followPointer={appearance.followCursor === "on"}
    >
      {children}
    </AgentLookProvider>
  );
}

function NoAccess() {
  const t = useMessages("shell");
  return (
    <StandalonePage title={t("noAccess.title")} why={t("noAccess.body")}>
      <p>
        <AppLink className="app-link" route="root" params={{}}>
          {t("noAccess.action")}
        </AppLink>
      </p>
    </StandalonePage>
  );
}

function ConnectionBanner() {
  const t = useMessages("shell");
  const status = useRealtimeStatus();
  const retry = useReconnectNow();
  if (status !== "reconnecting") return null;
  return (
    <Banner
      tone="warning"
      action={
        <Button size="sm" onClick={retry}>
          {t("connection.retry")}
        </Button>
      }
    >
      {t("connection.lost")}
    </Banner>
  );
}

function FrameBody({ me, workspace }: { me: Me; workspace: WorkspaceSummary }) {
  const t = useMessages("shell");
  const go = useGo();
  const { store } = useRuntime();
  const workspaceId = workspace.id;
  const scope = { workspaceId };

  const desktop = useDesktopHost();
  const docked = useMediaQuery(DOCKED_SIDEBAR_QUERY);
  const [hidden, setHidden] = useState(
    () => readStored(store, STORAGE_KEYS.sidebar, SidebarChoice) === "hidden",
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteMounted, setPaletteMounted] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const paletteOpenRef = useRef(false);
  const shortcutsOpenRef = useRef(false);
  const setPaletteOpenState = useCallback((next: boolean) => {
    paletteOpenRef.current = next;
    setPaletteOpen(next);
  }, []);
  const setShortcutsOpenState = useCallback((next: boolean) => {
    shortcutsOpenRef.current = next;
    setShortcutsOpen(next);
  }, []);
  const [run, setRun] = useState<{ workspaceId: string; runId: string } | null>(null);
  const runId = run?.workspaceId === workspaceId ? run.runId : undefined;
  // Where a screen's actions go in the top bar (see TopBar.tsx).
  const [actionSlot, setActionSlot] = useState<HTMLDivElement | null>(null);
  const [moreSlot, setMoreSlot] = useState<HTMLDivElement | null>(null);
  const slots = useMemo(() => ({ action: actionSlot, more: moreSlot }), [actionSlot, moreSlot]);
  const content = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  // What opened the drawer or the palette, and whether a navigation is what closed the drawer: where
  // focus goes after.
  const opener = useRef<Element | null>(null);
  const drawerLeft = useRef(false);
  // A place picked on the drawer's rail opens with the drawer still open, to choose from its column.
  const placePicked = useRef(false);
  const focusContent = useCallback(() => content.current?.focus(), []);
  const focusOpener = useCallback(() => {
    const from = opener.current;
    if (from instanceof HTMLElement && from.isConnected && from !== document.body) from.focus();
    else toggle.current?.focus();
  }, []);

  const agents = useApiQuery("listAgents", scope, { staleTime: AGENTS_FRESH_MS });
  const principal = agents.data?.find((agent) => agent.isPrimary === true && agent.archivedAt === null);
  // A run in a channel this browser does not follow announces itself to no one here: it is asked for.
  const runs = useApiQuery("listActiveRuns", scope, {
    staleTime: OVERVIEW_FRESH_MS,
    refetchInterval: OVERVIEW_FRESH_MS,
    refetchIntervalInBackground: false,
  });
  const overview = useApiQuery("getOverview", scope, { staleTime: OVERVIEW_FRESH_MS });
  const notices = useApiQuery("listNotificationCounts", scope, { staleTime: OVERVIEW_FRESH_MS });
  // The decision events refetch the queue on their own (the client's table).
  const waiting = useWaitingDecisions(
    workspaceId,
    workspace.role,
    me.user.id,
    overview.data?.myApprovalQueue,
  );
  // The client's table leaves these overview updates to the shell.
  useInvalidateOn("approval.requested", { method: "getOverview", args: scope });
  useInvalidateOn("approval.resolved", { method: "getOverview", args: scope });
  useInvalidateOn("budget.threshold_reached", { method: "getOverview", args: scope });
  useInvalidateOn("budget.cap_reached", { method: "getOverview", args: scope });
  useInvalidateOn("run.completed", { method: "getOverview", args: scope });

  // Something unread in a conversation lights a dot on the Conversations place, never a number.
  const channels = useApiQuery("listChannels", scope).data;
  const dms = useApiQuery("getDms", scope).data ?? [];
  const deskConversations =
    useApiQuery("listDeskConversations", { workspaceId, query: { status: "open" } }, { staleTime: 30_000 })
      .data ?? [];
  const direct = new Set(dms.map((dm) => dm.channelId));
  const unread =
    dms.some((dm) => dm.unread > 0) ||
    (channels ?? []).some(
      (channel) => channel.isMember && !direct.has(channel.id) && channel.unreadCount > 0,
    ) ||
    deskConversations.some((conversation) => conversation.unreadCount > 0);
  const news = notices.data !== undefined && notices.data.badge + notices.data.fyi > 0;
  // A count shows only once it is known; while it loads, or once a refresh failed, the place shows none.
  const decisions: NavCount | undefined =
    overview.data === undefined || overview.isError || waiting.state !== "ready"
      ? undefined
      : waiting.truncated
        ? { count: waiting.count, atLeast: true }
        : waiting.count;

  useEffect(() => rememberWorkspace(store, workspaceId), [store, workspaceId]);
  useEffect(() => setRun((open) => (open?.workspaceId === workspaceId ? open : null)), [workspaceId]);
  useOnNavigate(() => {
    if (placePicked.current) {
      placePicked.current = false;
      return;
    }
    // Opening the drawer clears this, so it only ever speaks for the drawer that is open now.
    drawerLeft.current = true;
    setDrawerOpen(false);
  });

  // Following a link closes the drawer even when it leads where the person already is, which is
  // no navigation. A place picked on the drawer's rail is the exception.
  const leaveDrawer = (event: MouseEvent) => {
    if (!(event.target instanceof Element) || event.target.closest("a[href]") === null) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (placePicked.current) return;
    drawerLeft.current = true;
    setDrawerOpen(false);
  };

  const listCollapsed = docked ? hidden : !drawerOpen;
  const toggleList = useCallback(() => {
    if (docked) {
      writeStored(store, STORAGE_KEYS.sidebar, hidden ? "shown" : "hidden");
      setHidden(!hidden);
      return;
    }
    if (!drawerOpen) {
      opener.current = document.activeElement;
      drawerLeft.current = false;
    }
    setDrawerOpen(!drawerOpen);
  }, [docked, hidden, drawerOpen, store]);
  const togglePalette = useCallback(() => {
    // Opened from the drawer or shortcuts dialog, it takes their place: closed, focus returns to
    // what opened the first overlay.
    if (!paletteOpen && !drawerOpen && !shortcutsOpen) opener.current = document.activeElement;
    setDrawerOpen(false);
    setShortcutsOpenState(false);
    if (!paletteOpen) setPaletteMounted(true);
    setPaletteOpenState(!paletteOpen);
  }, [paletteOpen, drawerOpen, shortcutsOpen, setPaletteOpenState, setShortcutsOpenState]);
  const openShortcuts = useCallback(() => {
    if (!shortcutsOpen && !drawerOpen && !paletteOpen) opener.current = document.activeElement;
    setDrawerOpen(false);
    setPaletteOpenState(false);
    setShortcutsOpenState(true);
  }, [shortcutsOpen, drawerOpen, paletteOpen, setPaletteOpenState, setShortcutsOpenState]);
  const goChat = useCallback(() => {
    const joined = channels?.filter((channel) => channel.isMember);
    const channelId = (joined?.find((channel) => channel.isGeneral) ?? joined?.[0])?.id;
    if (channelId !== undefined) void go("channel", { workspaceId, channelId });
    else void go("threads", { workspaceId });
  }, [channels, go, workspaceId]);
  useFrameHotkeys({
    togglePalette,
    toggleList,
    openShortcuts,
    goHome: () => void go("home", { workspaceId }),
    goChat,
    goWiki: () => void go("wiki", { workspaceId }),
    goFiles: () => void go("files", { workspaceId }),
    goWork: () => void go("assignments", { workspaceId }),
  });

  const openRunPanel = useCallback(
    (next: string) => {
      // The panel opens on the page, behind the drawer: opening a run from the drawer leaves it.
      drawerLeft.current = true;
      setDrawerOpen(false);
      setRun({ workspaceId, runId: next });
    },
    [workspaceId],
  );
  const closeRunPanel = useCallback(() => setRun(null), []);
  const layout = useMemo(
    () => ({ listCollapsed, toggleList, openRunPanel, closeRunPanel }),
    [listCollapsed, toggleList, openRunPanel, closeRunPanel],
  );

  const onHome = useCurrentRouteId() === "home";
  const rail = (
    <Rail
      me={me}
      workspace={workspace}
      principal={principal}
      decisions={decisions}
      unread={unread}
      focusContent={focusContent}
      onPlace={
        docked
          ? undefined
          : () => {
              placePicked.current = true;
            }
      }
    />
  );
  const column = (
    <Column
      workspace={workspace}
      principal={principal}
      runs={runs.data ?? []}
      openRunPanel={openRunPanel}
      openRun={runId}
      panelId={RUN_PANEL}
    />
  );

  return (
    <FrameLayoutContext.Provider value={layout}>
      <TopBarSlotsContext.Provider value={slots}>
        <div
          className="frame"
          data-column={docked ? (hidden ? "hidden" : "shown") : "drawer"}
          data-desktop={desktop.active ? "true" : undefined}
          data-desktop-platform={desktop.active && desktop.platform ? desktop.platform : undefined}
        >
          <button type="button" className="app-skip" onClick={focusContent}>
            {t("skip")}
          </button>
          {docked ? (
            rail
          ) : (
            <Drawer open={drawerOpen} onOpenChange={setDrawerOpen}>
              <DrawerContent
                title={t("sidebar.label")}
                onCloseAutoFocus={(event) => {
                  // Dismissed (Escape, a press outside): back to what opened it. Closed by going
                  // somewhere: to the content of where the person went. Never left on the page itself.
                  event.preventDefault();
                  if (paletteOpenRef.current) return;
                  if (drawerLeft.current) focusContent();
                  else focusOpener();
                  drawerLeft.current = false;
                }}
              >
                {/* What the column still has to load never takes the screen behind it away. */}
                {/* biome-ignore lint/a11y/useKeyWithClickEvents: a link answers Enter with a click, so keys reach this too. */}
                {/* biome-ignore lint/a11y/noStaticElementInteractions: it only listens for the links inside it. */}
                <div className="frame__drawer" onClick={leaveDrawer}>
                  {rail}
                  <Suspense fallback={null}>{column}</Suspense>
                </div>
              </DrawerContent>
            </Drawer>
          )}
          <div className="frame__card">
            {docked && !hidden && (
              <aside className="frame__column" aria-label={t("sidebar.label")}>
                {column}
              </aside>
            )}
            <TopBar
              workspaceId={workspaceId}
              docked={docked}
              listCollapsed={listCollapsed}
              onToggleList={toggleList}
              toggleRef={toggle}
              home={onHome}
              news={news}
              agentName={principal?.name}
              onAsk={togglePalette}
              actionSlot={setActionSlot}
              moreSlot={setMoreSlot}
            />
            <div className="frame__sheet">
              <ConnectionBanner />
              <main className="frame__content" id="content" tabIndex={-1} ref={content}>
                <TitleScopeProvider scope={workspace.name}>
                  <Suspense fallback={<ScreenLoading />}>
                    <Outlet />
                  </Suspense>
                </TitleScopeProvider>
              </main>
              {runId !== undefined && (
                <Suspense fallback={null}>
                  <FloatingRunPanel
                    id={RUN_PANEL}
                    workspaceId={workspaceId}
                    runId={runId}
                    working={runs.data ?? []}
                    onOpen={openRunPanel}
                    onClose={() => {
                      closeRunPanel();
                      // The run ended with the panel open: the item that opened it is gone.
                      requestAnimationFrame(() => {
                        if (document.activeElement === document.body) focusContent();
                      });
                    }}
                  />
                </Suspense>
              )}
            </div>
          </div>
          {paletteMounted && (
            <Suspense
              fallback={
                <PendingCommandPalette
                  open={paletteOpen}
                  paletteOpenRef={paletteOpenRef}
                  shortcutsOpenRef={shortcutsOpenRef}
                  onOpenChange={setPaletteOpenState}
                  focusOpener={focusOpener}
                />
              }
            >
              <CommandPalette
                workspaceId={workspaceId}
                role={workspace.role}
                open={paletteOpen}
                onOpenChange={setPaletteOpenState}
                listCollapsed={listCollapsed}
                onToggleList={toggleList}
                onOpenShortcuts={openShortcuts}
                focusContent={focusContent}
                focusOpener={focusOpener}
              />
            </Suspense>
          )}
          <ShortcutsDialog
            open={shortcutsOpen}
            onOpenChange={setShortcutsOpenState}
            focusOpener={() => {
              if (!paletteOpenRef.current) focusOpener();
            }}
          />
        </div>
      </TopBarSlotsContext.Provider>
    </FrameLayoutContext.Provider>
  );
}

/** Modal placeholder while the first CommandPalette chunk loads: traps focus and allows cancel. */
function PendingCommandPalette({
  open,
  paletteOpenRef,
  shortcutsOpenRef,
  onOpenChange,
  focusOpener,
}: {
  open: boolean;
  paletteOpenRef: RefObject<boolean>;
  shortcutsOpenRef: RefObject<boolean>;
  onOpenChange: (open: boolean) => void;
  focusOpener: () => void;
}) {
  const t = useMessages("shell");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        bare
        className="palette"
        title={t("palette.title")}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!paletteOpenRef.current && !shortcutsOpenRef.current) focusOpener();
        }}
      >
        <ScreenLoading />
      </DialogContent>
    </Dialog>
  );
}
