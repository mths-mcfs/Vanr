// Regression for #252: the old connector-tasks suite was retired in S8; this test preserves its keep-alive
// transport regression: a sign-up after the test server's idle timeout must reconnect instead of resetting.
import { expect, test } from "bun:test";
import { connect } from "node:net";
import { Browser, SERVER_TEST_MS, startTestServer } from "./harness";

/** Opens a keep-alive socket, checks the health response, and resolves when the server sweeps it. */
function keepAliveUntilSwept(base: string): Promise<void> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname);
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("idle keep-alive socket was not closed by the server"));
    }, 15_000);
    socket.on("connect", () => {
      socket.write(`GET /api/v1/health HTTP/1.1\r\nHost: ${url.host}\r\nConnection: keep-alive\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (!data.startsWith("HTTP/1.1 200")) {
        reject(new Error(`expected HTTP 200 from the keep-alive socket, got ${data.slice(0, 80)}`));
        return;
      }
      resolve();
    });
  });
}

test(
  "a sign-up after the server's idle keep-alive timeout reconnects instead of resetting",
  async () => {
    const server = await startTestServer({ idleTimeoutSeconds: 1 });
    try {
      const first = new Browser(server.url);
      const health = await first.fetch("/api/v1/health");
      expect(health.status).toBe(200);
      await health.text();
      // Wait for the real uSockets idle sweep to close an idle keep-alive socket before the next request.
      await keepAliveUntilSwept(server.url);
      const second = new Browser(server.url);
      const signUp = await second.signUp("Ana", "ana@idle-keepalive.test");
      expect(signUp.status).toBe(200);
      await signUp.text();
      const me = await second.fetch("/api/v1/me");
      expect(me.status).toBe(200);
      await me.text();
    } finally {
      await server.stop();
    }
  },
  SERVER_TEST_MS,
);

test(
  "Browser.fetch closes connections by default and keeps an explicit keep-alive",
  async () => {
    const seen: (string | null)[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(req.headers.get("connection"));
        await req.text().catch(() => {});
        return new Response("ok");
      },
    });
    try {
      const browser = new Browser(`http://127.0.0.1:${server.port}`);
      expect((await browser.fetch("/")).status).toBe(200);
      expect((await browser.fetch("/", { headers: { connection: "keep-alive" } })).status).toBe(200);
      expect(seen).toEqual(["close", "keep-alive"]);
    } finally {
      server.stop(true);
    }
  },
  SERVER_TEST_MS,
);
