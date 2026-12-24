import { describe, expect, test } from "bun:test";
import { createClient, getPushKey, subscribePush, unsubscribePush } from "../src/index.ts";

describe("push client helpers", () => {
  test("getPushKey fetches GET /api/v1/push/key", async () => {
    const calls: { url: string; method: string }[] = [];
    const client = createClient({
      baseUrl: "http://vanr.test",
      fetch: async (url, init) => {
        calls.push({ url, method: init.method ?? "GET" });
        return Response.json({ publicKey: "BTestKey" });
      },
    });
    expect(await getPushKey(client)).toEqual({ publicKey: "BTestKey" });
    expect(calls).toEqual([{ url: "http://vanr.test/api/v1/push/key", method: "GET" }]);
  });

  test("subscribePush posts only endpoint and exact keys to POST /api/v1/push/subscriptions", async () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const client = createClient({
      baseUrl: "http://vanr.test",
      fetch: async (url, init) => {
        calls.push({
          url,
          method: init.method ?? "GET",
          body: init.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json({ id: "psub_1" });
      },
    });
    const input = {
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      keys: { p256dh: "p256dh-exact", auth: "auth-exact", extra: "dropped" },
      expirationTime: null,
    };
    const result = await subscribePush(client, input as Parameters<typeof subscribePush>[1]);
    expect(result).toEqual({ id: "psub_1" });
    expect(calls).toEqual([
      {
        url: "http://vanr.test/api/v1/push/subscriptions",
        method: "POST",
        body: {
          endpoint: "https://fcm.googleapis.com/fcm/send/abc",
          keys: { p256dh: "p256dh-exact", auth: "auth-exact" },
        },
      },
    ]);
  });

  test("unsubscribePush sends DELETE /api/v1/push/subscriptions with encoded endpoint", async () => {
    const calls: { url: string; method: string }[] = [];
    const endpoint = "https://fcm.googleapis.com/fcm/send/abc?x=1&y=2";
    const client = createClient({
      baseUrl: "http://vanr.test",
      fetch: async (url, init) => {
        calls.push({ url, method: init.method ?? "GET" });
        return Response.json({ removed: 1 });
      },
    });
    expect(await unsubscribePush(client, endpoint)).toEqual({ removed: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("DELETE");
    const parsed = new URL(calls[0]?.url ?? "");
    expect(parsed.pathname).toBe("/api/v1/push/subscriptions");
    expect(parsed.searchParams.get("endpoint")).toBe(endpoint);
  });
});
