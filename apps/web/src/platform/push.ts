// Browser Web Push registration and subscription helpers for the web app.
import { getPushKey, subscribePush, unsubscribePush, type VanrClient } from "@vanr/client";

export const PUSH_SW_URL = "/sw.js";

export type BrowserPushStatus = "unsupported" | "denied" | "prompt" | "unsubscribed" | "subscribed";

export type PushSubscribeResult =
  | { ok: true; subscriptionId: string }
  | { ok: false; reason: "unsupported" | "denied" | "dismissed" | "failed" };

export type PushDisableResult =
  | { ok: true; removed: boolean }
  | { ok: false; reason: "unsupported" | "failed" };

export interface PushEnv {
  readonly serviceWorker?: Pick<ServiceWorkerContainer, "register" | "getRegistration"> | undefined;
  readonly notification?: Pick<typeof Notification, "permission" | "requestPermission"> | undefined;
  readonly hasPushManager?: boolean;
}

function defaultEnv(): PushEnv {
  if (typeof window === "undefined" || typeof navigator === "undefined") return {};
  return {
    serviceWorker: "serviceWorker" in navigator ? navigator.serviceWorker : undefined,
    notification: "Notification" in window ? window.Notification : undefined,
    hasPushManager: "PushManager" in window,
  };
}

export function isPushSupported(env: PushEnv = defaultEnv()): boolean {
  return Boolean(env.serviceWorker && env.notification && (env.hasPushManager ?? true));
}

export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const trimmed = base64Url.trim();
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(trimmed)) {
    throw new Error("Invalid base64url VAPID public key");
  }
  const clean = trimmed.replace(/=+$/, "");
  const padding = "=".repeat((4 - (clean.length % 4)) % 4);
  const base64 = (clean + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function toBytes(value: ArrayBuffer | ArrayBufferView | null | undefined): Uint8Array | null {
  if (!value) return null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function sameBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < b.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function requestNotificationPermission(
  notification: Pick<typeof Notification, "requestPermission">,
): Promise<NotificationPermission> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (value: NotificationPermission) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const maybePromise = notification.requestPermission(done);
      if (maybePromise && typeof (maybePromise as PromiseLike<NotificationPermission>).then === "function") {
        (maybePromise as PromiseLike<NotificationPermission>).then(done, (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      }
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(err);
      }
    }
  });
}

export async function getBrowserPushStatus(env: PushEnv = defaultEnv()): Promise<BrowserPushStatus> {
  if (!isPushSupported(env) || !env.serviceWorker || !env.notification) return "unsupported";
  if (env.notification.permission === "denied") return "denied";
  if (env.notification.permission !== "granted") return "prompt";
  try {
    const registration = await env.serviceWorker.getRegistration(PUSH_SW_URL);
    const subscription = await registration?.pushManager?.getSubscription();
    return subscription ? "subscribed" : "unsubscribed";
  } catch {
    return "unsubscribed";
  }
}

async function subscribeAndSync(
  client: Pick<VanrClient, "api">,
  serviceWorker: Pick<ServiceWorkerContainer, "register" | "getRegistration">,
): Promise<PushSubscribeResult> {
  try {
    const { publicKey } = await getPushKey(client);
    const applicationServerKey = urlBase64ToUint8Array(publicKey);
    const registration = await serviceWorker.register(PUSH_SW_URL);
    if (!registration.pushManager) return { ok: false, reason: "unsupported" };
    const existing = await registration.pushManager.getSubscription();
    let subscription: PushSubscription;
    let created = false;
    if (existing && sameBytes(toBytes(existing.options?.applicationServerKey), applicationServerKey)) {
      subscription = existing;
    } else {
      if (existing) {
        const unsubscribed = await existing.unsubscribe();
        if (!unsubscribed) return { ok: false, reason: "failed" };
        await unsubscribePush(client, existing.endpoint).catch(() => {});
      }
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
      created = true;
    }
    const json = subscription.toJSON();
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (!json.endpoint || !p256dh || !auth) {
      if (created) await subscription.unsubscribe().catch(() => {});
      return { ok: false, reason: "failed" };
    }
    try {
      const { id } = await subscribePush(client, { endpoint: json.endpoint, keys: { p256dh, auth } });
      return { ok: true, subscriptionId: id };
    } catch {
      if (created) await subscription.unsubscribe().catch(() => {});
      return { ok: false, reason: "failed" };
    }
  } catch {
    return { ok: false, reason: "failed" };
  }
}

export async function syncBrowserPush(
  client: Pick<VanrClient, "api">,
  env: PushEnv = defaultEnv(),
): Promise<PushSubscribeResult> {
  if (!isPushSupported(env) || !env.serviceWorker || !env.notification) {
    return { ok: false, reason: "unsupported" };
  }
  if (env.notification.permission === "denied") return { ok: false, reason: "denied" };
  if (env.notification.permission !== "granted") return { ok: false, reason: "dismissed" };
  return subscribeAndSync(client, env.serviceWorker);
}

export async function enableBrowserPush(
  client: Pick<VanrClient, "api">,
  env: PushEnv = defaultEnv(),
): Promise<PushSubscribeResult> {
  if (!isPushSupported(env) || !env.serviceWorker || !env.notification) {
    return { ok: false, reason: "unsupported" };
  }
  if (env.notification.permission === "denied") {
    return { ok: false, reason: "denied" };
  }
  if (env.notification.permission !== "granted") {
    let permission: NotificationPermission;
    try {
      permission = await requestNotificationPermission(env.notification);
    } catch {
      return { ok: false, reason: "failed" };
    }
    if (permission === "denied") return { ok: false, reason: "denied" };
    if (permission !== "granted") return { ok: false, reason: "dismissed" };
  }
  return subscribeAndSync(client, env.serviceWorker);
}

export async function disableBrowserPush(
  client: Pick<VanrClient, "api">,
  env: PushEnv = defaultEnv(),
): Promise<PushDisableResult> {
  if (!isPushSupported(env) || !env.serviceWorker) {
    return { ok: false, reason: "unsupported" };
  }
  try {
    const registration = await env.serviceWorker.getRegistration(PUSH_SW_URL);
    const subscription = await registration?.pushManager?.getSubscription();
    if (!subscription) return { ok: true, removed: false };
    await unsubscribePush(client, subscription.endpoint);
    const unsubscribed = await subscription.unsubscribe();
    if (!unsubscribed) return { ok: false, reason: "failed" };
    return { ok: true, removed: true };
  } catch {
    return { ok: false, reason: "failed" };
  }
}
