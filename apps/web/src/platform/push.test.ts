import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@vanr/client";
import { FAKE_PUSH_PUBLIC_KEY } from "../../dev/fake-server.ts";
import {
  disableBrowserPush,
  enableBrowserPush,
  isPushSupported,
  PUSH_SW_URL,
  type PushEnv,
  urlBase64ToUint8Array,
} from "./push.ts";

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/dev-1";
const P256DH = "p256dh-value";
const AUTH = "auth-value";

function mockClient(publicKey = FAKE_PUSH_PUBLIC_KEY) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const client = createClient({
    baseUrl: "https://vanr.test",
    fetch: async (url, init) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method: init.method ?? "GET", url, body });
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/push/key") return Response.json({ publicKey });
      if (parsed.pathname === "/api/v1/push/subscriptions" && init.method === "POST") {
        return Response.json({ id: "psub_1" });
      }
      if (parsed.pathname === "/api/v1/push/subscriptions" && init.method === "DELETE") {
        return Response.json({ removed: 1 });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { client, calls };
}

function mockEnv(options: {
  permission?: NotificationPermission;
  requestResult?: NotificationPermission;
  subscriptionJson?: PushSubscriptionJSON;
  existing?: boolean;
  unsubscribe?: () => Promise<boolean>;
}) {
  const registered: string[] = [];
  const subscribed: PushSubscriptionOptionsInit[] = [];
  let requested = 0;
  let unsubscribed = 0;
  const sub = {
    endpoint: options.subscriptionJson?.endpoint ?? ENDPOINT,
    toJSON: () => options.subscriptionJson ?? { endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: AUTH } },
    unsubscribe: async () => {
      unsubscribed += 1;
      return options.unsubscribe ? options.unsubscribe() : true;
    },
  };
  const registration = {
    pushManager: {
      subscribe: async (opts: PushSubscriptionOptionsInit) => {
        subscribed.push(opts);
        return sub;
      },
      getSubscription: async () => (options.existing ? sub : null),
    },
  };
  const env: PushEnv = {
    hasPushManager: true,
    notification: {
      permission: options.permission ?? "default",
      requestPermission: async () => {
        requested += 1;
        return options.requestResult ?? "granted";
      },
    },
    serviceWorker: {
      register: async (url) => {
        registered.push(String(url));
        return registration as unknown as ServiceWorkerRegistration;
      },
      getRegistration: async () =>
        (options.existing ? registration : undefined) as unknown as ServiceWorkerRegistration | undefined,
    },
  };
  return {
    env,
    registered,
    subscribed,
    requested: () => requested,
    unsubscribed: () => unsubscribed,
  };
}

describe("urlBase64ToUint8Array", () => {
  test("decodes unpadded base64url including - and _ bytes", () => {
    const expected = new Uint8Array([0x04, 0xfb, 0xff, 0x3e, 0x3f, 0x00, 0x7f]);
    const encoded = Buffer.from(expected).toString("base64url");
    const decoded = urlBase64ToUint8Array(encoded);
    expect([...decoded]).toEqual([...expected]);
  });

  test("decodes padded base64url and matches fake VAPID key layout", () => {
    const expected = new Uint8Array([0x04, 0x01, 0x02, 0x03]);
    const padded = Buffer.from(expected).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
    expect([...urlBase64ToUint8Array(padded)]).toEqual([...expected]);
    const vapid = urlBase64ToUint8Array(FAKE_PUSH_PUBLIC_KEY);
    expect(vapid.length).toBe(65);
    expect(vapid[0]).toBe(0x04);
  });

  test("rejects empty or non-base64url strings", () => {
    expect(() => urlBase64ToUint8Array("")).toThrow();
    expect(() => urlBase64ToUint8Array("   ")).toThrow();
    expect(() => urlBase64ToUint8Array("abc+def/ghi")).toThrow();
    expect(() => urlBase64ToUint8Array("not valid!")).toThrow();
  });
});

describe("isPushSupported", () => {
  test("requires serviceWorker, Notification and PushManager", () => {
    const full = mockEnv({}).env;
    expect(isPushSupported(full)).toBe(true);
    expect(isPushSupported({ ...full, serviceWorker: undefined })).toBe(false);
    expect(isPushSupported({ ...full, notification: undefined })).toBe(false);
    expect(isPushSupported({ ...full, hasPushManager: false })).toBe(false);
  });
});

describe("enableBrowserPush & disableBrowserPush", () => {
  test("returns unsupported when browser APIs are missing", async () => {
    const { client, calls } = mockClient();
    const res = await enableBrowserPush(client, { hasPushManager: false });
    expect(res).toEqual({ ok: false, reason: "unsupported" });
    expect(calls).toEqual([]);
  });

  test("does not register or subscribe when permission is already denied", async () => {
    const { client, calls } = mockClient();
    const mocked = mockEnv({ permission: "denied" });
    const res = await enableBrowserPush(client, mocked.env);
    expect(res).toEqual({ ok: false, reason: "denied" });
    expect(mocked.requested()).toBe(0);
    expect(mocked.registered).toEqual([]);
    expect(mocked.subscribed).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("does not register or subscribe when user denies or dismisses permission prompt", async () => {
    for (const outcome of ["denied", "default"] as const) {
      const { client, calls } = mockClient();
      const mocked = mockEnv({ permission: "default", requestResult: outcome });
      const res = await enableBrowserPush(client, mocked.env);
      expect(res).toEqual({ ok: false, reason: "denied" });
      expect(mocked.requested()).toBe(1);
      expect(mocked.registered).toEqual([]);
      expect(mocked.subscribed).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  test("registers /sw.js, sends exact applicationServerKey bytes and posts exact subscription keys", async () => {
    const { client, calls } = mockClient();
    const mocked = mockEnv({ permission: "default", requestResult: "granted" });
    const res = await enableBrowserPush(client, mocked.env);
    expect(res).toEqual({ ok: true, subscriptionId: "psub_1" });
    expect(mocked.registered).toEqual([PUSH_SW_URL]);
    expect(mocked.subscribed).toHaveLength(1);
    expect(mocked.subscribed[0]?.userVisibleOnly).toBe(true);
    const keyBytes = mocked.subscribed[0]?.applicationServerKey;
    expect(keyBytes).toBeInstanceOf(Uint8Array);
    expect([...(keyBytes as Uint8Array)]).toEqual([...urlBase64ToUint8Array(FAKE_PUSH_PUBLIC_KEY)]);
    expect(calls).toEqual([
      { method: "GET", url: "https://vanr.test/api/v1/push/key", body: undefined },
      {
        method: "POST",
        url: "https://vanr.test/api/v1/push/subscriptions",
        body: { endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: AUTH } },
      },
    ]);
  });

  test("fails closed on invalid VAPID key or incomplete subscription JSON", async () => {
    const badKey = mockClient("invalid!key");
    const m1 = mockEnv({ permission: "granted" });
    expect(await enableBrowserPush(badKey.client, m1.env)).toEqual({ ok: false, reason: "failed" });
    expect(m1.subscribed).toEqual([]);
    expect(badKey.calls).toHaveLength(1);

    const missingKeys = mockClient();
    const m2 = mockEnv({ permission: "granted", subscriptionJson: { endpoint: ENDPOINT, keys: {} } });
    expect(await enableBrowserPush(missingKeys.client, m2.env)).toEqual({ ok: false, reason: "failed" });
    expect(missingKeys.calls).toHaveLength(1);
  });

  test("disableBrowserPush unsubscribes browser and deletes subscription on server", async () => {
    const { client, calls } = mockClient();
    const mocked = mockEnv({ existing: true });
    expect(await disableBrowserPush(client, mocked.env)).toBe(true);
    expect(mocked.unsubscribed()).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("DELETE");
    const url = new URL(calls[0]?.url ?? "");
    expect(url.pathname).toBe("/api/v1/push/subscriptions");
    expect(url.searchParams.get("endpoint")).toBe(ENDPOINT);
  });
});

describe("service worker (apps/web/public/sw.js)", () => {
  const swSource = readFileSync(join(import.meta.dir, "..", "..", "public", "sw.js"), "utf8");

  function loadSw(options: { origin?: string; windows?: Array<{ url: string; focused?: boolean }> } = {}) {
    const origin = options.origin ?? "https://vanr.test";
    const listeners = new Map<string, (event: unknown) => void>();
    const shown: Array<{ title: string; options: NotificationOptions }> = [];
    const opened: string[] = [];
    const focused: string[] = [];
    const navigated: Array<{ from: string; to: string }> = [];
    const clients = (options.windows ?? []).map((win) => ({
      url: win.url,
      navigate: async (to: string) => {
        navigated.push({ from: win.url, to });
      },
      focus: async () => {
        focused.push(win.url);
      },
    }));
    const self = {
      location: { origin },
      skipWaiting: () => {},
      addEventListener: (type: string, handler: (event: unknown) => void) => {
        listeners.set(type, handler);
      },
      registration: {
        showNotification: async (title: string, opts: NotificationOptions) => {
          shown.push({ title, options: opts });
        },
      },
      clients: {
        claim: async () => {},
        matchAll: async () => clients,
        openWindow: async (url: string) => {
          opened.push(url);
        },
      },
    };
    new Function("self", swSource)(self);
    const dispatch = async (type: string, event: Record<string, unknown>) => {
      const waits: Promise<unknown>[] = [];
      listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
      await Promise.all(waits);
    };
    return { dispatch, shown, opened, focused, navigated };
  }

  test("push event shows notification matching notify-delivery.ts payload", async () => {
    const sw = loadSw();
    await sw.dispatch("push", {
      data: {
        json: () => ({
          title: "Ana mentioned you",
          body: "Check the release checklist",
          url: "/workspace/ws_1/notifications?open=ntf_9",
          tag: "ntf_9",
          notificationId: "ntf_9",
          workspaceId: "ws_1",
          critical: false,
        }),
      },
    });
    expect(sw.shown).toEqual([
      {
        title: "Ana mentioned you",
        options: {
          body: "Check the release checklist",
          icon: "/icons/icon-192.png",
          tag: "ntf_9",
          data: { url: "/workspace/ws_1/notifications?open=ntf_9" },
        },
      },
    ]);
  });

  test("push event handles malformed JSON and missing payload safely", async () => {
    const sw = loadSw();
    await sw.dispatch("push", {
      data: {
        json: () => {
          throw new SyntaxError("bad json");
        },
        text: () => "Plain fallback",
      },
    });
    await sw.dispatch("push", { data: null });
    expect(sw.shown).toEqual([
      {
        title: "Vanr",
        options: { body: "Plain fallback", icon: "/icons/icon-192.png", data: { url: "/" } },
      },
      {
        title: "Vanr",
        options: { body: "", icon: "/icons/icon-192.png", data: { url: "/" } },
      },
    ]);
  });

  test("rejects cross-origin, protocol-relative and dangerous URLs in push and notificationclick", async () => {
    const badUrls = [
      "https://evil.example/phish",
      "http://evil.example/phish",
      "//evil.example/phish",
      "/\\evil.example/phish",
      "https://vanr.test.evil.example/phish",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "",
    ];
    for (const bad of badUrls) {
      const sw = loadSw();
      let closed = false;
      await sw.dispatch("push", {
        data: { json: () => ({ title: "Hi", body: "Body", url: bad }) },
      });
      expect(sw.shown[0]?.options.data).toEqual({ url: "/" });
      await sw.dispatch("notificationclick", {
        notification: {
          data: { url: bad },
          close: () => {
            closed = true;
          },
        },
      });
      expect(closed).toBe(true);
      expect(sw.opened).toEqual(["https://vanr.test/"]);
    }
  });

  test("notificationclick focuses existing same-origin tab and ignores cross-origin tabs", async () => {
    const sw = loadSw({
      windows: [{ url: "https://other.example/tab" }, { url: "https://vanr.test/workspace/ws_1/chat" }],
    });
    await sw.dispatch("notificationclick", {
      notification: {
        data: { url: "/workspace/ws_1/notifications?open=ntf_2" },
        close: () => {},
      },
    });
    expect(sw.navigated).toEqual([
      {
        from: "https://vanr.test/workspace/ws_1/chat",
        to: "https://vanr.test/workspace/ws_1/notifications?open=ntf_2",
      },
    ]);
    expect(sw.focused).toEqual(["https://vanr.test/workspace/ws_1/chat"]);
    expect(sw.opened).toEqual([]);
  });
});
