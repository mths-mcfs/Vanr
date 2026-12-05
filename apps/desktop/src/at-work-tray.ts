// Live AtWork system tray controller.
// Fetches workspace agents + active runs matching `apps/web/src/frame/at-work.ts` semantics
// (non-archived agents with active runs) over a strict-origin, size-bounded, abortable HTTP/SSE
// client with exponential backoff, maps live state to native tray presentation, and notifies on
// agent work transitions.
import type { Agent, WorkingRun } from "@vanr/contract";
import { PRODUCT } from "@vanr/product";
import { z } from "zod";
import { isSameTrustedOrigin, validateServerUrl } from "./config.ts";
import type { DesktopTray, TrayMenuItem } from "./electrobun-adapter.ts";
import { sanitizeLogLine } from "./log-buffer.ts";
import type { NotificationBridge } from "./notifications.ts";
import { computeCrashBackoffMs, type RunnerStatus } from "./runner-supervisor.ts";

export type AtWorkAgent = Pick<Agent, "id" | "name" | "handle" | "archivedAt">;
export type AtWorkRun = Pick<WorkingRun, "agentId" | "runId" | "status"> & {
  readonly channelId?: string;
  readonly what?: string;
  readonly startedAt?: string;
  readonly threadId?: string | null;
};

export interface AtWorkData {
  readonly agents: readonly AtWorkAgent[];
  readonly runs: readonly AtWorkRun[];
}

export type AtWorkStatusKind = "idle" | "ok" | "degraded" | "auth_required";

export interface AtWorkSnapshot {
  readonly status: AtWorkStatusKind;
  readonly activeAgents: readonly AtWorkAgent[];
  readonly activeRuns: readonly AtWorkRun[];
  readonly lastUpdatedAt: string | null;
  readonly lastError: string | null;
  readonly consecutiveFailures: number;
}

export interface AtWorkTransition {
  readonly started: readonly AtWorkAgent[];
  readonly finished: readonly AtWorkAgent[];
  readonly active: readonly AtWorkAgent[];
}

export interface TrayPresentation {
  readonly title: string;
  readonly tooltip: string;
  readonly menu: readonly TrayMenuItem[];
}

export type AtWorkFetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface AtWorkClient {
  fetchAtWork(signal: AbortSignal): Promise<AtWorkData>;
  connectEvents?(signal: AbortSignal, onRelevantEvent: (eventType: string) => void): Promise<void>;
}

export type AtWorkClientErrorCode =
  | "invalid_config"
  | "cross_origin"
  | "response_too_large"
  | "auth_required"
  | "http_error"
  | "invalid_payload"
  | "aborted"
  | "network";

export class AtWorkClientError extends Error {
  constructor(
    readonly code: AtWorkClientErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "AtWorkClientError";
  }
}

export interface HttpAtWorkClientOptions {
  readonly serverUrl: string;
  readonly workspaceId: string;
  readonly getAuthHeaders?: () => Record<string, string>;
  readonly fetch?: AtWorkFetchLike;
  readonly maxResponseBytes?: number;
  readonly requestTimeoutMs?: number;
  /** Optional relative SSE path (same origin) to trigger immediate tray refreshes on run events. */
  readonly ssePath?: string;
}

export interface AtWorkTrayControllerOptions {
  readonly tray: DesktopTray;
  readonly client: AtWorkClient | null;
  readonly runnerStatus: RunnerStatus;
  readonly notificationsEnabled?: boolean;
  readonly pollIntervalMs?: number;
  readonly maxBackoffMs?: number;
  readonly notifications?: NotificationBridge;
  readonly onTransition?: (transition: AtWorkTransition) => void;
  readonly random?: () => number;
  readonly now?: () => number;
}

export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_TRAY_POLL_MS = 15_000;
export const DEFAULT_TRAY_MAX_BACKOFF_MS = 120_000;

const MAX_TRAY_AGENT_ITEMS = 8;
const MAX_SSE_LINE_BYTES = 64 * 1024;
const RELEVANT_SSE_EVENTS: ReadonlySet<string> = new Set([
  "run.status_changed",
  "run.completed",
  "run.idle",
  "run.stopped",
]);

const workspaceIdRe = /^[a-zA-Z0-9_-]{1,128}$/;

const agentsPayloadSchema = z.object({
  agents: z.array(
    z
      .object({
        id: z.string().min(1),
        name: z.string(),
        handle: z.string(),
        archivedAt: z.string().nullable(),
      })
      .passthrough(),
  ),
});

const activeRunsPayloadSchema = z.object({
  runs: z.array(
    z
      .object({
        agentId: z.string().min(1),
        runId: z.string().min(1),
        status: z.string(),
        channelId: z.string().optional(),
        what: z.string().optional(),
        startedAt: z.string().optional(),
        threadId: z.string().nullable().optional(),
      })
      .passthrough(),
  ),
});

/**
 * Computes active agents matching `apps/web/src/frame/at-work.ts`:
 * agents that have at least one active run, in agent list order, excluding archived agents.
 */
export function selectAgentsAtWork<T extends AtWorkAgent>(
  agents: readonly T[],
  runs: readonly AtWorkRun[],
): T[] {
  const busy = new Set(runs.map((run) => run.agentId));
  return agents.filter((agent) => busy.has(agent.id) && agent.archivedAt === null);
}

/** Reads an HTTP response body as UTF-8 while enforcing a strict upper byte bound. */
async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const parsedLength = Number(declared);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new AtWorkClientError(
        "response_too_large",
        `Response content-length ${parsedLength} exceeds limit of ${maxBytes} bytes`,
        response.status,
      );
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new AtWorkClientError(
        "response_too_large",
        `Response body exceeds limit of ${maxBytes} bytes`,
        response.status,
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("response_too_large").catch(() => {});
        throw new AtWorkClientError(
          "response_too_large",
          `Response stream exceeded limit of ${maxBytes} bytes`,
          response.status,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function combineAbortSignals(
  external: AbortSignal,
  timeoutMs: number,
): {
  signal: AbortSignal;
  cleanup: () => void;
  wasTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(external.reason);
  };
  if (external.aborted) {
    controller.abort(external.reason);
  } else {
    external.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("request_timeout"));
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    wasTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      external.removeEventListener("abort", onExternalAbort);
    },
  };
}

/**
 * Strict-origin, size-bounded HTTP/SSE client for Vanr workspace `listAgents` + `listActiveRuns`.
 * Refuses cross-origin requests and redirects (`redirect: "manual"`) so credentials never leak.
 */
export class HttpAtWorkClient implements AtWorkClient {
  readonly serverUrl: string;
  readonly workspaceId: string;
  private readonly getAuthHeaders?: () => Record<string, string>;
  private readonly doFetch: AtWorkFetchLike;
  private readonly maxResponseBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly ssePath?: string;

  constructor(options: HttpAtWorkClientOptions) {
    this.serverUrl = validateServerUrl(options.serverUrl);
    if (!workspaceIdRe.test(options.workspaceId)) {
      throw new AtWorkClientError("invalid_config", "Workspace ID is missing or invalid");
    }
    this.workspaceId = options.workspaceId;
    this.getAuthHeaders = options.getAuthHeaders;
    this.doFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.maxResponseBytes = Math.max(1_024, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
    this.requestTimeoutMs = Math.max(100, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    if (options.ssePath !== undefined) {
      if (!options.ssePath.startsWith("/") || options.ssePath.startsWith("//")) {
        throw new AtWorkClientError("cross_origin", "SSE path must be a same-origin relative path");
      }
      this.ssePath = options.ssePath;
    }
  }

  async fetchAtWork(signal: AbortSignal): Promise<AtWorkData> {
    const ws = encodeURIComponent(this.workspaceId);
    const [agentsRaw, runsRaw] = await Promise.all([
      this.getJson(`/api/v1/workspaces/${ws}/agents`, signal),
      this.getJson(`/api/v1/workspaces/${ws}/active-runs`, signal),
    ]);

    const parsedAgents = agentsPayloadSchema.safeParse(agentsRaw);
    if (!parsedAgents.success) {
      throw new AtWorkClientError("invalid_payload", "Invalid agents response payload");
    }
    const parsedRuns = activeRunsPayloadSchema.safeParse(runsRaw);
    if (!parsedRuns.success) {
      throw new AtWorkClientError("invalid_payload", "Invalid active-runs response payload");
    }

    return {
      agents: parsedAgents.data.agents,
      runs: parsedRuns.data.runs,
    };
  }

  async connectEvents(signal: AbortSignal, onRelevantEvent: (eventType: string) => void): Promise<void> {
    if (!this.ssePath) return;
    const url = this.buildSameOriginUrl(this.ssePath);
    const headers: Record<string, string> = {
      accept: "text/event-stream",
      ...this.getAuthHeaders?.(),
    };

    const res = await this.doFetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal,
    });

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new AtWorkClientError("cross_origin", "Refused redirect on SSE endpoint", res.status);
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new AtWorkClientError("auth_required", `SSE authentication failed (${res.status})`, res.status);
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let currentEvent = "message";

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        if (buffer.length > MAX_SSE_LINE_BYTES) {
          throw new AtWorkClientError("response_too_large", "SSE buffer exceeded line limit");
        }
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line === "") {
            if (RELEVANT_SSE_EVENTS.has(currentEvent)) {
              onRelevantEvent(currentEvent);
            }
            currentEvent = "message";
          } else if (line.startsWith("event:")) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            const payload = line.slice(5).trim();
            if (currentEvent === "message" && payload.startsWith("{")) {
              try {
                const parsed = JSON.parse(payload) as { type?: unknown; event?: unknown };
                const kind =
                  typeof parsed.type === "string"
                    ? parsed.type
                    : typeof parsed.event === "string"
                      ? parsed.event
                      : null;
                if (kind && RELEVANT_SSE_EVENTS.has(kind)) {
                  currentEvent = kind;
                }
              } catch {
                // Ignore non-JSON SSE data frames.
              }
            }
          }
          nl = buffer.indexOf("\n");
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  private buildSameOriginUrl(path: string): string {
    const candidate = `${this.serverUrl}${path}`;
    if (!isSameTrustedOrigin(candidate, this.serverUrl)) {
      throw new AtWorkClientError("cross_origin", "Refused request outside configured server origin");
    }
    return candidate;
  }

  private async getJson(path: string, externalSignal: AbortSignal): Promise<unknown> {
    const url = this.buildSameOriginUrl(path);
    const { signal, cleanup, wasTimeout } = combineAbortSignals(externalSignal, this.requestTimeoutMs);
    const headers: Record<string, string> = {
      accept: "application/json",
      ...this.getAuthHeaders?.(),
    };

    try {
      const response = await this.doFetch(url, {
        method: "GET",
        headers,
        redirect: "manual",
        signal,
      });

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        throw new AtWorkClientError(
          "cross_origin",
          `Refused redirect (${response.status}) from server`,
          response.status,
        );
      }

      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        throw new AtWorkClientError(
          "auth_required",
          `Authentication required (${response.status})`,
          response.status,
        );
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new AtWorkClientError(
          "http_error",
          `Server responded with HTTP ${response.status}`,
          response.status,
        );
      }

      const text = await readBoundedText(response, this.maxResponseBytes);
      try {
        return JSON.parse(text);
      } catch {
        throw new AtWorkClientError("invalid_payload", "Server response was not valid JSON", response.status);
      }
    } catch (err) {
      if (err instanceof AtWorkClientError) throw err;
      if (externalSignal.aborted) {
        throw new AtWorkClientError("aborted", "Request aborted");
      }
      if (wasTimeout()) {
        throw new AtWorkClientError("network", `Request timed out after ${this.requestTimeoutMs} ms`);
      }
      const safe = sanitizeLogLine(err instanceof Error ? err.message : String(err), {
        maxLineLength: 240,
      }).text;
      throw new AtWorkClientError("network", safe);
    } finally {
      cleanup();
    }
  }
}

function safeLabel(raw: string, maxChars = 60): string {
  return sanitizeLogLine(raw, { maxLineLength: maxChars }).text;
}

/** Pure presentation mapper turning live AtWork + Runner status into system tray title, tooltip, and menu items. */
export function buildTrayPresentation(
  atWork: AtWorkSnapshot,
  runner: RunnerStatus,
  options: { readonly notificationsEnabled: boolean },
): TrayPresentation {
  const activeCount = atWork.activeAgents.length;
  const title = activeCount > 0 ? `${PRODUCT.name} (${activeCount})` : PRODUCT.name;

  let workSummary: string;
  if (atWork.status === "auth_required") {
    workSummary = "Sign in required";
  } else if (atWork.status === "degraded") {
    workSummary = "Offline (retrying)";
  } else if (activeCount === 0) {
    workSummary = "Idle";
  } else {
    const names = atWork.activeAgents.slice(0, 3).map((agent) => safeLabel(agent.name || agent.handle, 28));
    const overflow = activeCount > 3 ? ` +${activeCount - 3} more` : "";
    workSummary = `${activeCount} agent${activeCount === 1 ? "" : "s"} at work: ${names.join(", ")}${overflow}`;
  }

  const tooltip = `${PRODUCT.name}: ${workSummary} | Runner: ${runner.state}`;

  const menu: TrayMenuItem[] = [];

  if (atWork.status === "auth_required") {
    menu.push({ type: "normal", id: "status.at_work", label: "At Work: Sign in required", enabled: false });
  } else if (atWork.status === "degraded") {
    menu.push({ type: "normal", id: "status.at_work", label: "At Work: Offline (retrying)", enabled: false });
  } else if (activeCount === 0) {
    menu.push({ type: "normal", id: "status.at_work", label: "At Work: Idle", enabled: false });
  } else {
    menu.push({
      type: "normal",
      id: "status.at_work",
      label: `At Work: ${activeCount} active`,
      enabled: false,
    });
    for (const agent of atWork.activeAgents.slice(0, MAX_TRAY_AGENT_ITEMS)) {
      const displayName = safeLabel(agent.name || agent.handle, 40);
      const handle = safeLabel(agent.handle, 24);
      menu.push({
        type: "normal",
        id: `agent:${agent.id}`,
        label: handle ? `● ${displayName} (@${handle})` : `● ${displayName}`,
        enabled: true,
      });
    }
    if (activeCount > MAX_TRAY_AGENT_ITEMS) {
      menu.push({
        type: "normal",
        id: "status.at_work_overflow",
        label: `+${activeCount - MAX_TRAY_AGENT_ITEMS} more agents working`,
        enabled: false,
      });
    }
  }

  menu.push({ type: "divider" });
  menu.push({ type: "normal", id: "window.open", label: `Open ${PRODUCT.name}`, enabled: true });
  menu.push({ type: "normal", id: "window.quick_open", label: "Quick Open", enabled: true });

  menu.push({ type: "divider" });
  menu.push({
    type: "normal",
    id: "status.runner",
    label: `Embedded Runner: ${runner.state}`,
    enabled: false,
  });

  if (runner.state === "unpaired" || runner.state === "auth_required") {
    menu.push({ type: "normal", id: "runner.pair", label: "Pair Embedded Runner...", enabled: true });
  } else if (runner.state === "running" || runner.state === "starting" || runner.state === "restarting") {
    menu.push({ type: "normal", id: "runner.stop", label: "Stop Runner", enabled: true });
    menu.push({ type: "normal", id: "runner.restart", label: "Restart Runner", enabled: true });
  } else if (runner.state === "pairing" || runner.state === "stopping") {
    menu.push({
      type: "normal",
      id: "runner.busy",
      label: runner.state === "pairing" ? "Pairing Runner..." : "Stopping Runner...",
      enabled: false,
    });
  } else {
    menu.push({ type: "normal", id: "runner.start", label: "Start Runner", enabled: true });
  }

  menu.push({ type: "divider" });
  menu.push({
    type: "normal",
    id: "notifications.toggle",
    label: "Notifications",
    enabled: true,
    checked: options.notificationsEnabled,
  });
  menu.push({ type: "normal", id: "app.quit", label: `Quit ${PRODUCT.name}`, enabled: true });

  return { title, tooltip, menu };
}

export class AtWorkTrayController {
  private readonly tray: DesktopTray;
  private client: AtWorkClient | null;
  private runnerStatus: RunnerStatus;
  private notificationsEnabled: boolean;
  private pollIntervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly notifications?: NotificationBridge;
  private readonly onTransition?: (transition: AtWorkTransition) => void;
  private readonly random: () => number;
  private readonly now: () => number;

  private started = false;
  private generation = 0;
  private sessionAbort: AbortController | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollInFlight: Promise<void> | null = null;
  private hydrated = false;
  private previousActiveById = new Map<string, AtWorkAgent>();
  private snapshot: AtWorkSnapshot = {
    status: "idle",
    activeAgents: [],
    activeRuns: [],
    lastUpdatedAt: null,
    lastError: null,
    consecutiveFailures: 0,
  };

  constructor(options: AtWorkTrayControllerOptions) {
    this.tray = options.tray;
    this.client = options.client;
    this.runnerStatus = options.runnerStatus;
    this.notificationsEnabled = options.notificationsEnabled ?? true;
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_TRAY_POLL_MS);
    this.maxBackoffMs = Math.max(this.pollIntervalMs, options.maxBackoffMs ?? DEFAULT_TRAY_MAX_BACKOFF_MS);
    this.notifications = options.notifications;
    this.onTransition = options.onTransition;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => Date.now());
    this.renderTray();
  }

  getSnapshot(): AtWorkSnapshot {
    return {
      ...this.snapshot,
      activeAgents: [...this.snapshot.activeAgents],
      activeRuns: [...this.snapshot.activeRuns],
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const gen = ++this.generation;
    this.sessionAbort = new AbortController();
    this.renderTray();
    if (this.client) {
      this.startSseLoop(gen, this.sessionAbort.signal);
      void this.pollOnce(gen);
    }
  }

  /** Immediately aborts any in-flight HTTP/SSE request and cancels scheduled poll timers. */
  stop(): void {
    this.started = false;
    this.generation++;
    this.clearPollTimer();
    this.pollInFlight = null;
    if (this.sessionAbort) {
      this.sessionAbort.abort(new Error("tray_stopped"));
      this.sessionAbort = null;
    }
  }

  /** Reconfigures client/interval cleanly, aborting any in-flight requests from the previous config. */
  reconfigure(patch: { readonly client?: AtWorkClient | null; readonly pollIntervalMs?: number }): void {
    const wasStarted = this.started;
    this.stop();
    if (patch.client !== undefined) {
      this.client = patch.client;
      this.hydrated = false;
      this.previousActiveById.clear();
      this.snapshot = {
        status: "idle",
        activeAgents: [],
        activeRuns: [],
        lastUpdatedAt: null,
        lastError: null,
        consecutiveFailures: 0,
      };
    }
    if (patch.pollIntervalMs !== undefined) {
      this.pollIntervalMs = Math.max(50, patch.pollIntervalMs);
    }
    this.renderTray();
    if (wasStarted) {
      this.start();
    }
  }

  updateRunnerStatus(status: RunnerStatus): void {
    this.runnerStatus = status;
    this.renderTray();
  }

  setNotificationsEnabled(enabled: boolean): void {
    this.notificationsEnabled = enabled;
    this.notifications?.setEnabled(enabled);
    this.renderTray();
  }

  /** Triggers an immediate poll (useful for SSE notifications or tests). */
  async refreshNow(): Promise<AtWorkSnapshot> {
    if (!this.client) return this.getSnapshot();
    const gen = this.generation;
    const controller = this.sessionAbort ?? new AbortController();
    this.clearPollTimer();
    await this.runSinglePoll(gen, controller.signal);
    if (this.started && gen === this.generation) {
      this.scheduleNextPoll(gen);
    }
    return this.getSnapshot();
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private scheduleNextPoll(gen: number): void {
    if (!this.started || gen !== this.generation) return;
    const delayMs =
      this.snapshot.consecutiveFailures > 0
        ? computeCrashBackoffMs(
            this.snapshot.consecutiveFailures,
            this.pollIntervalMs,
            this.maxBackoffMs,
            this.random,
          )
        : this.pollIntervalMs;

    this.clearPollTimer();
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollOnce(gen);
    }, delayMs);
    this.pollTimer.unref?.();
  }

  private startSseLoop(gen: number, signal: AbortSignal): void {
    const client = this.client;
    if (!client?.connectEvents) return;
    void client
      .connectEvents(signal, () => {
        if (gen !== this.generation || signal.aborted) return;
        this.clearPollTimer();
        void this.pollOnce(gen);
      })
      .catch(() => {
        // Polling remains authoritative if SSE disconnects or is unsupported.
      });
  }

  private async pollOnce(gen: number): Promise<void> {
    if (!this.started || gen !== this.generation || !this.sessionAbort) return;
    await this.runSinglePoll(gen, this.sessionAbort.signal);
    this.scheduleNextPoll(gen);
  }

  private async runSinglePoll(gen: number, signal: AbortSignal): Promise<void> {
    if (this.pollInFlight) {
      await this.pollInFlight;
      return;
    }
    const run = this.executePoll(gen, signal).finally(() => {
      if (this.pollInFlight === run) {
        this.pollInFlight = null;
      }
    });
    this.pollInFlight = run;
    await run;
  }

  private async executePoll(gen: number, signal: AbortSignal): Promise<void> {
    const client = this.client;
    if (!client || signal.aborted) return;

    try {
      const data = await client.fetchAtWork(signal);
      if (gen !== this.generation || signal.aborted) return;

      const activeAgents = selectAgentsAtWork(data.agents, data.runs);
      this.snapshot = {
        status: "ok",
        activeAgents,
        activeRuns: data.runs,
        lastUpdatedAt: new Date(this.now()).toISOString(),
        lastError: null,
        consecutiveFailures: 0,
      };
      this.renderTray();
      this.emitTransitions(activeAgents);
    } catch (err) {
      if (gen !== this.generation || signal.aborted) return;
      if (err instanceof AtWorkClientError && err.code === "aborted") return;

      const failures = this.snapshot.consecutiveFailures + 1;
      const isAuth = err instanceof AtWorkClientError && err.code === "auth_required";
      const safeErr = sanitizeLogLine(err instanceof Error ? err.message : String(err), {
        maxLineLength: 240,
      }).text;

      this.snapshot = {
        ...this.snapshot,
        status: isAuth ? "auth_required" : "degraded",
        lastError: safeErr,
        consecutiveFailures: failures,
      };
      this.renderTray();
    }
  }

  private emitTransitions(activeAgents: readonly AtWorkAgent[]): void {
    const nextMap = new Map<string, AtWorkAgent>();
    for (const agent of activeAgents) {
      nextMap.set(agent.id, agent);
    }

    if (!this.hydrated) {
      this.hydrated = true;
      this.previousActiveById = nextMap;
      return;
    }

    const started: AtWorkAgent[] = [];
    const finished: AtWorkAgent[] = [];

    for (const [id, agent] of nextMap) {
      if (!this.previousActiveById.has(id)) {
        started.push(agent);
      }
    }
    for (const [id, agent] of this.previousActiveById) {
      if (!nextMap.has(id)) {
        finished.push(agent);
      }
    }

    this.previousActiveById = nextMap;

    if (started.length === 0 && finished.length === 0) return;

    this.onTransition?.({ started, finished, active: activeAgents });

    if (this.notifications) {
      for (const agent of finished) {
        const displayName = agent.name || agent.handle;
        this.notifications.notify({
          title: `${displayName} finished working`,
          subtitle: PRODUCT.name,
          body:
            activeAgents.length === 0 ? "All agents are now idle." : `${activeAgents.length} still at work.`,
          dedupeKey: `at-work:finished:${agent.id}`,
        });
      }
    }
  }

  private renderTray(): void {
    const presentation = buildTrayPresentation(this.snapshot, this.runnerStatus, {
      notificationsEnabled: this.notificationsEnabled,
    });
    this.tray.setTitle(presentation.title);
    this.tray.setTooltip(presentation.tooltip);
    this.tray.setMenu(presentation.menu);
  }
}
