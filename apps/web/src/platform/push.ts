// Browser Web Push registration and subscription helpers for the web app.
import { getPushKey, subscribePush, unsubscribePush, type VanrClient } from "@vanr/client";

export const PUSH_SW_URL = "/sw.js";

export type PushSubscribeResult =
  | { ok: true; subscriptionId: string }
  | { ok: false; reason: "unsupported" | "denied" | "failed" };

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
      permission = await env.notification.requestPermission();
    } catch {
      return { ok: false, reason: "denied" };
    }
    if (permission !== "granted") {
      return { ok: false, reason: "denied" };
    }
  }
  try {
    const { publicKey } = await getPushKey(client);
    const applicationServerKey = urlBase64ToUint8Array(publicKey);
    const registration = await env.serviceWorker.register(PUSH_SW_URL);
    if (!registration.pushManager) return { ok: false, reason: "unsupported" };
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });
    const json = subscription.toJSON();
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (!json.endpoint || !p256dh || !auth) return { ok: false, reason: "failed" };
    const { id } = await subscribePush(client, { endpoint: json.endpoint, keys: { p256dh, auth } });
    return { ok: true, subscriptionId: id };
  } catch {
    return { ok: false, reason: "failed" };
  }
}

export async function disableBrowserPush(
  client: Pick<VanrClient, "api">,
  env: PushEnv = defaultEnv(),
): Promise<boolean> {
  if (!isPushSupported(env) || !env.serviceWorker) return false;
  try {
    const registration = await env.serviceWorker.getRegistration(PUSH_SW_URL);
    const subscription = await registration?.pushManager?.getSubscription();
    if (!subscription) return false;
    const { endpoint } = subscription;
    await subscription.unsubscribe().catch(() => false);
    await unsubscribePush(client, endpoint);
    return true;
  } catch {
    return false;
  }
}
