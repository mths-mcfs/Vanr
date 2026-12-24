import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { decodeLiveFrame, type Me } from "@vanr/contract";
import type { ModelProvider } from "@vanr/engine/models/types";
import type { Verifier } from "../src/assignments/verify";
import type { PasswordHasher } from "../src/auth";
import { loadConfig } from "../src/config";
import type { RuntimePort } from "../src/context";
import type { GuardedConnector } from "../src/integrations/sql-identity";
import type { ComputerProvider } from "../src/runners/cloud-provider";
import { type BootSteps, type RunningServer, startServer } from "../src/server";
import type { SignupQueueLimits } from "../src/signup-queue";

export interface TestServerOptions {
  /** Shorter limits for the closed sign-up queue. */
  signupQueue?: Partial<SignupQueueLimits>;
  fileServicesMs?: number;
  /** Replaces a boot step that touches the outside (see `BootSteps`). */
  steps?: Partial<BootSteps>;
  env?: Record<string, string>;
  now?: () => Date;
  fetchExternal?: typeof fetch;
  sql?: GuardedConnector;
  /** No forcing of the fake provider: the production rule of the lookup applies (production tests). */
  realModels?: boolean;
  /** The inactivity limit of every request, in seconds (Bun's default is 10). */
  idleTimeoutSeconds?: number;
  /** The live wiki: the quiet before the draft publishes itself and the autosave debounce. */
  wikiIdlePublishMs?: number;
  wikiDebounceMs?: number;
  /** The assignment engine; `local` by default (`dbos` launches DBOS on Postgres, one per process). */
  engine?: "dbos" | "local";
  /** The assignments' verifier in place of the model's. */
  assignmentVerifier?: Verifier;
  /** The agent runtime, made from the server's port (see `StartOptions.runtime`). */
  runtime?: (port: RuntimePort) => RuntimePort;
  /** Every agent uses this provider (scripted or simulated) in place of the fake one. */
  modelProvider?: ModelProvider;
  /** A local server in place of a provider's API (with `realModels`). */
  modelBaseUrls?: Parameters<typeof startServer>[0]["modelBaseUrls"];
  /** The cloud environment's provider (a fake one); without it the installation has none, as without a key. */
  cloud?: ComputerProvider;
  /** The process motor's executors, effect policy, slots or sweep (its sweep timer is off by default). */
  processes?: Parameters<typeof startServer>[0]["processes"];
  /** Use Better Auth's default scrypt password hasher instead of the fast test hasher. */
  realPasswordHash?: boolean;
}

/** Fast salted SHA-256 password hasher for tests (injected via DI only; production always uses scrypt). */
const fastTestPasswordHasher: PasswordHasher = {
  async hash(password) {
    const salt = randomBytes(16).toString("hex");
    const digest = createHash("sha256").update(salt).update(":").update(password).digest("hex");
    return `test-sha256:${salt}:${digest}`;
  },
  async verify({ hash, password }) {
    const [scheme, salt, expected] = hash.split(":");
    if (scheme !== "test-sha256" || !salt || !expected) return false;
    const actual = createHash("sha256").update(salt).update(":").update(password).digest("hex");
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
  },
};

/**
 * Timeout of every test that starts or stops a server: the boot opens and migrates a PGlite (seconds on a
 * busy CI host), more than bun's 5 s default allows.
 */
export const SERVER_TEST_MS = 30_000;
/** The longest timer delay: the file services never come round during a test that didn't ask for them. */
const FILE_SERVICES_OFF_MS = 2 ** 31 - 1;

/** Starts the real server on a free port, with an in-memory PGlite and in-memory email. */
export async function startTestServer(opts: TestServerOptions = {}): Promise<RunningServer> {
  const config = loadConfig({
    DATA_DIR: "memory",
    PORT: "0",
    WEB_DIST: "/nonexistent",
    FAKE_MODEL_DELAY_MS: "0",
    // No undo window: email and posts go out at once (the window's test passes another value).
    UNDO_SEND_SECONDS: "0",
    // Sign-up is closed by default in the product (config.ts); the tests open it, and a closed-sign-up test
    // passes SIGNUP_OPEN: "false".
    SIGNUP_OPEN: "true",
    ...opts.env,
  });
  return startServer({
    config,
    memoryMail: true,
    now: opts.now,
    fetchExternal: opts.fetchExternal ?? noNetwork,
    sql: opts.sql,
    forceFakeModels: opts.realModels !== true,
    steps: opts.steps,
    signupQueue: opts.signupQueue,
    idleTimeoutSeconds: opts.idleTimeoutSeconds,
    wikiIdlePublishMs: opts.wikiIdlePublishMs,
    wikiDebounceMs: opts.wikiDebounceMs,
    engine: opts.engine ?? "local",
    assignmentVerifier: opts.assignmentVerifier,
    runtime: opts.runtime,
    modelProvider: opts.modelProvider,
    modelBaseUrls: opts.modelBaseUrls,
    cloud: opts.cloud,
    processes: { sweepEveryMs: 0, ...opts.processes },
    // The runtime's sweep runs only where a test calls `tick()`.
    tickEveryMs: 0,
    // The file services' cycle runs only where a test asks for it: the production period (60 s of real time)
    // would fire in the middle of a long file, over whatever rows the earlier tests left.
    fileServicesMs: opts.fileServicesMs ?? FILE_SERVICES_OFF_MS,
    password: opts.realPasswordHash === true ? undefined : fastTestPasswordHasher,
  });
}

/**
 * Holds the next write to the search index while `body` runs: `begun` resolves once that write started, and
 * `release` lets it go on. It is the window of a slow save, to race it against another write (the trash, a
 * person typing). However `body` ends, the write is released and the index restored: a body that throws
 * before `release` would leave the request parked, holding its page's queue and the server's stop.
 */
export async function holdNextIndexWrite<T>(
  server: RunningServer,
  body: (hold: { begun: Promise<void>; release: () => void }) => Promise<T>,
): Promise<T> {
  const index = server.deps.search;
  const withDb = index.withDb.bind(index);
  let started!: () => void;
  let release!: () => void;
  const begun = new Promise<void>((r) => {
    started = r;
  });
  const until = new Promise<void>((r) => {
    release = r;
  });
  const held: typeof index.withDb = (db) => {
    const inner = withDb(db);
    const upsert = inner.upsert.bind(inner);
    inner.upsert = async (source, chunks) => {
      index.withDb = withDb;
      started();
      await until;
      return upsert(source, chunks);
    };
    return inner;
  };
  index.withDb = held;
  try {
    return await body({ begun, release });
  } finally {
    if (index.withDb === held) index.withDb = withDb;
    release();
  }
}

/** Tests don't go out to the network: whoever needs GitHub passes a fake fetch. */
const noNetwork: typeof fetch = Object.assign(
  async () => {
    throw new Error("Network disabled in tests");
  },
  { preconnect: () => {} },
);

/** HTTP client with a cookie jar, like a browser: sends Origin and keeps the session cookie. */
export class Browser {
  readonly cookies = new Map<string, string>();
  constructor(readonly base: string) {}

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", this.base);
    if (!headers.has("connection")) headers.set("connection", "close");
    if (this.cookies.size) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetch(new URL(path, this.base), { ...init, headers, redirect: "manual" });
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(";");
      const eq = pair?.indexOf("=") ?? -1;
      if (!pair || eq < 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value === "" || /max-age=0/i.test(raw)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  json(path: string, method: string, body?: unknown): Promise<Response> {
    return this.fetch(path, {
      method,
      headers: { "content-type": "application/json" },
      body:
        body === undefined
          ? method === "GET" || method === "DELETE"
            ? undefined
            : "{}"
          : JSON.stringify(body),
    });
  }

  async signUp(name: string, email: string, password = "strong-password-123"): Promise<Response> {
    return this.json("/api/auth/sign-up/email", "POST", { name, email, password });
  }

  async signIn(email: string, password = "strong-password-123"): Promise<Response> {
    return this.json("/api/auth/sign-in/email", "POST", { email, password });
  }
}

/** JSON body of a response, for the tests' assertions (the shape is what the test checks). */
// biome-ignore lint/suspicious/noExplicitAny: in tests the body is checked by the assertions
export async function body(res: Response): Promise<any> {
  return res.json();
}

/** Creates the account, signs in and returns the browser already with a session, and the user. */
export async function signedIn(server: RunningServer, name: string, email: string) {
  const browser = new Browser(server.url);
  const res = await browser.signUp(name, email);
  if (!res.ok) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);
  const me = await browser.fetch("/api/v1/me");
  if (!me.ok) throw new Error("no session after sign-up");
  const { user }: Me = await body(me);
  return { browser, user };
}

/** Waits until the server's background work ended (the notification queue and, later, runs and routines). */
export function settle(server: RunningServer): Promise<void> {
  return server.deps.runtime.settle();
}

/** A frame the real-time socket sends the browser (`ready`, `event`, `subscribed`, `error`, the live view's). */
export interface RealtimeFrame {
  type: string;
  [key: string]: unknown;
}

/** The browser's real-time WebSocket, with the session cookie of a `Browser` and its origin. */
/**
 * A binary frame is the live view's (`@vanr/contract`'s live frame): it reads back as the event the JSON frame
 * was, with the JPEG in `data` as base64 and the frame's size on the wire in `bytes`.
 */
function liveFrame(data: unknown): RealtimeFrame | null {
  if (!(data instanceof ArrayBuffer)) return null;
  const live = decodeLiveFrame(data);
  if (!live) return null;
  return {
    type: "event",
    event: { ...live.header, data: Buffer.from(live.jpeg).toString("base64"), bytes: data.byteLength },
  };
}

export class TestSocket {
  readonly frames: RealtimeFrame[] = [];
  private waiters: { match: (f: RealtimeFrame) => boolean; resolve: (f: RealtimeFrame) => void }[] = [];
  /** Resolves when the server closes the socket (or it fails to open), with the close code. */
  readonly closed: Promise<number>;
  private constructor(readonly ws: WebSocket) {
    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", (ev) => {
      const frame = typeof ev.data === "string" ? (JSON.parse(ev.data) as RealtimeFrame) : liveFrame(ev.data);
      if (!frame) return;
      this.frames.push(frame);
      for (const w of [...this.waiters]) {
        if (w.match(frame)) {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          w.resolve(frame);
        }
      }
    });
    this.closed = new Promise((resolve) => ws.addEventListener("close", (ev) => resolve(ev.code)));
  }

  /** The socket without waiting for `ready` (to see an upgrade the server rejects). */
  static connect(browser: Browser, workspaceId: string, origin = browser.base): TestSocket {
    const url = `${browser.base.replace(/^http/, "ws")}/api/v1/realtime?workspaceId=${encodeURIComponent(workspaceId)}`;
    const cookie = [...browser.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    return new TestSocket(new WebSocket(url, { headers: { cookie, origin } }));
  }

  static async open(browser: Browser, workspaceId: string, origin = browser.base): Promise<TestSocket> {
    const socket = TestSocket.connect(browser, workspaceId, origin);
    await socket.next((f) => f.type === "ready");
    return socket;
  }

  /** The next frame (already received or to come) that matches the filter. */
  next(match: (f: RealtimeFrame) => boolean, timeoutMs = 5000): Promise<RealtimeFrame> {
    const seen = this.frames.find(match);
    if (seen) {
      this.frames.splice(this.frames.indexOf(seen), 1);
      return Promise.resolve(seen);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        match,
        resolve: (f: RealtimeFrame) => {
          clearTimeout(timer);
          this.frames.splice(this.frames.indexOf(f), 1);
          resolve(f);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`timeout waiting for frame; got ${JSON.stringify(this.frames.map((f) => f.type))}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** A channel, user or workspace event with this event.type. */
  event(type: string, timeoutMs?: number): Promise<RealtimeFrame & { event: RealtimeFrame }> {
    return this.next(
      (f) => f.type === "event" && isFrame(f.event) && f.event.type === type,
      timeoutMs,
    ) as Promise<RealtimeFrame & { event: RealtimeFrame }>;
  }

  send(frame: Record<string, unknown>) {
    this.ws.send(JSON.stringify(frame));
  }

  async subscribe(channelId: string) {
    this.send({ type: "subscribe", channelId });
    return this.next((f) => (f.type === "subscribed" || f.type === "error") && f.channelId === channelId);
  }

  close() {
    this.ws.close();
  }
}

const isFrame = (v: unknown): v is RealtimeFrame =>
  typeof v === "object" && v !== null && "type" in v && typeof v.type === "string";

/** An event in the same envelope the browser client validates. */
export const isEvent = (f: RealtimeFrame, type: string): f is RealtimeFrame & { event: RealtimeFrame } =>
  f.type === "event" && isFrame(f.event) && f.event.type === type;

/** Waits for an observable effect of the server's periodic work. */
export async function waitFor(check: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() >= end) throw new Error("server work did not finish");
    await Bun.sleep(20);
  }
}
