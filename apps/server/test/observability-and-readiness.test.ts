import { describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { loadConfig } from "../src/config";
import { metrics } from "../src/metrics";
import { holdNextIndexWrite, body as read, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { principalIn, seedWorkspace } from "./seed";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("probe") });
  const port = probe.port;
  probe.stop(true);
  if (port === undefined) throw new Error("no port");
  return port;
}

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const original = process.stderr.write.bind(process.stderr);
  let buffer = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await fn();
    const lines = buffer
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    return { result, lines };
  } finally {
    process.stderr.write = original;
  }
}

describe("loadConfig observability and cluster fail-closed rules", () => {
  const cases: {
    name: string;
    env: Record<string, string | undefined>;
    error?: RegExp;
    expected?: {
      metricsToken: string | null;
      cluster: {
        mode: "single" | "cluster";
        instanceLockWaitMs: number;
        drainGraceMs: number;
        realtimeBroker: "memory" | "postgres";
      };
    };
  }[] = [
    {
      name: "defaults to single mode, memory broker, zero waits, and null metrics token",
      env: {},
      expected: {
        metricsToken: null,
        cluster: { mode: "single", instanceLockWaitMs: 0, drainGraceMs: 0, realtimeBroker: "memory" },
      },
    },
    {
      name: "normalizes blank or whitespace METRICS_TOKEN to null",
      env: { METRICS_TOKEN: "   " },
      expected: {
        metricsToken: null,
        cluster: { mode: "single", instanceLockWaitMs: 0, drainGraceMs: 0, realtimeBroker: "memory" },
      },
    },
    {
      name: "trims configured METRICS_TOKEN and parses bounded waits",
      env: { METRICS_TOKEN: "  sec-tok-123  ", INSTANCE_LOCK_WAIT_MS: "1500", DRAIN_GRACE_MS: "2500" },
      expected: {
        metricsToken: "sec-tok-123",
        cluster: { mode: "single", instanceLockWaitMs: 1500, drainGraceMs: 2500, realtimeBroker: "memory" },
      },
    },
    {
      name: "rejects INSTANCE_MODE=cluster when DATABASE_URL is absent",
      env: { INSTANCE_MODE: "cluster" },
      error: /INSTANCE_MODE=cluster requires DATABASE_URL/,
    },
    {
      name: "rejects INSTANCE_MODE=cluster when DATABASE_URL is empty",
      env: { INSTANCE_MODE: "cluster", DATABASE_URL: "" },
      error: /INSTANCE_MODE=cluster requires DATABASE_URL/,
    },
    {
      name: "rejects REALTIME_BROKER=postgres when DATABASE_URL is absent",
      env: { REALTIME_BROKER: "postgres" },
      error: /REALTIME_BROKER=postgres requires DATABASE_URL/,
    },
    {
      name: "rejects REALTIME_BROKER=postgres when DATABASE_URL is empty",
      env: { REALTIME_BROKER: "postgres", DATABASE_URL: "" },
      error: /REALTIME_BROKER=postgres requires DATABASE_URL/,
    },
    {
      name: "accepts cluster mode and postgres broker with DATABASE_URL",
      env: {
        DATABASE_URL: "postgres://vanr:pass@localhost:5432/vanr",
        INSTANCE_MODE: "cluster",
        REALTIME_BROKER: "postgres",
        INSTANCE_LOCK_WAIT_MS: "5000",
        DRAIN_GRACE_MS: "1000",
      },
      expected: {
        metricsToken: null,
        cluster: {
          mode: "cluster",
          instanceLockWaitMs: 5000,
          drainGraceMs: 1000,
          realtimeBroker: "postgres",
        },
      },
    },
  ];

  test.each(cases)("$name", ({ env, error, expected }) => {
    if (error) {
      expect(() => loadConfig(env)).toThrow(error);
      return;
    }
    const cfg = loadConfig(env);
    expect(cfg.metricsToken).toBe(expected?.metricsToken ?? null);
    if (!expected) throw new Error("expected config result");
    expect(cfg.cluster).toEqual(expected.cluster);
  });
});

describe("request correlation", () => {
  test(
    "echoes valid X-Request-Id, replaces invalid or CRLF values, and stamps requestId on error logs",
    async () => {
      const server = await startTestServer();
      try {
        const valid = await fetch(`${server.url}/api/v1/health`, {
          headers: { "x-request-id": "req_abc-123.ok" },
        });
        expect(valid.status).toBe(200);
        expect(valid.headers.get("x-request-id")).toBe("req_abc-123.ok");

        const invalid = await fetch(`${server.url}/api/v1/health`, {
          headers: { "x-request-id": "bad id with spaces" },
        });
        expect(invalid.status).toBe(200);
        const generated = invalid.headers.get("x-request-id") ?? "";
        expect(generated).toMatch(UUID_RE);
        expect(generated).not.toBe("bad id with spaces");

        const crlf = await fetch(`${server.url}/api/v1/health`, {
          headers: { "x-request-id": "abc%0d%0ainjected" },
        });
        expect(crlf.status).toBe(200);
        expect(crlf.headers.get("x-request-id")).toMatch(UUID_RE);

        const originalGetSession = server.deps.auth.api.getSession;
        server.deps.auth.api.getSession = (() => {
          throw new Error("boom");
        }) as unknown as typeof originalGetSession;
        try {
          const { result: errRes, lines } = await captureStderr(() =>
            fetch(`${server.url}/api/v1/me`, { headers: { "x-request-id": "trace-err-42" } }),
          );
          expect(errRes.status).toBe(500);
          expect(errRes.headers.get("x-request-id")).toBe("trace-err-42");
          const parsed = lines.flatMap((line) => {
            try {
              return [JSON.parse(line) as Record<string, unknown>];
            } catch {
              return [];
            }
          });
          const failedLog = parsed.find((entry) => entry.msg === "request.failed");
          expect(failedLog).toBeDefined();
          expect(failedLog?.requestId).toBe("trace-err-42");
        } finally {
          server.deps.auth.api.getSession = originalGetSession;
        }
      } finally {
        await server.stop();
      }
    },
    SERVER_TEST_MS,
  );
});

describe("readiness lifecycle", () => {
  test(
    "reports starting during boot, ready after boot, database_error on ping failure, and draining during DRAIN_GRACE_MS",
    async () => {
      const port = freePort();
      let releaseVapid!: () => void;
      const heldVapid = new Promise<void>((r) => {
        releaseVapid = r;
      });
      let atVapid!: () => void;
      const reachedVapid = new Promise<void>((r) => {
        atVapid = r;
      });

      const booting = startTestServer({
        env: { PORT: String(port), DRAIN_GRACE_MS: "250" },
        steps: {
          loadVapid: async (config) => {
            atVapid();
            await heldVapid;
            const { loadVapid } = await import("../src/notify/push");
            return loadVapid(config);
          },
        },
      });

      await reachedVapid;
      const earlyHealth = await fetch(`http://localhost:${port}/api/v1/health`);
      expect([earlyHealth.status, await earlyHealth.text()]).toEqual([503, "starting"]);

      const earlyReady = await fetch(`http://localhost:${port}/api/v1/ready`);
      expect(earlyReady.status).toBe(503);
      expect(await read(earlyReady)).toEqual({
        ready: false,
        reason: "starting",
        role: "stopped",
        database: "skipped",
      });

      releaseVapid();
      const server = await booting;
      expect(server.role?.()).toBe("leader");

      const okReady = await fetch(`${server.url}/api/v1/ready`);
      expect(okReady.status).toBe(200);
      expect(await read(okReady)).toEqual({ ready: true, role: "leader", database: "ok" });

      const originalExecute = server.deps.db.execute;
      server.deps.db.execute = (() =>
        Promise.reject(new Error("db down"))) as unknown as typeof originalExecute;
      try {
        const dbDown = await fetch(`${server.url}/api/v1/ready`);
        expect(dbDown.status).toBe(503);
        expect(await read(dbDown)).toEqual({
          ready: false,
          reason: "database_error",
          role: "leader",
          database: "error",
        });
      } finally {
        server.deps.db.execute = originalExecute;
      }

      const ana = await signedIn(server, "Ana", "drain@ready.test");
      const { workspaceId } = await seedWorkspace(server, ana);
      const pages = `/api/v1/workspaces/${workspaceId}/wiki/pages`;

      await holdNextIndexWrite(server, async (held) => {
        const inFlight = ana.browser.json(pages, "POST", { title: "Draining", body: "In flight" });
        await held.begun;

        const stopping = server.stop();
        try {
          const drainingRes = await fetch(`${server.url}/api/v1/ready`, {
            headers: { connection: "close" },
          });
          expect(drainingRes.status).toBe(503);
          expect(await read(drainingRes)).toEqual({
            ready: false,
            reason: "draining",
            role: "leader",
            database: "skipped",
          });
        } finally {
          held.release();
        }
        const created = await inFlight;
        expect(created.status).toBe(201);
        expect((await read(created)).title).toBe("Draining");
        await stopping;
      });
    },
    SERVER_TEST_MS,
  );
});

describe("metrics endpoint", () => {
  test(
    "returns 404 when METRICS_TOKEN is unset or whitespace-only",
    async () => {
      const envs: Record<string, string>[] = [{}, { METRICS_TOKEN: "   " }];
      for (const env of envs) {
        const server = await startTestServer({ env });
        try {
          const res = await fetch(`${server.url}/api/v1/metrics`);
          expect(res.status).toBe(404);
          expect((await read(res)).error.code).toBe("route_not_found");
        } finally {
          await server.stop();
        }
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "enforces Bearer auth, serves Prometheus text and JSON snapshots with real gauges and AI metrics",
    async () => {
      metrics.reset();
      const token = "metrics-secret-token";
      const server = await startTestServer({ env: { METRICS_TOKEN: token } });
      try {
        const badHeaders: Record<string, string>[] = [
          {},
          { authorization: "Basic dXNlcjpwYXNz" },
          { authorization: "Bearer wrong-token" },
        ];
        for (const headers of badHeaders) {
          const denied = await fetch(`${server.url}/api/v1/metrics`, { headers });
          expect(denied.status).toBe(401);
          expect((await read(denied)).error.code).toBe("unauthorized");
        }

        const ana = await signedIn(server, "Ana", "metrics@obs.test");
        const { workspaceId } = await seedWorkspace(server, ana);
        const agent = await principalIn(server, workspaceId);

        await server.deps.db.insert(schema.outbox).values([
          {
            id: newId("out"),
            workspaceId,
            agentId: agent.id,
            kind: "mail",
            payload: {},
            sendAt: server.deps.now(),
            status: "pending",
          },
          {
            id: newId("out"),
            workspaceId,
            agentId: agent.id,
            kind: "mail",
            payload: {},
            sendAt: server.deps.now(),
            status: "failed",
          },
        ]);

        const completion = await server.deps.runtime.complete({
          agent,
          initiatedBy: ana.user.id,
          system: "Reply concisely.",
          prompt: "Ping",
          what: "metrics-smoke",
          source: "chat",
        });
        expect(completion.ok).toBe(true);

        const health = await fetch(`${server.url}/api/v1/health`);
        expect(health.status).toBe(200);

        const promRes = await fetch(`${server.url}/api/v1/metrics`, {
          headers: { authorization: `Bearer ${token}`, "x-request-id": "prom-scrape-1" },
        });
        expect(promRes.status).toBe(200);
        expect(promRes.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
        expect(promRes.headers.get("x-request-id")).toBe("prom-scrape-1");
        const promText = await promRes.text();
        expect(promText).toContain("vanr_http_requests_total");
        expect(promText).toContain("vanr_http_request_duration_seconds");
        expect(promText).toContain('vanr_ai_calls_total{outcome="ok"} 1');
        expect(promText).toContain("vanr_outbox_pending 1");
        expect(promText).toContain("vanr_outbox_failed 1");
        expect(promText).toContain("vanr_active_runs 0");
        expect(promText).toContain("vanr_runners_connected 0");
        expect(promText).toContain("vanr_browser_sockets_connected 0");

        const queryJsonRes = await fetch(`${server.url}/api/v1/metrics?format=json`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(queryJsonRes.status).toBe(200);
        expect(queryJsonRes.headers.get("content-type")).toContain("application/json");
        const snap = await read(queryJsonRes);
        expect(snap.gauges).toEqual({
          outboxPending: 1,
          outboxFailed: 1,
          activeRuns: 0,
          runnersConnected: 0,
          browserSocketsConnected: 0,
        });
        expect(snap.aiCalls.ok).toBe(1);
        expect(
          snap.httpRequests.some(
            (r: { method: string; route: string; statusClass: string; count: number }) =>
              r.method === "GET" && r.route === "/api/v1/health" && r.statusClass === "2xx" && r.count >= 1,
          ),
        ).toBe(true);

        const acceptJsonRes = await fetch(`${server.url}/api/v1/metrics`, {
          headers: { authorization: `Bearer ${token}`, accept: "application/json, text/plain;q=0.5" },
        });
        expect(acceptJsonRes.status).toBe(200);
        expect(acceptJsonRes.headers.get("content-type")).toContain("application/json");

        const acceptTextRes = await fetch(`${server.url}/api/v1/metrics`, {
          headers: { authorization: `Bearer ${token}`, accept: "text/plain, application/json;q=0.5" },
        });
        expect(acceptTextRes.status).toBe(200);
        expect(acceptTextRes.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");

        const acceptTieRes = await fetch(`${server.url}/api/v1/metrics`, {
          headers: { authorization: `Bearer ${token}`, accept: "text/plain, application/json" },
        });
        expect(acceptTieRes.status).toBe(200);
        expect(acceptTieRes.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
      } finally {
        await server.stop();
      }
    },
    SERVER_TEST_MS,
  );
});
