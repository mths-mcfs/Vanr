// Regression for #252: the old connector-tasks suite reused a keep-alive socket after the test server's idle
// timeout had closed it, so the next sign-up intermittently failed with ECONNRESET. The retired suite's tasks live
// in the Principal's tools now; this keeps the transport case covered against a short idle timeout.
import { expect, test } from "bun:test";
import { Browser, SERVER_TEST_MS, startTestServer } from "./harness";

test(
  "a sign-up after the server's idle keep-alive timeout reconnects instead of resetting",
  async () => {
    const server = await startTestServer({ idleTimeoutSeconds: 1 });
    try {
      const first = new Browser(server.url);
      const health = await first.fetch("/api/v1/health");
      expect(health.status).toBe(200);
      await health.text();
      // Let the server close the idle keep-alive socket before the next request on the same origin.
      await Bun.sleep(1500);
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
