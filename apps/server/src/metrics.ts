import { createHash, timingSafeEqual } from "node:crypto";

export const MAX_ROUTE_LABELS = 200;
export const OTHER_ROUTE_LABEL = "__other__";
export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

const AI_OUTCOMES = ["ok", "error", "budget", "canceled"] as const;
export type AiCallOutcome = (typeof AI_OUTCOMES)[number];

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const STATIC_HOOK_SEGMENTS = new Set(["agent-mail", "google-calendar", "routines"]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIXED_ID_RE = /^[a-z]{1,12}_+[A-Za-z0-9-]+$/i;
const NUMERIC_ID_RE = /^\d+$/;
const LONG_HEX_RE = /^[0-9a-f]{16,}$/i;
const LOWER_KEBAB_RE = /^[a-z]+(?:-[a-z]+)*$/;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9._~-]{24,}$/;

export interface OperationalGauges {
  outboxPending: number;
  outboxFailed: number;
  activeRuns: number;
  runnersConnected: number;
  browserSocketsConnected: number;
}

export interface HttpRequestInput {
  method: string;
  path: string;
  status: number;
  durationMs: number;
}

export interface AiCallInput {
  outcome: AiCallOutcome;
  costUsd?: number;
}

export interface HttpRequestCounterSnapshot {
  method: string;
  route: string;
  statusClass: string;
  count: number;
}

export interface HttpDurationHistogramSnapshot {
  method: string;
  route: string;
  buckets: { le: number; count: number }[];
  sum: number;
  count: number;
}

export interface MetricsSnapshot {
  httpRequests: HttpRequestCounterSnapshot[];
  httpDuration: HttpDurationHistogramSnapshot[];
  aiCalls: Record<AiCallOutcome, number>;
  aiCostUsdTotal: number;
  gauges: OperationalGauges;
}

interface DurationHistogramEntry {
  method: string;
  route: string;
  buckets: number[];
  sum: number;
  count: number;
}

function isDynamicSegment(segment: string): boolean {
  return (
    UUID_RE.test(segment) ||
    PREFIXED_ID_RE.test(segment) ||
    NUMERIC_ID_RE.test(segment) ||
    LONG_HEX_RE.test(segment) ||
    (OPAQUE_TOKEN_RE.test(segment) && !LOWER_KEBAB_RE.test(segment))
  );
}

export function normalizeRoutePath(rawPath: string): string {
  const pathOnly = rawPath.split(/[?#]/, 1)[0] ?? "";
  const segments = pathOnly.split("/").filter(Boolean);
  if (segments.length === 0) return "/";

  if (segments[0] === "api" && segments[1] === "v1") {
    let maskFrom = -1;
    if (segments[2] === "webhooks" && segments[3] === "bridges") maskFrom = 4;
    else if (segments[2] === "hooks") {
      maskFrom = segments[3] && STATIC_HOOK_SEGMENTS.has(segments[3]) ? 4 : 3;
    }
    if (maskFrom !== -1) {
      for (let i = maskFrom; i < segments.length; i++) segments[i] = ":id";
      return `/${segments.join("/")}`;
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === undefined) continue;
    if (segments[i - 1] === "runner-pairings" && segment !== "token" && !segment.startsWith(":")) {
      segments[i] = ":id";
      continue;
    }
    if (isDynamicSegment(segment)) segments[i] = ":id";
  }
  return `/${segments.join("/")}`;
}

function normalizeMethod(method: string): string {
  const upper = method.toUpperCase();
  return ALLOWED_METHODS.has(upper) ? upper : "OTHER";
}

function statusClassOf(status: number): string {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return "other";
}

function nonNegativeFinite(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function formatLabels(labels: Record<string, string>): string {
  const pairs = Object.entries(labels).map(([k, v]) => {
    const escaped = v.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
    return `${k}="${escaped}"`;
  });
  return `{${pairs.join(",")}}`;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function isMetricsAuthorized(
  authHeader: string | null | undefined,
  configuredToken: string | null | undefined,
): boolean {
  if (typeof configuredToken !== "string" || configuredToken.trim().length === 0) return false;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) return false;
  const presented = authHeader.slice(7);
  if (presented.length === 0) return false;
  return timingSafeEqual(sha256Digest(presented), sha256Digest(configuredToken));
}

function emptyAiCalls(): Record<AiCallOutcome, number> {
  return { ok: 0, error: 0, budget: 0, canceled: 0 };
}

export class MetricsRegistry {
  private readonly knownRoutes = new Set<string>();
  private readonly httpRequests = new Map<string, HttpRequestCounterSnapshot>();
  private readonly httpDuration = new Map<string, DurationHistogramEntry>();
  private aiCalls = emptyAiCalls();
  private aiCostUsdTotal = 0;

  private boundedRoute(rawPath: string): string {
    if (rawPath === OTHER_ROUTE_LABEL) return OTHER_ROUTE_LABEL;
    const route = normalizeRoutePath(rawPath);
    if (this.knownRoutes.has(route)) return route;
    if (this.knownRoutes.size < MAX_ROUTE_LABELS) {
      this.knownRoutes.add(route);
      return route;
    }
    return OTHER_ROUTE_LABEL;
  }

  recordHttpRequest(input: HttpRequestInput): void {
    const method = normalizeMethod(input.method);
    const route = this.boundedRoute(input.path);
    const statusClass = statusClassOf(input.status);
    const durationSeconds = nonNegativeFinite(input.durationMs) / 1000;

    const reqKey = JSON.stringify([method, route, statusClass]);
    const reqEntry = this.httpRequests.get(reqKey);
    if (reqEntry) {
      reqEntry.count += 1;
    } else {
      this.httpRequests.set(reqKey, { method, route, statusClass, count: 1 });
    }

    const durKey = JSON.stringify([method, route]);
    let durEntry = this.httpDuration.get(durKey);
    if (!durEntry) {
      durEntry = {
        method,
        route,
        buckets: new Array<number>(HTTP_DURATION_BUCKETS.length).fill(0),
        sum: 0,
        count: 0,
      };
      this.httpDuration.set(durKey, durEntry);
    }
    for (let i = 0; i < HTTP_DURATION_BUCKETS.length; i++) {
      const bound = HTTP_DURATION_BUCKETS[i];
      if (bound !== undefined && durationSeconds <= bound) {
        durEntry.buckets[i] = (durEntry.buckets[i] ?? 0) + 1;
      }
    }
    durEntry.sum += durationSeconds;
    durEntry.count += 1;
  }

  recordAiCall(input: AiCallInput): void {
    if (!AI_OUTCOMES.includes(input.outcome)) return;
    this.aiCalls[input.outcome] += 1;
    if (typeof input.costUsd === "number" && Number.isFinite(input.costUsd) && input.costUsd > 0) {
      this.aiCostUsdTotal += input.costUsd;
    }
  }

  snapshot(gauges: OperationalGauges): MetricsSnapshot {
    return {
      httpRequests: Array.from(this.httpRequests.values(), (entry) => ({ ...entry })),
      httpDuration: Array.from(this.httpDuration.values(), (entry) => ({
        method: entry.method,
        route: entry.route,
        buckets: HTTP_DURATION_BUCKETS.map((le, i) => ({ le, count: entry.buckets[i] ?? 0 })),
        sum: entry.sum,
        count: entry.count,
      })),
      aiCalls: { ...this.aiCalls },
      aiCostUsdTotal: this.aiCostUsdTotal,
      gauges: {
        outboxPending: nonNegativeFinite(gauges.outboxPending),
        outboxFailed: nonNegativeFinite(gauges.outboxFailed),
        activeRuns: nonNegativeFinite(gauges.activeRuns),
        runnersConnected: nonNegativeFinite(gauges.runnersConnected),
        browserSocketsConnected: nonNegativeFinite(gauges.browserSocketsConnected),
      },
    };
  }

  renderPrometheus(gauges: OperationalGauges): string {
    const snap = this.snapshot(gauges);
    const lines: string[] = [
      "# HELP vanr_http_requests_total Total HTTP requests by method, normalized route, and status class.",
      "# TYPE vanr_http_requests_total counter",
    ];
    for (const entry of snap.httpRequests) {
      lines.push(
        `vanr_http_requests_total${formatLabels({ method: entry.method, route: entry.route, status_class: entry.statusClass })} ${entry.count}`,
      );
    }

    lines.push(
      "# HELP vanr_http_request_duration_seconds HTTP request duration in seconds.",
      "# TYPE vanr_http_request_duration_seconds histogram",
    );
    for (const entry of snap.httpDuration) {
      for (const bucket of entry.buckets) {
        lines.push(
          `vanr_http_request_duration_seconds_bucket${formatLabels({ method: entry.method, route: entry.route, le: String(bucket.le) })} ${bucket.count}`,
        );
      }
      lines.push(
        `vanr_http_request_duration_seconds_bucket${formatLabels({ method: entry.method, route: entry.route, le: "+Inf" })} ${entry.count}`,
        `vanr_http_request_duration_seconds_sum${formatLabels({ method: entry.method, route: entry.route })} ${entry.sum}`,
        `vanr_http_request_duration_seconds_count${formatLabels({ method: entry.method, route: entry.route })} ${entry.count}`,
      );
    }

    lines.push("# HELP vanr_ai_calls_total Total AI calls by outcome.", "# TYPE vanr_ai_calls_total counter");
    for (const outcome of AI_OUTCOMES) {
      lines.push(`vanr_ai_calls_total${formatLabels({ outcome })} ${snap.aiCalls[outcome]}`);
    }

    lines.push(
      "# HELP vanr_ai_cost_usd_total Total AI cost in USD.",
      "# TYPE vanr_ai_cost_usd_total counter",
      `vanr_ai_cost_usd_total ${snap.aiCostUsdTotal}`,
    );

    const operationalGauges: [string, string, number][] = [
      ["vanr_outbox_pending", "Pending outbox entries.", snap.gauges.outboxPending],
      ["vanr_outbox_failed", "Failed outbox entries.", snap.gauges.outboxFailed],
      ["vanr_active_runs", "Currently active agent runs.", snap.gauges.activeRuns],
      ["vanr_runners_connected", "Currently connected runners.", snap.gauges.runnersConnected],
      [
        "vanr_browser_sockets_connected",
        "Currently connected browser sockets.",
        snap.gauges.browserSocketsConnected,
      ],
    ];
    for (const [name, help, value] of operationalGauges) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${value}`);
    }

    return `${lines.join("\n")}\n`;
  }

  reset(): void {
    this.knownRoutes.clear();
    this.httpRequests.clear();
    this.httpDuration.clear();
    this.aiCalls = emptyAiCalls();
    this.aiCostUsdTotal = 0;
  }
}

export function createMetricsRegistry(): MetricsRegistry {
  return new MetricsRegistry();
}

export const metrics = createMetricsRegistry();
