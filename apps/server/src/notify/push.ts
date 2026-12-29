// Web Push (VAPID): SSRF guard allows only HTTPS on known push hosts with no port, credentials, or redirects.
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import webpush from "web-push";
import type { Config } from "../config";
import { log } from "../logger";

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

/** Loads env VAPID keys, ephemeral keys in tests, or `<DATA_DIR>/vapid.json` (0600) in dev. */
export async function loadVapid(config: Pick<Config, "push" | "dataDir">): Promise<VapidKeys> {
  const subject = config.push.subject;
  if (config.push.vapid) return { ...config.push.vapid, subject };
  if (config.dataDir === "memory") return { ...webpush.generateVAPIDKeys(), subject };
  const file = join(config.dataDir, "vapid.json");
  if (existsSync(file)) {
    const saved = JSON.parse(await readFile(file, "utf8")) as { publicKey?: unknown; privateKey?: unknown };
    if (typeof saved.publicKey === "string" && typeof saved.privateKey === "string")
      return { publicKey: saved.publicKey, privateKey: saved.privateKey, subject };
  }
  const keys = webpush.generateVAPIDKeys();
  await mkdir(config.dataDir, { recursive: true });
  await writeFile(file, JSON.stringify(keys), { mode: 0o600 });
  await chmod(file, 0o600);
  log.info("push.vapid_generated", { file });
  return { ...keys, subject };
}

const PUSH_HOSTS: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

export function pushEndpointProblem(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "invalid_url";
  }
  if (url.protocol !== "https:") return "not_https";
  if (url.username || url.password) return "credentials";
  if (url.port) return "port";
  if (!PUSH_HOSTS.some((re) => re.test(url.hostname))) return "unknown_push_service";
  return null;
}

const b64url = (v: string) => (/^[A-Za-z0-9_-]+={0,2}$/.test(v) ? Buffer.from(v, "base64url") : null);

export function pushKeysProblem(keys: { p256dh: string; auth: string }): string | null {
  const p = b64url(keys.p256dh);
  if (p?.length !== 65 || p[0] !== 0x04) return "bad_p256dh";
  const a = b64url(keys.auth);
  if (a?.length !== 16) return "bad_auth";
  return null;
}

interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  notificationId: string;
  workspaceId: string;
  critical: boolean;
}

interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushSender {
  readonly publicKey: string;
  send(target: PushTarget, payload: PushPayload): Promise<number>;
}

const PUSH_TIMEOUT_MS = 10_000;

export function webPushSender(vapid: VapidKeys, fetchFn: typeof fetch): PushSender {
  return {
    publicKey: vapid.publicKey,
    async send(target, payload) {
      // Checked again here: the row may have come in before a stricter rule.
      const problem = pushEndpointProblem(target.endpoint);
      if (problem) throw new Error(`push endpoint rejected: ${problem}`);
      const req = webpush.generateRequestDetails(
        { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
        JSON.stringify(payload),
        {
          vapidDetails: vapid,
          TTL: 86_400,
          urgency: payload.critical ? "high" : "normal",
        },
      );
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
      const res = await fetchFn(req.endpoint, {
        method: req.method,
        headers,
        body: req.body,
        redirect: "manual",
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      return res.status;
    },
  };
}
