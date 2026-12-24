import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@vanr/client";
import { FAKE_PUSH_PUBLIC_KEY, FakeServer } from "../../dev/fake-server.ts";
import {
  disableBrowserPush,
  enableBrowserPush,
  getBrowserPushStatus,
  isPushSupported,
  PUSH_SW_URL,
  type PushEnv,
  syncBrowserPush,
  urlBase64ToUint8Array,
} from "./push.ts";

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/dev-1";
const OTHER_ENDPOINT = "https://fcm.googleapis.com/fcm/send/dev-2";
const P256DH = Buffer.from([0x04, ...new Uint8Array(64).fill(2)]).toString("base64url");
const AUTH = Buffer.from(new Uint8Array(16).fill(3)).toString("base64url");
const OTHER_VAPID_KEY = Buffer.from([0x04, ...new Uint8Array(64).fill(9)]).toString("base64url");

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function bytesOf(value: string | BufferSource | null | undefined): Uint8Array | null {
  if (!value || typeof value === "string") return null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function equalBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((byte, idx) => byte === b[idx]);
}

function mockClient(options?: { publicKey?: string; postStatus?: number; deleteStatus?: number }) {
  const publicKey = options?.publicKey ?? FAKE_PUSH_PUBLIC_KEY;
  const calls: { method: string; url: string; body: unknown }[] = [];
  const client = createClient({
    baseUrl: "https://vanr.test",
    fetch: async (url, init) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method: init.method ?? "GET", url, body });
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/push/key") return Response.json({ publicKey });
      if (parsed.pathname === "/api/v1/push/subscriptions" && init.method === "POST") {
        if (options?.postStatus && options.postStatus >= 400) {
          return Response.json(
            { error: { code: "internal", message: "boom" } },
            { status: options.postStatus },
          );
        }
        return Response.json({ id: "psub_1" });
      }
      if (parsed.pathname === "/api/v1/push/subscriptions" && init.method === "DELETE") {
        if (options?.deleteStatus && options.deleteStatus >= 400) {
          return Response.json(
            { error: { code: "internal", message: "boom" } },
            { status: options.deleteStatus },
          );
        }
        return Response.json({ removed: 1 });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { client, calls };
}

type MockSub = {
  endpoint: string;
  options: { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer | null };
  toJSON: () => PushSubscriptionJSON;
  unsubscribe: () => Promise<boolean>;
};

function mockEnv(options: {
  permission?: NotificationPermission;
  requestResult?: NotificationPermission;
  requestPermission?: (cb?: NotificationPermissionCallback) => Promise<NotificationPermission> | undefined;
  subscriptionJson?: PushSubscriptionJSON;
  newEndpoint?: string;
  existing?: boolean;
  existingEndpoint?: string;
  existingKey?: string | null;
  omitExistingOptions?: boolean;
  unsubscribe?: () => Promise<boolean>;
  onAction?: (name: string) => void;
}) {
  const registered: string[] = [];
  const subscribed: PushSubscriptionOptionsInit[] = [];
  let requested = 0;
  let unsubscribed = 0;

  const makeSub = (endpoint: string, keyBuffer: ArrayBuffer | null, json?: PushSubscriptionJSON): MockSub => {
    const sub: MockSub = {
      endpoint,
      options: { userVisibleOnly: true, applicationServerKey: keyBuffer },
      toJSON: () => json ?? { endpoint, keys: { p256dh: P256DH, auth: AUTH } },
      unsubscribe: async () => {
        unsubscribed += 1;
        options.onAction?.("unsubscribe");
        const ok = options.unsubscribe ? await options.unsubscribe() : true;
        if (ok && currentSub === sub) currentSub = null;
        return ok;
      },
    };
    if (options.omitExistingOptions && options.existing && currentSub === null) {
      Reflect.deleteProperty(sub, "options");
    }
    return sub;
  };

  let currentSub: MockSub | null = null;
  if (options.existing) {
    const initialKey =
      options.existingKey === undefined
        ? urlBase64ToUint8Array(FAKE_PUSH_PUBLIC_KEY).buffer
        : options.existingKey === null
          ? null
          : urlBase64ToUint8Array(options.existingKey).buffer;
    currentSub = makeSub(
      options.existingEndpoint ?? options.subscriptionJson?.endpoint ?? ENDPOINT,
      initialKey,
      options.subscriptionJson,
    );
  }

  const registration = {
    pushManager: {
      subscribe: async (opts: PushSubscriptionOptionsInit) => {
        subscribed.push(opts);
        const nextBytes = bytesOf(opts.applicationServerKey);
        if (currentSub) {
          const prevBytes = bytesOf(currentSub.options?.applicationServerKey);
          if (!equalBytes(prevBytes, nextBytes)) {
            throw new DOMException(
              "A subscription with a different applicationServerKey already exists.",
              "InvalidStateError",
            );
          }
          return currentSub;
        }
        const keyCopy = nextBytes ? nextBytes.slice().buffer : null;
        currentSub = makeSub(
          options.newEndpoint ?? options.subscriptionJson?.endpoint ?? ENDPOINT,
          keyCopy,
          options.subscriptionJson,
        );
        return currentSub;
      },
      getSubscription: async () => currentSub,
    },
  };
  const env: PushEnv = {
    hasPushManager: true,
    notification: {
      permission: options.permission ?? "default",
      requestPermission: (cb?: NotificationPermissionCallback) => {
        requested += 1;
        if (options.requestPermission) {
          return options.requestPermission(cb) as Promise<NotificationPermission>;
        }
        return Promise.resolve(options.requestResult ?? "granted");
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
    currentSub: () => currentSub,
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

describe("isPushSupported & getBrowserPushStatus", () => {
  test("requires serviceWorker, Notification and PushManager", () => {
    const full = mockEnv({}).env;
    expect(isPushSupported(full)).toBe(true);
    expect(isPushSupported({ ...full, serviceWorker: undefined })).toBe(false);
    expect(isPushSupported({ ...full, notification: undefined })).toBe(false);
    expect(isPushSupported({ ...full, hasPushManager: false })).toBe(false);
  });

  test("reports browser push status across permission and subscription states", async () => {
    expect(await getBrowserPushStatus({ hasPushManager: false })).toBe("unsupported");
    expect(await getBrowserPushStatus(mockEnv({ permission: "denied" }).env)).toBe("denied");
    expect(await getBrowserPushStatus(mockEnv({ permission: "default" }).env)).toBe("prompt");
    expect(await getBrowserPushStatus(mockEnv({ permission: "granted", existing: false }).env)).toBe(
      "unsubscribed",
    );
    expect(await getBrowserPushStatus(mockEnv({ permission: "granted", existing: true }).env)).toBe(
      "subscribed",
    );
  });
});

describe("enableBrowserPush, syncBrowserPush & disableBrowserPush", () => {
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

  test("distinguishes denied from dismissed permission prompt", async () => {
    const deniedClient = mockClient();
    const deniedEnv = mockEnv({ permission: "default", requestResult: "denied" });
    expect(await enableBrowserPush(deniedClient.client, deniedEnv.env)).toEqual({
      ok: false,
      reason: "denied",
    });
    expect(deniedEnv.requested()).toBe(1);
    expect(deniedEnv.registered).toEqual([]);
    expect(deniedClient.calls).toEqual([]);

    const dismissedClient = mockClient();
    const dismissedEnv = mockEnv({ permission: "default", requestResult: "default" });
    expect(await enableBrowserPush(dismissedClient.client, dismissedEnv.env)).toEqual({
      ok: false,
      reason: "dismissed",
    });
    expect(dismissedEnv.requested()).toBe(1);
    expect(dismissedEnv.registered).toEqual([]);
    expect(dismissedClient.calls).toEqual([]);
  });

  test("supports callback-style legacy Notification.requestPermission", async () => {
    const granted = mockClient();
    const grantedEnv = mockEnv({
      permission: "default",
      requestPermission: (cb) => {
        queueMicrotask(() => cb?.("granted"));
        return undefined;
      },
    });
    expect(await enableBrowserPush(granted.client, grantedEnv.env)).toEqual({
      ok: true,
      subscriptionId: "psub_1",
    });
    expect(grantedEnv.requested()).toBe(1);

    const dismissed = mockClient();
    const dismissedEnv = mockEnv({
      permission: "default",
      requestPermission: (cb) => {
        cb?.("default");
        return undefined;
      },
    });
    expect(await enableBrowserPush(dismissed.client, dismissedEnv.env)).toEqual({
      ok: false,
      reason: "dismissed",
    });

    const thrown = mockClient();
    const thrownEnv = mockEnv({
      permission: "default",
      requestPermission: () => {
        throw new Error("boom");
      },
    });
    expect(await enableBrowserPush(thrown.client, thrownEnv.env)).toEqual({
      ok: false,
      reason: "failed",
    });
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

  test("reuses existing subscription when VAPID key matches and syncs with server", async () => {
    const { client, calls } = mockClient();
    const mocked = mockEnv({ permission: "granted", existing: true, existingKey: FAKE_PUSH_PUBLIC_KEY });
    expect(await enableBrowserPush(client, mocked.env)).toEqual({ ok: true, subscriptionId: "psub_1" });
    expect(mocked.unsubscribed()).toBe(0);
    expect(mocked.subscribed).toHaveLength(0);
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST"]);
  });

  test("unsubscribes old subscription and deletes old endpoint on VAPID key rotation", async () => {
    const { client, calls } = mockClient({ publicKey: OTHER_VAPID_KEY });
    const mocked = mockEnv({
      permission: "granted",
      existing: true,
      existingEndpoint: ENDPOINT,
      existingKey: FAKE_PUSH_PUBLIC_KEY,
      newEndpoint: OTHER_ENDPOINT,
    });
    expect(await enableBrowserPush(client, mocked.env)).toEqual({ ok: true, subscriptionId: "psub_1" });
    expect(mocked.unsubscribed()).toBe(1);
    expect(mocked.subscribed).toHaveLength(1);
    const rotatedKey = mocked.subscribed[0]?.applicationServerKey;
    expect(rotatedKey).toBeInstanceOf(Uint8Array);
    expect([...(rotatedKey as Uint8Array)]).toEqual([...urlBase64ToUint8Array(OTHER_VAPID_KEY)]);
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE", "POST"]);
    expect(new URL(calls[1]?.url ?? "").searchParams.get("endpoint")).toBe(ENDPOINT);
    expect(calls[2]?.body).toEqual({ endpoint: OTHER_ENDPOINT, keys: { p256dh: P256DH, auth: AUTH } });
  });

  test("replaces existing subscription when applicationServerKey is null or options are missing", async () => {
    for (const opts of [{ existingKey: null }, { omitExistingOptions: true }] as const) {
      const { client } = mockClient({ publicKey: OTHER_VAPID_KEY });
      const mocked = mockEnv({ permission: "granted", existing: true, newEndpoint: OTHER_ENDPOINT, ...opts });
      expect(await enableBrowserPush(client, mocked.env)).toEqual({ ok: true, subscriptionId: "psub_1" });
      expect(mocked.unsubscribed()).toBe(1);
      expect(mocked.subscribed).toHaveLength(1);
    }
  });

  test("unsubscribes newly created subscription when server POST fails, but keeps reused subscription", async () => {
    const fresh = mockClient({ postStatus: 500 });
    const mFresh = mockEnv({ permission: "granted", existing: false });
    expect(await enableBrowserPush(fresh.client, mFresh.env)).toEqual({ ok: false, reason: "failed" });
    expect(mFresh.unsubscribed()).toBe(1);
    expect(mFresh.currentSub()).toBeNull();

    const reused = mockClient({ postStatus: 500 });
    const mReused = mockEnv({ permission: "granted", existing: true, existingKey: FAKE_PUSH_PUBLIC_KEY });
    expect(await enableBrowserPush(reused.client, mReused.env)).toEqual({ ok: false, reason: "failed" });
    expect(mReused.unsubscribed()).toBe(0);
    expect(mReused.currentSub()).not.toBeNull();
  });

  test("fails closed on invalid VAPID key or incomplete subscription JSON and cleans up new sub", async () => {
    const badKey = mockClient({ publicKey: "invalid!key" });
    const m1 = mockEnv({ permission: "granted" });
    expect(await enableBrowserPush(badKey.client, m1.env)).toEqual({ ok: false, reason: "failed" });
    expect(m1.subscribed).toEqual([]);
    expect(badKey.calls).toHaveLength(1);

    const missingKeys = mockClient();
    const m2 = mockEnv({ permission: "granted", subscriptionJson: { endpoint: ENDPOINT, keys: {} } });
    expect(await enableBrowserPush(missingKeys.client, m2.env)).toEqual({ ok: false, reason: "failed" });
    expect(m2.unsubscribed()).toBe(1);
    expect(missingKeys.calls).toHaveLength(1);
  });

  test("syncBrowserPush never prompts and subscribes silently when granted", async () => {
    const promptClient = mockClient();
    const promptEnv = mockEnv({ permission: "default" });
    expect(await syncBrowserPush(promptClient.client, promptEnv.env)).toEqual({
      ok: false,
      reason: "dismissed",
    });
    expect(promptEnv.requested()).toBe(0);
    expect(promptEnv.registered).toEqual([]);

    const grantedClient = mockClient();
    const grantedEnv = mockEnv({ permission: "granted", existing: false });
    expect(await syncBrowserPush(grantedClient.client, grantedEnv.env)).toEqual({
      ok: true,
      subscriptionId: "psub_1",
    });
    expect(grantedEnv.requested()).toBe(0);
    expect(grantedEnv.registered).toEqual([PUSH_SW_URL]);
    expect(grantedEnv.subscribed).toHaveLength(1);
  });

  test("disableBrowserPush deletes on server before unsubscribing browser", async () => {
    const order: string[] = [];
    const client = createClient({
      baseUrl: "https://vanr.test",
      fetch: async (url, init) => {
        order.push(`fetch:${init.method}`);
        const parsed = new URL(url);
        expect(parsed.pathname).toBe("/api/v1/push/subscriptions");
        expect(parsed.searchParams.get("endpoint")).toBe(ENDPOINT);
        return Response.json({ removed: 1 });
      },
    });
    const mocked = mockEnv({ existing: true, onAction: (name) => order.push(name) });
    expect(await disableBrowserPush(client, mocked.env)).toEqual({ ok: true, removed: true });
    expect(order).toEqual(["fetch:DELETE", "unsubscribe"]);
    expect(mocked.unsubscribed()).toBe(1);
  });

  test("disableBrowserPush keeps browser subscription when server DELETE fails and reports unsubscribe failure", async () => {
    const failingServer = mockClient({ deleteStatus: 500 });
    const m1 = mockEnv({ existing: true });
    expect(await disableBrowserPush(failingServer.client, m1.env)).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(m1.unsubscribed()).toBe(0);
    expect(m1.currentSub()).not.toBeNull();

    const falseUnsub = mockClient();
    const m2 = mockEnv({ existing: true, unsubscribe: async () => false });
    expect(await disableBrowserPush(falseUnsub.client, m2.env)).toEqual({ ok: false, reason: "failed" });
    expect(m2.unsubscribed()).toBe(1);

    const noSub = mockClient();
    const m3 = mockEnv({ existing: false });
    expect(await disableBrowserPush(noSub.client, m3.env)).toEqual({ ok: true, removed: false });
    expect(noSub.calls).toEqual([]);
  });
});

describe("fake-server push validation", () => {
  test("mirrors apps/server push endpoint and key validation", async () => {
    const server = new FakeServer();
    const fetchFn = server.fetch({ session: server.sessionFor("usr_ana") });
    const call = (params: Record<string, unknown>) =>
      fetchFn("https://vanr.test/api/v1/push/subscriptions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
      });

    expect((await call({ endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: AUTH } })).status).toBe(200);
    expect(
      (
        await call({
          endpoint: "http://fcm.googleapis.com/fcm/send/1",
          keys: { p256dh: P256DH, auth: AUTH },
        })
      ).status,
    ).toBe(400);
    expect(
      (await call({ endpoint: "https://evil.example/push", keys: { p256dh: P256DH, auth: AUTH } })).status,
    ).toBe(400);
    expect(
      (
        await call({
          endpoint: "https://user:pass@fcm.googleapis.com/fcm/send/1",
          keys: { p256dh: P256DH, auth: AUTH },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call({
          endpoint: "https://fcm.googleapis.com:8443/fcm/send/1",
          keys: { p256dh: P256DH, auth: AUTH },
        })
      ).status,
    ).toBe(400);
    expect((await call({ endpoint: ENDPOINT, keys: { p256dh: "p256dh-value", auth: AUTH } })).status).toBe(
      400,
    );
    expect(
      (
        await call({
          endpoint: ENDPOINT,
          keys: { p256dh: Buffer.from(new Uint8Array(65).fill(2)).toString("base64url"), auth: AUTH },
        })
      ).status,
    ).toBe(400);
    expect((await call({ endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: "short" } })).status).toBe(400);
  });
});

describe("service worker (apps/web/public/sw.js)", () => {
  const swSource = readFileSync(join(import.meta.dir, "..", "..", "public", "sw.js"), "utf8");

  function loadSw(
    options: {
      origin?: string;
      windows?: Array<{ url: string; noNavigate?: boolean }>;
      deferShow?: ReturnType<typeof deferred>;
      deferOpen?: ReturnType<typeof deferred>;
      deferFocus?: ReturnType<typeof deferred>;
    } = {},
  ) {
    const origin = options.origin ?? "https://vanr.test";
    const listeners = new Map<string, (event: unknown) => void>();
    const shown: Array<{ title: string; options: NotificationOptions }> = [];
    const opened: string[] = [];
    const focused: string[] = [];
    const navigated: Array<{ from: string; to: string }> = [];
    const clients = (options.windows ?? []).map((win) => ({
      url: win.url,
      ...(win.noNavigate
        ? {}
        : {
            navigate: async (to: string) => {
              navigated.push({ from: win.url, to });
            },
          }),
      focus: async () => {
        if (options.deferFocus) await options.deferFocus.promise;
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
          if (options.deferShow) await options.deferShow.promise;
          shown.push({ title, options: opts });
        },
      },
      clients: {
        claim: async () => {},
        matchAll: async () => clients,
        openWindow: async (url: string) => {
          if (options.deferOpen) await options.deferOpen.promise;
          opened.push(url);
        },
      },
    };
    new Function("self", swSource)(self);
    const dispatchRaw = (type: string, event: Record<string, unknown>) => {
      const waits: Promise<unknown>[] = [];
      listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
      return waits;
    };
    const dispatch = async (type: string, event: Record<string, unknown>) => {
      await Promise.all(dispatchRaw(type, event));
    };
    return { dispatch, dispatchRaw, shown, opened, focused, navigated };
  }

  test("push event awaits deferred showNotification via waitUntil", async () => {
    const gate = deferred();
    const sw = loadSw({ deferShow: gate });
    let finished = false;
    const waits = sw.dispatchRaw("push", {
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
    expect(waits).toHaveLength(1);
    const done = Promise.all(waits).then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(sw.shown).toEqual([]);
    gate.resolve();
    await done;
    expect(finished).toBe(true);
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

  test("push event handles malformed JSON, missing payload and non-object JSON safely", async () => {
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
    for (const nonObject of ["hello", 42, null, []]) {
      await sw.dispatch("push", { data: { json: () => nonObject } });
    }
    expect(sw.shown).toEqual([
      {
        title: "Vanr",
        options: { body: "Plain fallback", icon: "/icons/icon-192.png", data: { url: "/" } },
      },
      {
        title: "Vanr",
        options: { body: "", icon: "/icons/icon-192.png", data: { url: "/" } },
      },
      {
        title: "Vanr",
        options: { body: "", icon: "/icons/icon-192.png", data: { url: "/" } },
      },
      {
        title: "Vanr",
        options: { body: "", icon: "/icons/icon-192.png", data: { url: "/" } },
      },
      {
        title: "Vanr",
        options: { body: "", icon: "/icons/icon-192.png", data: { url: "/" } },
      },
      {
        title: "Vanr",
        options: { body: "", icon: "/icons/icon-192.png", data: { url: "/" } },
      },
    ]);
  });

  test("rejects cross-origin, double-slash, protocol-relative and dangerous URLs in push and notificationclick", async () => {
    const badUrls = [
      "https://evil.example/phish",
      "http://evil.example/phish",
      "//evil.com",
      "//evil.example/phish",
      "https://vanr.test//evil.com",
      "https://vanr.test///evil.com",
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

  test("notificationclick awaits deferred openWindow and focus via waitUntil", async () => {
    const openGate = deferred();
    const swOpen = loadSw({ deferOpen: openGate });
    let openDone = false;
    const openWaits = swOpen.dispatchRaw("notificationclick", {
      notification: { data: { url: "/workspace/ws_1/notifications" }, close: () => {} },
    });
    expect(openWaits).toHaveLength(1);
    const openPromise = Promise.all(openWaits).then(() => {
      openDone = true;
    });
    await Promise.resolve();
    expect(openDone).toBe(false);
    expect(swOpen.opened).toEqual([]);
    openGate.resolve();
    await openPromise;
    expect(openDone).toBe(true);
    expect(swOpen.opened).toEqual(["https://vanr.test/workspace/ws_1/notifications"]);

    const focusGate = deferred();
    const swFocus = loadSw({
      windows: [{ url: "https://vanr.test/workspace/ws_1/notifications" }],
      deferFocus: focusGate,
    });
    let focusDone = false;
    const focusWaits = swFocus.dispatchRaw("notificationclick", {
      notification: { data: { url: "/workspace/ws_1/notifications" }, close: () => {} },
    });
    expect(focusWaits).toHaveLength(1);
    const focusPromise = Promise.all(focusWaits).then(() => {
      focusDone = true;
    });
    await Promise.resolve();
    expect(focusDone).toBe(false);
    expect(swFocus.focused).toEqual([]);
    focusGate.resolve();
    await focusPromise;
    expect(focusDone).toBe(true);
    expect(swFocus.focused).toEqual(["https://vanr.test/workspace/ws_1/notifications"]);
  });

  test("notificationclick focuses existing same-origin tab and falls back to openWindow when navigate is missing", async () => {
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

    const swNoNav = loadSw({
      windows: [{ url: "https://vanr.test/workspace/ws_1/chat", noNavigate: true }],
    });
    await swNoNav.dispatch("notificationclick", {
      notification: {
        data: { url: "/workspace/ws_1/notifications?open=ntf_2" },
        close: () => {},
      },
    });
    expect(swNoNav.focused).toEqual([]);
    expect(swNoNav.opened).toEqual(["https://vanr.test/workspace/ws_1/notifications?open=ntf_2"]);

    const swSameUrlNoNav = loadSw({
      windows: [{ url: "https://vanr.test/workspace/ws_1/notifications?open=ntf_2", noNavigate: true }],
    });
    await swSameUrlNoNav.dispatch("notificationclick", {
      notification: {
        data: { url: "/workspace/ws_1/notifications?open=ntf_2" },
        close: () => {},
      },
    });
    expect(swSameUrlNoNav.focused).toEqual(["https://vanr.test/workspace/ws_1/notifications?open=ntf_2"]);
    expect(swSameUrlNoNav.opened).toEqual([]);
  });
});
