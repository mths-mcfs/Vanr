// Routine webhook rate limiting (#60): per hook id and per verified client IP on 401 failures.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  WEBHOOK_AUTH_FAIL_LIMIT,
  WEBHOOK_HOOK_LIMIT,
  WEBHOOK_UNKNOWN_HOOK_LIMIT,
} from "../src/routes/routines";
import type { RunningServer } from "../src/server";
import { signWebhook } from "../src/webhook-signature";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, seedAgent, ws } from "./route-calls";
import { seedWorkspace } from "./seed";

let server: RunningServer;
let skewMs = 0;
const now = () => new Date(Date.now() + skewMs);
let untrustedServer: RunningServer;

beforeAll(async () => {
  server = await startTestServer({
    env: { TRUSTED_PROXIES: "127.0.0.1,::1" },
    now,
  });
  untrustedServer = await startTestServer({
    env: { TRUSTED_PROXIES: "10.0.0.1" },
    now,
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await Promise.all([server.stop(), untrustedServer.stop()]);
}, SERVER_TEST_MS);

let seq = 0;
async function createHook(srv: RunningServer, tag: string) {
  const ana = await signedIn(srv, "Ana", `ana${++seq}-${tag}@hook-limit.test`);
  const { workspaceId, general } = await seedWorkspace(srv, ana, `W${seq}`);
  const lia = await seedAgent(srv, workspaceId, ana, "lia", [general]);
  const base = `${ws(workspaceId)}/routines`;
  const hook = (
    await call(ana, "POST", base, {
      active: true,
      agentId: lia.id,
      prompt: "Handle event",
      target: { kind: "dm" },
      trigger: { kind: "webhook" },
    })
  ).body;
  const { secret } = (await call(ana, "POST", `${base}/${hook.id}/webhook-secret`)).body;
  return { path: new URL(hook.webhookUrl).pathname, secret };
}

function sendSigned(srv: RunningServer, path: string, secret: string, id: string, ip: string) {
  const payload = JSON.stringify({ id });
  const timestamp = Math.floor(now().getTime() / 1000);
  const signature = signWebhook(secret, id, timestamp, payload);
  return fetch(`${srv.url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signature,
      "x-forwarded-for": ip,
    },
    body: payload,
  });
}

function sendBad(srv: RunningServer, path: string, ip: string) {
  return fetch(`${srv.url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": "bad",
      "webhook-timestamp": String(Math.floor(now().getTime() / 1000)),
      "webhook-signature": "v1,invalid",
      "x-forwarded-for": ip,
    },
    body: "{}",
  });
}

describe("routine webhook rate limits (#60)", () => {
  test(
    "limits requests per hook id with 429 and retryAfterSeconds without affecting other hooks",
    async () => {
      const hookA = await createHook(server, "a");
      const hookB = await createHook(server, "b");
      for (let i = 0; i < WEBHOOK_HOOK_LIMIT.max; i++) {
        const res = await sendSigned(server, hookA.path, hookA.secret, `dup-${i}`, "198.51.100.10");
        expect(res.status).toBe(202);
      }
      const blocked = await sendSigned(server, hookA.path, hookA.secret, "overflow", "198.51.100.11");
      expect(blocked.status).toBe(429);
      const body = (await blocked.json()) as {
        error: { code: string; params: { retryAfterSeconds: number } };
      };
      expect(body.error.code).toBe("rate_limited");
      expect(body.error.params.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(Number(blocked.headers.get("retry-after"))).toBe(body.error.params.retryAfterSeconds);
      // Another hook id still works.
      expect((await sendSigned(server, hookB.path, hookB.secret, "ok-b", "198.51.100.10")).status).toBe(202);
      // After the window passes, hookA accepts again.
      skewMs += WEBHOOK_HOOK_LIMIT.windowMs + 1000;
      expect((await sendSigned(server, hookA.path, hookA.secret, "after-win", "198.51.100.10")).status).toBe(
        202,
      );
      await server.deps.runtime.settle();
    },
    SERVER_TEST_MS,
  );

  test(
    "limits 401 failures per verified client IP and ignores spoofed X-Forwarded-For from untrusted peer",
    async () => {
      const hook = await createHook(server, "auth");
      const hookB = await createHook(server, "auth-b");
      const attackerIp = "203.0.113.5";
      const goodIp = "203.0.113.6";
      for (let i = 0; i < WEBHOOK_AUTH_FAIL_LIMIT.max; i++) {
        expect((await sendBad(server, hook.path, attackerIp)).status).toBe(401);
      }
      const throttled = await sendBad(server, hook.path, attackerIp);
      expect(throttled.status).toBe(429);
      const body = (await throttled.json()) as { error: { params: { retryAfterSeconds: number } } };
      expect(body.error.params.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect((await sendSigned(server, hook.path, hook.secret, "blocked-signed", attackerIp)).status).toBe(
        429,
      );
      // A legitimately signed delivery to hook B from the same NAT IP still succeeds.
      expect((await sendSigned(server, hookB.path, hookB.secret, "nat-ok-b", attackerIp)).status).toBe(202);
      // A different verified client IP behind the trusted proxy still succeeds on hook A.
      expect((await sendSigned(server, hook.path, hook.secret, "good-1", goodIp)).status).toBe(202);

      // Untrusted peer spoofing different X-Forwarded-For values shares one peer bucket and still hits 429.
      const untrustedHook = await createHook(untrustedServer, "untrusted");
      for (let i = 0; i < WEBHOOK_AUTH_FAIL_LIMIT.max; i++) {
        expect((await sendBad(untrustedServer, untrustedHook.path, `192.0.2.${i + 1}`)).status).toBe(401);
      }
      expect((await sendBad(untrustedServer, untrustedHook.path, "192.0.2.250")).status).toBe(429);
      await Promise.all([server.deps.runtime.settle(), untrustedServer.deps.runtime.settle()]);
    },
    SERVER_TEST_MS,
  );

  test(
    "unknown and malformed hook IDs are isolated and throttled without affecting active hooks",
    async () => {
      const active = await createHook(server, "active");
      const spammerIp = "198.51.100.77";
      for (let i = 0; i < WEBHOOK_UNKNOWN_HOOK_LIMIT.max; i++) {
        const path =
          i % 2 === 0 ? `/api/v1/hooks/routines/not-a-hook-${i}` : `/api/v1/hooks/routines/hook_missing_${i}`;
        expect((await sendBad(server, path, spammerIp)).status).toBe(404);
      }
      expect((await sendBad(server, "/api/v1/hooks/routines/hook_missing_overflow", spammerIp)).status).toBe(
        429,
      );
      expect((await sendSigned(server, active.path, active.secret, "still-ok", spammerIp)).status).toBe(202);
      await server.deps.runtime.settle();
    },
    SERVER_TEST_MS,
  );
});
