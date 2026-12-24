// SMTP sending over Nodemailer's connection: TLS from the start, STARTTLS or plain text, and one message per
// connection. The envelope goes as it was approved: nothing parses it, and either every recipient is accepted or
// nothing is sent.
import { once } from "node:events";
import { connect, isIP } from "node:net";
import { Readable } from "node:stream";
import { PRODUCT } from "@vanr/product";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import { HttpError } from "../http";
import { type NetPolicy, socketAddress } from "./net";

export class SmtpError extends Error {
  constructor(
    message: string,
    readonly kind: "auth" | "unreachable" | "rejected" | "protocol" = "protocol",
  ) {
    super(message);
  }
}

export interface SmtpOptions {
  host: string;
  port: number;
  /**
   * `tls`: TLS from the start (465). `starttls`: upgrades to TLS after EHLO (587). `none`: plain text, only
   * when the installation allows it (`policy.allowPlaintext`).
   */
  security: "tls" | "starttls" | "none";
  /** Where the connection may go: checked by `socketAddress` before connecting, to the IP it checked. */
  policy: NetPolicy;
  user: string;
  password: string;
  timeoutMs?: number;
}

/** One bare `addr-spec` of two dot-atoms: no display name, list, group, comment, quoted string or domain literal. */
const ATOM = String.raw`[^\s\p{Cc}<>()[\],;:\\"@.]+`;
const BARE_ADDRESS = new RegExp(`^${ATOM}(?:\\.${ATOM})*@${ATOM}(?:\\.${ATOM})*$`, "u");

/** True when `address` is one bare `addr-spec` with no group, colon, display name, comment, or control chars. */
export const isBareAddress = (address: string): boolean => BARE_ADDRESS.test(address);

/**
 * Strips trailing dots and IPv6 brackets and lowercases a host string before IP checks and TLS SNI.
 */
export function normalizeMailHost(host: string): string {
  return host
    .trim()
    .replace(/\.+$/, "")
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
}

/**
 * TLS SNI value per RFC 6066 §3: normalized DNS hostname without trailing dot, or undefined for IP literals.
 */
export function tlsServerName(host: string): string | undefined {
  const normalized = normalizeMailHost(host);
  if (!normalized || isIP(normalized)) return undefined;
  return normalized;
}

/**
 * An envelope address goes inside `MAIL FROM:<…>` / `RCPT TO:<…>`, so anything that could end the command or name
 * another mailbox (a recipient nobody approved) is rejected, not cleaned.
 */
function envelopeAddress(field: "from" | "to", address: string): string {
  if (!isBareAddress(address))
    throw new HttpError(400, "invalid_mail_header", `The envelope ${field} is not one plain address`, {
      field,
    });
  return address;
}

const KINDS: Record<string, SmtpError["kind"]> = {
  EAUTH: "auth",
  EENVELOPE: "rejected",
  EMESSAGE: "rejected",
  ESOCKET: "unreachable",
  ECONNECTION: "unreachable",
  ETIMEDOUT: "unreachable",
};

/** Transport-independent error thrown when a send may have been accepted by the provider. */
export class MailSendUncertainError extends HttpError {
  constructor(message = "Mail delivery outcome is unknown") {
    super(502, "mail.send_uncertain", message);
    this.name = "MailSendUncertainError";
  }
}

const ambiguousSmtpErrors = new WeakSet<Error>();
/** True when a send failed after dispatch without a definitive refusal (delivery outcome unknown). */
export const isMailSendUncertain = (err: unknown): boolean =>
  err instanceof MailSendUncertainError || (err instanceof Error && ambiguousSmtpErrors.has(err));
/** @deprecated Use `isMailSendUncertain`. */
export const smtpAmbiguousOf = isMailSendUncertain;
export const markSmtpAmbiguous = (err: Error): Error => {
  ambiguousSmtpErrors.add(err);
  return err;
};

const smtpError = (err: unknown): SmtpError => {
  if (err instanceof SmtpError) return err;
  const { code = "", message } = err as NodeJS.ErrnoException;
  return new SmtpError(message, KINDS[code]);
};

export async function smtpSend(
  opts: SmtpOptions,
  envelope: { from: string; to: readonly string[] },
  raw: string,
): Promise<void> {
  const from = envelopeAddress("from", envelope.from);
  const to = envelope.to.map((a) => envelopeAddress("to", a));
  const { host, port, security, timeoutMs = 15_000 } = opts;
  const bareHost = normalizeMailHost(host);
  const servername = tlsServerName(host);
  const socket = connect({ host: await socketAddress(bareHost, security !== "none", opts.policy), port });
  try {
    await once(socket, "connect", { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    socket.on("error", () => {}).destroy();
    throw new SmtpError(`Could not reach the mail server: ${(err as Error).message}`, "unreachable");
  }
  const smtp = new SMTPConnection({
    connection: socket,
    host: bareHost,
    // RFC 6066 §3: no IP literals and no trailing dots in TLS SNI; Nodemailer omits SNI when unset.
    servername,
    secure: security === "tls",
    requireTLS: security === "starttls",
    ignoreTLS: security === "none",
    name: `${PRODUCT.slug}.local`,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    logger: false,
  });
  let inData = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const then = (next: () => void) => (err?: Error | null) => (err ? reject(err) : next());
      smtp.on("error", reject);
      const sending: { from: string; to: string[]; rejected?: string[] } = { from, to };
      const send = () => smtp.send(sending, Readable.from(message(sending)), then(resolve));
      const login = () => smtp.login({ user: opts.user, pass: opts.password }, then(send));
      smtp.connect(then(login));
    });
    smtp.quit();
  } catch (err) {
    smtp.close();
    const out = smtpError(err);
    const e = err as { code?: string; responseCode?: number } | null;
    const definitiveReject =
      e?.code === "EMESSAGE" &&
      typeof e.responseCode === "number" &&
      e.responseCode >= 400 &&
      e.responseCode < 600;
    if (inData && !definitiveReject) ambiguousSmtpErrors.add(out);
    throw out;
  }

  /**
   * Read once the server answered every RCPT TO (Nodemailer keeps the refused ones on the envelope and sends to
   * the rest). Failing here closes the connection before the final dot, so nobody receives a partial send.
   */
  async function* message(sending: { rejected?: string[] }) {
    if (sending.rejected?.length)
      throw new SmtpError(`The mail server refused ${sending.rejected.join(", ")}`, "rejected");
    inData = true;
    yield raw;
  }
}
