import { afterEach, describe, expect, test } from "bun:test";
import {
  type AtWorkAgent,
  AtWorkClientError,
  type AtWorkRun,
  type AtWorkTransition,
  AtWorkTrayController,
  buildTrayPresentation,
  HttpAtWorkClient,
  selectAgentsAtWork,
} from "./at-work-tray.ts";
import { createHeadlessDesktopRuntime } from "./electrobun-adapter.ts";
import { NotificationBridge } from "./notifications.ts";
import type { RunnerStatus } from "./runner-supervisor.ts";

function makeRunnerStatus(state: RunnerStatus["state"]): RunnerStatus {
  return {
    state,
    paired: state !== "unpaired",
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

  test("buildTrayPresentation maps active agents, overflow, errors, and runner controls cleanly", () => {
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
      makeRunnerStatus("running"),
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
    expect(ids).toContain("window.open");
    expect(ids).toContain("window.quick_open");
    expect(ids).toContain("runner.stop");
    expect(ids).toContain("runner.restart");
    expect(ids).toContain("notifications.toggle");
    expect(ids).toContain("app.quit");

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
    expect(unpairedPres.title).toBe("Vanr");
    const unpairedIds = unpairedPres.menu.map((item) => (item.type === "divider" ? "---" : item.id));
    expect(unpairedIds).toContain("runner.pair");
    expect(unpairedIds).not.toContain("runner.start");
    expect(unpairedIds).not.toContain("runner.stop");
  });

  test("live local HTTP mock server: polls AtWork, triggers transition notifications, backs off on 500, and reacts to SSE", async () => {
    const authHeaderVal = ["Bearer", ["tray", "sess", "demo"].join("_")].join(" ");
    let mode: "initial" | "finished" | "error500" | "recovered" = "initial";
    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const seenAuth: string[] = [];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        seenAuth.push(req.headers.get("authorization") ?? "");

        if (url.pathname === "/api/v1/workspaces/ws_1/events") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseController = controller;
              controller.enqueue(new TextEncoder().encode(": connected\n\n"));
            },
          });
          return new Response(stream, {
            headers: { "content-type": "text/event-stream" },
          });
        }

        if (mode === "error500") {
          return new Response("upstream down", { status: 500 });
        }

        if (url.pathname === "/api/v1/workspaces/ws_1/agents") {
          return Response.json({
            agents: [
              { id: "a1", name: "Ada", handle: "ada", archivedAt: null },
              { id: "a2", name: "Old", handle: "old", archivedAt: "2026-01-01T00:00:00Z" },
              { id: "a3", name: "Grace", handle: "grace", archivedAt: null },
            ],
          });
        }

        if (url.pathname === "/api/v1/workspaces/ws_1/active-runs") {
          if (mode === "initial") {
            return Response.json({
              runs: [
                { agentId: "a1", runId: "r1", status: "running" },
                { agentId: "a2", runId: "r2", status: "running" },
              ],
            });
          }
          if (mode === "finished") {
            return Response.json({ runs: [] });
          }
          return Response.json({
            runs: [{ agentId: "a3", runId: "r3", status: "running" }],
          });
        }

        return new Response("not found", { status: 404 });
      },
    });
    servers.push(server);

    const runtime = createHeadlessDesktopRuntime();
    const tray = runtime.createTray({ title: "Vanr" });
    const notifications = new NotificationBridge(runtime.notifications, { dedupeWindowMs: 1_000 });
    const transitions: AtWorkTransition[] = [];

    const client = new HttpAtWorkClient({
      serverUrl: `http://127.0.0.1:${server.port}`,
      workspaceId: "ws_1",
      getAuthHeaders: () => ({ authorization: authHeaderVal }),
      ssePath: "/api/v1/workspaces/ws_1/events",
    });

    const controller = new AtWorkTrayController({
      tray,
      client,
      runnerStatus: makeRunnerStatus("running"),
      pollIntervalMs: 60_000,
      maxBackoffMs: 120_000,
      notifications,
      onTransition: (t) => transitions.push(t),
      random: () => 0.5,
    });
    controllers.push(controller);

    controller.start();
    await waitFor(() => controller.getSnapshot().status === "ok");

    // Hydration: Ada active (archived "Old" excluded), zero startup notification spam.
    expect(tray.title).toBe("Vanr (1)");
    expect(controller.getSnapshot().activeAgents.map((a) => a.id)).toEqual(["a1"]);
    expect(runtime.notificationsShown).toHaveLength(0);
    expect(seenAuth.every((h) => h === authHeaderVal)).toBe(true);

    // Push SSE run.completed event after mode flips to finished -> triggers immediate refresh + notification.
    mode = "finished";
    await waitFor(() => sseController !== null);
    if (!sseController) throw new Error("SSE controller was not initialized");
    (sseController as ReadableStreamDefaultController<Uint8Array>).enqueue(
      new TextEncoder().encode("event: run.completed\ndata: {}\n\n"),
    );

    await waitFor(() => controller.getSnapshot().activeAgents.length === 0);
    expect(tray.title).toBe("Vanr");
    expect(transitions).toHaveLength(1);
    expect(transitions[0]?.finished.map((a) => a.id)).toEqual(["a1"]);
    expect(runtime.notificationsShown).toHaveLength(1);
    expect(runtime.notificationsShown[0]?.title).toBe("Ada finished working");

    // Transient 500 error marks degraded & increments consecutiveFailures.
    mode = "error500";
    await controller.refreshNow();
    expect(controller.getSnapshot().status).toBe("degraded");
    expect(controller.getSnapshot().consecutiveFailures).toBe(1);
    expect(tray.tooltip).toContain("Offline (retrying)");

    // Recovery resets failures and updates active agents.
    mode = "recovered";
    await controller.refreshNow();
    expect(controller.getSnapshot().status).toBe("ok");
    expect(controller.getSnapshot().consecutiveFailures).toBe(0);
    expect(controller.getSnapshot().activeAgents.map((a) => a.id)).toEqual(["a3"]);
    expect(tray.title).toBe("Vanr (1)");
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

    // Redirect rejected without following.
    const redirectClient = new HttpAtWorkClient({ serverUrl: base, workspaceId: "ws_redirect" });
    await expect(redirectClient.fetchAtWork(new AbortController().signal)).rejects.toMatchObject({
      name: "AtWorkClientError",
      code: "cross_origin",
    });

    // Oversized streaming body rejected.
    const hugeClient = new HttpAtWorkClient({
      serverUrl: base,
      workspaceId: "ws_huge",
      maxResponseBytes: 2_048,
    });
    await expect(hugeClient.fetchAtWork(new AbortController().signal)).rejects.toMatchObject({
      name: "AtWorkClientError",
      code: "response_too_large",
    });

    // 401 maps to auth_required.
    const unauthClient = new HttpAtWorkClient({ serverUrl: base, workspaceId: "ws_unauth" });
    let unauthErr: unknown;
    try {
      await unauthClient.fetchAtWork(new AbortController().signal);
    } catch (e) {
      unauthErr = e;
    }
    expect(unauthErr).toBeInstanceOf(AtWorkClientError);
    expect((unauthErr as AtWorkClientError).code).toBe("auth_required");

    // stop() immediately aborts in-flight HTTP request via AbortController.
    const runtime = createHeadlessDesktopRuntime();
    const tray = runtime.createTray({ title: "Vanr" });
    const slowClient = new HttpAtWorkClient({
      serverUrl: base,
      workspaceId: "ws_slow",
      requestTimeoutMs: 10_000,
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
