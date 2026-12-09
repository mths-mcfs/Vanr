import { afterEach, describe, expect, test } from "bun:test";
import {
  type AtWorkAgent,
  AtWorkClientError,
  type AtWorkOperations,
  type AtWorkRun,
  type AtWorkSnapshot,
  type AtWorkTransition,
  AtWorkTrayController,
  buildRealtimeWebSocketUrl,
  buildTrayPresentation,
  formatCookieHeader,
  formatDecisionBadge,
  HttpAtWorkClient,
  isTrayRefreshEvent,
  selectAgentsAtWork,
} from "./at-work-tray.ts";
import { createHeadlessDesktopRuntime } from "./electrobun-adapter.ts";
import { NotificationBridge } from "./notifications.ts";
import type { RunnerStatus } from "./runner-supervisor.ts";

function makeRunnerStatus(state: RunnerStatus["state"], paused = false): RunnerStatus {
  return {
    state,
    paired: state !== "unpaired",
    paused,
    pid: state === "running" ? 1234 : null,
    serverUrl: state === "unpaired" ? null : "http://127.0.0.1:3000",
    runnerId: state === "unpaired" ? null : "runner_1",
    runnerName: state === "unpaired" ? null : "MacBook",
    workspaceId: state === "unpaired" ? null : "ws_1",
    workspaceName: state === "unpaired" ? null : "Acme",
    lastExitCode: null,
    lastSignal: null,
    restartAttempt: 0,
    nextRestartAt: null,
    lastError: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

async function waitFor(check: () => boolean, timeoutMs = 4_000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs} ms`);
}

describe("AtWork system tray controller", () => {
  const servers: { stop(closeActiveConnections?: boolean): void }[] = [];
  const controllers: AtWorkTrayController[] = [];

  afterEach(() => {
    while (controllers.length > 0) controllers.pop()?.stop();
    while (servers.length > 0) servers.pop()?.stop(true);
  });

  test("selectAgentsAtWork matches apps/web/src/frame/at-work.ts ordering and archive exclusion", () => {
    const agents: AtWorkAgent[] = [
      { id: "a1", name: "Ada", handle: "ada", archivedAt: null },
      { id: "a2", name: "Archived Bot", handle: "old", archivedAt: "2026-01-01T00:00:00Z" },
      { id: "a3", name: "Grace", handle: "grace", archivedAt: null },
      { id: "a4", name: "Linus", handle: "linus", archivedAt: null },
    ];
    const runs: AtWorkRun[] = [
      { agentId: "a3", runId: "r1", status: "running" },
      { agentId: "a2", runId: "r2", status: "running" },
      { agentId: "a1", runId: "r3", status: "running" },
      { agentId: "a1", runId: "r4", status: "running" },
      // A sector's own run has no agent: it lights none.
      { agentId: null, runId: "r5", status: "running" },
    ];

    expect(selectAgentsAtWork(agents, runs).map((a) => a.id)).toEqual(["a1", "a3"]);
  });

  test("formatCookieHeader filters domain, path, secure flag, and expired cookies cleanly", () => {
    const nowMs = 1_700_000_000_000;
    const tokVal = ["vanr", "sess", "demo", "1"].join("_");
    const header = formatCookieHeader(
      [
        { name: "vanr.session_token", value: tokVal, domain: "app.vanr.dev", path: "/", secure: true },
        { name: "expired", value: "x", domain: "app.vanr.dev", expirationDate: nowMs / 1000 - 10 },
        { name: "other_host", value: "y", domain: "other.example" },
      ],
      "https://app.vanr.dev/api/v1/workspaces/ws_1/agents",
      nowMs,
    );
    expect(header).toBe(`vanr.session_token=${tokVal}`);

    // Secure cookies are withheld on plain http loopback.
    expect(
      formatCookieHeader(
        [{ name: "vanr.session_token", value: tokVal, secure: true }],
        "http://127.0.0.1:3000/api/v1/workspaces/ws_1/agents",
        nowMs,
      ),
    ).toBeNull();
  });

  test("buildTrayPresentation shows the Principal Agent and its runs, Pause/Resume runner controls, and Setup action", () => {
    const principal: AtWorkAgent = { id: "a1", name: "Ada", handle: "ada", archivedAt: null };
    const runs: AtWorkRun[] = ["r1", "r2", "r3"].map((runId) => ({
      agentId: "a1",
      runId,
      status: "running",
    }));

    const pres = buildTrayPresentation(
      {
        status: "ok",
        activeAgents: [principal],
        activeRuns: runs,
        lastUpdatedAt: "2026-01-01T00:00:00Z",
        lastError: null,
        consecutiveFailures: 0,
      },
      makeRunnerStatus("running", false),
      { notificationsEnabled: true },
    );

    expect(pres.title).toBe("Vanr (3)");
    expect(pres.tooltip).toContain("Vanr: Ada at work (3 runs)");
    expect(pres.tooltip).not.toContain("agents");
    expect(pres.tooltip).toContain("Runner: running");
    const items = pres.menu.flatMap((item) => (item.type === "divider" ? [] : [item]));
    expect(items.find((item) => item.id === "status.at_work")?.label).toBe("At Work: 3 runs");
    expect(items.filter((item) => item.id.startsWith("agent:")).map((item) => item.label)).toEqual([
      "● Ada (@ada)",
    ]);
    const ids = items.map((item) => item.id);
    expect(ids).not.toContain("status.at_work_overflow");
    expect(ids).toContain("app.setup");
    expect(ids).toContain("runner.pause");
    expect(ids).not.toContain("runner.resume");
    expect(ids).toContain("runner.stop");
    expect(ids).toContain("runner.restart");

    // Paused running runner shows Resume Runner and paused tooltip.
    const pausedPres = buildTrayPresentation(
      {
        status: "ok",
        activeAgents: [],
        activeRuns: [],
        lastUpdatedAt: "2026-01-01T00:00:00Z",
        lastError: null,
        consecutiveFailures: 0,
      },
      makeRunnerStatus("running", true),
      { notificationsEnabled: true },
    );
    expect(pausedPres.tooltip).toContain("Runner: running (paused)");
    const pausedIds = pausedPres.menu.map((item) => (item.type === "divider" ? "---" : item.id));
    expect(pausedIds).toContain("runner.resume");
    expect(pausedIds).not.toContain("runner.pause");

    // Unpaired runner offers Pair action, not Start/Stop.
    const unpairedPres = buildTrayPresentation(
      {
        status: "idle",
        activeAgents: [],
        activeRuns: [],
        lastUpdatedAt: null,
        lastError: null,
        consecutiveFailures: 0,
      },
      makeRunnerStatus("unpaired"),
      { notificationsEnabled: false },
    );
    const unpairedIds = unpairedPres.menu.map((item) => (item.type === "divider" ? "---" : item.id));
    expect(unpairedIds).toContain("runner.pair");
    expect(unpairedIds).not.toContain("runner.start");
  });

  test("buildTrayPresentation names only the agent marked Principal, and a busy Principal is at least one run", () => {
    const snapshot = (activeAgents: AtWorkAgent[], activeRuns: AtWorkRun[]): AtWorkSnapshot => ({
      status: "ok",
      activeAgents,
      activeRuns,
      lastUpdatedAt: "2026-01-01T00:00:00Z",
      lastError: null,
      consecutiveFailures: 0,
    });
    const items = (pres: ReturnType<typeof buildTrayPresentation>) =>
      pres.menu.flatMap((item) => (item.type === "divider" ? [] : [item]));
    const legacy: AtWorkAgent = {
      id: "a2",
      name: "Old Bot",
      handle: "old",
      archivedAt: null,
      isPrimary: false,
    };
    const ada: AtWorkAgent = { id: "a1", name: "Ada", handle: "ada", archivedAt: null, isPrimary: true };

    // An older agent busy while the Principal is idle: its run counts, and nobody is named.
    const older = buildTrayPresentation(
      snapshot([legacy], [{ agentId: "a2", runId: "r1", status: "running" }]),
      makeRunnerStatus("stopped"),
      { notificationsEnabled: true },
    );
    expect(older.tooltip).toContain("Vanr: 1 run in progress");
    expect(older.tooltip).not.toContain("Old Bot");
    expect(items(older).some((item) => item.id.startsWith("agent:"))).toBe(false);

    // Both busy: the one marked Principal is named, whatever the order.
    const both = buildTrayPresentation(
      snapshot(
        [legacy, ada],
        [
          { agentId: "a2", runId: "r1", status: "running" },
          { agentId: "a1", runId: "r2", status: "running" },
        ],
      ),
      makeRunnerStatus("stopped"),
      { notificationsEnabled: true },
    );
    expect(both.tooltip).toContain("Vanr: Ada at work (2 runs)");
    expect(
      items(both)
        .filter((item) => item.id.startsWith("agent:"))
        .map((item) => item.id),
    ).toEqual(["agent:a1"]);

    // A busy Principal whose runs did not come along is still one run, never "0 runs" above its name.
    const bare = buildTrayPresentation(snapshot([ada], []), makeRunnerStatus("stopped"), {
      notificationsEnabled: true,
    });
    expect(bare.title).toBe("Vanr (1)");
    expect(items(bare).find((item) => item.id === "status.at_work")?.label).toBe("At Work: 1 run");
  });

  test("buildTrayPresentation counts a sector's own runs with no face, and is idle without runs", () => {
    const snapshot = (activeRuns: AtWorkRun[]): AtWorkSnapshot => ({
      status: "ok",
      activeAgents: [],
      activeRuns,
      lastUpdatedAt: "2026-01-01T00:00:00Z",
      lastError: null,
      consecutiveFailures: 0,
    });
    const sectorRun = (runId: string): AtWorkRun => ({ agentId: null, runId, status: "running" });

    const one = buildTrayPresentation(snapshot([sectorRun("r1")]), makeRunnerStatus("stopped"), {
      notificationsEnabled: true,
    });
    expect(one.title).toBe("Vanr (1)");
    expect(one.tooltip).toContain("Vanr: 1 run in progress");
    const oneItems = one.menu.flatMap((item) => (item.type === "divider" ? [] : [item]));
    expect(oneItems.find((item) => item.id === "status.at_work")?.label).toBe("At Work: 1 run");
    expect(oneItems.some((item) => item.id.startsWith("agent:"))).toBe(false);

    const two = buildTrayPresentation(
      snapshot([sectorRun("r1"), sectorRun("r2")]),
      makeRunnerStatus("stopped"),
      {
        notificationsEnabled: true,
      },
    );
    expect(two.title).toBe("Vanr (2)");
    expect(two.tooltip).toContain("Vanr: 2 runs in progress");

    const idle = buildTrayPresentation(snapshot([]), makeRunnerStatus("stopped"), {
      notificationsEnabled: true,
    });
    expect(idle.tooltip).toContain("Vanr: Idle");
    expect(idle.menu.find((item) => item.type !== "divider" && item.id === "status.at_work")).toMatchObject({
      label: "At Work: Idle",
    });
  });

  test("live Vanr WebSocket realtime (/api/v1/realtime): authenticates with Cookie + Origin, reacts to run events, and reconnects after drop", async () => {
    const cookieHeader = `vanr.session_token=${["ws", "sess", "tok", "1"].join("_")}`;
    let activeMode: "initial" | "finished" | "recovered" = "initial";
    let wsConnections = 0;
    const seenWsHeaders: { cookie: string | null; origin: string | null }[] = [];
    const sockets: Bun.ServerWebSocket<undefined>[] = [];

    const server = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        if (req.headers.get("cookie") !== cookieHeader) {
          return new Response("unauthorized", { status: 401 });
        }

        if (url.pathname === "/api/v1/realtime") {
          seenWsHeaders.push({
            cookie: req.headers.get("cookie"),
            origin: req.headers.get("origin"),
          });
          if (srv.upgrade(req)) return undefined;
          return new Response("upgrade required", { status: 426 });
        }

        if (url.pathname === "/api/v1/workspaces/ws_1/agents") {
          return Response.json({
            agents: [
              { id: "a1", name: "Ada", handle: "ada", archivedAt: null },
              { id: "a3", name: "Grace", handle: "grace", archivedAt: null },
            ],
          });
        }
        if (url.pathname === "/api/v1/workspaces/ws_1/active-runs") {
          if (activeMode === "initial") {
            return Response.json({ runs: [{ agentId: "a1", runId: "r1", status: "running" }] });
          }
          if (activeMode === "finished") {
            return Response.json({ runs: [] });
          }
          return Response.json({ runs: [{ agentId: "a3", runId: "r3", status: "running" }] });
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open(ws) {
          wsConnections++;
          sockets.push(ws);
          ws.send(JSON.stringify({ type: "ready", workspaceId: "ws_1", userId: "usr_1" }));
        },
        message(ws, msg) {
          if (String(msg).includes('"ping"')) {
            ws.send(JSON.stringify({ type: "pong" }));
          }
        },
      },
    });
    servers.push(server);

    const serverUrl = `http://127.0.0.1:${server.port}`;
    expect(buildRealtimeWebSocketUrl(serverUrl, "ws_1")).toBe(
      `ws://127.0.0.1:${server.port}/api/v1/realtime?workspaceId=ws_1`,
    );

    const runtime = createHeadlessDesktopRuntime();
    const tray = runtime.createTray({ title: "Vanr" });
    const notifications = new NotificationBridge(runtime.notifications, { dedupeWindowMs: 1_000 });
    const transitions: AtWorkTransition[] = [];

    const client = new HttpAtWorkClient({
      serverUrl,
      workspaceId: "ws_1",
      getAuthHeaders: () => ({ cookie: cookieHeader }),
      realtimeWebSocket: true,
      realtimeReconnectBaseMs: 30,
      realtimeReconnectMaxMs: 100,
      random: () => 0.5,
    });

    const controller = new AtWorkTrayController({
      tray,
      client,
      runnerStatus: makeRunnerStatus("running"),
      pollIntervalMs: 60_000,
      notifications,
      onTransition: (t) => transitions.push(t),
    });
    controllers.push(controller);

    controller.start();
    await waitFor(() => controller.getSnapshot().status === "ok" && wsConnections === 1);
    expect(tray.title).toBe("Vanr (1)");
    expect(seenWsHeaders[0]).toEqual({ cookie: cookieHeader, origin: serverUrl });

    // Server emits a real Vanr `run.completed` event frame -> tray refreshes immediately + notifies!
    activeMode = "finished";
    sockets[0]?.send(
      JSON.stringify({
        type: "event",
        scope: "workspace",
        event: { type: "run.completed", agentId: "a1", runId: "r1" },
      }),
    );

    await waitFor(() => controller.getSnapshot().activeAgents.length === 0);
    expect(tray.title).toBe("Vanr");
    expect(transitions).toHaveLength(1);
    expect(runtime.notificationsShown[0]?.title).toBe("Ada finished working");

    // Drop the WebSocket -> client reconnects automatically and refetches latest state!
    activeMode = "recovered";
    sockets[0]?.close(1011, "server restart");
    await waitFor(() => wsConnections >= 2);
    await waitFor(() =>
      controller
        .getSnapshot()
        .activeAgents.map((a) => a.id)
        .includes("a3"),
    );
    expect(tray.title).toBe("Vanr (1)");
  });

  test("SSE stream reconnects after EOF and reacts to events on the subsequent stream", async () => {
    let sseCalls = 0;
    let activeRun = true;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/v1/workspaces/ws_sse/events") {
          sseCalls++;
          if (sseCalls === 1) {
            // Immediate EOF on first stream to verify reconnect-on-EOF!
            return new Response(": hello\n\n", {
              headers: { "content-type": "text/event-stream" },
            });
          }
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              activeRun = false;
              ctrl.enqueue(new TextEncoder().encode("event: run.completed\ndata: {}\n\n"));
            },
          });
          return new Response(stream, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (url.pathname === "/api/v1/workspaces/ws_sse/agents") {
          return Response.json({
            agents: [{ id: "a1", name: "Ada", handle: "ada", archivedAt: null }],
          });
        }
        if (url.pathname === "/api/v1/workspaces/ws_sse/active-runs") {
          return Response.json({
            runs: activeRun ? [{ agentId: "a1", runId: "r1", status: "running" }] : [],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(server);

    const runtime = createHeadlessDesktopRuntime();
    const tray = runtime.createTray({ title: "Vanr" });
    const client = new HttpAtWorkClient({
      serverUrl: `http://127.0.0.1:${server.port}`,
      workspaceId: "ws_sse",
      ssePath: "/api/v1/workspaces/ws_sse/events",
      realtimeReconnectBaseMs: 25,
      realtimeReconnectMaxMs: 60,
      random: () => 0.5,
    });
    const controller = new AtWorkTrayController({
      tray,
      client,
      runnerStatus: makeRunnerStatus("running"),
      pollIntervalMs: 60_000,
    });
    controllers.push(controller);

    controller.start();
    await waitFor(() => sseCalls >= 2 && controller.getSnapshot().activeAgents.length === 0);
    expect(sseCalls).toBeGreaterThanOrEqual(2);
    expect(tray.title).toBe("Vanr");
  });

  test("enforces strict origin (refuses redirects), response size cap, auth_required, and AbortController on stop", async () => {
    let abortedSeen = false;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.includes("/ws_redirect/")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/steal" },
          });
        }
        if (url.pathname.includes("/ws_huge/")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(8_192).fill(65));
              controller.close();
            },
          });
          return new Response(stream, {
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname.includes("/ws_unauth/")) {
          return new Response("unauthorized", { status: 401 });
        }
        if (url.pathname.includes("/ws_slow/")) {
          return new Promise<Response>((resolve) => {
            req.signal.addEventListener("abort", () => {
              abortedSeen = true;
              resolve(new Response("aborted", { status: 499 }));
            });
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;

    const redirectClient = new HttpAtWorkClient({
      serverUrl: base,
      workspaceId: "ws_redirect",
      realtimeWebSocket: false,
    });
    await expect(redirectClient.fetchAtWork(new AbortController().signal)).rejects.toMatchObject({
      name: "AtWorkClientError",
      code: "cross_origin",
    });

    const hugeClient = new HttpAtWorkClient({
      serverUrl: base,
      workspaceId: "ws_huge",
      maxResponseBytes: 2_048,
      realtimeWebSocket: false,
    });
    await expect(hugeClient.fetchAtWork(new AbortController().signal)).rejects.toMatchObject({
      name: "AtWorkClientError",
      code: "response_too_large",
    });

    const unauthClient = new HttpAtWorkClient({
      serverUrl: base,
      workspaceId: "ws_unauth",
      realtimeWebSocket: false,
    });
    let unauthErr: unknown;
    try {
      await unauthClient.fetchAtWork(new AbortController().signal);
    } catch (e) {
      unauthErr = e;
    }
    expect(unauthErr).toBeInstanceOf(AtWorkClientError);
    expect((unauthErr as AtWorkClientError).code).toBe("auth_required");

    const runtime = createHeadlessDesktopRuntime();
    const tray = runtime.createTray({ title: "Vanr" });
    const slowClient = new HttpAtWorkClient({
      serverUrl: base,
      workspaceId: "ws_slow",
      requestTimeoutMs: 10_000,
      realtimeWebSocket: false,
    });
    const controller = new AtWorkTrayController({
      tray,
      client: slowClient,
      runnerStatus: makeRunnerStatus("stopped"),
      pollIntervalMs: 30_000,
    });
    controllers.push(controller);

    controller.start();
    await new Promise((r) => setTimeout(r, 40));
    controller.stop();
    await waitFor(() => abortedSeen, 2_000);
    expect(abortedSeen).toBe(true);
  });

  test("subscribes WebSocket to member-accessible channels for Hub run.status_changed events and clears active count on 4401/4003 auth loss", async () => {
    const cookieHeader = `vanr.session_token=${["hub", "sess", "tok", "2"].join("_")}`;
    const accessibleChannels = new Set(["ch_general", "ch_eng"]);
    const subscribedBySocket = new Map<Bun.ServerWebSocket<undefined>, Set<string>>();
    const activeSockets: Bun.ServerWebSocket<undefined>[] = [];
    const seenSubscribeFrames: string[] = [];
    let runsNow: { agentId: string; runId: string; status: string; channelId: string }[] = [
      { agentId: "a1", runId: "r1", status: "running", channelId: "ch_eng" },
    ];
    let httpAuthRevoked = false;

    const toChannel = (channelId: string, event: { type: string; [k: string]: unknown }) => {
      const frame = JSON.stringify({ type: "event", channelId, seq: 1, event });
      for (const [ws, chans] of subscribedBySocket) {
        if (chans.has(channelId)) {
          ws.send(frame);
        }
      }
    };

    const server = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        if (httpAuthRevoked || req.headers.get("cookie") !== cookieHeader) {
          return new Response("unauthorized", { status: 401 });
        }
        if (url.pathname === "/api/v1/realtime") {
          if (srv.upgrade(req)) return undefined;
          return new Response("upgrade required", { status: 426 });
        }
        if (url.pathname === "/api/v1/workspaces/ws_hub/channels") {
          return Response.json({
            channels: [
              { id: "ch_general", name: "general", visibility: "public" },
              { id: "ch_eng", name: "eng", visibility: "private" },
            ],
          });
        }
        if (url.pathname === "/api/v1/workspaces/ws_hub/agents") {
          return Response.json({
            agents: [
              { id: "a1", name: "Ada", handle: "ada", archivedAt: null },
              { id: "a2", name: "Grace", handle: "grace", archivedAt: null },
            ],
          });
        }
        if (url.pathname === "/api/v1/workspaces/ws_hub/active-runs") {
          return Response.json({ runs: runsNow });
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open(ws) {
          activeSockets.push(ws);
          subscribedBySocket.set(ws, new Set());
          ws.send(JSON.stringify({ type: "ready", workspaceId: "ws_hub", userId: "usr_1" }));
        },
        message(ws, raw) {
          const frame = JSON.parse(String(raw)) as { type?: string; channelId?: string };
          if (frame.type === "ping") {
            ws.send(JSON.stringify({ type: "pong" }));
            return;
          }
          if (frame.type === "subscribe" && typeof frame.channelId === "string") {
            seenSubscribeFrames.push(frame.channelId);
            if (!accessibleChannels.has(frame.channelId)) {
              ws.send(JSON.stringify({ type: "error", code: "forbidden", channelId: frame.channelId }));
              return;
            }
            subscribedBySocket.get(ws)?.add(frame.channelId);
            ws.send(
              JSON.stringify({ type: "subscribed", channelId: frame.channelId, epoch: "gen_1", seq: 0 }),
            );
          }
        },
        close(ws) {
          subscribedBySocket.delete(ws);
        },
      },
    });
    servers.push(server);
    const serverUrl = `http://127.0.0.1:${server.port}`;

    // Verify 4401 (session ended) AND channel-scoped Hub run.status_changed events.
    const runtime1 = createHeadlessDesktopRuntime();
    const tray1 = runtime1.createTray({ title: "Vanr" });
    const client1 = new HttpAtWorkClient({
      serverUrl,
      workspaceId: "ws_hub",
      getAuthHeaders: () => ({ cookie: cookieHeader }),
      realtimeWebSocket: true,
      realtimeReconnectBaseMs: 25,
      realtimeReconnectMaxMs: 60,
      random: () => 0.5,
    });
    const controller1 = new AtWorkTrayController({
      tray: tray1,
      client: client1,
      runnerStatus: makeRunnerStatus("running"),
      pollIntervalMs: 60_000,
    });
    controllers.push(controller1);

    controller1.start();
    await waitFor(
      () =>
        controller1.getSnapshot().status === "ok" &&
        seenSubscribeFrames.includes("ch_general") &&
        seenSubscribeFrames.includes("ch_eng"),
      4_000,
    );
    expect(tray1.title).toBe("Vanr (1)");

    // Hub publishes channel-only `run.status_changed` on ch_eng (NO workspace broadcast!) -> immediate refresh!
    runsNow = [];
    toChannel("ch_eng", { type: "run.status_changed", runId: "r1", agentId: "a1", status: "idle" });
    await waitFor(() => controller1.getSnapshot().activeAgents.length === 0, 2_000);
    expect(tray1.title).toBe("Vanr");

    // Hub publishes channel-only `run.status_changed` on ch_general -> active count jumps to 1 immediately!
    runsNow = [{ agentId: "a2", runId: "r2", status: "running", channelId: "ch_general" }];
    toChannel("ch_general", { type: "run.status_changed", runId: "r2", agentId: "a2", status: "running" });
    await waitFor(() => controller1.getSnapshot().activeAgents.length === 1, 2_000);
    expect(tray1.title).toBe("Vanr (1)");

    // Terminal 4401 (session ended) MUST immediately clear activeAgents and drop active count from tray title!
    activeSockets[0]?.close(4401, "session ended");
    await waitFor(() => controller1.getSnapshot().status === "auth_required", 2_000);
    expect(controller1.getSnapshot().activeAgents).toEqual([]);
    expect(controller1.getSnapshot().activeRuns).toEqual([]);
    expect(tray1.title).toBe("Vanr");
    expect(tray1.tooltip).toContain("Sign in required");

    // Verify 4003 (removed from workspace) ALSO clears active count immediately!
    const runtime2 = createHeadlessDesktopRuntime();
    const tray2 = runtime2.createTray({ title: "Vanr" });
    const client2 = new HttpAtWorkClient({
      serverUrl,
      workspaceId: "ws_hub",
      getAuthHeaders: () => ({ cookie: cookieHeader }),
      realtimeWebSocket: true,
      realtimeReconnectBaseMs: 25,
      realtimeReconnectMaxMs: 60,
      random: () => 0.5,
    });
    const controller2 = new AtWorkTrayController({
      tray: tray2,
      client: client2,
      runnerStatus: makeRunnerStatus("running"),
      pollIntervalMs: 60_000,
    });
    controllers.push(controller2);

    controller2.start();
    await waitFor(() => controller2.getSnapshot().status === "ok" && activeSockets.length >= 2, 4_000);
    expect(tray2.title).toBe("Vanr (1)");

    activeSockets[1]?.close(4003, "removed");
    await waitFor(() => controller2.getSnapshot().status === "auth_required", 2_000);
    expect(controller2.getSnapshot().activeAgents).toEqual([]);
    expect(tray2.title).toBe("Vanr");
    expect(tray2.tooltip).toContain("Sign in required");

    // Verify HTTP 401 poll failure ALSO clears prior active count immediately!
    const runtime3 = createHeadlessDesktopRuntime();
    const tray3 = runtime3.createTray({ title: "Vanr" });
    const client3 = new HttpAtWorkClient({
      serverUrl,
      workspaceId: "ws_hub",
      getAuthHeaders: () => ({ cookie: cookieHeader }),
      realtimeWebSocket: false,
    });
    const controller3 = new AtWorkTrayController({
      tray: tray3,
      client: client3,
      runnerStatus: makeRunnerStatus("running"),
      pollIntervalMs: 60_000,
    });
    controllers.push(controller3);

    controller3.start();
    await waitFor(() => controller3.getSnapshot().status === "ok", 2_000);
    expect(tray3.title).toBe("Vanr (1)");

    httpAuthRevoked = true;
    await controller3.refreshNow();
    expect(controller3.getSnapshot().status).toBe("auth_required");
    expect(controller3.getSnapshot().activeAgents).toEqual([]);
    expect(tray3.title).toBe("Vanr");
    expect(tray3.tooltip).toContain("Sign in required");
  });

  test("subscribes immediately when channel.created arrives while connected so the very first run.status_changed refreshes the tray", async () => {
    const cookieHeader = `vanr.session_token=${["chan", "created", "tok", "1"].join("_")}`;
    const channelsList: { id: string; name: string; visibility: string }[] = [
      { id: "ch_general", name: "general", visibility: "public" },
    ];
    const subscribedBySocket = new Map<Bun.ServerWebSocket<undefined>, Set<string>>();
    const bufferedByChannel = new Map<
      string,
      { seq: number; event: { type: string; [k: string]: unknown } }[]
    >();
    const subscribeFramesSeen: { channelId: string; afterSeq?: number; epoch?: string }[] = [];
    const activeSockets: Bun.ServerWebSocket<undefined>[] = [];
    let runsNow: { agentId: string; runId: string; status: string; channelId: string }[] = [];

    const toChannel = (channelId: string, event: { type: string; [k: string]: unknown }) => {
      const list = bufferedByChannel.get(channelId) ?? [];
      const seq = list.length + 1;
      list.push({ seq, event });
      bufferedByChannel.set(channelId, list);
      const frame = JSON.stringify({ type: "event", channelId, seq, event });
      for (const [ws, chans] of subscribedBySocket) {
        if (chans.has(channelId)) ws.send(frame);
      }
    };
    const toWorkspace = (event: { type: string; [k: string]: unknown }) => {
      const frame = JSON.stringify({ type: "event", scope: "workspace", event });
      for (const ws of activeSockets) ws.send(frame);
    };

    const server = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        if (req.headers.get("cookie") !== cookieHeader) {
          return new Response("unauthorized", { status: 401 });
        }
        if (url.pathname === "/api/v1/realtime") {
          if (srv.upgrade(req)) return undefined;
          return new Response("upgrade required", { status: 426 });
        }
        if (url.pathname === "/api/v1/workspaces/ws_newch/channels") {
          return Response.json({ channels: channelsList });
        }
        if (url.pathname === "/api/v1/workspaces/ws_newch/agents") {
          return Response.json({
            agents: [{ id: "a1", name: "Ada", handle: "ada", archivedAt: null }],
          });
        }
        if (url.pathname === "/api/v1/workspaces/ws_newch/active-runs") {
          return Response.json({ runs: runsNow });
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open(ws) {
          activeSockets.push(ws);
          subscribedBySocket.set(ws, new Set());
          ws.send(JSON.stringify({ type: "ready", workspaceId: "ws_newch", userId: "usr_1" }));
        },
        message(ws, raw) {
          const frame = JSON.parse(String(raw)) as {
            type?: string;
            channelId?: string;
            afterSeq?: number;
            epoch?: string;
          };
          if (frame.type === "ping") {
            ws.send(JSON.stringify({ type: "pong" }));
            return;
          }
          if (frame.type === "subscribe" && typeof frame.channelId === "string") {
            subscribeFramesSeen.push({
              channelId: frame.channelId,
              afterSeq: frame.afterSeq,
              epoch: frame.epoch,
            });
            const exists = channelsList.some((c) => c.id === frame.channelId);
            if (!exists) {
              ws.send(JSON.stringify({ type: "error", code: "forbidden", channelId: frame.channelId }));
              return;
            }
            const buf = bufferedByChannel.get(frame.channelId) ?? [];
            const latestSeq = buf.length;
            const afterSeq = frame.afterSeq;
            const replay = typeof afterSeq === "number" ? buf.filter((entry) => entry.seq > afterSeq) : [];
            const needsResync = frame.channelId === "ch_evicted";
            ws.send(
              JSON.stringify({
                type: "subscribed",
                channelId: frame.channelId,
                epoch: "gen_1",
                seq: latestSeq,
                ...(needsResync ? { resync: true, reason: "evicted" } : {}),
                ...(replay.length > 0 ? { replayed: replay.length } : {}),
              }),
            );
            for (const entry of replay) {
              ws.send(
                JSON.stringify({
                  type: "event",
                  channelId: frame.channelId,
                  seq: entry.seq,
                  replay: true,
                  event: entry.event,
                }),
              );
            }
            subscribedBySocket.get(ws)?.add(frame.channelId);
          }
        },
        close(ws) {
          subscribedBySocket.delete(ws);
        },
      },
    });
    servers.push(server);

    const runtime = createHeadlessDesktopRuntime();
    const tray = runtime.createTray({ title: "Vanr" });
    const client = new HttpAtWorkClient({
      serverUrl: `http://127.0.0.1:${server.port}`,
      workspaceId: "ws_newch",
      getAuthHeaders: () => ({ cookie: cookieHeader }),
      realtimeWebSocket: true,
    });
    const controller = new AtWorkTrayController({
      tray,
      client,
      runnerStatus: makeRunnerStatus("running"),
      pollIntervalMs: 60_000,
    });
    controllers.push(controller);

    controller.start();
    const isSubscribedTo = (channelId: string) => {
      const sock = activeSockets[0];
      return Boolean(sock && subscribedBySocket.get(sock)?.has(channelId));
    };
    await waitFor(
      () =>
        controller.getSnapshot().status === "ok" &&
        activeSockets.length === 1 &&
        isSubscribedTo("ch_general"),
      4_000,
    );
    expect(tray.title).toBe("Vanr");

    // A brand-new public channel is created AND its first run.status_changed hits the Hub at seq 1
    // BEFORE the tray's subscribe frame arrives (overlap race).
    channelsList.push({ id: "ch_brand_new", name: "launch", visibility: "public" });
    runsNow = [{ agentId: "a1", runId: "r_first", status: "running", channelId: "ch_brand_new" }];
    toChannel("ch_brand_new", {
      type: "run.status_changed",
      runId: "r_first",
      agentId: "a1",
      status: "running",
    });
    toWorkspace({ type: "channel.created", channelId: "ch_brand_new" });

    await waitFor(
      () => isSubscribedTo("ch_brand_new") && controller.getSnapshot().activeAgents.length === 1,
      2_000,
    );
    expect(subscribeFramesSeen.find((f) => f.channelId === "ch_brand_new")?.afterSeq).toBe(0);
    expect(tray.title).toBe("Vanr (1)");

    // When a newly discovered channel reports `resync: true` (evicted replay gap), tray also refreshes immediately.
    channelsList.push({ id: "ch_evicted", name: "busy", visibility: "public" });
    runsNow = [];
    toWorkspace({ type: "channel.created", channelId: "ch_evicted" });

    await waitFor(
      () => isSubscribedTo("ch_evicted") && controller.getSnapshot().activeAgents.length === 0,
      2_000,
    );
    expect(subscribeFramesSeen.find((f) => f.channelId === "ch_evicted")?.afterSeq).toBe(0);
    expect(tray.title).toBe("Vanr");
  });

  test("invalidates in-flight HTTP 200 polls on 4401 and 4003 auth loss so delayed responses cannot restore active count", async () => {
    const cookieHeader = `vanr.session_token=${["overlap", "auth", "tok", "1"].join("_")}`;

    for (const closeCode of [4401, 4003] as const) {
      let holdNextActiveRuns = false;
      const held: { release: (() => void) | null; started: boolean } = { release: null, started: false };
      const activeSockets: Bun.ServerWebSocket<undefined>[] = [];

      const server = Bun.serve<undefined>({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req, srv) {
          const url = new URL(req.url);
          if (req.headers.get("cookie") !== cookieHeader) {
            return new Response("unauthorized", { status: 401 });
          }
          if (url.pathname === "/api/v1/realtime") {
            if (srv.upgrade(req)) return undefined;
            return new Response("upgrade required", { status: 426 });
          }
          if (url.pathname === "/api/v1/workspaces/ws_overlap/channels") {
            return Response.json({ channels: [{ id: "ch_1", name: "general", visibility: "public" }] });
          }
          if (url.pathname === "/api/v1/workspaces/ws_overlap/agents") {
            return Response.json({
              agents: [{ id: "a1", name: "Ada", handle: "ada", archivedAt: null }],
            });
          }
          if (url.pathname === "/api/v1/workspaces/ws_overlap/active-runs") {
            if (holdNextActiveRuns) {
              held.started = true;
              return new Promise<Response>((resolve) => {
                held.release = () =>
                  resolve(
                    Response.json({
                      runs: [{ agentId: "a1", runId: "r_stale", status: "running", channelId: "ch_1" }],
                    }),
                  );
              });
            }
            return Response.json({
              runs: [{ agentId: "a1", runId: "r_init", status: "running", channelId: "ch_1" }],
            });
          }
          return new Response("not found", { status: 404 });
        },
        websocket: {
          open(ws) {
            activeSockets.push(ws);
            ws.send(JSON.stringify({ type: "ready", workspaceId: "ws_overlap", userId: "usr_1" }));
          },
          message(ws, raw) {
            const frame = JSON.parse(String(raw)) as { type?: string; channelId?: string };
            if (frame.type === "subscribe" && frame.channelId) {
              ws.send(
                JSON.stringify({ type: "subscribed", channelId: frame.channelId, epoch: "gen_1", seq: 0 }),
              );
            }
          },
        },
      });
      servers.push(server);

      const runtime = createHeadlessDesktopRuntime();
      const tray = runtime.createTray({ title: "Vanr" });
      const client = new HttpAtWorkClient({
        serverUrl: `http://127.0.0.1:${server.port}`,
        workspaceId: "ws_overlap",
        getAuthHeaders: () => ({ cookie: cookieHeader }),
        realtimeWebSocket: true,
      });
      const controller = new AtWorkTrayController({
        tray,
        client,
        runnerStatus: makeRunnerStatus("running"),
        pollIntervalMs: 60_000,
      });
      controllers.push(controller);

      controller.start();
      await waitFor(() => controller.getSnapshot().status === "ok" && activeSockets.length === 1, 3_000);
      expect(tray.title).toBe("Vanr (1)");

      // Start an overlapping refresh and hold its HTTP 200 active-runs response in flight.
      holdNextActiveRuns = true;
      const inflightRefresh = controller.refreshNow();
      await waitFor(() => held.started, 2_000);

      // Deliver terminal auth close (4401 or 4003) BEFORE releasing the held 200 response.
      activeSockets[0]?.close(closeCode, "auth ended");
      await waitFor(() => controller.getSnapshot().status === "auth_required", 2_000);
      expect(tray.title).toBe("Vanr");
      expect(controller.getSnapshot().activeAgents).toEqual([]);

      // Now release the stale HTTP 200 response -> MUST NOT overwrite auth_required or restore Vanr (1)!
      held.release?.();
      await inflightRefresh;
      await new Promise((r) => setTimeout(r, 40));

      expect(controller.getSnapshot().status).toBe("auth_required");
      expect(controller.getSnapshot().activeAgents).toEqual([]);
      expect(tray.title).toBe("Vanr");
      expect(tray.tooltip).toContain("Sign in required");

      controller.stop();
      server.stop(true);
    }
  });

  test("coalesces resync/realtime triggers arriving during an in-flight poll into one follow-up refresh and cancels follow-up on auth loss", async () => {
    const cookieHeader = `vanr.session_token=${["coalesce", "resync", "tok", "1"].join("_")}`;
    let activeRunsRequests = 0;
    let holdNextEmptyPoll = false;
    const held: { release: (() => void) | null; started: boolean } = { release: null, started: false };
    const releaseHeld = () => {
      held.release?.();
    };
    let runsNow: { agentId: string; runId: string; status: string; channelId: string }[] = [];
    const activeSockets: Bun.ServerWebSocket<undefined>[] = [];

    const server = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        if (req.headers.get("cookie") !== cookieHeader) {
          return new Response("unauthorized", { status: 401 });
        }
        if (url.pathname === "/api/v1/realtime") {
          if (srv.upgrade(req)) return undefined;
          return new Response("upgrade required", { status: 426 });
        }
        if (url.pathname === "/api/v1/workspaces/ws_coal/channels") {
          return Response.json({ channels: [{ id: "ch_1", name: "general", visibility: "public" }] });
        }
        if (url.pathname === "/api/v1/workspaces/ws_coal/agents") {
          return Response.json({
            agents: [{ id: "a1", name: "Ada", handle: "ada", archivedAt: null }],
          });
        }
        if (url.pathname === "/api/v1/workspaces/ws_coal/active-runs") {
          activeRunsRequests++;
          if (holdNextEmptyPoll) {
            holdNextEmptyPoll = false;
            held.started = true;
            return new Promise<Response>((resolve) => {
              held.release = () => resolve(Response.json({ runs: [] }));
            });
          }
          return Response.json({ runs: runsNow });
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open(ws) {
          activeSockets.push(ws);
          ws.send(JSON.stringify({ type: "ready", workspaceId: "ws_coal", userId: "usr_1" }));
        },
        message(ws, raw) {
          const frame = JSON.parse(String(raw)) as { type?: string; channelId?: string };
          if (frame.type === "subscribe" && frame.channelId) {
            ws.send(
              JSON.stringify({ type: "subscribed", channelId: frame.channelId, epoch: "gen_1", seq: 0 }),
            );
          }
        },
      },
    });
    servers.push(server);

    const runtime = createHeadlessDesktopRuntime();
    const tray = runtime.createTray({ title: "Vanr" });
    const client = new HttpAtWorkClient({
      serverUrl: `http://127.0.0.1:${server.port}`,
      workspaceId: "ws_coal",
      getAuthHeaders: () => ({ cookie: cookieHeader }),
      realtimeWebSocket: true,
    });
    const controller = new AtWorkTrayController({
      tray,
      client,
      runnerStatus: makeRunnerStatus("running"),
      pollIntervalMs: 60_000,
    });
    controllers.push(controller);

    controller.start();
    await waitFor(() => controller.getSnapshot().status === "ok" && activeSockets.length === 1, 3_000);
    expect(tray.title).toBe("Vanr");
    const baselineRequests = activeRunsRequests;

    // Hold an empty active-runs HTTP 200 in flight while a burst of 3 `resync: true` frames arrives.
    holdNextEmptyPoll = true;
    const inflight = controller.refreshNow();
    await waitFor(() => held.started, 2_000);
    expect(activeRunsRequests).toBe(baselineRequests + 1);

    runsNow = [{ agentId: "a1", runId: "r_after_resync", status: "running", channelId: "ch_1" }];
    for (let i = 0; i < 3; i++) {
      activeSockets[0]?.send(
        JSON.stringify({
          type: "subscribed",
          channelId: `ch_resync_${i}`,
          epoch: "gen_1",
          seq: 10 + i,
          resync: true,
          reason: "evicted",
        }),
      );
    }
    await new Promise((r) => setTimeout(r, 40));

    // Release the stale empty 200 -> EXACTLY ONE coalesced follow-up refresh runs and updates tray to Vanr (1)!
    releaseHeld();
    await inflight;
    await waitFor(() => tray.title === "Vanr (1)", 2_000);
    await new Promise((r) => setTimeout(r, 40));
    expect(activeRunsRequests).toBe(baselineRequests + 2);

    // If 4401 arrives during a held poll with a queued resync follow-up, ZERO follow-up request runs.
    const beforeAuthLoss = activeRunsRequests;
    held.started = false;
    held.release = null;
    holdNextEmptyPoll = true;
    const secondPoll = controller.refreshNow();
    await waitFor(() => held.started, 2_000);
    expect(activeRunsRequests).toBe(beforeAuthLoss + 1);

    activeSockets[0]?.send(
      JSON.stringify({
        type: "subscribed",
        channelId: "ch_resync_auth",
        epoch: "gen_1",
        seq: 99,
        resync: true,
        reason: "evicted",
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    activeSockets[0]?.close(4401, "session ended");
    await waitFor(() => controller.getSnapshot().status === "auth_required", 2_000);

    releaseHeld();
    await secondPoll;
    await new Promise((r) => setTimeout(r, 40));
    expect(activeRunsRequests).toBe(beforeAuthLoss + 1);
    expect(controller.getSnapshot().status).toBe("auth_required");
    expect(controller.getSnapshot().activeAgents).toEqual([]);
    expect(tray.title).toBe("Vanr");
  });

  test("microtask realtime trigger queued from transition callback never strands pendingFollowUpRefresh", async () => {
    for (const microtaskDepth of [1, 2] as const) {
      const agents: AtWorkAgent[] = [{ id: "a1", name: "Ada", handle: "ada", archivedAt: null }];
      let currentRuns: AtWorkRun[] = [];
      let fetchCount = 0;
      const rtRef: { trigger: ((eventType: string) => void) | null } = { trigger: null };

      const runtime = createHeadlessDesktopRuntime();
      const tray = runtime.createTray({ title: "Vanr" });

      const enqueueAtDepth = (depth: number, fn: () => void) => {
        if (depth <= 1) {
          queueMicrotask(fn);
        } else {
          queueMicrotask(() => enqueueAtDepth(depth - 1, fn));
        }
      };

      const controller = new AtWorkTrayController({
        tray,
        client: {
          async fetchAtWork() {
            fetchCount++;
            return { agents, runs: [...currentRuns] };
          },
          connectEvents(signal, callbacks) {
            const onRelevant = typeof callbacks === "function" ? callbacks : callbacks.onRelevantEvent;
            rtRef.trigger = onRelevant;
            return new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        },
        runnerStatus: makeRunnerStatus("running"),
        pollIntervalMs: 60_000,
        onTransition(t) {
          if (t.started.length === 1) {
            // Switch server response to empty AND queue realtime trigger in the exact microtask boundary
            // right after poll 1 settles into Vanr (1).
            currentRuns = [];
            enqueueAtDepth(microtaskDepth, () => {
              rtRef.trigger?.("run.status_changed");
            });
          }
        },
      });
      controllers.push(controller);

      // Hydrate initial empty snapshot.
      controller.start();
      await waitFor(() => controller.getSnapshot().status === "ok" && rtRef.trigger !== null, 2_000);
      expect(tray.title).toBe("Vanr");
      const hydratedFetches = fetchCount;

      // Trigger poll 1 with active agent -> onTransition switches runs to [] and queues microtask refresh.
      currentRuns = [{ agentId: "a1", runId: "r_micro", status: "running" }];
      rtRef.trigger?.("run.status_changed");

      await waitFor(
        () => fetchCount >= hydratedFetches + 2 && controller.getSnapshot().activeAgents.length === 0,
        2_000,
      );
      expect(tray.title).toBe("Vanr");
      expect(fetchCount).toBe(hydratedFetches + 2);
      controller.stop();
    }
  });
});

type Route = (url: URL) => Response | Promise<Response>;

/** A mock Vanr server: exact-path routes, 404 for everything else, and a hit count per path. */
function serveRoutes(routes: Record<string, Route>) {
  const hits = new Map<string, number>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      hits.set(url.pathname, (hits.get(url.pathname) ?? 0) + 1);
      const route = routes[url.pathname];
      return route ? route(url) : new Response("not found", { status: 404 });
    },
  });
  return { server, hits, url: `http://127.0.0.1:${server.port}` };
}

const WS = "/api/v1/workspaces/ws_ops";
const baseRoutes: Record<string, Route> = {
  [`${WS}/agents`]: () =>
    Response.json({ agents: [{ id: "a1", name: "Ada", handle: "ada", archivedAt: null }] }),
  [`${WS}/active-runs`]: () => Response.json({ runs: [] }),
};

function decision(id: string, kind: string, sectorId: string | null) {
  return { id, kind, sectorId, title: id, summary: "", status: "pending", dueAt: null };
}

function me(role: "admin" | "member" | "owner") {
  return () =>
    Response.json({ user: { id: "usr_me", name: "Me" }, workspaces: [{ id: "ws_ops", name: "Ops", role }] });
}

const okSnapshot = (operations: AtWorkOperations | null, agents: AtWorkAgent[] = []): AtWorkSnapshot => ({
  status: "ok",
  activeAgents: agents,
  activeRuns: [],
  lastUpdatedAt: "2026-01-01T00:00:00Z",
  lastError: null,
  consecutiveFailures: 0,
  operations,
});

describe("AtWork tray: sectors, process runs and decisions", () => {
  const servers: { stop(closeActiveConnections?: boolean): void }[] = [];
  const controllers: AtWorkTrayController[] = [];

  afterEach(() => {
    while (controllers.length > 0) controllers.pop()?.stop();
    while (servers.length > 0) servers.pop()?.stop(true);
  });

  const client = (routes: Record<string, Route>) => {
    const mock = serveRoutes({ ...baseRoutes, ...routes });
    servers.push(mock.server);
    return {
      ...mock,
      client: new HttpAtWorkClient({ serverUrl: mock.url, workspaceId: "ws_ops", realtimeWebSocket: false }),
    };
  };

  test("a sector's own run, with no agent, is read and lights no agent", async () => {
    const { client: c } = client({
      [`${WS}/active-runs`]: () =>
        Response.json({
          runs: [{ agentId: null, runId: "run_sector", status: "running", channelId: "ch_ops" }],
        }),
    });
    const data = await c.fetchAtWork(new AbortController().signal);
    expect(data.runs.map((run) => [run.runId, run.agentId])).toEqual([["run_sector", null]]);
    expect(selectAgentsAtWork(data.agents, data.runs)).toEqual([]);
  });

  test("refreshes on sector, process, decision and approval events, and still on run events", () => {
    for (const type of [
      "sector.updated",
      "process.updated",
      "process.run_updated",
      "decision.updated",
      "approval.requested",
      "approval.resolved",
      "knowledge.premise_challenged",
      "run.completed",
    ]) {
      expect(isTrayRefreshEvent(type)).toBe(true);
    }
    for (const type of ["run.text_delta", "message.created", "sectors", "agent.updated"]) {
      expect(isTrayRefreshEvent(type)).toBe(false);
    }
  });

  test("an admin waits on their approvals plus every open non-approval item, sectorless ones included", async () => {
    const { client: c, hits } = client({
      [`${WS}/overview`]: () =>
        Response.json({ myApprovalQueue: 2, agents: 1, people: 3, budgetSpentPct: null }),
      "/api/v1/me": me("admin"),
      [`${WS}/decisions`]: (url) => {
        expect(url.searchParams.get("status")).toBe("open");
        expect(url.searchParams.get("limit")).toBe("100");
        return Response.json({
          decisions: [
            decision("d_appr", "action_approval", "s1"),
            decision("d1", "process_ask", "s1"),
            decision("d2", "knowledge_gap", null),
          ],
          nextCursor: null,
        });
      },
    });
    const data = await c.fetchAtWork(new AbortController().signal);
    expect(data.operations?.decisions).toEqual({ count: 4, atLeast: false });
    // Admins resolve anything: no sector membership lookups.
    expect([...hits.keys()].some((path) => path.endsWith("/members"))).toBe(false);
  });

  test("a plain member counts only items of sectors they lead; 403 on a sector's members means not a lead", async () => {
    const { client: c } = client({
      [`${WS}/overview`]: () => Response.json({ myApprovalQueue: 1 }),
      "/api/v1/me": me("member"),
      [`${WS}/decisions`]: () =>
        Response.json({
          decisions: [
            decision("d_appr", "action_approval", "s_led"),
            decision("d_led_1", "process_ask", "s_led"),
            decision("d_led_2", "desk_handoff", "s_led"),
            decision("d_member", "process_ask", "s_member"),
            decision("d_forbidden", "process_ask", "s_forbidden"),
            decision("d_none", "knowledge_gap", null),
          ],
          nextCursor: null,
        }),
      [`${WS}/sectors/s_led/members`]: () =>
        Response.json({ members: [{ userId: "usr_me", role: "lead", sectorId: "s_led" }] }),
      [`${WS}/sectors/s_member/members`]: () =>
        Response.json({ members: [{ userId: "usr_me", role: "member", sectorId: "s_member" }] }),
      [`${WS}/sectors/s_forbidden/members`]: () => new Response("forbidden", { status: 403 }),
    });
    const data = await c.fetchAtWork(new AbortController().signal);
    expect(data.operations?.decisions).toEqual({ count: 3, atLeast: false });
  });

  test("a member who leads nothing sees only their approvals, never read-only items", async () => {
    const { client: c } = client({
      [`${WS}/overview`]: () => Response.json({ myApprovalQueue: 0 }),
      "/api/v1/me": me("member"),
      [`${WS}/decisions`]: () =>
        Response.json({ decisions: [decision("d1", "process_ask", "s1")], nextCursor: null }),
      [`${WS}/sectors/s1/members`]: () =>
        Response.json({
          members: [
            { userId: "usr_me", role: "member" },
            { userId: "usr_lead", role: "lead" },
          ],
        }),
    });
    const data = await c.fetchAtWork(new AbortController().signal);
    expect(data.operations?.decisions).toEqual({ count: 0, atLeast: false });
  });

  test("a scan that stops with nextCursor still set is a lower bound", async () => {
    let pages = 0;
    const { client: c } = client({
      [`${WS}/overview`]: () => Response.json({ myApprovalQueue: 0 }),
      "/api/v1/me": me("owner"),
      [`${WS}/decisions`]: (url) => {
        pages++;
        const from = Number(url.searchParams.get("cursor") ?? "0");
        // One item the owner may resolve, one approval (skipped), and always another page.
        return Response.json({
          decisions: [
            decision(`d_${from}`, "process_ask", "s1"),
            decision(`a_${from}`, "action_approval", "s1"),
          ],
          nextCursor: String(from + 1),
        });
      },
    });
    const data = await c.fetchAtWork(new AbortController().signal);
    expect(pages).toBe(10);
    expect(data.operations?.decisions).toEqual({ count: 10, atLeast: true });
    expect(formatDecisionBadge(data.operations?.decisions)).toBe("10+");
  });

  test("an older server without the new endpoints keeps the tray working with no counts", async () => {
    const { client: c } = client({});
    const data = await c.fetchAtWork(new AbortController().signal);
    expect(data.agents).toHaveLength(1);
    expect(data.operations).toEqual({
      decisions: null,
      sectors: null,
      runningProcessRuns: null,
      processRunsTruncated: false,
    });
  });

  test("unknown role retains sectorless items as a lower bound; a failed members lookup leaves the count unknown", async () => {
    const noMe = client({
      [`${WS}/overview`]: () => Response.json({ myApprovalQueue: 2 }),
      [`${WS}/decisions`]: () =>
        Response.json({ decisions: [decision("d1", "process_ask", "s1")], nextCursor: null }),
    });
    expect((await noMe.client.fetchAtWork(new AbortController().signal)).operations?.decisions).toEqual({
      count: 2,
      atLeast: true,
    });

    // When /me fails with 0 approvals and an open sectorless item (e.g. admin's knowledge gap), the badge must
    // stay a lower bound ("…") rather than disappearing as an exact 0.
    const noMeSectorless = client({
      [`${WS}/overview`]: () => Response.json({ myApprovalQueue: 0 }),
      "/api/v1/me": () => new Response("boom", { status: 500 }),
      [`${WS}/decisions`]: () =>
        Response.json({ decisions: [decision("d_gap", "knowledge_gap", null)], nextCursor: null }),
    });
    const sectorlessOps = (await noMeSectorless.client.fetchAtWork(new AbortController().signal)).operations;
    expect(sectorlessOps?.decisions).toEqual({ count: 0, atLeast: true });
    expect(formatDecisionBadge(sectorlessOps?.decisions)).toBe("…");

    const brokenMembers = client({
      [`${WS}/overview`]: () => Response.json({ myApprovalQueue: 2 }),
      "/api/v1/me": me("member"),
      [`${WS}/decisions`]: () =>
        Response.json({ decisions: [decision("d1", "process_ask", "s1")], nextCursor: null }),
      [`${WS}/sectors/s1/members`]: () => new Response("boom", { status: 500 }),
    });
    expect(
      (await brokenMembers.client.fetchAtWork(new AbortController().signal)).operations?.decisions,
    ).toBeNull();
  });

  test("a 401 on any new endpoint still ends the session", async () => {
    const cases: Record<string, () => Response>[] = [
      { [`${WS}/overview`]: () => new Response("unauthorized", { status: 401 }) },
      { "/api/v1/me": () => new Response("unauthorized", { status: 401 }) },
      {
        [`${WS}/overview`]: () => Response.json({ myApprovalQueue: 0 }),
        "/api/v1/me": me("member"),
        [`${WS}/decisions`]: () => new Response("unauthorized", { status: 401 }),
      },
      {
        [`${WS}/overview`]: () => Response.json({ myApprovalQueue: 0 }),
        "/api/v1/me": me("member"),
        [`${WS}/decisions`]: () =>
          Response.json({ decisions: [decision("d1", "process_ask", "s1")], nextCursor: null }),
        [`${WS}/sectors/s1/members`]: () => new Response("unauthorized", { status: 401 }),
      },
      { [`${WS}/sectors`]: () => new Response("unauthorized", { status: 401 }) },
      { [`${WS}/processes`]: () => new Response("unauthorized", { status: 401 }) },
      {
        [`${WS}/sectors`]: () =>
          Response.json({ sectors: [{ id: "s1", name: "Sales", status: "active", archivedAt: null }] }),
        [`${WS}/processes`]: () =>
          Response.json({ processes: [{ id: "p1", sectorId: "s1", status: "active" }] }),
        [`${WS}/processes/p1/runs`]: () => new Response("unauthorized", { status: 401 }),
      },
    ];
    for (const routes of cases) {
      const { client: c } = client(routes);
      await expect(c.fetchAtWork(new AbortController().signal)).rejects.toMatchObject({
        name: "AtWorkClientError",
        code: "auth_required",
      });
    }
  });

  test("rejects server-supplied path-traversal sector or process ids and aborts sibling chains when a poll fails", async () => {
    const { client: badIds, hits } = client({
      [`${WS}/sectors`]: () =>
        Response.json({ sectors: [{ id: "..", name: "Bad", status: "active", archivedAt: null }] }),
      [`${WS}/processes`]: () =>
        Response.json({ processes: [{ id: "..", sectorId: "s1", status: "active" }] }),
    });
    const badData = await badIds.fetchAtWork(new AbortController().signal);
    expect(badData.operations?.sectors).toBeNull();
    expect(badData.operations?.runningProcessRuns).toBeNull();
    expect(hits.has(`${WS}/processes/../runs`)).toBe(false);

    let siblingAborted = false;
    const mock = serveRoutes({});
    servers.push(mock.server);
    const c = new HttpAtWorkClient({
      serverUrl: mock.url,
      workspaceId: "ws_ops",
      fetch: async (url, init) => {
        const path = new URL(url).pathname;
        if (path === `${WS}/agents`) return new Response("boom", { status: 500 });
        if (path === `${WS}/active-runs`) return Response.json({ runs: [] });
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            siblingAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    });
    await expect(c.fetchAtWork(new AbortController().signal)).rejects.toMatchObject({ code: "http_error" });
    expect(siblingAborted).toBe(true);
  });

  test("lists live sectors and counts all non-terminal process runs of active processes in active sectors", async () => {
    const requestedStatuses = new Set<string>();
    const { client: c, hits } = client({
      [`${WS}/sectors`]: () =>
        Response.json({
          sectors: [
            { id: "s_sales", name: "Sales", status: "active", archivedAt: null, pausedAt: null },
            {
              id: "s_fin",
              name: "Finance",
              status: "paused",
              archivedAt: null,
              pausedAt: "2026-01-01T00:00:00Z",
            },
            {
              id: "s_old",
              name: "Old",
              status: "active",
              archivedAt: "2026-01-01T00:00:00Z",
              pausedAt: null,
            },
          ],
        }),
      [`${WS}/processes`]: () =>
        Response.json({
          processes: [
            { id: "p_quote", sectorId: "s_sales", status: "active" },
            { id: "p_draft", sectorId: "s_sales", status: "draft" },
            { id: "p_close", sectorId: "s_fin", status: "active" },
          ],
        }),
      [`${WS}/processes/p_quote/runs`]: (url) => {
        const status = url.searchParams.get("status") ?? "";
        requestedStatuses.add(status);
        const byStatus: Record<string, { id: string; sectorId: string; status: string }[]> = {
          queued: [{ id: "pr_q", sectorId: "s_sales", status: "queued" }],
          running: [
            { id: "pr_r", sectorId: "s_sales", status: "running" },
            // Same id as queued (transitioned mid-poll): counted once.
            { id: "pr_q", sectorId: "s_sales", status: "running" },
          ],
          waiting: [{ id: "pr_w", sectorId: "s_sales", status: "waiting" }],
          paused: [
            { id: "pr_p", sectorId: "s_sales", status: "paused" },
            { id: "pr_done", sectorId: "s_sales", status: "succeeded" },
          ],
        };
        return Response.json({ runs: byStatus[status] ?? [], nextCursor: null });
      },
    });
    const data = await c.fetchAtWork(new AbortController().signal);
    expect([...requestedStatuses].sort()).toEqual(["paused", "queued", "running", "waiting"]);
    expect(data.operations?.sectors).toEqual([
      { id: "s_sales", name: "Sales", status: "active", runningProcessRuns: 4 },
      { id: "s_fin", name: "Finance", status: "paused", runningProcessRuns: 0 },
    ]);
    expect(data.operations?.runningProcessRuns).toBe(4);
    expect(data.operations?.processRunsTruncated).toBe(false);
    // Drafts and processes of paused sectors are not scanned.
    expect(hits.has(`${WS}/processes/p_draft/runs`)).toBe(false);
    expect(hits.has(`${WS}/processes/p_close/runs`)).toBe(false);
  });

  test("marks incomplete or unavailable process run scans per sector and in the tray menu", async () => {
    // 11 eligible processes: the 11th belongs to s_overflow and goes unscanned -> 0+ process runs + shortcut.
    const processes = Array.from({ length: 10 }, (_, idx) => ({
      id: `p_${idx}`,
      sectorId: "s_base",
      status: "active",
    }));
    processes.push({ id: "p_10", sectorId: "s_overflow", status: "active" });
    const overflowRoutes: Record<string, (url: URL) => Response> = {
      [`${WS}/sectors`]: () =>
        Response.json({
          sectors: [
            { id: "s_base", name: "Base", status: "active", archivedAt: null },
            { id: "s_overflow", name: "Overflow", status: "active", archivedAt: null },
          ],
        }),
      [`${WS}/processes`]: () => Response.json({ processes }),
    };
    for (let i = 0; i < 10; i++) {
      overflowRoutes[`${WS}/processes/p_${i}/runs`] = (url) =>
        Response.json({
          runs:
            i === 0 && url.searchParams.get("status") === "running"
              ? [{ id: "pr_1", sectorId: "s_base", status: "running" }]
              : [],
          nextCursor: i === 0 && url.searchParams.get("status") === "running" ? "cur_more" : null,
        });
    }
    const overflow = await client(overflowRoutes).client.fetchAtWork(new AbortController().signal);
    expect(overflow.operations?.runningProcessRuns).toBe(1);
    expect(overflow.operations?.processRunsTruncated).toBe(true);
    expect(overflow.operations?.sectors).toEqual([
      { id: "s_base", name: "Base", status: "active", runningProcessRuns: 1, processRunsTruncated: true },
      {
        id: "s_overflow",
        name: "Overflow",
        status: "active",
        runningProcessRuns: 0,
        processRunsTruncated: true,
      },
    ]);
    const overflowPres = buildTrayPresentation(
      okSnapshot(overflow.operations ?? null),
      makeRunnerStatus("running"),
      {
        notificationsEnabled: true,
      },
    );
    const overflowMenu = new Map(
      overflowPres.menu.flatMap((item) => (item.type === "divider" ? [] : [[item.id, item]])),
    );
    expect(overflowMenu.get("sectors.open")?.label).toBe("Sectors: 2 active · 1+ process runs");
    expect(overflowMenu.get("sector:s_base")?.label).toBe("▶ Base: 1+ process runs");
    expect(overflowMenu.get("sector:s_overflow")?.label).toBe("▶ Overflow: 0+ process runs");

    // Failed process list leaves active sector counts null (unavailable), never 0.
    const failedProcesses = await client({
      [`${WS}/sectors`]: () =>
        Response.json({
          sectors: [
            { id: "s_ops", name: "Ops", status: "active", archivedAt: null },
            { id: "s_fin", name: "Finance", status: "paused", archivedAt: null },
          ],
        }),
      [`${WS}/processes`]: () => new Response("boom", { status: 500 }),
    }).client.fetchAtWork(new AbortController().signal);
    expect(failedProcesses.operations?.runningProcessRuns).toBeNull();
    expect(failedProcesses.operations?.sectors).toEqual([
      { id: "s_ops", name: "Ops", status: "active", runningProcessRuns: null },
      { id: "s_fin", name: "Finance", status: "paused", runningProcessRuns: 0 },
    ]);
    const unavailablePres = buildTrayPresentation(
      okSnapshot(failedProcesses.operations ?? null),
      makeRunnerStatus("running"),
      { notificationsEnabled: true },
    );
    expect(unavailablePres.tooltip).toContain("process runs unavailable");
    const unavailableMenu = new Map(
      unavailablePres.menu.flatMap((item) => (item.type === "divider" ? [] : [[item.id, item]])),
    );
    expect(unavailableMenu.get("sectors.open")?.label).toBe(
      "Sectors: 1 active · 1 paused · process runs unavailable",
    );
    expect(unavailableMenu.get("sector:s_ops")?.label).toBe("▶ Ops: process runs unavailable");
    expect(unavailableMenu.get("sector:s_fin")?.label).toBe("⏸ Finance (paused)");
  });

  test("presents decisions, paused sectors and process runs in title, tooltip and menu", () => {
    const operations: AtWorkOperations = {
      decisions: { count: 3, atLeast: false },
      sectors: [
        { id: "s_sales", name: "Sales", status: "active", runningProcessRuns: 2 },
        { id: "s_fin", name: "Finance", status: "paused", runningProcessRuns: 0 },
        { id: "s_quiet", name: "Quiet", status: "active", runningProcessRuns: 0 },
      ],
      runningProcessRuns: 2,
      processRunsTruncated: false,
    };
    const ada: AtWorkAgent = { id: "a1", name: "Ada", handle: "ada", archivedAt: null };
    const pres = buildTrayPresentation(okSnapshot(operations, [ada]), makeRunnerStatus("running"), {
      notificationsEnabled: true,
    });
    expect(pres.title).toBe("Vanr (1) · 3 to decide");
    expect(pres.tooltip).toContain("Decisions: 3, 1 sector paused, 2 process runs");
    expect(pres.tooltip).toContain("Runner: running");
    const byId = new Map(pres.menu.flatMap((item) => (item.type === "divider" ? [] : [[item.id, item]])));
    expect(byId.get("decisions.open")?.label).toBe("Decisions (3) · 1 sector paused");
    expect(byId.get("sectors.open")?.label).toBe("Sectors: 2 active · 1 paused · 2 process runs");
    expect(byId.get("sector:s_fin")?.label).toBe("⏸ Finance (paused)");
    expect(byId.get("sector:s_sales")?.label).toBe("▶ Sales: 2 process runs");
    expect(byId.has("sector:s_quiet")).toBe(false);
    for (const id of [
      "agent:a1",
      "window.open",
      "window.quick_open",
      "app.setup",
      "runner.pause",
      "app.quit",
    ]) {
      expect(byId.has(id)).toBe(true);
    }

    const zero = buildTrayPresentation(
      okSnapshot({ ...operations, decisions: { count: 0, atLeast: false }, sectors: [] }),
      makeRunnerStatus("stopped"),
      { notificationsEnabled: true },
    );
    expect(zero.title).toBe("Vanr");
    const zeroDecisions = zero.menu.find((item) => item.type !== "divider" && item.id === "decisions.open");
    expect(zeroDecisions?.type === "normal" && zeroDecisions.label).toBe("Decisions");

    // Signed out: no stale counts.
    const signedOut = buildTrayPresentation(
      { ...okSnapshot(operations), status: "auth_required" },
      makeRunnerStatus("running"),
      { notificationsEnabled: true },
    );
    expect(signedOut.title).toBe("Vanr");
    expect(signedOut.menu.some((item) => item.type !== "divider" && item.id.startsWith("sector:"))).toBe(
      false,
    );
  });

  test("decision badge matches the web rail", () => {
    expect(formatDecisionBadge(null)).toBeNull();
    expect(formatDecisionBadge({ count: 0, atLeast: false })).toBeNull();
    expect(formatDecisionBadge({ count: 0, atLeast: true })).toBe("…");
    expect(formatDecisionBadge({ count: 7, atLeast: false })).toBe("7");
    expect(formatDecisionBadge({ count: 7, atLeast: true })).toBe("7+");
    expect(formatDecisionBadge({ count: 150, atLeast: false })).toBe("99+");
  });

  test("WebSocket sector, process, decision and approval frames refresh the tray immediately", async () => {
    let approvals = 0;
    let overviewHits = 0;
    const sockets: Bun.ServerWebSocket<undefined>[] = [];
    const server = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === "/api/v1/realtime") {
          if (srv.upgrade(req)) return undefined;
          return new Response("upgrade required", { status: 426 });
        }
        if (url.pathname === `${WS}/overview`) {
          overviewHits++;
          return Response.json({ myApprovalQueue: approvals });
        }
        if (url.pathname === "/api/v1/me") return me("admin")();
        if (url.pathname === `${WS}/decisions`) return Response.json({ decisions: [], nextCursor: null });
        const route = baseRoutes[url.pathname];
        return route ? route(url) : new Response("not found", { status: 404 });
      },
      websocket: {
        open(ws) {
          sockets.push(ws);
          ws.send(JSON.stringify({ type: "ready", workspaceId: "ws_ops", userId: "usr_me" }));
        },
        message() {},
      },
    });
    servers.push(server);

    const runtime = createHeadlessDesktopRuntime();
    const tray = runtime.createTray({ title: "Vanr" });
    const controller = new AtWorkTrayController({
      tray,
      client: new HttpAtWorkClient({
        serverUrl: `http://127.0.0.1:${server.port}`,
        workspaceId: "ws_ops",
        realtimeWebSocket: true,
      }),
      runnerStatus: makeRunnerStatus("running"),
      pollIntervalMs: 60_000,
    });
    controllers.push(controller);
    controller.start();
    await waitFor(() => controller.getSnapshot().status === "ok" && sockets.length === 1);
    expect(tray.title).toBe("Vanr");

    const frames = [
      { type: "event", scope: "workspace", event: { type: "sector.updated", sectorId: "s1" } },
      { type: "event", scope: "user", event: { type: "process.run_updated", processId: "p1", runId: "r1" } },
      { type: "event", scope: "user", event: { type: "decision.updated", decisionId: "d1", sectorId: null } },
      { type: "event", scope: "user", event: { type: "approval.requested", approval: { id: "ap1" } } },
    ];
    for (const [index, frame] of frames.entries()) {
      approvals = index + 1;
      const before = overviewHits;
      sockets[0]?.send(JSON.stringify(frame));
      await waitFor(() => overviewHits > before && tray.title === `Vanr · ${index + 1} to decide`, 2_000);
    }
    expect(controller.getSnapshot().operations?.decisions).toEqual({ count: 4, atLeast: false });
  });

  test("SSE sector and decision events refresh the tray immediately", async () => {
    let approvals = 0;
    let sseCalls = 0;
    const encoder = new TextEncoder();
    const stream: { ctrl: ReadableStreamDefaultController<Uint8Array> | null } = { ctrl: null };
    const { client: c } = (() => {
      const mock = serveRoutes({
        ...baseRoutes,
        [`${WS}/overview`]: () => Response.json({ myApprovalQueue: approvals }),
        "/api/v1/me": me("admin"),
        [`${WS}/decisions`]: () => Response.json({ decisions: [], nextCursor: null }),
        [`${WS}/events`]: () => {
          sseCalls++;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl) {
                stream.ctrl = ctrl;
                ctrl.enqueue(encoder.encode(": hello\n\n"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      servers.push(mock.server);
      return {
        client: new HttpAtWorkClient({
          serverUrl: mock.url,
          workspaceId: "ws_ops",
          ssePath: `${WS}/events`,
        }),
      };
    })();

    const runtime = createHeadlessDesktopRuntime();
    const tray = runtime.createTray({ title: "Vanr" });
    const controller = new AtWorkTrayController({
      tray,
      client: c,
      runnerStatus: makeRunnerStatus("running"),
      pollIntervalMs: 60_000,
    });
    controllers.push(controller);
    controller.start();
    await waitFor(() => controller.getSnapshot().status === "ok" && sseCalls === 1 && stream.ctrl !== null);

    approvals = 1;
    stream.ctrl?.enqueue(encoder.encode('event: sector.updated\ndata: {"sectorId":"s1"}\n\n'));
    await waitFor(() => tray.title === "Vanr · 1 to decide", 2_000);

    approvals = 2;
    stream.ctrl?.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({ type: "event", event: { type: "decision.updated", decisionId: "d1" } })}\n\n`,
      ),
    );
    await waitFor(() => tray.title === "Vanr · 2 to decide", 2_000);
  });
});
