// Standard Webhooks 1.0 HMAC-SHA256 verification (headers: webhook-id, webhook-timestamp, webhook-signature).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const PREFIX = "whsec_";
export const WEBHOOK_TOLERANCE_S = 5 * 60;
const MAX_ID = 200;

export function newWebhookSecret(): string {
  return `${PREFIX}${randomBytes(24).toString("base64")}`;
}

function keyOf(secret: string): Buffer {
  return Buffer.from(secret.startsWith(PREFIX) ? secret.slice(PREFIX.length) : secret, "base64");
}

export function signWebhook(secret: string, id: string, timestamp: number, body: string): string {
  const mac = createHmac("sha256", keyOf(secret)).update(`${id}.${timestamp}.${body}`).digest("base64");
  return `v1,${mac}`;
}

export type WebhookCheck =
  | { ok: true; id: string }
  | {
      ok: false;
      code: "webhook.unsigned" | "webhook.bad_timestamp" | "webhook.stale" | "webhook.bad_signature";
    };

export function verifyWebhook(
  secret: string,
  headers: { id?: string | null; timestamp?: string | null; signature?: string | null },
  body: string,
  now: Date,
): WebhookCheck {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || id.length > MAX_ID) return { ok: false, code: "webhook.unsigned" };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, code: "webhook.bad_timestamp" };
  const ts = Number(timestamp);
  if (Math.abs(now.getTime() / 1000 - ts) > WEBHOOK_TOLERANCE_S) return { ok: false, code: "webhook.stale" };
  const expected = Buffer.from(signWebhook(secret, id, ts, body).slice(3), "base64");
  for (const part of signature.split(" ")) {
    const [version, mac] = part.split(",", 2);
    if (version !== "v1" || !mac) continue;
    const got = Buffer.from(mac, "base64");
    if (got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true, id };
  }
  return { ok: false, code: "webhook.bad_signature" };
}
