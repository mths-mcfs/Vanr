import { beforeEach, describe, expect, test } from "bun:test";
import {
  createMetricsRegistry,
  HTTP_DURATION_BUCKETS,
  isMetricsAuthorized,
  MAX_ROUTE_LABELS,
  metrics,
  normalizeRoutePath,
  OTHER_ROUTE_LABEL,
} from "../src/metrics";

const SAMPLE_GAUGES = {
  outboxPending: 7,
  outboxFailed: 2,
  activeRuns: 3,
  runnersConnected: 4,
  browserSocketsConnected: 11,
};

describe("normalizeRoutePath", () => {
  test.each<[string, string]>([
    ["/", "/"],
    ["", "/"],
    ["///api//v1///me///", "/api/v1/me"],
    ["/api/v1/me?token=secret#frag", "/api/v1/me"],
    [
      "/api/v1/workspaces/ws_abc123/channels/ch_def456/messages/msg_789",
      "/api/v1/workspaces/:id/channels/:id/messages/:id",
    ],
    ["/api/v1/agents/agt_01JD7Z3K9M/runs/run_01JD7Z9XYZ", "/api/v1/agents/:id/runs/:id"],
    ["/api/v1/collections/col__0123456789abcdef", "/api/v1/collections/:id"],
    ["/api/v1/items/550e8400-e29b-41d4-a716-446655440000", "/api/v1/items/:id"],
    ["/api/v1/orders/987654321", "/api/v1/orders/:id"],
    ["/api/v1/commits/0123456789abcdef0123456789abcdef01234567", "/api/v1/commits/:id"],
    ["/api/v1/tokens/AbCdEfGhIjKlMnOpQrStUvWxYz", "/api/v1/tokens/:id"],
    [
      "/api/v1/workspaces/ws_1/agents/agt_1/assignment-command-approval",
      "/api/v1/workspaces/:id/agents/:id/assignment-command-approval",
    ],
    ["/api/v1/webhooks/bridges/brg_123", "/api/v1/webhooks/bridges/:id"],
    ["/api/v1/webhooks/bridges/brg_123/secret-token-value", "/api/v1/webhooks/bridges/:id/:id"],
    ["/api/v1/webhooks/bridges/any/short/extra", "/api/v1/webhooks/bridges/:id/:id/:id"],
    ["/api/v1/hooks/routines/rt_123", "/api/v1/hooks/routines/:id"],
    ["/api/v1/hooks/routines/plainsecret", "/api/v1/hooks/routines/:id"],
    ["/api/v1/hooks/abc/secret", "/api/v1/hooks/:id/:id"],
    ["/api/v1/hooks/agent-mail", "/api/v1/hooks/agent-mail"],
    ["/api/v1/hooks/google-calendar", "/api/v1/hooks/google-calendar"],
    ["/api/v1/hooks/agent-mail/extra-secret", "/api/v1/hooks/agent-mail/:id"],
    ["/api/v1/runner-pairings/A3K9P2", "/api/v1/runner-pairings/:id"],
    ["/api/v1/runner-pairings/A3K9P2/deny", "/api/v1/runner-pairings/:id/deny"],
    [
      "/api/v1/workspaces/ws_1/runner-pairings/A3K9P2/confirm",
      "/api/v1/workspaces/:id/runner-pairings/:id/confirm",
    ],
    ["/api/v1/runner-pairings/token", "/api/v1/runner-pairings/token"],
    ["/api/v1/runner-pairings/:pairingCode", "/api/v1/runner-pairings/:pairingCode"],
    [
      "/api/v1/workspaces/:workspaceId/runner-pairings/:pairingCode/confirm",
      "/api/v1/workspaces/:workspaceId/runner-pairings/:pairingCode/confirm",
    ],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeRoutePath(input)).toBe(expected);
  });
});

describe("isMetricsAuthorized", () => {
  test.each<[string, string | null | undefined, string | null | undefined, boolean]>([
    ["missing configured token", "Bearer secret-123", undefined, false],
    ["null configured token", "Bearer secret-123", null, false],
    ["empty configured token", "Bearer secret-123", "", false],
    ["whitespace configured token", "Bearer secret-123", "   ", false],
    ["missing auth header", undefined, "secret-123", false],
    ["null auth header", null, "secret-123", false],
    ["empty auth header", "", "secret-123", false],
    ["wrong scheme Basic", "Basic secret-123", "secret-123", false],
    ["lowercase bearer", "bearer secret-123", "secret-123", false],
    ["missing space after Bearer", "Bearersecret-123", "secret-123", false],
    ["empty bearer token", "Bearer ", "secret-123", false],
    ["raw token without prefix", "secret-123", "secret-123", false],
    ["wrong token same length", "Bearer secret-124", "secret-123", false],
    ["wrong token different length", "Bearer short", "secret-123", false],
    ["matching token", "Bearer secret-123", "secret-123", true],
  ])("%s", (_label, authHeader, configuredToken, expected) => {
    expect(isMetricsAuthorized(authHeader, configuredToken)).toBe(expected);
  });
});

describe("MetricsRegistry", () => {
  beforeEach(() => {
    metrics.reset();
  });

  test("caps distinct route labels at MAX_ROUTE_LABELS and funnels overflow into __other__", () => {
    const registry = createMetricsRegistry();
    registry.recordHttpRequest({ method: "GET", path: OTHER_ROUTE_LABEL, status: 404, durationMs: 1 });
    for (let i = 0; i < MAX_ROUTE_LABELS; i++) {
      registry.recordHttpRequest({ method: "GET", path: `/api/v1/route-${i}`, status: 200, durationMs: 5 });
    }
    for (let i = 0; i < 15; i++) {
      registry.recordHttpRequest({
        method: "GET",
        path: `/api/v1/overflow-${i}`,
        status: 404,
        durationMs: 10,
      });
    }
    registry.recordHttpRequest({ method: "GET", path: "/api/v1/route-0", status: 200, durationMs: 1 });

    const snap = registry.snapshot(SAMPLE_GAUGES);
    const routes = new Set(snap.httpDuration.map((entry) => entry.route));
    expect(routes.size).toBe(MAX_ROUTE_LABELS + 1);
    expect(routes.has("/api/v1/route-0")).toBe(true);
    expect(routes.has("/api/v1/overflow-0")).toBe(false);
    expect(routes.has(OTHER_ROUTE_LABEL)).toBe(true);

    const overflow = snap.httpRequests.find((entry) => entry.route === OTHER_ROUTE_LABEL);
    expect(overflow).toEqual({ method: "GET", route: OTHER_ROUTE_LABEL, statusClass: "4xx", count: 16 });
    const first = snap.httpRequests.find((entry) => entry.route === "/api/v1/route-0");
    expect(first?.count).toBe(2);

    registry.reset();
    registry.recordHttpRequest({ method: "GET", path: "/api/v1/fresh", status: 200, durationMs: 2 });
    expect(registry.snapshot(SAMPLE_GAUGES).httpRequests).toEqual([
      { method: "GET", route: "/api/v1/fresh", statusClass: "2xx", count: 1 },
    ]);
  });

  test("records HTTP counters, cumulative histogram buckets, sum, count, and normalizes methods", () => {
    const registry = createMetricsRegistry();
    registry.recordHttpRequest({
      method: "get",
      path: "/api/v1/workspaces/ws_1/channels",
      status: 201,
      durationMs: 50,
    });
    registry.recordHttpRequest({
      method: "GET",
      path: "/api/v1/workspaces/ws_2/channels",
      status: 204,
      durationMs: 200,
    });
    registry.recordHttpRequest({
      method: "GET",
      path: "/api/v1/workspaces/ws_3/channels",
      status: 503,
      durationMs: 15_000,
    });
    registry.recordHttpRequest({ method: "BOGUS", path: "/api/v1/me", status: 302, durationMs: Number.NaN });
    registry.recordHttpRequest({ method: "POST", path: "/api/v1/me", status: 401, durationMs: -50 });

    const snap = registry.snapshot(SAMPLE_GAUGES);
    expect(snap.httpRequests).toEqual([
      { method: "GET", route: "/api/v1/workspaces/:id/channels", statusClass: "2xx", count: 2 },
      { method: "GET", route: "/api/v1/workspaces/:id/channels", statusClass: "5xx", count: 1 },
      { method: "OTHER", route: "/api/v1/me", statusClass: "3xx", count: 1 },
      { method: "POST", route: "/api/v1/me", statusClass: "4xx", count: 1 },
    ]);

    const hist = snap.httpDuration.find(
      (entry) => entry.method === "GET" && entry.route === "/api/v1/workspaces/:id/channels",
    );
    expect(hist).toBeDefined();
    expect(hist?.count).toBe(3);
    expect(hist?.sum).toBeCloseTo(15.25, 6);
    expect(hist?.buckets).toEqual([
      { le: 0.005, count: 0 },
      { le: 0.01, count: 0 },
      { le: 0.025, count: 0 },
      { le: 0.05, count: 1 },
      { le: 0.1, count: 1 },
      { le: 0.25, count: 2 },
      { le: 0.5, count: 2 },
      { le: 1, count: 2 },
      { le: 2.5, count: 2 },
      { le: 5, count: 2 },
      { le: 10, count: 2 },
    ]);
  });

  test("records AI call outcomes and costUsd while ignoring invalid costs and outcomes", () => {
    const registry = createMetricsRegistry();
    registry.recordAiCall({ outcome: "ok", costUsd: 0.125 });
    registry.recordAiCall({ outcome: "ok", costUsd: 0.25 });
    registry.recordAiCall({ outcome: "error", costUsd: Number.NaN });
    registry.recordAiCall({ outcome: "budget", costUsd: -1.5 });
    registry.recordAiCall({ outcome: "canceled", costUsd: Number.POSITIVE_INFINITY });
    registry.recordAiCall({ outcome: "canceled" });
    registry.recordAiCall({ outcome: "bogus" as "ok", costUsd: 99 });

    const snap = registry.snapshot(SAMPLE_GAUGES);
    expect(snap.aiCalls).toEqual({ ok: 2, error: 1, budget: 1, canceled: 2 });
    expect(snap.aiCostUsdTotal).toBeCloseTo(0.375, 6);
  });

  test("renders valid Prometheus text exposition with escaping, cumulative buckets, and operational gauges", () => {
    const registry = createMetricsRegistry();
    registry.recordHttpRequest({
      method: "GET",
      path: '/api/v1/echo/a"b\\c\nd',
      status: 200,
      durationMs: 30,
    });
    registry.recordAiCall({ outcome: "ok", costUsd: 0.5 });

    const text = registry.renderPrometheus({
      outboxPending: 7,
      outboxFailed: -3,
      activeRuns: Number.NaN,
      runnersConnected: 4,
      browserSocketsConnected: 11,
    });

    expect(text.endsWith("\n")).toBe(true);
    expect(text).toContain("# HELP vanr_http_requests_total ");
    expect(text).toContain("# TYPE vanr_http_requests_total counter");
    expect(text).toContain(
      'vanr_http_requests_total{method="GET",route="/api/v1/echo/a\\"b\\\\c\\nd",status_class="2xx"} 1',
    );
    expect(text).toContain("# HELP vanr_http_request_duration_seconds ");
    expect(text).toContain("# TYPE vanr_http_request_duration_seconds histogram");
    for (const le of HTTP_DURATION_BUCKETS) {
      const expectedCount = le >= 0.03 ? 1 : 0;
      expect(text).toContain(
        `vanr_http_request_duration_seconds_bucket{method="GET",route="/api/v1/echo/a\\"b\\\\c\\nd",le="${le}"} ${expectedCount}`,
      );
    }
    expect(text).toContain(
      'vanr_http_request_duration_seconds_bucket{method="GET",route="/api/v1/echo/a\\"b\\\\c\\nd",le="+Inf"} 1',
    );
    expect(text).toContain(
      'vanr_http_request_duration_seconds_sum{method="GET",route="/api/v1/echo/a\\"b\\\\c\\nd"} 0.03',
    );
    expect(text).toContain(
      'vanr_http_request_duration_seconds_count{method="GET",route="/api/v1/echo/a\\"b\\\\c\\nd"} 1',
    );
    expect(text).toContain("# TYPE vanr_ai_calls_total counter");
    expect(text).toContain('vanr_ai_calls_total{outcome="ok"} 1');
    expect(text).toContain('vanr_ai_calls_total{outcome="error"} 0');
    expect(text).toContain('vanr_ai_calls_total{outcome="budget"} 0');
    expect(text).toContain('vanr_ai_calls_total{outcome="canceled"} 0');
    expect(text).toContain("# TYPE vanr_ai_cost_usd_total counter");
    expect(text).toContain("vanr_ai_cost_usd_total 0.5");
    expect(text).toContain("# TYPE vanr_outbox_pending gauge\nvanr_outbox_pending 7");
    expect(text).toContain("# TYPE vanr_outbox_failed gauge\nvanr_outbox_failed 0");
    expect(text).toContain("# TYPE vanr_active_runs gauge\nvanr_active_runs 0");
    expect(text).toContain("# TYPE vanr_runners_connected gauge\nvanr_runners_connected 4");
    expect(text).toContain("# TYPE vanr_browser_sockets_connected gauge\nvanr_browser_sockets_connected 11");
  });

  test("returns defensive snapshot copies and supports singleton metrics", () => {
    metrics.recordAiCall({ outcome: "ok", costUsd: 1.25 });
    const first = metrics.snapshot(SAMPLE_GAUGES);
    first.aiCalls.ok = 999;
    first.gauges.outboxPending = 999;
    const second = metrics.snapshot(SAMPLE_GAUGES);
    expect(second.aiCalls.ok).toBe(1);
    expect(second.gauges.outboxPending).toBe(7);
  });
});
