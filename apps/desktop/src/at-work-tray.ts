// Live AtWork system tray controller.
// Fetches the workspace's agent + active runs matching `apps/web/src/frame/at-work.ts` semantics
// (the non-archived agent with an active run: the one Principal Agent; a sector's own run has no agent
// and only counts), the decisions waiting on the signed-in person (matching
// `apps/web/src/frame/waiting.ts`), and the workspace's sectors with their running process runs, over a
// strict-origin, size-bounded, abortable HTTP client with authenticated in-memory session cookies, real
// Vanr WebSocket realtime (`/api/v1/realtime`) plus reconnect-on-EOF SSE support, exponential backoff, tray
// Pause/Resume runner actions, and Principal Agent transition notifications.
import { type Agent, can, type Role, type WorkingRun } from "@vanr/contract";
import { PRODUCT } from "@vanr/product";
import { z } from "zod";
import { isSameTrustedOrigin, validateServerUrl } from "./config.ts";
import type { DesktopCookie, DesktopTray, TrayMenuItem } from "./electrobun-adapter.ts";
import { sanitizeLogLine } from "./log-buffer.ts";
import type { NotificationBridge } from "./notifications.ts";
import { computeCrashBackoffMs, type RunnerStatus } from "./runner-supervisor.ts";

export type AtWorkAgent = Pick<Agent, "id" | "name" | "handle" | "archivedAt"> & {
  /** Whether it is the workspace's Principal Agent; an older server leaves it out. */
  readonly isPrimary?: boolean;
};
export type AtWorkRun = Pick<WorkingRun, "runId" | "status"> & {
  /** Null for a sector's own run, which has no agent. */
  readonly agentId: string | null;
  readonly channelId?: string;
  readonly what?: string;
  readonly startedAt?: string;
  readonly threadId?: string | null;
};

export interface AtWorkSector {
  readonly id: string;
  readonly name: string;
  readonly status: "active" | "paused";
  /** Active non-terminal process runs of this sector the person can see; null when process data is unavailable. */
  readonly runningProcessRuns: number | null;
  /** True when at least one active process or run page for this sector went unchecked or failed. */
  readonly processRunsTruncated?: boolean;
}

/** Decisions waiting on the person: exact, or a lower bound when the open queue was not fully checked. */
export interface AtWorkDecisionCount {
  readonly count: number;
  readonly atLeast: boolean;
}

/** Sector and decision state; each part is null when the server can't tell (an older server, or a failed lookup). */
export interface AtWorkOperations {
  /** Non-archived sectors, in the server's order. */
  readonly sectors: readonly AtWorkSector[] | null;
  readonly decisions: AtWorkDecisionCount | null;
  /** Running process runs across the scanned processes; a lower bound when `processRunsTruncated`. */
  readonly runningProcessRuns: number | null;
  readonly processRunsTruncated: boolean;
}

export interface AtWorkData {
  readonly agents: readonly AtWorkAgent[];
  readonly runs: readonly AtWorkRun[];
  readonly operations?: AtWorkOperations;
}

export type AtWorkStatusKind = "idle" | "ok" | "degraded" | "auth_required";

export interface AtWorkSnapshot {
  readonly status: AtWorkStatusKind;
  readonly activeAgents: readonly AtWorkAgent[];
  readonly activeRuns: readonly AtWorkRun[];
  readonly lastUpdatedAt: string | null;
  readonly lastError: string | null;
  readonly consecutiveFailures: number;
  readonly operations?: AtWorkOperations | null;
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

export interface RealtimeSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type RealtimeSocketFactory = (url: string, headers: Record<string, string>) => RealtimeSocketLike;

export interface AtWorkEventCallbacks {
  readonly onRelevantEvent: (eventType: string) => void;
  readonly onAuthEnded?: (code: number) => void;
  readonly onReconnect?: () => void;
}

export interface AtWorkClient {
  fetchAtWork(signal: AbortSignal): Promise<AtWorkData>;
  connectEvents?(
    signal: AbortSignal,
    callbacks: AtWorkEventCallbacks | ((eventType: string) => void),
  ): Promise<void>;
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
  /** Enables Vanr's native `/api/v1/realtime?workspaceId=...` WebSocket subscription (default `true`). */
  readonly realtimeWebSocket?: boolean;
  /** Optional relative SSE path (same origin) to use instead of or alongside WebSocket realtime. */
  readonly ssePath?: string;
  readonly createWebSocket?: RealtimeSocketFactory;
  readonly realtimeReconnectBaseMs?: number;
  readonly realtimeReconnectMaxMs?: number;
  readonly realtimePingMs?: number;
  readonly random?: () => number;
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

const DEFAULT_REALTIME_RECONNECT_BASE_MS = 1_000;
const DEFAULT_REALTIME_RECONNECT_MAX_MS = 30_000;
const DEFAULT_REALTIME_PING_MS = 25_000;
const WS_CLOSE_SESSION_ENDED = 4401;
const WS_CLOSE_REMOVED = 4003;
const WS_READY_OPEN = 1;

const MAX_TRAY_SECTOR_ITEMS = 6;
const MAX_SSE_LINE_BYTES = 64 * 1024;
/** Open-queue paging, as `apps/web/src/frame/waiting.ts`: 100 per page, at most 10 pages. */
const DECISIONS_PAGE_LIMIT = 100;
const DECISIONS_MAX_PAGES = 10;
const MAX_SECTOR_MEMBER_LOOKUPS = 25;
const MAX_PROCESS_RUN_SCANS = 10;
/** Non-terminal process run states (`ACTIVE` in apps/server/src/processes/motor.ts). */
const ACTIVE_PROCESS_RUN_STATUSES = ["queued", "running", "waiting", "paused"] as const;
const ACTIVE_PROCESS_RUN_STATUS_SET: ReadonlySet<string> = new Set(ACTIVE_PROCESS_RUN_STATUSES);
const RELEVANT_RUN_EVENTS: ReadonlySet<string> = new Set([
  "run.started",
  "run.status_changed",
  "run.completed",
  "run.idle",
  "run.stopped",
  "run.failed",
  "run.agent_unavailable",
]);
const CHANNEL_LIST_EVENTS: ReadonlySet<string> = new Set([
  "channel.created",
  "channel.updated",
  "channel.restored",
  "channel.member_added",
  "channel.member_removed",
]);

/** Workspace-scoped and per-person events that change sectors, process runs or the decision queue. */
const OPERATIONS_EVENT_PREFIXES = ["sector.", "process.", "decision."] as const;
const OPERATIONS_EVENTS: ReadonlySet<string> = new Set([
  "approval.requested",
  "approval.resolved",
  "knowledge.premise_challenged",
]);

/** Whether a realtime event should refresh the tray: run lifecycle, sectors, processes and decisions. */
export function isTrayRefreshEvent(eventType: string): boolean {
  return (
    RELEVANT_RUN_EVENTS.has(eventType) ||
    OPERATIONS_EVENTS.has(eventType) ||
    OPERATIONS_EVENT_PREFIXES.some((prefix) => eventType.startsWith(prefix))
  );
}

const workspaceIdRe = /^[a-zA-Z0-9_-]{1,128}$/;

const agentsPayloadSchema = z.object({
  agents: z.array(
    z
      .object({
        id: z.string().min(1),
        name: z.string(),
        handle: z.string(),
        archivedAt: z.string().nullable(),
        isPrimary: z.boolean().optional(),
      })
      .passthrough(),
  ),
});

const activeRunsPayloadSchema = z.object({
  runs: z.array(
    z
      .object({
        agentId: z.string().min(1).nullable(),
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

const idSchema = z.string().min(1).max(128);
const safeIdSchema = z.string().regex(workspaceIdRe);

const overviewPayloadSchema = z.object({ myApprovalQueue: z.number().int().min(0) });

const mePayloadSchema = z.object({
  user: z.object({ id: idSchema }),
  workspaces: z.array(z.object({ id: idSchema, role: z.enum(["admin", "member", "owner"]) })),
});

const decisionsPagePayloadSchema = z.object({
  decisions: z.array(z.object({ id: idSchema, kind: z.string(), sectorId: safeIdSchema.nullable() })),
  nextCursor: z.string().min(1).max(200).nullable(),
});

const sectorMembersPayloadSchema = z.object({
  members: z.array(z.object({ userId: z.string(), role: z.string() })),
});

const sectorsPayloadSchema = z.object({
  sectors: z.array(
    z.object({
      id: safeIdSchema,
      name: z.string(),
      status: z.enum(["active", "paused"]),
      archivedAt: z.string().nullable(),
    }),
  ),
});

const processesPayloadSchema = z.object({
  processes: z.array(z.object({ id: safeIdSchema, sectorId: safeIdSchema, status: z.string() })),
});

const processRunsPayloadSchema = z.object({
  runs: z.array(z.object({ id: idSchema, sectorId: safeIdSchema, status: z.string() })),
  nextCursor: z.string().nullable(),
});

/** An endpoint an older server may lack, or this member may not read. */
type OptionalResult<T> =
  | { readonly kind: "ok"; readonly data: T }
  | { readonly kind: "forbidden" }
  | { readonly kind: "unavailable" };

const channelsPayloadSchema = z.object({
  channels: z.array(
    z
      .object({
        id: z.string().min(1).max(64),
      })
      .passthrough(),
  ),
});

/**
 * Formats in-memory session cookies matching the target trusted URL into a `Cookie` header value.
 * Filters expired cookies, `Secure` cookies on non-HTTPS URLs, and mismatched domains/paths.
 */
export function formatCookieHeader(
  cookies: readonly DesktopCookie[],
  targetUrl: string,
  nowMs: number = Date.now(),
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname || "/";
  const isHttps = parsed.protocol === "https:";
  const nowSec = nowMs / 1000;
  const pairs: string[] = [];

  for (const cookie of cookies) {
    if (!cookie.name || /[\r\n;=]/.test(cookie.name) || /[\r\n;]/.test(cookie.value)) continue;
    if (cookie.secure && !isHttps) continue;
    if (typeof cookie.expirationDate === "number" && cookie.expirationDate <= nowSec) continue;

    if (cookie.domain) {
      const normalized = cookie.domain.toLowerCase().replace(/^\./, "");
      if (host !== normalized && !host.endsWith(`.${normalized}`)) continue;
    }
    if (cookie.path && !path.startsWith(cookie.path)) continue;

    pairs.push(`${cookie.name}=${cookie.value}`);
  }

  return pairs.length > 0 ? pairs.join("; ") : null;
}

/**
 * Computes active agents matching `apps/web/src/frame/at-work.ts`:
 * agents that have at least one active run, in agent list order, excluding archived agents. A run with no
 * agent (a sector's own) lights none.
 */
export function selectAgentsAtWork<T extends AtWorkAgent>(
  agents: readonly T[],
  runs: readonly AtWorkRun[],
): T[] {
  const busy = new Set(runs.map((run) => run.agentId));
  return agents.filter((agent) => busy.has(agent.id) && agent.archivedAt === null);
}

/**
 * The Principal Agent among the busy agents: the one marked `isPrimary`. An older server marks none, and then the
 * busy agent stands for it, as the workspace has only one.
 */
export function principalOf<T extends AtWorkAgent>(agents: readonly T[]): T | undefined {
  const marked = agents.find((agent) => agent.isPrimary === true);
  if (marked !== undefined) return marked;
  return agents.every((agent) => agent.isPrimary === undefined) ? agents[0] : undefined;
}

/** Builds Vanr's realtime WebSocket URL (`ws(s)://<origin>/api/v1/realtime?workspaceId=...`). */
export function buildRealtimeWebSocketUrl(serverUrl: string, workspaceId: string): string {
  const normalized = validateServerUrl(serverUrl);
  if (!workspaceIdRe.test(workspaceId)) {
    throw new AtWorkClientError("invalid_config", "Workspace ID is missing or invalid");
  }
  const wsBase = normalized.replace(/^http/, "ws");
  return `${wsBase}/api/v1/realtime?workspaceId=${encodeURIComponent(workspaceId)}`;
}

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

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function createBunWebSocket(url: string, headers: Record<string, string>): RealtimeSocketLike {
  // Bun's WebSocket constructor accepts `{ headers }` as its second argument for Cookie + Origin.
  const WebSocketCtor = WebSocket as unknown as new (
    url: string,
    init?: { headers?: Record<string, string> },
  ) => WebSocket;
  const ws = new WebSocketCtor(url, { headers });
  const adapter: RealtimeSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.onopen = (ev) => adapter.onopen?.(ev);
  ws.onmessage = (ev) => adapter.onmessage?.({ data: ev.data });
  ws.onclose = (ev) => adapter.onclose?.({ code: ev.code, reason: ev.reason });
  ws.onerror = (ev) => adapter.onerror?.(ev);
  return adapter;
}

/**
 * Strict-origin, size-bounded HTTP + realtime client for Vanr workspace `listAgents`,
 * `listActiveRuns`, and `/api/v1/realtime` WebSocket (plus optional SSE with reconnect-on-EOF).
 */
export class HttpAtWorkClient implements AtWorkClient {
  readonly serverUrl: string;
  readonly workspaceId: string;
  private readonly trustedOrigin: string;
  private readonly getAuthHeaders?: () => Record<string, string>;
  private readonly doFetch: AtWorkFetchLike;
  private readonly maxResponseBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly realtimeWebSocket: boolean;
  private readonly ssePath?: string;
  private readonly createWebSocket: RealtimeSocketFactory;
  private readonly realtimeReconnectBaseMs: number;
  private readonly realtimeReconnectMaxMs: number;
  private readonly realtimePingMs: number;
  private readonly random: () => number;
  private activeSocket: RealtimeSocketLike | null = null;
  private readonly subscribedChannels = new Set<string>();
  private knownChannelIds = new Set<string>();
  private readonly channelCursors = new Map<string, { seq: number; epoch?: string }>();
  private readonly replayFromZeroChannels = new Set<string>();
  private initialChannelSyncDone = false;
  private channelSyncInFlight: Promise<void> | null = null;
  private channelSyncVersion = 0;
  private channelSyncPending = false;

  constructor(options: HttpAtWorkClientOptions) {
    this.serverUrl = validateServerUrl(options.serverUrl);
    this.trustedOrigin = new URL(this.serverUrl).origin;
    if (!workspaceIdRe.test(options.workspaceId)) {
      throw new AtWorkClientError("invalid_config", "Workspace ID is missing or invalid");
    }
    this.workspaceId = options.workspaceId;
    this.getAuthHeaders = options.getAuthHeaders;
    this.doFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.maxResponseBytes = Math.max(1_024, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
    this.requestTimeoutMs = Math.max(100, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.realtimeWebSocket = options.realtimeWebSocket ?? true;
    this.createWebSocket = options.createWebSocket ?? createBunWebSocket;
    this.realtimeReconnectBaseMs = Math.max(
      20,
      options.realtimeReconnectBaseMs ?? DEFAULT_REALTIME_RECONNECT_BASE_MS,
    );
    this.realtimeReconnectMaxMs = Math.max(
      this.realtimeReconnectBaseMs,
      options.realtimeReconnectMaxMs ?? DEFAULT_REALTIME_RECONNECT_MAX_MS,
    );
    this.realtimePingMs = Math.max(100, options.realtimePingMs ?? DEFAULT_REALTIME_PING_MS);
    this.random = options.random ?? Math.random;

    if (options.ssePath !== undefined) {
      if (!options.ssePath.startsWith("/") || options.ssePath.startsWith("//")) {
        throw new AtWorkClientError("cross_origin", "SSE path must be a same-origin relative path");
      }
      this.ssePath = options.ssePath;
    }
  }

  async fetchAtWork(signal: AbortSignal): Promise<AtWorkData> {
    const ws = encodeURIComponent(this.workspaceId);
    // Cancel sibling fan-out chains (decision paging, member lookups, run scans) as soon as any branch fails.
    const pollAbort = new AbortController();
    const onExternalAbort = () => pollAbort.abort(signal.reason);
    if (signal.aborted) {
      pollAbort.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let agentsRaw: unknown;
    let runsRaw: unknown;
    let operations: AtWorkOperations;
    try {
      [agentsRaw, runsRaw, operations] = await Promise.all([
        this.getJson(`/api/v1/workspaces/${ws}/agents`, pollAbort.signal),
        this.getJson(`/api/v1/workspaces/${ws}/active-runs`, pollAbort.signal),
        this.fetchOperations(pollAbort.signal),
      ]);
    } catch (err) {
      pollAbort.abort();
      throw err;
    } finally {
      signal.removeEventListener("abort", onExternalAbort);
    }

    const parsedAgents = agentsPayloadSchema.safeParse(agentsRaw);
    if (!parsedAgents.success) {
      throw new AtWorkClientError("invalid_payload", "Invalid agents response payload");
    }
    const parsedRuns = activeRunsPayloadSchema.safeParse(runsRaw);
    if (!parsedRuns.success) {
      throw new AtWorkClientError("invalid_payload", "Invalid active-runs response payload");
    }

    let addedFromRuns = false;
    for (const run of parsedRuns.data.runs) {
      if (run.channelId && run.channelId.length >= 1 && run.channelId.length <= 64) {
        if (!this.knownChannelIds.has(run.channelId)) {
          this.knownChannelIds.add(run.channelId);
          addedFromRuns = true;
        }
      }
    }
    if (addedFromRuns) {
      this.channelSyncVersion++;
    }
    if (this.activeSocket && this.activeSocket.readyState === WS_READY_OPEN) {
      this.reconcileSocketSubscriptions();
      void this.syncChannelSubscriptions(signal);
    }

    return {
      agents: parsedAgents.data.agents,
      runs: parsedRuns.data.runs,
      operations,
    };
  }

  private async fetchOperations(signal: AbortSignal): Promise<AtWorkOperations> {
    const [decisions, activity] = await Promise.all([
      this.fetchWaitingDecisions(signal),
      this.fetchSectorActivity(signal),
    ]);
    return { decisions, ...activity };
  }

  /**
   * Counts the decisions waiting on the signed-in person, as `apps/web/src/frame/waiting.ts` does: the
   * approvals they may answer (`myApprovalQueue`) plus the open non-approval items they may resolve (any
   * item for a workspace admin, else items of sectors they lead). Null when the server can't tell.
   */
  private async fetchWaitingDecisions(signal: AbortSignal): Promise<AtWorkDecisionCount | null> {
    const ws = encodeURIComponent(this.workspaceId);
    const [overview, me] = await Promise.all([
      this.getOptionalJson(`/api/v1/workspaces/${ws}/overview`, overviewPayloadSchema, signal),
      this.getOptionalJson("/api/v1/me", mePayloadSchema, signal),
    ]);
    if (overview.kind !== "ok") return null;
    const approvals = overview.data.myApprovalQueue;

    const role: Role | null =
      me.kind === "ok" ? (me.data.workspaces.find((w) => w.id === this.workspaceId)?.role ?? null) : null;
    const roleKnown = me.kind === "ok" && role !== null;
    const admin = role !== null && can(role, "configure");
    const scan = await this.scanOpenDecisions(signal, admin || !roleKnown);
    if (scan === null) return null;
    if (!roleKnown) {
      // Without the person's role only their approvals are certain; any non-approval item (including sectorless
      // items an admin could resolve) makes this count a lower bound.
      return { count: approvals, atLeast: scan.truncated || scan.items.length > 0 };
    }
    if (admin) return { count: approvals + scan.items.length, atLeast: scan.truncated };

    const sectorIds = [
      ...new Set(scan.items.map((item) => item.sectorId).filter((id) => id !== null)),
    ].sort();
    const looked = sectorIds.slice(0, MAX_SECTOR_MEMBER_LOOKUPS);
    const userId = me.data.user.id;
    const members = await Promise.all(
      looked.map((sectorId) =>
        this.getOptionalJson(
          `/api/v1/workspaces/${ws}/sectors/${encodeURIComponent(sectorId)}/members`,
          sectorMembersPayloadSchema,
          signal,
        ),
      ),
    );
    const led = new Set<string>();
    for (const [index, result] of members.entries()) {
      // 403: not a member of that sector, so not its lead. Anything else leaves the count unknown.
      if (result.kind === "unavailable") return null;
      if (result.kind === "ok" && result.data.members.some((m) => m.userId === userId && m.role === "lead")) {
        led.add(looked[index] as string);
      }
    }
    const resolvable = scan.items.filter((item) => item.sectorId !== null && led.has(item.sectorId)).length;
    return {
      count: approvals + resolvable,
      atLeast: scan.truncated || sectorIds.length > looked.length,
    };
  }

  /**
   * Pages the open queue for non-approval items the person might resolve. Approvals are skipped (they come
   * from `myApprovalQueue`), and so are items with no sector unless the person is an admin. `truncated`
   * says pages remained when the scan stopped, so the count is a lower bound.
   */
  private async scanOpenDecisions(
    signal: AbortSignal,
    admin: boolean,
  ): Promise<{ items: { id: string; sectorId: string | null }[]; truncated: boolean } | null> {
    const ws = encodeURIComponent(this.workspaceId);
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    const items: { id: string; sectorId: string | null }[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < DECISIONS_MAX_PAGES; pageIndex++) {
      const query = new URLSearchParams({ status: "open", limit: String(DECISIONS_PAGE_LIMIT) });
      if (cursor !== undefined) query.set("cursor", cursor);
      const page = await this.getOptionalJson(
        `/api/v1/workspaces/${ws}/decisions?${query.toString()}`,
        decisionsPagePayloadSchema,
        signal,
      );
      if (page.kind !== "ok") return null;
      for (const item of page.data.decisions) {
        if (item.kind === "action_approval") continue;
        if (!admin && item.sectorId === null) continue;
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        items.push({ id: item.id, sectorId: item.sectorId });
      }
      const next = page.data.nextCursor;
      if (next === null) return { items, truncated: false };
      if (
        seenCursors.has(next) ||
        (admin && items.length >= DECISIONS_PAGE_LIMIT) ||
        pageIndex === DECISIONS_MAX_PAGES - 1
      ) {
        return { items, truncated: true };
      }
      seenCursors.add(next);
      cursor = next;
    }
    return { items, truncated: true };
  }

  /**
   * Lists the workspace's non-archived sectors and counts active (non-terminal) process runs across
   * `queued`, `running`, `waiting` and `paused` runs of active processes in non-paused sectors.
   */
  private async fetchSectorActivity(signal: AbortSignal): Promise<Omit<AtWorkOperations, "decisions">> {
    const ws = encodeURIComponent(this.workspaceId);
    const [sectorsRes, processesRes] = await Promise.all([
      this.getOptionalJson(`/api/v1/workspaces/${ws}/sectors`, sectorsPayloadSchema, signal),
      this.getOptionalJson(`/api/v1/workspaces/${ws}/processes`, processesPayloadSchema, signal),
    ]);
    const liveSectors =
      sectorsRes.kind === "ok"
        ? sectorsRes.data.sectors.filter((sector) => sector.archivedAt === null)
        : null;
    if (processesRes.kind !== "ok") {
      return {
        sectors:
          liveSectors?.map((s) => ({
            id: s.id,
            name: s.name,
            status: s.status,
            runningProcessRuns: s.status === "paused" ? 0 : null,
          })) ?? null,
        runningProcessRuns: null,
        processRunsTruncated: false,
      };
    }

    const runnableSectors = liveSectors
      ? new Set(liveSectors.filter((s) => s.status === "active").map((s) => s.id))
      : null;
    const candidates = processesRes.data.processes.filter(
      (p) => p.status === "active" && (runnableSectors === null || runnableSectors.has(p.sectorId)),
    );
    const scanned = candidates.slice(0, MAX_PROCESS_RUN_SCANS);
    const skipped = candidates.slice(MAX_PROCESS_RUN_SCANS);
    const truncatedSectors = new Set<string>(skipped.map((p) => p.sectorId));

    const queries = scanned.flatMap((process) =>
      ACTIVE_PROCESS_RUN_STATUSES.map((status) => ({ process, status })),
    );
    const pages = await Promise.all(
      queries.map(async ({ process, status }) => ({
        process,
        page: await this.getOptionalJson(
          `/api/v1/workspaces/${ws}/processes/${encodeURIComponent(process.id)}/runs?status=${status}&limit=100`,
          processRunsPayloadSchema,
          signal,
        ),
      })),
    );
    const bySector = new Map<string, number>();
    const seenRunIds = new Set<string>();
    let total = 0;
    let truncated = skipped.length > 0;
    for (const { process, page } of pages) {
      if (page.kind !== "ok") {
        truncated = true;
        truncatedSectors.add(process.sectorId);
        continue;
      }
      if (page.data.nextCursor !== null) {
        truncated = true;
        truncatedSectors.add(process.sectorId);
      }
      for (const run of page.data.runs) {
        if (!ACTIVE_PROCESS_RUN_STATUS_SET.has(run.status) || seenRunIds.has(run.id)) continue;
        seenRunIds.add(run.id);
        total++;
        bySector.set(run.sectorId, (bySector.get(run.sectorId) ?? 0) + 1);
      }
    }
    return {
      sectors:
        liveSectors?.map((s) => ({
          id: s.id,
          name: s.name,
          status: s.status,
          runningProcessRuns: bySector.get(s.id) ?? 0,
          ...(truncatedSectors.has(s.id) ? { processRunsTruncated: true } : {}),
        })) ?? null,
      runningProcessRuns: total,
      processRunsTruncated: truncated,
    };
  }

  /**
   * GETs an endpoint the tray can live without. A 401 still ends the session, and abort or a refused
   * redirect still fail the poll; a 403 reads as `forbidden`, and any other failure (404 on an older
   * server, 5xx, bad payload) as `unavailable`.
   */
  private async getOptionalJson<T>(
    path: string,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<OptionalResult<T>> {
    let raw: unknown;
    try {
      raw = await this.getJson(path, signal);
    } catch (err) {
      if (!(err instanceof AtWorkClientError)) throw err;
      if (err.code === "auth_required") {
        if (err.status === 403) return { kind: "forbidden" };
        throw err;
      }
      if (err.code === "aborted" || err.code === "cross_origin") throw err;
      return { kind: "unavailable" };
    }
    const parsed = schema.safeParse(raw);
    return parsed.success ? { kind: "ok", data: parsed.data } : { kind: "unavailable" };
  }

  /**
   * Fetches the signed-in member's permission-checked workspace channels
   * (`GET /api/v1/workspaces/:id/channels`) and reconciles Vanr WebSocket channel subscriptions
   * (`{ type: "subscribe", channelId }` / `{ type: "unsubscribe", channelId }`) so channel-scoped
   * `run.*` events from Vanr's `Hub` reach the tray immediately without an open channel window.
   */
  private syncChannelSubscriptions(signal: AbortSignal, callbacks?: AtWorkEventCallbacks): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    if (this.channelSyncInFlight) {
      this.channelSyncPending = true;
      return this.channelSyncInFlight;
    }

    const startedVersion = this.channelSyncVersion;
    const run = (async () => {
      try {
        const ws = encodeURIComponent(this.workspaceId);
        const raw = await this.getJson(`/api/v1/workspaces/${ws}/channels`, signal);
        if (signal.aborted) return;
        const parsed = channelsPayloadSchema.safeParse(raw);
        if (!parsed.success) return;

        const nextChannels = new Set<string>();
        for (const ch of parsed.data.channels) {
          nextChannels.add(ch.id);
          if (
            this.initialChannelSyncDone &&
            !this.knownChannelIds.has(ch.id) &&
            !this.channelCursors.has(ch.id)
          ) {
            this.replayFromZeroChannels.add(ch.id);
          }
        }
        this.initialChannelSyncDone = true;
        if (startedVersion === this.channelSyncVersion) {
          this.knownChannelIds = nextChannels;
        } else {
          // A newer channel.created event arrived mid-fetch: keep newly learned channels and re-sync.
          for (const id of nextChannels) {
            this.knownChannelIds.add(id);
          }
          this.channelSyncPending = true;
        }
        this.reconcileSocketSubscriptions();
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof AtWorkClientError && err.code === "auth_required") {
          callbacks?.onAuthEnded?.(err.status ?? 401);
          try {
            this.activeSocket?.close(WS_CLOSE_SESSION_ENDED, "auth_required");
          } catch {
            // Best effort.
          }
          return;
        }
        // Gracefully ignore 404/405 or transient fetch errors; cached channel IDs remain subscribed.
      }
    })().finally(() => {
      if (this.channelSyncInFlight === run) {
        this.channelSyncInFlight = null;
      }
      if (this.channelSyncPending && !signal.aborted) {
        this.channelSyncPending = false;
        void this.syncChannelSubscriptions(signal, callbacks);
      }
    });

    this.channelSyncInFlight = run;
    return run;
  }

  private reconcileSocketSubscriptions(): void {
    const socket = this.activeSocket;
    if (!socket || socket.readyState !== WS_READY_OPEN) return;

    for (const channelId of this.knownChannelIds) {
      if (this.subscribedChannels.has(channelId)) continue;
      const cursor = this.channelCursors.get(channelId);
      const replayFromZero = !cursor && this.replayFromZeroChannels.has(channelId);
      const frame: Record<string, unknown> = {
        type: "subscribe",
        channelId,
        ...(cursor
          ? { afterSeq: cursor.seq, ...(cursor.epoch ? { epoch: cursor.epoch } : {}) }
          : replayFromZero
            ? { afterSeq: 0 }
            : {}),
      };
      try {
        socket.send(JSON.stringify(frame));
        this.subscribedChannels.add(channelId);
      } catch {
        return;
      }
    }

    for (const channelId of [...this.subscribedChannels]) {
      if (this.knownChannelIds.has(channelId)) continue;
      try {
        socket.send(JSON.stringify({ type: "unsubscribe", channelId }));
      } catch {
        return;
      }
      this.subscribedChannels.delete(channelId);
      this.channelCursors.delete(channelId);
      this.replayFromZeroChannels.delete(channelId);
    }
  }

  async connectEvents(
    signal: AbortSignal,
    callbacksOrFn: AtWorkEventCallbacks | ((eventType: string) => void),
  ): Promise<void> {
    const callbacks: AtWorkEventCallbacks =
      typeof callbacksOrFn === "function" ? { onRelevantEvent: callbacksOrFn } : callbacksOrFn;

    if (this.ssePath) {
      await this.runSseReconnectLoop(signal, callbacks);
      return;
    }
    if (this.realtimeWebSocket) {
      await this.runWebSocketReconnectLoop(signal, callbacks);
    }
  }

  private async runWebSocketReconnectLoop(
    signal: AbortSignal,
    callbacks: AtWorkEventCallbacks,
  ): Promise<void> {
    const wsUrl = buildRealtimeWebSocketUrl(this.serverUrl, this.workspaceId);
    let attempt = 0;
    let everConnected = false;

    while (!signal.aborted) {
      const headers: Record<string, string> = {
        origin: this.trustedOrigin,
        ...this.getAuthHeaders?.(),
      };

      const outcome = await this.openSingleWebSocket(wsUrl, headers, signal, {
        onOpen: () => {
          const wasReconnect = everConnected;
          everConnected = true;
          attempt = 0;
          if (wasReconnect) {
            callbacks.onReconnect?.();
          }
        },
        onRelevantEvent: callbacks.onRelevantEvent,
        onAuthEnded: callbacks.onAuthEnded,
      });

      if (signal.aborted) return;
      if (outcome.code === WS_CLOSE_SESSION_ENDED || outcome.code === WS_CLOSE_REMOVED) {
        callbacks.onAuthEnded?.(outcome.code);
        return;
      }

      attempt++;
      const delay = computeCrashBackoffMs(
        attempt,
        this.realtimeReconnectBaseMs,
        this.realtimeReconnectMaxMs,
        this.random,
      );
      await abortableSleep(delay, signal);
    }
  }

  private openSingleWebSocket(
    wsUrl: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    handlers: {
      readonly onOpen: () => void;
      readonly onRelevantEvent: (eventType: string) => void;
      readonly onAuthEnded?: (code: number) => void;
    },
  ): Promise<{ code: number }> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve({ code: 1000 });
        return;
      }

      let settled = false;
      let pingTimer: ReturnType<typeof setInterval> | null = null;
      let syncedForSocket = false;
      let socket: RealtimeSocketLike;

      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (this.activeSocket === socket) {
          this.activeSocket = null;
          this.subscribedChannels.clear();
        }
        signal.removeEventListener("abort", onAbort);
        resolve({ code });
      };

      const onAbort = () => {
        try {
          socket?.close(1000, "aborted");
        } catch {
          // Best effort.
        }
        finish(1000);
      };

      try {
        socket = this.createWebSocket(wsUrl, headers);
      } catch {
        finish(1006);
        return;
      }

      signal.addEventListener("abort", onAbort, { once: true });

      socket.onopen = () => {
        if (settled || signal.aborted) return;
        this.activeSocket = socket;
        this.subscribedChannels.clear();
        this.reconcileSocketSubscriptions();
        syncedForSocket = true;
        void this.syncChannelSubscriptions(signal, handlers);
        handlers.onOpen();
        pingTimer = setInterval(() => {
          if (socket.readyState === WS_READY_OPEN) {
            try {
              socket.send(JSON.stringify({ type: "ping" }));
            } catch {
              // Socket close handler triggers reconnect.
            }
          }
        }, this.realtimePingMs);
        pingTimer.unref?.();
      };

      socket.onmessage = (ev) => {
        if (settled || signal.aborted || typeof ev.data !== "string") return;
        if (ev.data.length > MAX_SSE_LINE_BYTES) return;
        try {
          const frame = JSON.parse(ev.data) as {
            type?: unknown;
            channelId?: unknown;
            code?: unknown;
            seq?: unknown;
            epoch?: unknown;
            resync?: unknown;
            event?: { type?: unknown };
          };
          if (frame.type === "ready" && !syncedForSocket) {
            syncedForSocket = true;
            void this.syncChannelSubscriptions(signal, handlers);
            return;
          }
          if (frame.type === "subscribed" && typeof frame.channelId === "string") {
            const seq =
              typeof frame.seq === "number" && Number.isInteger(frame.seq) && frame.seq >= 0 ? frame.seq : 0;
            const epoch = typeof frame.epoch === "string" && frame.epoch.length > 0 ? frame.epoch : undefined;
            this.channelCursors.set(frame.channelId, epoch ? { seq, epoch } : { seq });
            this.replayFromZeroChannels.delete(frame.channelId);
            if (frame.resync === true) {
              handlers.onRelevantEvent("channel.resync");
            }
            return;
          }
          if (
            (frame.type === "unsubscribed" || (frame.type === "error" && frame.code === "forbidden")) &&
            typeof frame.channelId === "string"
          ) {
            this.subscribedChannels.delete(frame.channelId);
            this.knownChannelIds.delete(frame.channelId);
            this.channelCursors.delete(frame.channelId);
            this.replayFromZeroChannels.delete(frame.channelId);
            return;
          }
          if (frame.type === "event" && frame.event && typeof frame.event.type === "string") {
            if (
              typeof frame.channelId === "string" &&
              typeof frame.seq === "number" &&
              Number.isInteger(frame.seq) &&
              frame.seq >= 0
            ) {
              const prev = this.channelCursors.get(frame.channelId);
              if (!prev || frame.seq > prev.seq) {
                this.channelCursors.set(
                  frame.channelId,
                  prev?.epoch ? { seq: frame.seq, epoch: prev.epoch } : { seq: frame.seq },
                );
              }
            }
            if (isTrayRefreshEvent(frame.event.type)) {
              handlers.onRelevantEvent(frame.event.type);
            } else if (CHANNEL_LIST_EVENTS.has(frame.event.type)) {
              const eventChannelId =
                typeof (frame.event as { channelId?: unknown }).channelId === "string"
                  ? (frame.event as { channelId: string }).channelId
                  : null;
              this.channelSyncVersion++;
              if (eventChannelId && eventChannelId.length >= 1 && eventChannelId.length <= 64) {
                if (!this.channelCursors.has(eventChannelId)) {
                  this.replayFromZeroChannels.add(eventChannelId);
                }
                this.knownChannelIds.add(eventChannelId);
                this.reconcileSocketSubscriptions();
              }
              void this.syncChannelSubscriptions(signal, handlers);
            }
          }
        } catch {
          // Ignore malformed or binary frames.
        }
      };

      socket.onerror = () => {
        // Close event follows onerror; let onclose resolve cleanly.
      };

      socket.onclose = (ev) => {
        finish(typeof ev?.code === "number" ? ev.code : 1006);
      };
    });
  }

  private async runSseReconnectLoop(signal: AbortSignal, callbacks: AtWorkEventCallbacks): Promise<void> {
    if (!this.ssePath) return;
    let attempt = 0;
    let everConnected = false;

    while (!signal.aborted) {
      try {
        const result = await this.consumeSingleSseStream(this.ssePath, signal, {
          onConnected: () => {
            const wasReconnect = everConnected;
            everConnected = true;
            attempt = 0;
            if (wasReconnect) {
              callbacks.onReconnect?.();
            }
          },
          onRelevantEvent: callbacks.onRelevantEvent,
        });

        if (signal.aborted) return;
        if (result === "stop") return;
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof AtWorkClientError) {
          if (err.code === "auth_required") {
            callbacks.onAuthEnded?.(err.status ?? 401);
            return;
          }
          if (err.code === "cross_origin") {
            throw err;
          }
        }
      }

      attempt++;
      const delay = computeCrashBackoffMs(
        attempt,
        this.realtimeReconnectBaseMs,
        this.realtimeReconnectMaxMs,
        this.random,
      );
      await abortableSleep(delay, signal);
    }
  }

  private async consumeSingleSseStream(
    ssePath: string,
    signal: AbortSignal,
    handlers: {
      readonly onConnected: () => void;
      readonly onRelevantEvent: (eventType: string) => void;
    },
  ): Promise<"eof" | "stop"> {
    const url = this.buildSameOriginUrl(ssePath);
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
    if (res.status === 404 || res.status === 405) {
      await res.body?.cancel().catch(() => {});
      return "stop";
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      return "eof";
    }

    handlers.onConnected();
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
            if (isTrayRefreshEvent(currentEvent)) {
              handlers.onRelevantEvent(currentEvent);
            }
            currentEvent = "message";
          } else if (line.startsWith("event:")) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            const payload = line.slice(5).trim();
            if (currentEvent === "message" && payload.startsWith("{")) {
              try {
                const parsed = JSON.parse(payload) as { type?: unknown; event?: unknown };
                const nested =
                  typeof parsed.event === "object" && parsed.event !== null
                    ? (parsed.event as { type?: unknown }).type
                    : undefined;
                const kind =
                  typeof nested === "string"
                    ? nested
                    : typeof parsed.type === "string"
                      ? parsed.type
                      : typeof parsed.event === "string"
                        ? parsed.event
                        : null;
                if (kind && isTrayRefreshEvent(kind)) {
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
      return "eof";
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

/**
 * The decisions badge, as the web rail draws it on its Decisions place (`apps/web/src/frame/Rail.tsx`): "99+" past
 * 99, "N+" for a lower bound, "…" for an unchecked queue, and null when nothing waits.
 */
export function formatDecisionBadge(decisions: AtWorkDecisionCount | null | undefined): string | null {
  if (!decisions) return null;
  if (decisions.count === 0) return decisions.atLeast ? "…" : null;
  if (decisions.count > 99) return "99+";
  return decisions.atLeast ? `${decisions.count}+` : String(decisions.count);
}

function sectorItemLabel(sector: AtWorkSector): string {
  const name = safeLabel(sector.name, 40);
  if (sector.status === "paused") return `⏸ ${name} (paused)`;
  const runs = sector.runningProcessRuns;
  if (runs === null) return `▶ ${name}: process runs unavailable`;
  if (sector.processRunsTruncated) return `▶ ${name}: ${runs}+ process runs`;
  return `▶ ${name}: ${runs} process run${runs === 1 ? "" : "s"}`;
}

function formatProcessRunSummary(
  runs: number | null,
  truncated: boolean,
  hasActiveSectors: boolean,
): string | null {
  if (runs === null) return hasActiveSectors ? "process runs unavailable" : null;
  if (truncated) return `${runs}+ process runs`;
  if (runs > 0) return `${runs} process run${runs === 1 ? "" : "s"}`;
  return null;
}

/** Decisions and sectors menu items; counts only while the AtWork fetch is live. */
function operationsMenu(operations: AtWorkOperations | null | undefined, live: boolean): TrayMenuItem[] {
  const ops = live ? operations : null;
  const sectors = ops?.sectors ?? null;
  const paused = sectors?.filter((s) => s.status === "paused") ?? [];
  const pausedHint =
    paused.length > 0 ? ` · ${paused.length} sector${paused.length === 1 ? "" : "s"} paused` : "";
  const badge = formatDecisionBadge(ops?.decisions);
  const items: TrayMenuItem[] = [
    {
      type: "normal",
      id: "decisions.open",
      label: `${badge ? `Decisions (${badge})` : "Decisions"}${pausedHint}`,
      enabled: true,
    },
  ];

  let sectorsLabel = "Sectors";
  if (sectors !== null) {
    const activeSectorsCount = sectors.length - paused.length;
    const parts = [`${activeSectorsCount} active`];
    if (paused.length > 0) parts.push(`${paused.length} paused`);
    const runSummary = formatProcessRunSummary(
      ops?.runningProcessRuns ?? null,
      ops?.processRunsTruncated === true,
      activeSectorsCount > 0,
    );
    if (runSummary !== null) parts.push(runSummary);
    sectorsLabel = `Sectors: ${parts.join(" · ")}`;
  }
  items.push({ type: "normal", id: "sectors.open", label: sectorsLabel, enabled: true });

  // Sectors that need a look: paused ones first, then active ones with active, incomplete, or unavailable run scans.
  const notable = [
    ...paused,
    ...(sectors ?? []).filter(
      (s) =>
        s.status === "active" &&
        (s.runningProcessRuns === null || s.runningProcessRuns > 0 || s.processRunsTruncated === true),
    ),
  ];
  for (const sector of notable.slice(0, MAX_TRAY_SECTOR_ITEMS)) {
    items.push({ type: "normal", id: `sector:${sector.id}`, label: sectorItemLabel(sector), enabled: true });
  }
  if (notable.length > MAX_TRAY_SECTOR_ITEMS) {
    items.push({
      type: "normal",
      id: "status.sectors_overflow",
      label: `+${notable.length - MAX_TRAY_SECTOR_ITEMS} more sectors`,
      enabled: false,
    });
  }
  return items;
}

/** Pure presentation mapper turning live AtWork + Runner status into system tray title, tooltip, and menu items. */
export function buildTrayPresentation(
  atWork: AtWorkSnapshot,
  runner: RunnerStatus,
  options: { readonly notificationsEnabled: boolean },
): TrayPresentation {
  const live = atWork.status === "ok";
  // The workspace has one agent, its Principal Agent: no other face is shown, and other runs only count.
  const principal = principalOf(atWork.activeAgents);
  // A busy Principal is at least one run, even when the list of runs came without it.
  const runs =
    atWork.status === "auth_required"
      ? 0
      : Math.max(atWork.activeRuns.length, principal === undefined ? 0 : 1);
  const runsLabel = `${runs} run${runs === 1 ? "" : "s"}`;
  const operations = live ? (atWork.operations ?? null) : null;
  const badge = formatDecisionBadge(operations?.decisions);
  const titleBadge = badge !== null && badge !== "…" ? ` · ${badge} to decide` : "";
  const title = `${runs > 0 ? `${PRODUCT.name} (${runs})` : PRODUCT.name}${titleBadge}`;

  let workSummary: string;
  if (atWork.status === "auth_required") {
    workSummary = "Sign in required";
  } else if (atWork.status === "degraded") {
    workSummary = "Offline (retrying)";
  } else if (live && principal !== undefined) {
    const name = safeLabel(principal.name || principal.handle, 28);
    workSummary = runs > 1 ? `${name} at work (${runsLabel})` : `${name} at work`;
  } else if (runs > 0) {
    workSummary = `${runsLabel} in progress`;
  } else {
    workSummary = "Idle";
  }

  const runnerStateLabel = runner.state === "running" && runner.paused ? "running (paused)" : runner.state;
  const opsSummary: string[] = [];
  if (badge !== null) opsSummary.push(`Decisions: ${badge}`);
  const sectors = operations?.sectors ?? null;
  const pausedSectors = sectors?.filter((s) => s.status === "paused").length ?? 0;
  const activeSectors = sectors !== null ? sectors.length - pausedSectors : 0;
  if (pausedSectors > 0) opsSummary.push(`${pausedSectors} sector${pausedSectors === 1 ? "" : "s"} paused`);
  const runSummary = formatProcessRunSummary(
    operations?.runningProcessRuns ?? null,
    operations?.processRunsTruncated === true,
    activeSectors > 0,
  );
  if (runSummary !== null) opsSummary.push(runSummary);
  const ops = opsSummary.length > 0 ? ` | ${opsSummary.join(", ")}` : "";
  const tooltip = `${PRODUCT.name}: ${workSummary}${ops} | Runner: ${runnerStateLabel}`;

  const menu: TrayMenuItem[] = [];

  if (atWork.status === "auth_required") {
    menu.push({ type: "normal", id: "status.at_work", label: "At Work: Sign in required", enabled: false });
  } else if (atWork.status === "degraded") {
    menu.push({ type: "normal", id: "status.at_work", label: "At Work: Offline (retrying)", enabled: false });
  } else if (runs === 0) {
    menu.push({ type: "normal", id: "status.at_work", label: "At Work: Idle", enabled: false });
  } else {
    menu.push({ type: "normal", id: "status.at_work", label: `At Work: ${runsLabel}`, enabled: false });
    if (live && principal !== undefined) {
      const displayName = safeLabel(principal.name || principal.handle, 40);
      const handle = safeLabel(principal.handle, 24);
      menu.push({
        type: "normal",
        id: `agent:${principal.id}`,
        label: handle ? `● ${displayName} (@${handle})` : `● ${displayName}`,
        enabled: true,
      });
    }
  }

  menu.push({ type: "divider" });
  menu.push(...operationsMenu(atWork.operations, live));

  menu.push({ type: "divider" });
  menu.push({ type: "normal", id: "window.open", label: `Open ${PRODUCT.name}`, enabled: true });
  menu.push({ type: "normal", id: "window.quick_open", label: "Quick Open", enabled: true });
  menu.push({ type: "normal", id: "app.setup", label: "Setup & Pairing...", enabled: true });

  menu.push({ type: "divider" });
  menu.push({
    type: "normal",
    id: "status.runner",
    label: `Embedded Runner: ${runnerStateLabel}`,
    enabled: false,
  });

  if (runner.state === "unpaired" || runner.state === "auth_required") {
    menu.push({ type: "normal", id: "runner.pair", label: "Pair Embedded Runner...", enabled: true });
  } else if (runner.state === "running") {
    menu.push(
      runner.paused
        ? { type: "normal", id: "runner.resume", label: "Resume Runner", enabled: true }
        : { type: "normal", id: "runner.pause", label: "Pause Runner", enabled: true },
    );
    menu.push({ type: "normal", id: "runner.stop", label: "Stop Runner", enabled: true });
    menu.push({ type: "normal", id: "runner.restart", label: "Restart Runner", enabled: true });
  } else if (runner.state === "starting" || runner.state === "restarting") {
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
  private sessionEpoch = 0;
  private sessionAbort: AbortController | null = null;
  private realtimeAbort: AbortController | null = null;
  private pollAbort: AbortController | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollInFlight: Promise<void> | null = null;
  private pendingFollowUpRefresh = false;
  private realtimeRunning = false;
  private hydrated = false;
  private previousActiveById = new Map<string, AtWorkAgent>();
  private snapshot: AtWorkSnapshot = {
    status: "idle",
    activeAgents: [],
    activeRuns: [],
    lastUpdatedAt: null,
    lastError: null,
    consecutiveFailures: 0,
    operations: null,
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
      operations: this.snapshot.operations ?? null,
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const gen = ++this.generation;
    this.sessionEpoch++;
    this.sessionAbort = new AbortController();
    this.renderTray();
    if (this.client) {
      this.startRealtimeLoop(gen, this.sessionEpoch);
      void this.pollOnce(gen);
    }
  }

  /** Immediately aborts any in-flight HTTP/WS/SSE connection and cancels scheduled poll timers. */
  stop(): void {
    this.started = false;
    this.generation++;
    this.sessionEpoch++;
    this.clearPollTimer();
    this.abortInFlightPoll("tray_stopped");
    this.abortRealtime("tray_stopped");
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
        operations: null,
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

  /** Triggers an immediate poll and restarts realtime if auth recovered after `auth_required`. */
  async refreshNow(): Promise<AtWorkSnapshot> {
    if (!this.client) return this.getSnapshot();
    const gen = this.generation;
    const epoch = this.sessionEpoch;
    const controller = this.sessionAbort ?? new AbortController();
    this.clearPollTimer();
    await this.runSinglePoll(gen, epoch, controller.signal);
    if (this.started && gen === this.generation && epoch === this.sessionEpoch) {
      if (this.snapshot.status === "ok" && !this.realtimeRunning && this.sessionAbort) {
        this.startRealtimeLoop(gen, this.sessionEpoch);
      }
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

  private abortInFlightPoll(reason: string): void {
    this.pendingFollowUpRefresh = false;
    if (this.pollAbort) {
      this.pollAbort.abort(new Error(reason));
      this.pollAbort = null;
    }
    this.pollInFlight = null;
  }

  private abortRealtime(reason: string): void {
    this.realtimeRunning = false;
    if (this.realtimeAbort) {
      this.realtimeAbort.abort(new Error(reason));
      this.realtimeAbort = null;
    }
  }

  /**
   * Invalidates the active session epoch, aborts any in-flight HTTP poll or realtime socket,
   * clears stale active agents/runs, and transitions the tray immediately into `auth_required`.
   */
  private handleAuthLoss(reason: string, failures: number): void {
    this.sessionEpoch++;
    this.clearPollTimer();
    this.abortInFlightPoll("auth_ended");
    this.abortRealtime("auth_ended");
    this.hydrated = false;
    this.previousActiveById.clear();
    this.snapshot = {
      status: "auth_required",
      activeAgents: [],
      activeRuns: [],
      lastUpdatedAt: this.snapshot.lastUpdatedAt,
      lastError: reason,
      consecutiveFailures: failures,
      operations: null,
    };
    this.renderTray();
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

  private startRealtimeLoop(gen: number, epoch: number): void {
    const client = this.client;
    if (!client?.connectEvents || this.realtimeRunning || !this.sessionAbort) return;
    this.realtimeRunning = true;
    const rtAbort = new AbortController();
    this.realtimeAbort = rtAbort;
    const parentSignal = this.sessionAbort.signal;
    const onParentAbort = () => rtAbort.abort(parentSignal.reason);
    if (parentSignal.aborted) {
      rtAbort.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    const signal = rtAbort.signal;

    void client
      .connectEvents(signal, {
        onRelevantEvent: () => {
          if (gen !== this.generation || epoch !== this.sessionEpoch || signal.aborted) return;
          this.clearPollTimer();
          void this.pollOnce(gen);
        },
        onReconnect: () => {
          if (gen !== this.generation || epoch !== this.sessionEpoch || signal.aborted) return;
          this.clearPollTimer();
          void this.pollOnce(gen);
        },
        onAuthEnded: () => {
          if (gen !== this.generation || epoch !== this.sessionEpoch || signal.aborted) return;
          this.handleAuthLoss("Session ended; sign in again", this.snapshot.consecutiveFailures);
        },
      })
      .catch(() => {
        // Polling remains authoritative if realtime fails.
      })
      .finally(() => {
        parentSignal.removeEventListener("abort", onParentAbort);
        if (this.realtimeAbort === rtAbort) {
          this.realtimeAbort = null;
        }
        if (gen === this.generation && epoch === this.sessionEpoch) {
          this.realtimeRunning = false;
        }
      });
  }

  private async pollOnce(gen: number): Promise<void> {
    if (!this.started || gen !== this.generation || !this.sessionAbort) return;
    const epoch = this.sessionEpoch;
    await this.runSinglePoll(gen, epoch, this.sessionAbort.signal);
    if (
      this.started &&
      gen === this.generation &&
      epoch === this.sessionEpoch &&
      this.snapshot.status === "ok" &&
      !this.realtimeRunning &&
      this.sessionAbort
    ) {
      this.startRealtimeLoop(gen, this.sessionEpoch);
    }
    if (this.started && gen === this.generation && epoch === this.sessionEpoch) {
      this.scheduleNextPoll(gen);
    }
  }

  private async runSinglePoll(gen: number, epoch: number, parentSignal: AbortSignal): Promise<void> {
    if (this.pollInFlight) {
      if (gen === this.generation && epoch === this.sessionEpoch && !parentSignal.aborted) {
        this.pendingFollowUpRefresh = true;
      }
      await this.pollInFlight;
      return;
    }

    if (gen !== this.generation || epoch !== this.sessionEpoch || parentSignal.aborted) {
      return;
    }

    let finished = false;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        do {
          this.pendingFollowUpRefresh = false;
          const pollController = new AbortController();
          const onParentAbort = () => pollController.abort(parentSignal.reason);
          if (parentSignal.aborted) {
            pollController.abort(parentSignal.reason);
          } else {
            parentSignal.addEventListener("abort", onParentAbort, { once: true });
          }
          this.pollAbort = pollController;

          try {
            await this.executePoll(gen, epoch, pollController.signal);
          } finally {
            parentSignal.removeEventListener("abort", onParentAbort);
            if (this.pollAbort === pollController) {
              this.pollAbort = null;
            }
          }
        } while (
          this.pendingFollowUpRefresh &&
          gen === this.generation &&
          epoch === this.sessionEpoch &&
          this.snapshot.status !== "auth_required" &&
          !parentSignal.aborted
        );
      } finally {
        finished = true;
        if (run !== null && this.pollInFlight === run) {
          this.pollInFlight = null;
          this.pendingFollowUpRefresh = false;
        }
      }
    })();
    if (!finished) {
      this.pollInFlight = run;
    }
    await run;
  }

  private async executePoll(gen: number, epoch: number, signal: AbortSignal): Promise<void> {
    const client = this.client;
    if (!client || signal.aborted || gen !== this.generation || epoch !== this.sessionEpoch) return;

    try {
      const data = await client.fetchAtWork(signal);
      if (gen !== this.generation || epoch !== this.sessionEpoch || signal.aborted) return;

      const activeAgents = selectAgentsAtWork(data.agents, data.runs);
      this.snapshot = {
        status: "ok",
        activeAgents,
        activeRuns: data.runs,
        lastUpdatedAt: new Date(this.now()).toISOString(),
        lastError: null,
        consecutiveFailures: 0,
        operations: data.operations ?? null,
      };
      this.renderTray();
      this.emitTransitions(activeAgents);
    } catch (err) {
      if (gen !== this.generation || epoch !== this.sessionEpoch || signal.aborted) return;
      if (err instanceof AtWorkClientError && err.code === "aborted") return;

      const failures = this.snapshot.consecutiveFailures + 1;
      const isAuth = err instanceof AtWorkClientError && err.code === "auth_required";
      const safeErr = sanitizeLogLine(err instanceof Error ? err.message : String(err), {
        maxLineLength: 240,
      }).text;

      if (isAuth) {
        this.handleAuthLoss(safeErr, failures);
      } else {
        this.snapshot = {
          ...this.snapshot,
          status: "degraded",
          lastError: safeErr,
          consecutiveFailures: failures,
        };
        this.renderTray();
      }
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
      // Only the Principal Agent tells it finished: an older agent's run only counts.
      for (const agent of finished.filter((each) => principalOf([each]) === each)) {
        const displayName = agent.name || agent.handle;
        this.notifications.notify({
          title: `${displayName} finished working`,
          subtitle: PRODUCT.name,
          body: "It is idle now.",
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
