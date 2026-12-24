// IMAP over ImapFlow: only what an agent's mailbox uses (list folders, search, read, flag and move). Direct TLS
// (993) or plain text in the tests. ImapFlow speaks the protocol; what it doesn't bound is kept here: where the
// connection goes, and how many bytes and how long one call may take.
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { PRODUCT } from "@vanr/product";
import { ImapFlow, type ImapFlowError, type SearchObject } from "imapflow";
import { decodePath, encodePath, hasCapability } from "imapflow/lib/tools.js";
import { type NetPolicy, socketAddress } from "./net";
import { normalizeMailHost, tlsServerName } from "./smtp";

export class ImapError extends Error {
  constructor(
    message: string,
    /** `auth` when the server rejected the login; `unreachable` when it did not even connect. */
    readonly kind: "auth" | "unreachable" | "protocol" = "protocol",
  ) {
    super(message);
  }
}

export interface ImapOptions {
  host: string;
  port: number;
  /** Direct TLS; `false` (plain text) only when the installation allows it (`policy.allowPlaintext`). */
  secure: boolean;
  /** Where the connection may go: checked by `socketAddress` before connecting, to the IP it checked. */
  policy: NetPolicy;
  user: string;
  password: string;
  /** Silence the server may keep while a reply is due. */
  timeoutMs?: number;
  /** Time a whole call's replies may take, however the server trickles them (default 120 s). */
  commandMs?: number;
  /** Bytes a call's replies may hold together, literals included (default `IMAP_MAX_REPLY_BYTES`). */
  maxReplyBytes?: number;
}

/** A call answered with more than 32 MiB is a server misbehaving: the client stops reading and closes. */
export const IMAP_MAX_REPLY_BYTES = 32 * 1024 * 1024;

export interface ImapFolder {
  /** The name as the server writes it (modified UTF-7), which is what mailbox policies and cursors keep. */
  name: string;
  /** Special use announced by the server (RFC 6154): the folder's one role for the screen, in a fixed order. */
  special: FolderRole | null;
  /**
   * Every special use the server announced. A folder may have several (`\Sent \Trash`), and a check that cares
   * about one role (is this a trash?) reads it here, not in `special`.
   */
  roles: FolderRole[];
}

export interface FetchedMessage {
  uid: number;
  flags: string[];
  /** Raw message (up to the requested limit), as bytes: each part has its own charset. */
  raw: Buffer;
}

type FolderRole = "inbox" | "sent" | "drafts" | "trash" | "archive" | "junk";

/** The special-use attributes (RFC 6154) and the role each one announces. */
const ROLE_FLAGS: readonly [string, FolderRole][] = [
  ["\\sent", "sent"],
  ["\\drafts", "drafts"],
  ["\\trash", "trash"],
  ["\\archive", "archive"],
  ["\\all", "archive"],
  ["\\junk", "junk"],
];

/** The codes ImapFlow fails with when one reply alone passes a limit. */
const TOO_LARGE = new Set(["LineTooLarge", "LiteralTooLarge", "ResponseTooLarge", "TooManyTokens"]);
const tooLarge = () => new ImapError("The mail server sent a reply that is too large", "protocol");
const tooSlow = () => new ImapError("Mail server did not answer in time", "unreachable");

export class ImapClient {
  private readonly flow: ImapFlow;
  /** Why the connection ended, when the client ended it or the server broke the protocol. */
  private stopped: ImapError | null = null;
  /** Bytes received since the current call started. */
  private received = 0;
  private silence: ReturnType<typeof setTimeout> | undefined;
  /** The last tagged reply (`NO TRYCREATE`): ImapFlow returns `false` for some refusals, without the reason. */
  private answer = "";

  private constructor(
    private readonly opts: ImapOptions,
    address: string,
  ) {
    const { host, port, secure } = opts;
    const to = { host: address, port };
    const cap = opts.maxReplyBytes ?? IMAP_MAX_REPLY_BYTES;
    this.flow = new ImapFlow({
      host: address,
      port,
      secure,
      doSTARTTLS: false,
      auth: { user: opts.user, pass: opts.password },
      transport: {
        connect: (_to, onConnect) => {
          // RFC 6066 §3: no IP literals and no trailing dots in TLS SNI.
          const servername = tlsServerName(host);
          const socket = secure
            ? tlsConnect({ ...to, ...(servername ? { servername } : {}) }, onConnect)
            : netConnect(to, onConnect);
          // ImapFlow's own limits are per reply; a call answered with many small ones is only bounded here.
          socket.on("data", (chunk: Buffer) => {
            this.received += chunk.length;
            this.silence?.refresh();
            if (this.received > cap) this.stop(tooLarge());
          });
          return socket;
        },
      },
      maxLineLength: cap,
      maxLiteralSize: cap,
      maxResponseSize: cap,
      // Silence is measured per call (`run`): between calls, an SMTP send may take longer than a reply.
      socketTimeout: 2 ** 31 - 1,
      disableAutoIdle: true,
      // Compressed bytes would go past the cap once inflated.
      disableCompression: true,
      disableAutoEnable: true,
      disableIMAP4rev2: true,
      clientInfo: { name: PRODUCT.name, version: false, vendor: false, "support-url": false },
      logger: false,
    });
    this.flow.on("error", (err) => {
      this.stopped ??= this.failure(err, "The connection");
    });
    this.flow.on("response", ({ response, code }) => {
      this.answer = [response, code].filter(Boolean).join(" ");
    });
  }

  /** Connects and logs in. */
  static async open(opts: ImapOptions): Promise<ImapClient> {
    const address = await socketAddress(normalizeMailHost(opts.host), opts.secure, opts.policy);
    const client = new ImapClient(opts, address);
    try {
      await client.run("Connecting", () => client.flow.connect());
    } catch (err) {
      client.flow.close();
      throw err;
    }
    // ImapFlow puts the personal namespace's prefix on a name that lacks it ("Trash" would act on "INBOX.Trash"),
    // and then the folder a policy or a person approved is not the one that changes. Names go as they are.
    client.flow.namespace = { prefix: "", delimiter: client.flow.namespace?.delimiter };
    return client;
  }

  /** Closes the connection on the client's side; whoever waits for a reply gets `reason`. */
  private stop(reason: ImapError) {
    this.stopped ??= reason;
    this.flow.close();
  }

  /** Runs one call with the whole byte budget and a deadline of its own. */
  private async run<T>(what: string, call: () => Promise<T>): Promise<T> {
    this.received = 0;
    this.silence = setTimeout(() => this.stop(tooSlow()), this.opts.timeoutMs ?? 15_000);
    const deadline = setTimeout(() => this.stop(tooSlow()), this.opts.commandMs ?? 120_000);
    try {
      const result = await call();
      if (this.stopped) throw this.stopped;
      return result;
    } catch (err) {
      throw this.stopped ?? this.failure(err, what);
    } finally {
      clearTimeout(this.silence);
      clearTimeout(deadline);
    }
  }

  private failure(err: unknown, what: string): ImapError {
    if (err instanceof ImapError) return err;
    const e = err as ImapFlowError;
    if (e.authenticationFailed) return new ImapError("The mail server rejected the login", "auth");
    if (e.code && TOO_LARGE.has(e.code)) return tooLarge();
    if (e.responseStatus)
      return new ImapError(`${what} failed: ${e.responseStatus} ${e.responseText ?? ""}`.trim());
    if (!this.flow.usable && what === "Connecting")
      return new ImapError(`Could not reach the mail server: ${e.reason ?? e.message}`, "unreachable");
    return new ImapError(`${what} failed: ${e.message}`);
  }

  /** The value of a call ImapFlow answers with `false` when the server refuses it. */
  private accepted<T>(value: T | false | undefined, what: string): T {
    if (value === false || value === undefined) throw new ImapError(`${what} failed: ${this.answer}`);
    return value;
  }

  /**
   * ImapFlow takes a decoded name and encodes it again. A name that doesn't come back the same is another
   * spelling of some folder (`&AFQ-rash` for `Trash`), which would pass a check made on the name: rejected.
   */
  private path(folder: string): string {
    const path = decodePath(this.flow, folder);
    if (encodePath(this.flow, path) !== folder)
      throw new ImapError("That is not a folder name of this server");
    return path;
  }

  async folders(): Promise<ImapFolder[]> {
    // `listOnly`: only the special uses the server announces, without ImapFlow's guesses by folder name.
    const listed = await this.run("LIST", () => this.flow.list({ listOnly: true }));
    return listed.flatMap(({ pathAsListed: name, flags }) => {
      const lower = new Set([...flags].map((f) => f.toLowerCase()));
      if (lower.has("\\noselect") || lower.has("\\nonexistent")) return [];
      const roles = [
        ...new Set<FolderRole>([
          ...(name.toUpperCase() === "INBOX" ? (["inbox"] as const) : []),
          ...ROLE_FLAGS.filter(([flag]) => lower.has(flag)).map(([, role]) => role),
        ]),
      ];
      return [{ name, special: roles[0] ?? null, roles }];
    });
  }

  /** Opens the folder; `readOnly` uses EXAMINE and does not change flags. */
  async open(folder: string, readOnly = true): Promise<{ exists: number; uidValidity: number | null }> {
    const path = this.path(folder);
    const box = await this.run("SELECT", () => this.flow.mailboxOpen(path, { readOnly }));
    return { exists: box.exists ?? 0, uidValidity: box.uidValidity ? Number(box.uidValidity) : null };
  }

  async search(query: SearchObject): Promise<number[]> {
    return this.accepted(await this.run("SEARCH", () => this.flow.search(query, { uid: true })), "SEARCH");
  }

  /** Fetches the raw messages (up to `maxBytes` each) without marking them as read. */
  async fetch(uids: readonly number[], maxBytes = 65_536): Promise<FetchedMessage[]> {
    if (uids.length === 0) return [];
    const rows = await this.run("FETCH", () =>
      this.flow.fetchAll(
        uids.join(","),
        { uid: true, flags: true, source: { start: 0, maxLength: maxBytes } },
        { uid: true },
      ),
    );
    // A row without a source is a flag change of another message, sent in the middle of the reply.
    return rows
      .flatMap(({ uid, flags, source }) => (source ? [{ uid, flags: [...(flags ?? [])], raw: source }] : []))
      .sort((a, b) => a.uid - b.uid);
  }

  async addFlag(uid: number, flag: "\\Seen" | "\\Flagged" | "\\Deleted"): Promise<void> {
    const done = await this.run("STORE", () => this.flow.messageFlagsAdd(`${uid}`, [flag], { uid: true }));
    this.accepted(done, "STORE");
  }

  /**
   * Sends one command about one message. ImapFlow keeps `exec` out of its types; its own move picks the commands
   * by the capabilities of each moment, and may end in a plain EXPUNGE, which erases every message marked deleted.
   */
  private async onMessage(command: "UID MOVE" | "UID COPY" | "UID EXPUNGE", uid: number, to?: string) {
    const flow = this.flow as unknown as {
      exec(command: string, attributes: { type: string; value: string }[]): Promise<{ next(): void }>;
    };
    const target = to === undefined ? [] : [{ type: "ATOM", value: to }];
    await this.run(command, async () =>
      (await flow.exec(command, [{ type: "SEQUENCE", value: `${uid}` }, ...target])).next(),
    );
  }

  /**
   * Moves with MOVE, which an IMAP4rev2 session has even unannounced (a server that also speaks IMAP4rev1 is in
   * rev1 here: nothing enables rev2). Without it, copies and expunges that UID alone, which needs UIDPLUS. With
   * neither, refuses. Needs the folder opened with SELECT.
   */
  async move(uid: number, to: string): Promise<void> {
    this.path(to);
    if (hasCapability(this.flow, "MOVE")) return this.onMessage("UID MOVE", uid, to);
    if (!this.flow.capabilities.has("UIDPLUS"))
      throw new ImapError("Moving safely requires MOVE or UIDPLUS", "protocol");
    await this.onMessage("UID COPY", uid, to);
    await this.addFlag(uid, "\\Deleted");
    await this.onMessage("UID EXPUNGE", uid);
  }

  async append(folder: string, raw: string, flags: readonly string[] = ["\\Seen"]): Promise<void> {
    const path = this.path(folder);
    this.accepted(await this.run("APPEND", () => this.flow.append(path, raw, [...flags])), "APPEND");
  }

  async close(): Promise<void> {
    const timer = setTimeout(() => this.flow.close(), 1000);
    await this.flow.logout().catch(() => {});
    clearTimeout(timer);
    this.flow.close();
  }
}
