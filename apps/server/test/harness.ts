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
  signupQueue?: Partial<SignupQueueLimits>;
  fileServicesMs?: number;
  steps?: Partial<BootSteps>;
  env?: Record<string, string>;
  now?: () => Date;
  fetchExternal?: typeof fetch;
  sql?: GuardedConnector;
  realModels?: boolean;
  idleTimeoutSeconds?: number;
  wikiIdlePublishMs?: number;
  wikiDebounceMs?: number;
  engine?: "dbos" | "local";
  assignmentVerifier?: Verifier;
  runtime?: (port: RuntimePort) => RuntimePort;
  modelProvider?: ModelProvider;
  modelBaseUrls?: Parameters<typeof startServer>[0]["modelBaseUrls"];
  cloud?: ComputerProvider;
  processes?: Parameters<typeof startServer>[0]["processes"];
  realPasswordHash?: boolean;
}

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

export const SERVER_TEST_MS = 30_000;
const FILE_SERVICES_OFF_MS = 2 ** 31 - 1;

export async function startTestServer(opts: TestServerOptions = {}): Promise<RunningServer> {
  const config = loadConfig({
    DATA_DIR: "memory",
    PORT: "0",
    WEB_DIST: "/nonexistent",
    FAKE_MODEL_DELAY_MS: "0",
    UNDO_SEND_SECONDS: "0",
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
    tickEveryMs: 0,
    fileServicesMs: opts.fileServicesMs ?? FILE_SERVICES_OFF_MS,
    password: opts.realPasswordHash === true ? undefined : fastTestPasswordHasher,
  });
}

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

const noNetwork: typeof fetch = Object.assign(
  async () => {
    throw new Error("Network disabled in tests");
  },
  { preconnect: () => {} },
);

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

// biome-ignore lint/suspicious/noExplicitAny: in tests the body is checked by the assertions
export async function body(res: Response): Promise<any> {
  return res.json();
}

export async function signedIn(server: RunningServer, name: string, email: string) {
  const browser = new Browser(server.url);
  const res = await browser.signUp(name, email);
  if (!res.ok) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);
  const me = await browser.fetch("/api/v1/me");
  if (!me.ok) throw new Error("no session after sign-up");
  const { user }: Me = await body(me);
  return { browser, user };
}

export function settle(server: RunningServer): Promise<void> {
  return server.deps.runtime.settle();
}

export interface RealtimeFrame {
  type: string;
  [key: string]: unknown;
}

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

export const isEvent = (f: RealtimeFrame, type: string): f is RealtimeFrame & { event: RealtimeFrame } =>
  f.type === "event" && isFrame(f.event) && f.event.type === type;

export async function waitFor(check: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() >= end) throw new Error("server work did not finish");
    await Bun.sleep(20);
  }
}
