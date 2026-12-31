import { describe, expect, test } from "bun:test";
import { openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { emptyUsage, ModelError, type ModelProvider } from "@vanr/engine/models/types";
import { eq } from "drizzle-orm";
import { createSingleLeaderElector } from "../src/cluster/leader";
import { loadConfig } from "../src/config";
import { executorLockKey, type HoldInstanceLockOptions } from "../src/instance-lock";
import { metrics } from "../src/metrics";
import { type AsyncRateLimitStore, createMemoryRateLimitStore } from "../src/rate-limit";
import { createInMemoryBroker } from "../src/realtime/broker";
import { type Live, RunCanceled, type RuntimeHost } from "../src/runtime/state";
import { runTurns } from "../src/runtime/turn";
import { runLeaderServices } from "../src/server";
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
        instanceId: string | null;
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
        cluster: {
          mode: "single",
          instanceId: null,
          instanceLockWaitMs: 0,
          drainGraceMs: 0,
          realtimeBroker: "memory",
        },
      },
    },
    {
      name: "normalizes blank or whitespace METRICS_TOKEN to null",
      env: { METRICS_TOKEN: "   " },
      expected: {
        metricsToken: null,
        cluster: {
          mode: "single",
          instanceId: null,
          instanceLockWaitMs: 0,
          drainGraceMs: 0,
          realtimeBroker: "memory",
        },
      },
    },
    {
      name: "trims configured METRICS_TOKEN and parses bounded waits",
      env: { METRICS_TOKEN: "  sec-tok-123  ", INSTANCE_LOCK_WAIT_MS: "1500", DRAIN_GRACE_MS: "2500" },
      expected: {
        metricsToken: "sec-tok-123",
        cluster: {
          mode: "single",
          instanceId: null,
          instanceLockWaitMs: 1500,
          drainGraceMs: 2500,
          realtimeBroker: "memory",
        },
      },
    },
    {
      name: "rejects INSTANCE_MODE=cluster when DATABASE_URL is absent",
      env: { INSTANCE_MODE: "cluster", INSTANCE_ID: "node-1" },
      error: /INSTANCE_MODE=cluster requires DATABASE_URL/,
    },
    {
      name: "rejects INSTANCE_MODE=cluster when DATABASE_URL is empty",
      env: { INSTANCE_MODE: "cluster", INSTANCE_ID: "node-1", DATABASE_URL: "" },
      error: /INSTANCE_MODE=cluster requires DATABASE_URL/,
    },
    {
      name: "rejects INSTANCE_MODE=cluster when INSTANCE_ID is missing",
      env: { INSTANCE_MODE: "cluster", DATABASE_URL: "postgres://vanr:pass@localhost:5432/vanr" },
      error: /requires a stable non-'local' INSTANCE_ID/,
    },
    {
      name: "rejects INSTANCE_MODE=cluster when INSTANCE_ID is 'local'",
      env: {
        INSTANCE_MODE: "cluster",
        INSTANCE_ID: "local",
        DATABASE_URL: "postgres://vanr:pass@localhost:5432/vanr",
      },
      error: /requires a stable non-'local' INSTANCE_ID/,
    },
    {
      name: "rejects invalid INSTANCE_ID characters",
      env: { INSTANCE_ID: "bad id/with spaces" },
      error: /INSTANCE_ID must be 1..64 characters/,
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
      name: "accepts cluster mode and postgres broker with DATABASE_URL and INSTANCE_ID",
      env: {
        DATABASE_URL: "postgres://vanr:pass@localhost:5432/vanr",
        INSTANCE_MODE: "cluster",
        INSTANCE_ID: "replica-1",
        REALTIME_BROKER: "postgres",
        INSTANCE_LOCK_WAIT_MS: "5000",
        DRAIN_GRACE_MS: "1000",
      },
      expected: {
        metricsToken: null,
        cluster: {
          mode: "cluster",
          instanceId: "replica-1",
          instanceLockWaitMs: 5000,
          drainGraceMs: 1000,
          realtimeBroker: "postgres",
        },
      },
    },
    {
      name: "accepts DBOS__VMID as fallback replica identity in cluster mode",
      env: {
        DATABASE_URL: "postgres://vanr:pass@localhost:5432/vanr",
        INSTANCE_MODE: "cluster",
        DBOS__VMID: "pod-0",
      },
      expected: {
        metricsToken: null,
        cluster: {
          mode: "cluster",
          instanceId: "pod-0",
          instanceLockWaitMs: 0,
          drainGraceMs: 0,
          realtimeBroker: "memory",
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

        const secretCode = "A3K9P2";
        await ana.browser.json(`/api/v1/runner-pairings/${secretCode}`, "GET");
        await ana.browser.json(`/api/v1/runner-pairings/${secretCode}/deny`, "POST", {});
        await ana.browser.json(
          `/api/v1/workspaces/${workspaceId}/runner-pairings/${secretCode}/confirm`,
          "POST",
          {},
        );
        await fetch(`${server.url}/unmatched-secret-path/${secretCode}`);

        const afterProm = await (
          await fetch(`${server.url}/api/v1/metrics`, { headers: { authorization: `Bearer ${token}` } })
        ).text();
        const afterJson = JSON.stringify(
          await read(
            await fetch(`${server.url}/api/v1/metrics?format=json`, {
              headers: { authorization: `Bearer ${token}` },
            }),
          ),
        );
        expect(afterProm).not.toContain(secretCode);
        expect(afterJson).not.toContain(secretCode);
        expect(afterProm).toContain('route="/api/v1/runner-pairings/:pairingCode"');
      } finally {
        await server.stop();
      }
    },
    SERVER_TEST_MS,
  );
});

describe("readiness race, cluster safety, and AI metrics completeness", () => {
  test(
    "readiness probe re-checks state after DB await and returns 503 draining if stop() began mid-probe",
    async () => {
      const server = await startTestServer({ env: { DRAIN_GRACE_MS: "200" } });
      let pingStarted!: () => void;
      const reachedPing = new Promise<void>((r) => {
        pingStarted = r;
      });
      let releasePing!: () => void;
      const heldPing = new Promise<void>((r) => {
        releasePing = r;
      });

      const originalExecute = server.deps.db.execute.bind(server.deps.db);
      let intercept = true;
      server.deps.db.execute = (async (...args: Parameters<typeof originalExecute>) => {
        if (intercept) {
          intercept = false;
          pingStarted();
          await heldPing;
        }
        return originalExecute(...args);
      }) as typeof server.deps.db.execute;

      const probePromise = fetch(`${server.url}/api/v1/ready`, { headers: { connection: "close" } });
      await reachedPing;
      const stopping = server.stop();
      await Bun.sleep(20);
      releasePing();

      const res = await probePromise;
      expect(res.status).toBe(503);
      expect(await read(res)).toEqual({
        ready: false,
        reason: "draining",
        role: "leader",
        database: "ok",
      });
      await stopping;
    },
    SERVER_TEST_MS,
  );

  test(
    "cluster mode blocks closed-signup boot on empty DB, preserves live runs/evals across joining replicas, and wires shared rate limits",
    async () => {
      const sharedDb = await openDb({ kind: "pglite", dataDir: null });
      const lockCalls: HoldInstanceLockOptions[] = [];
      const noopCloseDb = { db: sharedDb.db, kind: "postgres" as const, close: async () => {} };
      const memoryRateLimit = createMemoryRateLimitStore();
      const sharedRateLimit: AsyncRateLimitStore = {
        check: async (k, now, w) => memoryRateLimit.check(k, now, w),
        take: async (k, now, w) => memoryRateLimit.take(k, now, w),
      };
      const clusterSteps = {
        holdInstanceLock: async (_url: string, _onLost?: () => void, opts?: HoldInstanceLockOptions) => {
          lockCalls.push(opts ?? {});
          return { release: async () => {} };
        },
        openDb: async () => noopCloseDb,
        createLeaderElector: () => createSingleLeaderElector(),
        createRealtimeBroker: async () => createInMemoryBroker(),
        createRateLimitStore: async () => ({ store: sharedRateLimit, close: async () => {} }),
      };

      try {
        await expect(
          startTestServer({
            env: {
              DATABASE_URL: "postgres://cluster-double.invalid/vanr",
              INSTANCE_MODE: "cluster",
              INSTANCE_ID: "replica-a",
              SIGNUP_OPEN: "false",
            },
            engine: "local",
            steps: clusterSteps,
          }),
        ).rejects.toThrow(/requires at least one existing user/);

        const replicaA = await startTestServer({
          env: {
            DATABASE_URL: "postgres://cluster-double.invalid/vanr",
            INSTANCE_MODE: "cluster",
            INSTANCE_ID: "replica-a",
            REALTIME_BROKER: "postgres",
            SIGNUP_OPEN: "true",
          },
          engine: "local",
          steps: clusterSteps,
        });
        try {
          expect(replicaA.deps.rateLimitStore).toBe(sharedRateLimit);
          expect(lockCalls.some((c) => c.mode === "shared")).toBe(true);
          expect(
            lockCalls.some((c) => c.mode === "exclusive" && c.lockKey === executorLockKey("replica-a")),
          ).toBe(true);

          const ana = await signedIn(replicaA, "Ana", "cluster@vanr.test");
          const { workspaceId, general } = await seedWorkspace(replicaA, ana);
          const agent = await principalIn(replicaA, workspaceId);

          const liveRunId = newId("run");
          const liveEvalId = newId("evl");
          await sharedDb.db.insert(schema.runs).values({
            id: liveRunId,
            workspaceId,
            agentId: agent.id,
            channelId: general,
            model: agent.model,
            status: "running",
          });
          await sharedDb.db.insert(schema.agentEvals).values({
            id: liveEvalId,
            workspaceId,
            agentId: agent.id,
            beforeText: "a",
            textAfter: "b",
            status: "running",
          });

          const replicaB = await startTestServer({
            env: {
              DATABASE_URL: "postgres://cluster-double.invalid/vanr",
              INSTANCE_MODE: "cluster",
              INSTANCE_ID: "replica-b",
              REALTIME_BROKER: "memory",
              SIGNUP_OPEN: "false",
            },
            engine: "local",
            steps: clusterSteps,
          });
          try {
            expect(
              (replicaB.deps.hub as unknown as { authorizeDelivery: unknown }).authorizeDelivery,
            ).toBeFunction();
            const [runAfter] = await sharedDb.db
              .select({ status: schema.runs.status })
              .from(schema.runs)
              .where(eq(schema.runs.id, liveRunId));
            const [evalAfter] = await sharedDb.db
              .select({ status: schema.agentEvals.status })
              .from(schema.agentEvals)
              .where(eq(schema.agentEvals.id, liveEvalId));
            expect(runAfter?.status).toBe("running");
            expect(evalAfter?.status).toBe("running");
          } finally {
            await replicaB.stop();
          }
        } finally {
          await replicaA.stop();
        }
      } finally {
        await sharedDb.close();
      }
    },
    SERVER_TEST_MS,
  );

  test("runLeaderServices stops remaining services immediately when leadership drops mid-batch", async () => {
    let leader = true;
    const ran: string[] = [];
    await runLeaderServices(
      [
        {
          name: "first",
          run: async () => {
            ran.push("first");
            leader = false;
          },
        },
        {
          name: "second",
          run: async () => {
            ran.push("second");
          },
        },
      ],
      () => leader,
      () => {},
    );
    expect(ran).toEqual(["first"]);
  });

  test("runTurns records AI metrics across harness fallback, billed failure, cancellation, and persistUsage failure", async () => {
    const baseLive = (): Live =>
      ({
        runId: newId("run"),
        workspaceId: "ws_1",
        threadId: null,
        agent: {
          id: "agt_1",
          handle: "lia",
          name: "Lia",
          model: "claude-sonnet-4-5",
          harnessFallback: true,
        },
        channel: { id: "ch_1", sectorId: null },
        trigger: {
          id: "msg_1",
          authorKind: "person",
          authorId: "u_1",
          body: "hi",
          meta: {},
        },
        controller: new AbortController(),
        inbox: [],
        handled: [],
        plan: null,
        assignment: null,
        replyMeta: null,
      }) as unknown as Live;

    const settledCost = 0.042;
    const baseHost = (): RuntimeHost =>
      ({
        deps: {
          config: { toolSearch: "off" },
          db: {
            select: () => ({
              from: () => ({
                where: async () => [{ name: "Ana" }],
              }),
            }),
          } as unknown as RuntimeHost["deps"]["db"],
          hub: { toChannel() {}, toUser() {}, toWorkspace() {} },
          runners: {
            isOnline: () => true,
            has: () => false,
          },
          ledger: {
            reserve: async () => ({ ok: true, reservation: { id: "res_1" } }),
            settle: async () => ({ costUsd: settledCost }),
            release: async () => {},
          },
          now: () => new Date(),
        },
        opts: {},
        budgetCheck: async () => {},
        reserveCall: async () => ({ ok: true, reservation: { id: "res_1" } }),
        track() {},
      }) as unknown as RuntimeHost;

    const okProvider = (): ModelProvider => ({
      kind: "fake",
      stream: async function* () {
        yield {
          type: "turn",
          stop: "end_turn",
          raw: null,
          content: [{ type: "text", text: "done" }],
          usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    const failingProvider = (makeErr: () => unknown): ModelProvider => ({
      kind: "fake",
      stream: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(makeErr()),
        }),
      }),
    });

    const runCase = async (opts: {
      provider: ModelProvider;
      remote?: boolean;
      persistThrows?: boolean;
      abortBefore?: boolean;
    }) => {
      metrics.reset();
      const live = baseLive();
      if (opts.abortBefore) live.controller.abort(new RunCanceled());
      const host = baseHost();
      const fakeRemote = opts.remote
        ? ({
            kind: "remote",
            runner: { id: "r1", workspaceId: "ws_1" },
            executor: "antigravity",
            model: "sonnet",
          } as unknown as Parameters<typeof runTurns>[0]["remote"])
        : null;
      const fakeSession = opts.remote
        ? ({
            requestId: "ir_1",
            route: { allowPaidFallback: true, purpose: "utility", sectorId: null, lanes: [] },
            current: {
              lane: { kind: "harness", priority: 0, model: "sonnet" },
              laneIndex: 0,
              accountId: null,
              isSharedAccount: false,
              runner: null,
              executor: "antigravity",
              credentialId: null,
              remote: fakeRemote,
            },
            attemptNumber: 1,
            paidFallbackBlocked: false,
            beginNextAttempt: async () => {},
            revalidateCurrent: async () => {},
            completeCurrent: async () => {},
            cancelCurrent: async () => {},
            failover: async () => ({
              remote: null,
              isSharedAccount: false,
              lane: { kind: "api", priority: 1, model: "claude-sonnet-4-5" },
            }),
            closeCompleted: async () => {},
            closeFailed: async () => {},
            closeIfOpen: async () => {},
            lastFailure: () => null,
          } as unknown as Parameters<typeof runTurns>[0]["inferenceSession"])
        : null;
      return {
        result: runTurns({
          host,
          live,
          system: "sys",
          systemTokens: 10,
          tools: [],
          baseSpecs: [],
          pinned: [],
          remote: fakeRemote,
          provider: opts.provider,
          modelProvider: async () => okProvider(),
          inferenceSession: fakeSession,
          initialBudget: { effectiveWindow: 100_000, turnMaxTokens: 1000, specs: [], historyBudget: 50_000 },
          historyEntries: [],
          persistCompactionArchive: async () => {},
          displayTimeoutMs: 10_000,
          maxTurns: 2,
          usageModel: "claude-sonnet-4-5",
          usage: emptyUsage(),
          cost: 0,
          partial: "",
          step: async () => {},
          persistUsage: async () => {
            if (opts.persistThrows) throw new Error("persist boom");
          },
          post: async () => null,
          postCard: async () => ({}) as never,
          onUsageUpdate() {},
          onPartialUpdate() {},
          onMetaUpdate() {},
          onLastReply() {},
        }),
      };
    };

    const { result: fallbackRun } = await runCase({ provider: okProvider(), remote: true });
    await fallbackRun;
    const fallbackSnap = metrics.snapshot({
      outboxPending: 0,
      outboxFailed: 0,
      activeRuns: 0,
      runnersConnected: 0,
      browserSocketsConnected: 0,
    });
    expect(fallbackSnap.aiCalls).toEqual({ ok: 1, error: 1, budget: 0, canceled: 0 });
    expect(fallbackSnap.aiCostUsdTotal).toBeCloseTo(settledCost, 6);

    const billedErrProvider = failingProvider(() => {
      const err = new ModelError("network", "dropped mid-stream");
      (err as unknown as { usage: unknown }).usage = {
        inputTokens: 10,
        outputTokens: 2,
        cachedTokens: 0,
        cacheWriteTokens: 0,
      };
      return err;
    });
    const { result: billedFailRun } = await runCase({ provider: billedErrProvider });
    await expect(billedFailRun).rejects.toThrow("dropped mid-stream");
    const billedSnap = metrics.snapshot({
      outboxPending: 0,
      outboxFailed: 0,
      activeRuns: 0,
      runnersConnected: 0,
      browserSocketsConnected: 0,
    });
    expect(billedSnap.aiCalls).toEqual({ ok: 0, error: 1, budget: 0, canceled: 0 });
    expect(billedSnap.aiCostUsdTotal).toBeCloseTo(settledCost, 6);

    const cancelProvider = failingProvider(() => new RunCanceled());
    const { result: cancelRun } = await runCase({ provider: cancelProvider, abortBefore: true });
    await expect(cancelRun).rejects.toBeInstanceOf(RunCanceled);
    const cancelSnap = metrics.snapshot({
      outboxPending: 0,
      outboxFailed: 0,
      activeRuns: 0,
      runnersConnected: 0,
      browserSocketsConnected: 0,
    });
    expect(cancelSnap.aiCalls).toEqual({ ok: 0, error: 0, budget: 0, canceled: 1 });

    const { result: persistFailRun } = await runCase({ provider: okProvider(), persistThrows: true });
    await expect(persistFailRun).rejects.toThrow("persist boom");
    const persistSnap = metrics.snapshot({
      outboxPending: 0,
      outboxFailed: 0,
      activeRuns: 0,
      runnersConnected: 0,
      browserSocketsConnected: 0,
    });
    expect(persistSnap.aiCalls).toEqual({ ok: 1, error: 0, budget: 0, canceled: 0 });
    expect(persistSnap.aiCostUsdTotal).toBeCloseTo(settledCost, 6);
  });
});
