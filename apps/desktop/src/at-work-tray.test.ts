import { afterEach, describe, expect, test } from "bun:test";
import {
  type AtWorkAgent,
  AtWorkClientError,
  type AtWorkRun,
  type AtWorkTransition,
  AtWorkTrayController,
  buildRealtimeWebSocketUrl,
  buildTrayPresentation,
  formatCookieHeader,
  HttpAtWorkClient,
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

  test("buildTrayPresentation maps active agents, overflow, Pause/Resume runner controls, and Setup action", () => {
    const activeAgents: AtWorkAgent[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `a_${idx + 1}`,
      name: `Agent ${idx + 1}`,
      handle: `agent${idx + 1}`,
      archivedAt: null,
    }));

    const pres = buildTrayPresentation(
      {
        status: "ok",
        activeAgents,
        activeRuns: [],
        lastUpdatedAt: "2026-01-01T00:00:00Z",
        lastError: null,
        consecutiveFailures: 0,
      },
      makeRunnerStatus("running", false),
      { notificationsEnabled: true },
    );

    expect(pres.title).toBe("Vanr (10)");
    expect(pres.tooltip).toContain("10 agents at work: Agent 1, Agent 2, Agent 3 +7 more");
    expect(pres.tooltip).toContain("Runner: running");
    const ids = pres.menu.map((item) => (item.type === "divider" ? "---" : item.id));
    expect(ids).toContain("agent:a_1");
    expect(ids).toContain("agent:a_8");
    expect(ids).not.toContain("agent:a_9");
    expect(ids).toContain("status.at_work_overflow");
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
});
