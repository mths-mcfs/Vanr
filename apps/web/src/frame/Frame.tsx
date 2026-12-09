// The frame of a workspace, in three planes: the desk with the rail, the window with the list column
// and the tabs, and the sheet with the open area's screen. It owns the one real-time connection and
// the data the first two show; areas render inside the sheet and reach the frame by `useFrameLayout`.

import { Outlet, useParams } from "@tanstack/react-router";
import { useApiQuery } from "@vanr/client/react";
import type { Me, WorkspaceSummary } from "@vanr/contract";
import { AgentLookProvider, Banner, Button, Drawer, DrawerContent, Icon } from "@vanr/ui";
import { Menu, PanelLeft, Plus } from "lucide-react";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { AtWork } from "./AtWork.tsx";
import { principalAtWork } from "./at-work.ts";
import { CommandPalette } from "./CommandPalette.tsx";
import {
  DOCKED_SIDEBAR_QUERY,
  FrameLayoutContext,
  useFrameHotkeys,
  useMediaQuery,
  useOnNavigate,
  useTabs,
} from "./hooks.ts";
import { ShortcutsDialog } from "./ShortcutsDialog.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { TabBar } from "./TabBar.tsx";
import { useWaitingDecisions } from "./waiting.ts";

const FloatingRunPanel = lazy(() => import("./FloatingRunPanel.tsx"));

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
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [run, setRun] = useState<{ workspaceId: string; runId: string } | null>(null);
  const runId = run?.workspaceId === workspaceId ? run.runId : undefined;
  const content = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  // What opened the drawer or the palette, and whether a navigation is what closed the drawer: where
  // focus goes after.
  const opener = useRef<Element | null>(null);
  const drawerLeft = useRef(false);
  const focusContent = useCallback(() => content.current?.focus(), []);
  const focusOpener = useCallback(() => {
    const from = opener.current;
    if (from instanceof HTMLElement && from.isConnected && from !== document.body) from.focus();
    else toggle.current?.focus();
  }, []);

  const agents = useApiQuery("listAgents", scope, { staleTime: AGENTS_FRESH_MS });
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

  useEffect(() => rememberWorkspace(store, workspaceId), [store, workspaceId]);
  useEffect(() => setRun((open) => (open?.workspaceId === workspaceId ? open : null)), [workspaceId]);
  useOnNavigate(() => {
    // Opening the drawer clears this, so it only ever speaks for the drawer that is open now.
    drawerLeft.current = true;
    setDrawerOpen(false);
  });

  const tabs = useTabs(me.user.id, workspaceId);
  const [heard, setHeard] = useState<ReadonlyMap<string, string>>(() => new Map());
  const { active } = tabs;
  const onTitle = useCallback(
    (title: string) => {
      if (active === undefined) return;
      setHeard((known) => (known.get(active) === title ? known : new Map(known).set(active, title)));
    },
    [active],
  );
  // A channel that left the list may be one the person lost: nothing heard from a thread or an
  // assignment of it stays on a tab. The open screen says again what it is called.
  const channels = useApiQuery("listChannels", scope).data;
  const listed = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (channels === undefined) return;
    const now = new Set(channels.map((channel) => channel.id));
    const left = [...listed.current].some((id) => !now.has(id));
    listed.current = now;
    if (left) setHeard((known) => new Map([...known].filter(([id]) => id === active)));
  }, [channels, active]);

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
    setShortcutsOpen(false);
    setPaletteOpen(!paletteOpen);
  }, [paletteOpen, drawerOpen, shortcutsOpen]);
  const openShortcuts = useCallback(() => {
    if (!shortcutsOpen && !drawerOpen && !paletteOpen) opener.current = document.activeElement;
    setDrawerOpen(false);
    setPaletteOpen(false);
    setShortcutsOpen(true);
  }, [shortcutsOpen, drawerOpen, paletteOpen]);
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

  const openRunPanel = useCallback((next: string) => setRun({ workspaceId, runId: next }), [workspaceId]);
  const closeRunPanel = useCallback(() => setRun(null), []);
  const layout = useMemo(
    () => ({ listCollapsed, toggleList, openRunPanel, closeRunPanel }),
    [listCollapsed, toggleList, openRunPanel, closeRunPanel],
  );

  const working =
    agents.isPending || runs.isPending
      ? "loading"
      : agents.isError || runs.isError
        ? "failed"
        : principalAtWork(agents.data, runs.data);
  const sidebar = (
    <Sidebar
      me={me}
      workspace={workspace}
      counts={{
        notifications: notices.isError ? "failed" : notices.isPending ? "loading" : notices.data.badge,
        decisions:
          overview.isError || waiting.state === "failed"
            ? "failed"
            : overview.isPending || waiting.state === "loading"
              ? "loading"
              : waiting.truncated
                ? { count: waiting.count, atLeast: true }
                : waiting.count,
      }}
      onRetryCounts={() => {
        void notices.refetch();
        void overview.refetch();
        waiting.retry();
      }}
      collapsed={docked && hidden}
      onSearch={togglePalette}
      focusContent={focusContent}
    />
  );

  return (
    <FrameLayoutContext.Provider value={layout}>
      <div
        className="frame"
        data-sidebar={docked ? (hidden ? "hidden" : "docked") : "drawer"}
        data-desktop={desktop.active ? "true" : undefined}
        data-desktop-platform={desktop.active && desktop.platform ? desktop.platform : undefined}
      >
        <button type="button" className="app-skip" onClick={focusContent}>
          {t("skip")}
        </button>
        {!desktop.active && <div className="frame__window" aria-hidden="true" />}
        {docked ? (
          <aside className="frame__sidebar" aria-label={t("sidebar.label")}>
            {sidebar}
          </aside>
        ) : (
          <Drawer open={drawerOpen} onOpenChange={setDrawerOpen}>
            <DrawerContent
              title={t("sidebar.label")}
              onCloseAutoFocus={(event) => {
                // Dismissed (Escape, a press outside): back to what opened it. Closed by going
                // somewhere: to the content of where the person went. Never left on the page itself.
                event.preventDefault();
                if (paletteOpen) return;
                if (drawerLeft.current) focusContent();
                else focusOpener();
                drawerLeft.current = false;
              }}
            >
              {/* What the list still has to load never takes the screen behind it away. */}
              <Suspense fallback={null}>{sidebar}</Suspense>
            </DrawerContent>
          </Drawer>
        )}
        <div className="frame__main">
          <header className="frame__header">
            <Button
              ref={toggle}
              variant="ghost"
              icon={<Icon icon={docked ? PanelLeft : Menu} />}
              aria-label={docked ? t(hidden ? "sidebar.show" : "sidebar.hide") : t("sidebar.open")}
              aria-expanded={!listCollapsed}
              onClick={toggleList}
            />
            <TabBar tabs={tabs.tabs} active={active} heard={heard} onClose={tabs.close} />
            <Button
              variant="ghost"
              size="sm"
              icon={<Icon icon={Plus} size="sm" />}
              aria-label={t("tabs.new")}
              onClick={togglePalette}
            />
            <AtWork
              atWork={working}
              open={runId !== undefined}
              panelId={RUN_PANEL}
              onToggle={() => {
                // The Principal Agent's run first, when it is in one.
                const principalId = typeof working === "object" ? working.principal?.id : undefined;
                const first = runs.data?.find((each) => each.agentId === principalId) ?? runs.data?.[0];
                if (runId !== undefined) closeRunPanel();
                else if (first !== undefined) openRunPanel(first.runId);
              }}
              onRetry={() => {
                void agents.refetch();
                void runs.refetch();
              }}
            />
          </header>
          <div className="frame__sheet">
            <ConnectionBanner />
            <main className="frame__content" id="content" tabIndex={-1} ref={content}>
              <TitleScopeProvider scope={workspace.name} onTitle={onTitle}>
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
                    // The last run ended with the panel open: the button that opened it is gone.
                    requestAnimationFrame(() => {
                      if (document.activeElement === document.body) focusContent();
                    });
                  }}
                />
              </Suspense>
            )}
          </div>
        </div>
        <CommandPalette
          workspaceId={workspaceId}
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          listCollapsed={listCollapsed}
          onToggleList={toggleList}
          onOpenShortcuts={openShortcuts}
          tabs={tabs.tabs}
          activeTab={active}
          heard={heard}
          focusContent={focusContent}
          focusOpener={focusOpener}
        />
        <ShortcutsDialog
          open={shortcutsOpen}
          onOpenChange={setShortcutsOpen}
          focusOpener={() => {
            if (!paletteOpen) focusOpener();
          }}
        />
      </div>
    </FrameLayoutContext.Provider>
  );
}
