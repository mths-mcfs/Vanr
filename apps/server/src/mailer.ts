import { appendFile, mkdir } from "node:fs/promises";
import { z } from "zod";
import type { Config } from "./config";
import { log } from "./logger";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  kind: string;
  link?: string;
  /** Reuse the same key per message across retries (no secrets or PII). */
  idempotencyKey?: string;
}

/** Retries 429, 5xx, network/timeout, and concurrent idempotent conflicts; other 4xx are final. */
export type SendResult = { ok: true; alreadyAccepted?: true } | { ok: false; retry: boolean; reason: string };

export interface Mailer {
  send(mail: Mail): Promise<SendResult>;
  sent(): readonly Mail[];
}

function fileMailer(dir: string | null): Mailer {
  const box: Mail[] = [];
  return {
    async send(mail) {
      box.push(mail);
      if (!dir) return { ok: true };
      await mkdir(dir, { recursive: true });
      await appendFile(
        `${dir}/outbox.jsonl`,
        `${JSON.stringify({ at: new Date().toISOString(), ...mail })}\n`,
      );
      return { ok: true };
    },
    sent: () => box,
  };
}

/** Resend HTTP API mailer (verified against an HTTP double, not live Resend). */
export function resendMailer(
  apiKey: string,
  from: string,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Mailer {
  return {
    async send(mail) {
      let res: Response;
      try {
        res = await (opts.fetch ?? globalThis.fetch)("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            // Resend retains idempotency keys for 24h.
            ...(mail.idempotencyKey ? { "idempotency-key": mail.idempotencyKey } : {}),
          },
          body: JSON.stringify({ from, to: [mail.to], subject: mail.subject, text: mail.text }),
          // Without a limit, a hung send holds the email until the queue hands it out again.
          signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
        });
      } catch (err) {
        const reason = err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network";
        log.error("mail.send_failed", { reason, kind: mail.kind, err });
        return { ok: false, retry: true, reason };
      }
      if (res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: true };
      }
      const name = res.status === 409 ? await errorName(res) : null;
      // 409 invalid_idempotent_request: Resend already sent the first attempt under this key.
      if (name === "invalid_idempotent_request" && mail.idempotencyKey) {
        log.warn("mail.already_accepted", { kind: mail.kind });
        return { ok: true, alreadyAccepted: true };
      }
      // 409 `concurrent_idempotent_requests`: an attempt with the same key is still running there.
      const retry = res.status === 429 || res.status >= 500 || name === "concurrent_idempotent_requests";
      log.error("mail.send_failed", { status: res.status, kind: mail.kind, retry });
      return { ok: false, retry, reason: `http_${res.status}` };
    },
    sent: () => [],
  };
}

const ResendError = z.object({ name: z.string() });

async function errorName(res: Response): Promise<string | null> {
  const parsed = ResendError.safeParse(await res.json().catch(() => null));
  return parsed.success ? parsed.data.name : null;
}

export function createMailer(config: Config["mail"], memoryOnly = false): Mailer {
  if (config.provider === "resend") return resendMailer(config.apiKey, config.from);
  return fileMailer(memoryOnly ? null : config.dir);
}
