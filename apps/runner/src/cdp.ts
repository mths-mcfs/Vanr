import type { ChildProcess } from "node:child_process";
import {
  ACTION_NEEDS,
  actionAllowed,
  type BrowserPolicy,
  blockMessage,
  type ElementFacts,
  type SiteVerdict,
  sensitiveCategory,
  siteAccess,
} from "@vanr/core/browser-policy";
import type {
  BlockedLoad,
  BrowserActResult,
  BrowserInspectResult,
  OpArgs,
  RunnerFrame,
  RunnerOp,
} from "@vanr/core/runner-protocol";
import type { z } from "zod";
import { type Access, type Principal, RunnerError, scopeKey } from "./access";
import type { BrowserCapabilities, BrowserDriver } from "./browser";
import { assertHeadedDisplay } from "./browser-display";
import {
  assertSessionMode,
  BrowserPool,
  type BrowserPoolConfig,
  browserCapabilities,
  buildChromeFlags,
  ensureProfileDir,
  type HeadedMode,
  type HumanTimeoutEvent,
  resolveHeadedMode,
  resolveProfileRequest,
  sameScope,
  spawnChrome,
  teardownChrome,
  terminateChrome,
} from "./browser-profiles";
import { Cdp, CdpTimeout, sleep, within } from "./cdp-connection";
import { attachRefCommit, nextReadSeq, orderGuardFor, withLock } from "./cdp-order";
import { CDP_EVENTS, inputEvent } from "./cdp-schemas";
import { FrameGate } from "./frame-gate";
import { type NetBlock, type NetGuard, startNetGuard } from "./net-guard";
import { readableFile } from "./ops";
import {
  CONTROL_ROLES,
  DESCRIBE_FN,
  FRAME_TAGS,
  fingerprintOf,
  GETS_CLICK_FN,
  KEYS,
  LINK_FN,
  LIST_FN,
  READ_SCRIPT,
  SLOTTED_FN,
  TYPE_SECRET_FN,
  WORLD,
} from "./page-scripts";
import { browserMasker, type SecretStore } from "./secrets";
import { orderSeqOf } from "./slot-pools";

const VIEWPORT = { width: 1280, height: 800 };
/** Chrome returns captureScreenshot only after drawing a frame; avoid hanging idle tabs. */
const SHOT_TIMEOUT_MS = 5000;

/** Fetch intercepts Document only: that is where the origin rule applies. */
const DOCUMENTS = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }];
const BLOCKED_MAX = 10;
const DIALOGS_MAX = 5;
const DIALOG_TYPES = new Set(["alert", "confirm", "prompt", "beforeunload"]);
const ACK_RETRY_MS = 50;
const TOUCH = { start: "touchStart", move: "touchMove", end: "touchEnd", cancel: "touchCancel" } as const;
/** Map Mac Cmd to Ctrl on non-Mac hosts. Alt=1, Ctrl=2, Meta=4, Shift=8. */
export function localModifiers(m: number | undefined, platform: string = process.platform): number {
  const mods = m ?? 0;
  return platform !== "darwin" && mods & 4 ? (mods & ~4) | 2 : mods;
}
/** Windows virtual key code required by Chrome for shortcuts like Ctrl+A. */
const virtualKey = (key: string): number | undefined =>
  /^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : undefined;
const OP_TIMEOUT_MS = 55_000;
/** Cold Chrome on busy CI/VPS takes well over 20s to open DevTools. */
const LAUNCH_TIMEOUT_MS = 45_000;
const STOP_WAIT_MS = 2000;
const SETTLE_TRY_MS = 1000;
const ELEMENTS_MAX = 300;
/** Hung cross-origin iframe is skipped instead of blocking read/click. */
const FRAME_TIMEOUT_MS = 2000;
const FRAMES_TIMEOUT_MS = 5000;
const FRAME_SCROLL_TRIES = 10;
const READ_TRIES = 3;
const ADDRESS = "({ url: location.href, title: document.title })";

interface Page {
  targetId: string;
  sessionId: string;
  url: string;
  title: string;
  shown: boolean;
}

interface Frame {
  targetId: string;
  kind: "page" | "iframe";
}

interface FrameTree {
  frame: { id: string; parentId?: string; loaderId: string; url: string; urlFragment?: string };
  childFrames?: FrameTree[];
}

const urlOf = ({ url, urlFragment = "" }: FrameTree["frame"]) => url + urlFragment;

const ifClosed = (err: unknown) => {
  const gone = /^(Session with given id not found|Inspected target navigated or closed)/;
  if (err instanceof Error && gone.test(err.message)) return null;
  throw err;
};

interface At {
  sessionId: string;
  frameId: string;
}

interface Doc extends At {
  loaderId: string;
  address: string;
  url: string;
  site: SiteVerdict;
  parent: Doc | null;
}

/** Node IDs repeat across processes, so each ref is scoped to its document. */
interface Ref extends At {
  loaderId: string;
  backendNodeId: number;
}

type Read = BrowserActResult & { refs?: Ref[] };

/** Fires only once the result frame is written to the socket (never on drop/error). */
export const ON_SENT = Symbol("vanr.onSent");

export function sentHook(data: unknown): (() => void) | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const hook = (data as { [ON_SENT]?: unknown })[ON_SENT];
  return typeof hook === "function" ? (hook as () => void) : undefined;
}

interface Target {
  doc: Doc;
  objectId: string;
}

const rootOf = (doc: Doc): Doc => (doc.parent ? rootOf(doc.parent) : doc);

const inherits = (doc?: Doc): number =>
  doc?.parent && /^about:/i.test(doc.address) ? 1 + inherits(doc.parent) : 0;

interface Point {
  x: number;
  y: number;
}

interface Spot {
  own: Point;
  drawn: Point;
  tab: Point;
  through: { doc: Doc; point: Point; owner: number }[];
}

interface Root {
  doc: Doc;
  tree: FrameTree;
}

interface AxNode {
  nodeId: string;
  ignored: boolean;
  ignoredReasons?: { name: string }[];
  role?: { value?: unknown };
  properties?: { name: string; value: { value?: unknown } }[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

interface StreamFrame {
  data: string;
  width: number;
  height: number;
  ack?: number;
}

type DialogType = "alert" | "confirm" | "prompt" | "beforeunload";

interface PendingDialog {
  id: string;
  type: DialogType;
  message: string;
  defaultPrompt?: string;
  sessionId: string | undefined;
  host: string;
}

let dialogSeq = 0;
let groupSeq = 0;

interface Session {
  key?: string;
  headed?: boolean;
  closed?: boolean;
  agent: Principal;
  watchOnly?: boolean;
  proc: ChildProcess;
  cdp: Cdp;
  pages: Page[];
  active: number;
  stream: { fps: number; sessionId: string; gate: FrameGate<StreamFrame>; unsent?: number } | null;
  view: number;
  send: (frame: RunnerFrame) => boolean;
  lock: Promise<unknown>;
  policy: BrowserPolicy;
  op: BrowserPolicy | null;
  guard: NetGuard;
  frames: Map<string, Frame>;
  refs: Ref[];
  refsSeq: number;
  group: { name: string; sessions: Set<string> } | null;
  blocked: BlockedLoad[];
  dialogs: { type: string; message: string }[];
  asking: PendingDialog[];
  signal: AbortSignal | null;
  unwinding: Set<Promise<void>>;
}

/** Acting commands blocked once aborted; reads, Fetch, and stopLoading still run. */
const ACTING = new Set([
  "Page.navigate",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Input.dispatchTouchEvent",
  "DOM.setFileInputFiles",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Target.activateTarget",
  "Page.bringToFront",
  "Target.createTarget",
]);

const canceled = () => new RunnerError("canceled", "Canceled");
const UNWIND_WAIT_MS = 15_000;

/** Aborted op stays unwinding until settled; next op waits and stopLoading finishes. */
async function underSignal<T>(
  s: Session,
  signal: AbortSignal | undefined,
  page: string | undefined,
  work: () => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  if (signal?.aborted) throw canceled();
  if (s.unwinding.size) {
    let leave: () => void = () => {};
    const own = new Promise<"aborted">((done) => {
      leave = () => done("aborted");
      signal?.addEventListener("abort", leave, { once: true });
    });
    const settled = await within(
      Promise.race([Promise.allSettled([...s.unwinding]), own]),
      UNWIND_WAIT_MS,
    ).finally(() => signal?.removeEventListener("abort", leave));
    if (settled === "aborted" || signal?.aborted) throw canceled();
    if (!settled)
      throw new RunnerError("timeout", "The browser is still stopping a canceled action; try again");
  }
  const deadline = new AbortController();
  signal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  if (signal.aborted) throw canceled();
  let timedOut = false;
  s.signal = signal;
  const inner = work();
  const unwind = inner.then(
    () => {},
    () => {},
  );
  void unwind.then(() => {
    if (s.signal === signal) s.signal = null;
  });
  // Wait for Page.stopLoading confirmation before replying with the abort reason.
  const abort: { stopped: Promise<never> | null } = { stopped: null };
  let fail: (err: unknown) => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    fail = reject;
  });
  aborted.catch(() => {});
  const stop = () => {
    s.unwinding.add(unwind);
    void unwind.then(() => s.unwinding.delete(unwind));
    const why = timedOut ? new RunnerError("timeout", "The page did not answer in time") : canceled();
    abort.stopped = s.cdp
      .send("Page.stopLoading", {}, page, STOP_WAIT_MS)
      .catch(() => {})
      .then(() => Promise.reject(why));
    abort.stopped.catch(fail);
  };
  signal.addEventListener("abort", stop, { once: true });
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          deadline.abort();
        }, timeoutMs);
  try {
    const out = await Promise.race([inner, aborted]).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    if (signal.aborted) await (abort.stopped ?? Promise.reject(canceled()));
    if ("error" in out) throw out.error;
    return out.value;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

/** During an agent action, its policy holds even if the person takes over midway. */
const policyOf = (s: Session): BrowserPolicy => s.op ?? s.policy;

const forModel = (url: string): string => {
  try {
    const u = new URL(url);
    return sensitiveCategory(u.hostname) ? `${u.origin}/` : url;
  } catch {
    return url;
  }
};

const hostOf = (url: string) => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

type InspectAction = OpArgs<"browser.inspect">["action"];
type Action = OpArgs<"browser.act">["action"];

const ON_ELEMENT: ReadonlySet<Action> = new Set([
  "click",
  "fill",
  "type_secret",
  "select",
  "check",
  "upload",
]);
const IN_FRAME: ReadonlySet<Action> = new Set(["click", "select", "check"]);
const FRAME_LIMIT =
  "Inside an embedded frame you can only click, check and select. Open the frame's page with browser_navigate to do the rest.";
const REF = /^@?(\d+)$/;

const missing = (selector: string | undefined) =>
  new RunnerError("not_found", `No element ${selector} on the page; call browser_read again`);

export interface CdpBrowserOptions extends BrowserPoolConfig {
  chrome: string;
  home: string;
  access: Access;
  secrets: SecretStore;
  noSandbox?: boolean;
  resolve?: (host: string) => Promise<string[]>;
  insecureTls?: boolean;
  opTimeoutMs?: number;
  onHumanTimeout?: (event: HumanTimeoutEvent) => void;
  onBlocked?: (agentId: string, load: BlockedLoad) => void;
  backlog?: () => number;
}

export class CdpBrowser implements BrowserDriver {
  private readonly sessions = new Map<string, Session>();
  private readonly starting = new Map<string, Promise<Session>>();
  private readonly launching = new Map<string, Principal>();
  private readonly watching = new Set<string>();
  private pool?: BrowserPool;
  private closing = false;

  constructor(private readonly opts: CdpBrowserOptions) {
    this.pool = new BrowserPool(opts);
  }

  private getPool(): BrowserPool {
    if (!this.pool) this.pool = new BrowserPool(this.opts);
    return this.pool;
  }

  capabilities(): BrowserCapabilities {
    return browserCapabilities(this.opts?.displayDeps, this.getPool().maxConcurrentBrowsers);
  }

  async handle(
    op: RunnerOp,
    rawAgent: Principal,
    args: unknown,
    send: (frame: RunnerFrame) => boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) throw canceled();
    const seq = orderSeqOf(signal);
    const order = orderGuardFor(this);
    const { agent, key, profileId, leaseOwner } = resolveProfileRequest(rawAgent, args);
    const orderKey = `${key}\0${scopeKey(agent.scope)}`;
    const pool = this.getPool();
    let open = this.sessions.get(key)?.agent ?? this.launching?.get(key);
    if (
      profileId === undefined &&
      (op === "browser.open" || op === "browser.act") &&
      open &&
      scopeKey(open.scope) !== scopeKey(agent.scope)
    ) {
      if (this.watchedOnly(key)) {
        await this.closeSession(key, "closed", signal, (s) => {
          if ((s.watchOnly !== true && !this.watching?.has(key)) || s.policy.driver === "person")
            sameScope(s.agent, agent);
        });
        open = this.sessions.get(key)?.agent ?? this.launching?.get(key);
      }
    }
    if (open) sameScope(open, agent);
    const owner = leaseOwner ?? agent.id;
    const isStale = (s: Session) =>
      s.closed === true || (profileId !== undefined && this.sessions.get(key) !== s);
    const guardAction = (s: Session) => {
      if (isStale(s))
        throw new RunnerError("browser_not_running", "The browser closed before the action ran");
      pool.preflightAgentAccess(key, profileId, owner, s.policy.driver);
    };
    switch (op) {
      case "browser.close": {
        const by = (args as OpArgs<"browser.close">).driver;
        if (by === "agent")
          pool.preflightAgentAccess(key, profileId, owner, this.sessions.get(key)?.policy.driver);
        await this.closeSession(key, "closed", signal, (s) => {
          sameScope(s.agent, agent);
          if (by === "agent") pool.preflightAgentAccess(key, profileId, owner, s.policy.driver);
        });
        return { closed: true };
      }
      case "live_view.stop": {
        const s = this.sessions.get(key);
        const { view } = args as OpArgs<"live_view.stop">;
        order.recordStop(orderKey, seq, view);
        if (s?.stream && order.shouldStop(orderKey, seq, view, s.view)) await this.stopStream(s, "stopped");
        return { streaming: !!s?.stream };
      }
      case "browser.policy": {
        const s = this.sessions.get(key);
        if (s && order.claimPolicy(orderKey, seq))
          this.setPolicy(s, (args as OpArgs<"browser.policy">).policy);
        return { applied: !!s };
      }
      case "live_view.input": {
        const s = this.sessions.get(key);
        const input = () => this.input(key, args as OpArgs<"live_view.input">);
        return s ? underSignal(s, signal, this.page(s).sessionId, input) : input();
      }
      case "live_view.start": {
        const a = args as OpArgs<"live_view.start">;
        if (order.isStopped(orderKey, seq, a.view)) return { streaming: !!this.sessions.get(key)?.stream };
        if (leaseOwner !== undefined) pool.assertLease(key, profileId, leaseOwner);
        const mode = resolveHeadedMode(pool.defaultHeaded, args);
        const watch =
          profileId === undefined && !agent.scope && !this.sessions.has(key) && !this.starting?.has(key);
        if (watch) this.watching?.add(key);
        const s = await this.session(agent, send, a.policy, key, profileId, leaseOwner ?? null, mode).finally(
          () => watch && this.watching?.delete(key),
        );
        if (signal?.aborted) throw canceled();
        if (order.isStopped(orderKey, seq, a.view)) return { streaming: !!s.stream };
        if (isStale(s))
          throw new RunnerError("browser_not_running", "The browser closed before live view started");
        if (leaseOwner !== undefined) pool.claimLease(key, profileId, leaseOwner);
        s.send = send;
        if (watch) s.watchOnly = true;
        if (a.view !== undefined) s.view = a.view;
        order.recordStart(orderKey, seq);
        if (!order.isPolicySuperseded(orderKey, seq)) this.setPolicy(s, a.policy);
        return this.startStream(s, a.fps);
      }
      case "browser.inspect": {
        const a = args as OpArgs<"browser.inspect">;
        const s = this.sessions.get(key);
        if (!s) throw new RunnerError("not_found", "Your browser is not open; call browser_navigate first");
        pool.preflightAgentAccess(key, profileId, owner, s.policy.driver);
        return withLock(s, () => {
          guardAction(s);
          return underSignal(
            s,
            signal,
            this.page(s).sessionId,
            () => {
              guardAction(s);
              const effective = order.isPolicySuperseded(orderKey, seq) ? { ...a, policy: s.policy } : a;
              return this.holding(s, () => this.inspect(s, effective));
            },
            this.opts.opTimeoutMs ?? OP_TIMEOUT_MS,
          );
        });
      }
      case "browser.open":
      case "browser.act": {
        const a = args as OpArgs<"browser.open"> | OpArgs<"browser.act">;
        pool.preflightAgentAccess(key, profileId, owner, this.sessions.get(key)?.policy.driver);
        const mode = resolveHeadedMode(pool.defaultHeaded, args);
        const policy: BrowserPolicy = { ...a.policy, driver: "agent" };
        const s = await this.session(agent, send, policy, key, profileId, owner, mode);
        guardAction(s);
        pool.claimLease(key, profileId, owner);
        s.send = send;
        return withLock(s, async () => {
          if (signal?.aborted) throw canceled();
          guardAction(s);
          const work = () => {
            guardAction(s);
            s.agent = agent;
            s.watchOnly = false;
            const activePolicy = order.applyAgentPolicy(orderKey, seq, s.policy, policy, (p) =>
              this.setPolicy(s, p),
            );
            return this.holding(s, async () => {
              s.op = activePolicy;
              s.blocked = s.blocked.map((b) => ({ ...b, before: true }));
              try {
                return await (op === "browser.open"
                  ? this.open(s, (a as OpArgs<"browser.open">).url)
                  : this.act(s, a as OpArgs<"browser.act">));
              } finally {
                s.op = null;
              }
            });
          };
          const { refs, ...r } = await underSignal<Read>(
            s,
            signal,
            this.page(s).sessionId,
            work,
            this.opts.opTimeoutMs ?? OP_TIMEOUT_MS,
          );
          const out = await this.forAgent(s, await this.withEvidence(s, r));
          return attachRefCommit(out, refs, ON_SENT, s, () => this.sessions.get(key) === s, signal);
        });
      }
      default:
        throw new RunnerError("bad_request", `Unknown browser op ${op}`);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    orderGuardFor(this).clear();
    for (const id of new Set([
      ...this.sessions.keys(),
      ...this.starting.keys(),
      ...this.getPool().closingKeys(),
    ]))
      await this.closeSession(id, "closed");
  }

  private async holding<T>(s: Session, work: () => Promise<T>): Promise<T> {
    const group = { name: `vanr-op-${++groupSeq}`, sessions: new Set<string>() };
    s.group = group;
    try {
      return await work();
    } finally {
      if (s.group === group) s.group = null;
      await Promise.all(
        [...group.sessions].map((sessionId) =>
          s.cdp
            .send("Runtime.releaseObjectGroup", { objectGroup: group.name }, sessionId, FRAME_TIMEOUT_MS)
            .catch(() => {}),
        ),
      );
    }
  }

  private held(s: Session, sessionId: string): { objectGroup?: string } {
    if (!s.group) return {};
    s.group.sessions.add(sessionId);
    return { objectGroup: s.group.name };
  }

  private async forAgent(s: Session, r: BrowserActResult): Promise<BrowserActResult> {
    const mask = browserMasker(await this.opts.secrets.known(s.agent).catch(() => []));
    const url = (u: string) => mask.url(forModel(u));
    return {
      ...r,
      url: url(r.url),
      title: mask.text(r.title),
      ...(r.text ? { text: mask.text(r.text) } : {}),
      ...(r.blocked ? { blocked: r.blocked.map((b) => ({ ...b, url: url(b.url) })) } : {}),
      ...(r.tabs ? { tabs: r.tabs.map((t) => ({ ...t, url: url(t.url), title: mask.text(t.title) })) } : {}),
      ...(r.dialogs ? { dialogs: r.dialogs.map((d) => ({ ...d, message: mask.text(d.message) })) } : {}),
    };
  }

  private async withEvidence(s: Session, r: BrowserActResult): Promise<BrowserActResult> {
    const blocked = [...s.blocked.filter((b) => !b.before), ...s.blocked.filter((b) => b.before)].slice(
      0,
      BLOCKED_MAX,
    );
    s.blocked = [];
    const dialogs = s.dialogs;
    s.dialogs = [];
    const shot = r.screenshot ? undefined : await this.thumbnail(s).catch(() => undefined);
    return {
      ...r,
      ...(blocked.length ? { blocked } : {}),
      ...(dialogs.length ? { dialogs } : {}),
      ...(shot ? { shot } : {}),
    };
  }

  private async thumbnail(s: Session): Promise<string | undefined> {
    const p = this.page(s);
    if (siteAccess({ ...policyOf(s), driver: "agent" }, p.url).kind === "blocked") return undefined;
    const shot = await s.cdp
      .send<{ data: string }>(
        "Page.captureScreenshot",
        { format: "jpeg", quality: 40, clip: { x: 0, y: 0, ...VIEWPORT, scale: 0.5 } },
        p.sessionId,
        SHOT_TIMEOUT_MS,
      )
      .catch(() => undefined);
    return shot?.data;
  }

  private async session(
    agent: Principal,
    send: (frame: RunnerFrame) => boolean,
    policy: BrowserPolicy,
    key: string,
    profileId: string | undefined,
    leaseOwner: string | null,
    mode: HeadedMode,
  ): Promise<Session> {
    const pool = this.getPool();
    let start: Promise<Session> | undefined;
    for (;;) {
      if (this.closing) throw canceled();
      if (pool.isClosing(key)) {
        await pool.waitClosing(key);
        continue;
      }
      const live = this.sessions.get(key);
      if (live && !live.cdp.closed) {
        sameScope(live.agent, agent);
        if (leaseOwner !== null) pool.assertLease(key, profileId, leaseOwner);
        assertSessionMode(live.headed, mode);
        return live;
      }
      if (live?.cdp.closed) {
        await this.closeSession(key, "error");
        continue;
      }
      start = this.starting.get(key);
      if (start) break;
      if (mode.headed) assertHeadedDisplay(this.opts.displayDeps);
      pool.reserveLaunch(key, profileId, leaseOwner, this.sessions, this.starting);
      start = this.launch(key, agent, send, policy, profileId, mode.headed)
        .catch((err) => {
          pool.release(key);
          throw err;
        })
        .finally(() => {
          this.starting.delete(key);
          this.launching.delete(key);
        });
      this.starting.set(key, start);
      this.launching.set(key, agent);
      break;
    }
    const s = await start;
    if (this.closing) throw canceled();
    sameScope(s.agent, agent);
    assertSessionMode(s.headed, mode);
    return s;
  }

  private async launch(
    key: string,
    agent: Principal,
    send: (frame: RunnerFrame) => boolean,
    policy: BrowserPolicy,
    profileId: string | undefined,
    headed: boolean,
  ): Promise<Session> {
    const profile = ensureProfileDir(this.opts.home, agent, profileId);
    let ref: Session | null = null;
    const guard = await startNetGuard({
      ranges: () => (ref ? policyOf(ref) : policy).privateRanges,
      resolve: this.opts.resolve,
      onBlock: (b) => {
        if (ref) this.netBlocked(ref, b);
      },
    });
    const flags = buildChromeFlags({
      profile,
      headed,
      viewport: VIEWPORT,
      proxyPort: guard.port,
      insecureTls: this.opts.insecureTls,
      noSandbox: this.opts.noSandbox,
    });
    let proc: ChildProcess | null = null;
    let cdp: Cdp | null = null;
    try {
      const launched = await spawnChrome(this.opts.chrome, flags, LAUNCH_TIMEOUT_MS);
      proc = launched.proc;
      cdp = await Cdp.connect(launched.wsUrl);
      const s: Session = {
        key,
        headed,
        agent,
        proc,
        cdp,
        pages: [],
        active: 0,
        stream: null,
        view: 0,
        send,
        lock: Promise.resolve(),
        policy,
        op: null,
        guard,
        frames: new Map(),
        refs: [],
        refsSeq: 0,
        group: null,
        blocked: [],
        dialogs: [],
        asking: [],
        signal: null,
        unwinding: new Set(),
      };
      cdp.guard = (method) => {
        if (ACTING.has(method) && (s.signal?.aborted || s.unwinding.size > 0)) throw canceled();
      };
      ref = s;
      proc.on("exit", () => {
        s.closed = true;
        guard.close();
        if (this.sessions.get(key) !== s) return;
        this.sessions.delete(key);
        this.getPool().release(key);
        const st = s.stream;
        s.stream = null;
        st?.gate.stop();
        if (st) s.send({ type: "live_view.stream_ended", agentId: s.agent.id, reason: "error" });
      });
      cdp.on((method, params, sessionId) => this.onEvent(s, method, params, sessionId));
      await cdp.send("Target.setDiscoverTargets", { discover: true });
      await cdp.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "page" }, { exclude: true }],
      });
      await this.firstPage(s);
      if (this.closing) throw canceled();
      if (s.closed || proc.exitCode !== null || proc.signalCode !== null || cdp.closed)
        throw new RunnerError("browser_not_running", "The browser closed while starting");
      this.sessions.set(key, s);
      if (s.policy.driver === "person") this.syncHumanTimer(s);
      return s;
    } catch (err) {
      cdp?.close();
      guard.close();
      if (proc) await terminateChrome(proc, true);
      throw err;
    }
  }

  private async firstPage(s: Session) {
    const ready = async (ms: number) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (s.pages.length > 0) return true;
        if (s.cdp.closed) throw new RunnerError("browser_not_running", "The browser closed while starting");
        await sleep(25);
      }
      return false;
    };
    if (await ready(3000)) return;
    await s.cdp.send("Target.createTarget", { url: "about:blank" });
    if (!(await ready(5000))) throw new RunnerError("browser_not_running", "The browser has no page open");
  }

  private async attached(s: Session, params: z.output<(typeof CDP_EVENTS)["Target.attachedToTarget"]>) {
    const { sessionId, targetInfo: info } = params;
    const waiting = params.waitingForDebugger === true;
    const kind = info.type === "page" ? "page" : info.type === "iframe" ? "iframe" : null;
    try {
      if (kind) {
        s.frames.set(sessionId, { targetId: info.targetId, kind });
        await s.cdp.send("Fetch.enable", { patterns: DOCUMENTS }, sessionId);
        await s.cdp.send(
          "Target.setAutoAttach",
          {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
            filter: [{ type: "iframe" }, { exclude: true }],
          },
          sessionId,
        );
      }
      let page: Page | null = null;
      if (kind === "page") {
        await s.cdp.send("Page.enable", {}, sessionId);
        await s.cdp.send(
          "Emulation.setDeviceMetricsOverride",
          { ...VIEWPORT, deviceScaleFactor: 1, mobile: false },
          sessionId,
        );
        page = { targetId: info.targetId, sessionId, url: info.url, title: info.title, shown: false };
        s.pages.push(page);
      }
      if (waiting) await s.cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
      if (page && this.sessions.get(s.key ?? s.agent.id) === s) await this.activate(s, s.pages.indexOf(page));
    } catch {
      s.frames.delete(sessionId);
      await s.cdp.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
    }
  }

  private detached(s: Session, sessionId: string) {
    s.frames.delete(sessionId);
    this.dropDialogs(s, sessionId);
    const idx = s.pages.findIndex((p) => p.sessionId === sessionId);
    if (idx < 0) return;
    s.pages.splice(idx, 1);
    if (s.active >= s.pages.length) s.active = Math.max(0, s.pages.length - 1);
  }

  private paused(
    s: Session,
    params: z.output<(typeof CDP_EVENTS)["Fetch.requestPaused"]>,
    sessionId: string | undefined,
  ) {
    const { requestId } = params;
    const { url } = params.request;
    const frame = sessionId ? s.frames.get(sessionId) : undefined;
    const main = frame?.kind === "page" && params.frameId === frame.targetId;
    const shown = main && s.pages.some((p) => p.sessionId === sessionId && p.shown);
    const site = siteAccess(policyOf(s), url);
    // Unlisted iframes still load; block sensitive/private/odd schemes even in iframes.
    const block = site.kind === "blocked" && (main || site.reason !== "not_allowed");
    if (block)
      this.noteBlocked(s, { url, reason: site.reason, ...(site.category ? { detail: site.category } : {}) });
    // Blank tabs/iframes use BlockedByClient so they render instead of hanging screenshot.
    void s.cdp
      .send(
        block ? "Fetch.failRequest" : "Fetch.continueRequest",
        block ? { requestId, errorReason: shown ? "Aborted" : "BlockedByClient" } : { requestId },
        sessionId,
      )
      .catch(() => {});
  }

  private netBlocked(s: Session, b: NetBlock) {
    if (b.kind === "unresolved") return;
    const host = b.host.includes(":") && !b.host.startsWith("[") ? `[${b.host}]` : b.host;
    this.noteBlocked(s, { url: `${host}:${b.port}`, reason: "private_network", detail: b.kind });
  }

  private noteBlocked(s: Session, b: BlockedLoad) {
    const now = s.blocked.filter((o) => !o.before);
    if (now.length >= BLOCKED_MAX) return;
    if (now.some((o) => o.url === b.url && o.reason === b.reason)) return;
    s.blocked.push(b);
    this.opts.onBlocked?.(s.agent.id, b);
  }

  private dialog(
    s: Session,
    params: z.output<(typeof CDP_EVENTS)["Page.javascriptDialogOpening"]>,
    sessionId: string | undefined,
  ) {
    const raw = params.type ?? "alert";
    const type: DialogType = DIALOG_TYPES.has(raw) ? (raw as DialogType) : "alert";
    let host = "";
    try {
      host = new URL(params.url ?? "").hostname;
    } catch {}
    if (policyOf(s).driver === "person") {
      s.asking.push({
        id: `dlg_${++dialogSeq}`,
        type,
        message: (params.message ?? "").slice(0, 1000),
        ...(type === "prompt" ? { defaultPrompt: (params.defaultPrompt ?? "").slice(0, 1000) } : {}),
        sessionId,
        host,
      });
      if (s.asking.length === 1) this.showDialog(s);
      return;
    }
    this.answerForAgent(s, type, sensitiveCategory(host) ? "" : (params.message ?? ""), sessionId);
  }

  private showDialog(s: Session) {
    if (this.sessions.get(s.key ?? s.agent.id) !== s) return;
    const d = s.asking[0];
    const dialog = d
      ? {
          id: d.id,
          type: d.type,
          message: d.message,
          ...(d.defaultPrompt !== undefined ? { defaultPrompt: d.defaultPrompt } : {}),
        }
      : null;
    s.send({ type: "live_view.dialog", agentId: s.agent.id, dialog });
  }

  private dropDialogs(s: Session, sessionId: string | undefined) {
    const head = s.asking[0];
    s.asking = s.asking.filter((d) => d.sessionId !== sessionId);
    if (s.asking[0] !== head) this.showDialog(s);
  }

  /** Agent auto-accepts alert/beforeunload and cancels confirm/prompt. */
  private answerForAgent(s: Session, type: string, message: string, sessionId: string | undefined) {
    void s.cdp
      .send("Page.handleJavaScriptDialog", { accept: type === "alert" || type === "beforeunload" }, sessionId)
      .catch(() => {});
    if (s.dialogs.length >= DIALOGS_MAX) return;
    s.dialogs.push({ type, message: message.slice(0, 300) });
  }

  private setPolicy(s: Session, policy: BrowserPolicy) {
    s.policy = policy;
    this.syncHumanTimer(s);
    if (s.asking.length === 0 || policy.driver === "person") return;
    const left = s.asking;
    s.asking = [];
    this.showDialog(s);
    for (const d of left)
      this.answerForAgent(s, d.type, sensitiveCategory(d.host) ? "" : d.message, d.sessionId);
  }

  private syncHumanTimer(s: Session) {
    const key = s.key ?? s.agent.id;
    this.getPool().syncHumanTimer(key, s, s.policy.driver, () => {
      void this.handleHumanTimeout(key, s);
    });
  }

  private async handleHumanTimeout(key: string, s: Session) {
    if (this.sessions.get(key) !== s || s.policy.driver !== "person") return;
    const event = this.getPool().timeoutEvent(key, s.agent);
    await this.closeSession(key, "closed");
    try {
      this.opts?.onHumanTimeout?.(event);
    } catch {}
  }

  private onEvent(
    s: Session,
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
  ) {
    switch (method) {
      case "Fetch.requestPaused": {
        // Invalid event stays paused so requests never bypass origin rules.
        const e = CDP_EVENTS[method].safeParse(params);
        if (e.success) this.paused(s, e.data, sessionId);
        return;
      }
      case "Page.javascriptDialogOpening": {
        const e = CDP_EVENTS[method].safeParse(params);
        if (e.success) this.dialog(s, e.data, sessionId);
        return;
      }
      case "Page.javascriptDialogClosed":
        this.dropDialogs(s, sessionId);
        return;
      case "Target.attachedToTarget": {
        const e = CDP_EVENTS[method].safeParse(params);
        if (e.success) void this.attached(s, e.data);
        return;
      }
      case "Target.detachedFromTarget": {
        const e = CDP_EVENTS[method].safeParse(params);
        if (e.success) this.detached(s, e.data.sessionId);
        return;
      }
      case "Target.targetDestroyed": {
        const e = CDP_EVENTS[method].safeParse(params);
        const p = e.success ? s.pages.find((x) => x.targetId === e.data.targetId) : undefined;
        if (p) this.detached(s, p.sessionId);
        return;
      }
      case "Target.targetInfoChanged": {
        const e = CDP_EVENTS[method].safeParse(params);
        if (!e.success) return;
        const info = e.data.targetInfo;
        const p = s.pages.find((x) => x.targetId === info.targetId);
        if (p) {
          p.url = info.url;
          p.title = info.title;
        }
        return;
      }
      case "Page.frameNavigated": {
        const e = CDP_EVENTS[method].safeParse(params);
        if (!e.success) return;
        const { frame } = e.data;
        const p = frame.parentId ? undefined : s.pages.find((x) => x.sessionId === sessionId);
        if (p && frame.id === p.targetId) p.shown = true;
        return;
      }
      case "Page.screencastFrame": {
        if (!s.stream || sessionId !== s.stream.sessionId) return;
        const e = CDP_EVENTS[method].safeParse(params);
        if (!e.success) return;
        const { metadata } = e.data;
        s.stream.gate.offer({
          data: e.data.data,
          width: Math.round(metadata.deviceWidth),
          height: Math.round(metadata.deviceHeight),
          ack: e.data.sessionId,
        });
        return;
      }
    }
  }

  private page(s: Session, sessionId?: string): Page {
    const p = s.pages[s.active] ?? s.pages[0];
    if (!p) throw new RunnerError("browser_not_running", "The browser has no page open");
    if (sessionId && p.sessionId !== sessionId)
      throw new RunnerError("page_changed", "Another tab came to the front; nothing more was done");
    return p;
  }

  private async activate(s: Session, index: number) {
    const p = s.pages[index];
    if (!p) throw new RunnerError("bad_request", `There is no tab ${index}`);
    const wasStreaming = s.stream;
    if (wasStreaming) await s.cdp.send("Page.stopScreencast", {}, wasStreaming.sessionId).catch(() => {});
    s.active = index;
    await s.cdp.send("Target.activateTarget", { targetId: p.targetId }).catch(() => {});
    if (wasStreaming && s.stream === wasStreaming) await this.startStream(s, wasStreaming.fps, true);
  }

  private watchedOnly(key: string): boolean {
    const s = this.sessions.get(key);
    if (s) return s.watchOnly === true && s.policy.driver !== "person";
    return (this.starting?.has(key) ?? false) && (this.watching?.has(key) ?? false);
  }

  private async closeSession(
    key: string,
    reason: "closed" | "error",
    signal?: AbortSignal,
    guard?: (s: Session) => void,
  ) {
    const pool = this.getPool();
    if (pool.isClosing(key)) await pool.waitClosing(key);
    const inflight = this.starting?.get(key);
    if (inflight) await inflight.catch(() => {});
    if (pool.isClosing(key)) await pool.waitClosing(key);
    if (signal?.aborted) throw canceled();
    const s = this.sessions.get(key);
    if (!s) return;
    guard?.(s);
    s.closed = true;
    this.sessions.delete(key);
    const st = s.stream;
    s.stream = null;
    st?.gate.stop();
    const closing = pool.runTeardown(key, () => teardownChrome(s.cdp, s.guard, s.proc, STOP_WAIT_MS));
    if (st) s.send({ type: "live_view.stream_ended", agentId: s.agent.id, reason });
    await closing;
  }

  private top(s: Session, page = this.page(s)): At {
    return { sessionId: page.sessionId, frameId: page.targetId };
  }

  /** Isolated world prevents page from spoofing DOM prototypes or reading script state. */
  private async world(s: Session, at: At = this.top(s), timeoutMs?: number): Promise<number> {
    const { executionContextId } = await s.cdp.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      { frameId: at.frameId, worldName: WORLD },
      at.sessionId,
      timeoutMs,
    );
    return executionContextId;
  }

  private async eval<T>(
    s: Session,
    expression: string,
    at: At = this.top(s),
    timeoutMs?: number,
  ): Promise<T> {
    const contextId = await this.world(s, at, timeoutMs);
    const r = await s.cdp.send<{
      result: { value?: unknown };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      { expression, contextId, returnByValue: true, awaitPromise: true },
      at.sessionId,
      timeoutMs,
    );
    if (r.exceptionDetails)
      throw new RunnerError(
        "bad_request",
        r.exceptionDetails.exception?.description ?? r.exceptionDetails.text,
      );
    return r.result.value as T;
  }

  private async call<T>(
    s: Session,
    at: At,
    on: string | null,
    fn: string,
    args: ({ value: unknown } | { objectId: string })[] = [],
  ): Promise<T> {
    const r = await s.cdp.send<{ result: { value?: unknown }; exceptionDetails?: { text: string } }>(
      "Runtime.callFunctionOn",
      {
        functionDeclaration: fn,
        ...(on ? { objectId: on } : { executionContextId: await this.world(s, at) }),
        arguments: args,
        returnByValue: true,
      },
      at.sessionId,
    );
    if (r.exceptionDetails) throw new RunnerError("bad_request", "The page did not accept the action");
    return r.result.value as T;
  }

  private async settle(s: Session, ms = 10_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Chrome occasionally drops answers while iframes swap processes; retry bounded.
      const state = await within(
        this.eval<string>(s, "document.readyState", undefined, SETTLE_TRY_MS),
        SETTLE_TRY_MS,
      ).catch(() => null);
      if (state === "complete") return;
      await sleep(100);
    }
  }

  private async info(s: Session, p = this.page(s)): Promise<BrowserActResult> {
    const r = await this.eval<{ url: string; title: string }>(s, ADDRESS, this.top(s, p)).catch(() => p);
    p.url = r.url;
    p.title = r.title;
    return { ok: true, url: r.url, title: r.title };
  }

  private async here(s: Session): Promise<{ info: BrowserActResult; site: SiteVerdict }> {
    const info = await this.info(s);
    const site = siteAccess(policyOf(s), info.url);
    if (site.kind === "blocked" && site.reason === "sensitive") info.title = "";
    return { info, site };
  }

  private async readable(s: Session): Promise<Read> {
    for (let i = 0; i < READ_TRIES; i++) {
      const root = await this.root(s, policyOf(s)).catch(ifClosed);
      const { info, site } = await this.here(s);
      if (site.kind === "blocked")
        return { ...info, text: blockMessage(site.reason, hostOf(info.url), site.category) };
      if (root && root.doc.site.kind !== "blocked") {
        const read = async () => ({
          text: await this.eval<string>(s, READ_SCRIPT, root.doc),
          ...(await this.elements(s, root)),
          info: { ...info, ...(await this.eval<{ url: string; title: string }>(s, ADDRESS, root.doc)) },
        });
        const got = await read().catch(async (err) => {
          if (err instanceof RunnerError || (await this.still(s, root.doc))) throw err;
          return null;
        });
        const frame = got && (await this.still(s, root.doc));
        const same = frame && urlOf(frame) === root.doc.url && got.info.url === info.url;
        if (got && frame && (same || i === READ_TRIES - 1) && this.top(s).sessionId === root.doc.sessionId) {
          const { text, refs, lines } = got;
          return {
            ...got.info,
            text: text + (lines.length ? `\n\nElements:\n${lines.join("\n")}` : ""),
            refs,
          };
        }
      }
      await this.settle(s);
    }
    throw new RunnerError(
      "page_changed",
      "The page kept changing while it was read; call browser_read again",
    );
  }

  private async *docs(s: Session, policy: BrowserPolicy, root: Root, end: number): AsyncGenerator<Doc> {
    if (root.doc.site.kind === "blocked") return;
    yield root.doc;
    const left = () => Math.min(FRAME_TIMEOUT_MS, end - Date.now());
    const remote = (
      await Promise.all(
        [...s.frames]
          .filter(([, f]) => f.kind === "iframe")
          .map(([sessionId]) =>
            this.tree(s, sessionId, left())
              .then((t) => ({ sessionId, tree: t }))
              .catch(() => undefined),
          ),
      )
    ).filter((r) => r !== undefined);
    const queue = [root];
    for (const { doc: parent, tree } of queue)
      for (const kid of [
        ...(tree.childFrames ?? []).map((t) => ({ sessionId: parent.sessionId, tree: t })),
        ...remote.filter((r) => r.tree.frame.parentId === parent.frameId),
      ]) {
        if (Date.now() >= end) return;
        const { id: frameId, loaderId } = kid.tree.frame;
        const at = { sessionId: kid.sessionId, frameId };
        const address = urlOf(kid.tree.frame);
        const ms = left();
        const url = await within(this.originUrl(s, at, address, parent, ms), ms).catch(() => undefined);
        const site = url ? siteAccess(policy, url) : null;
        if (!url || !site || site.kind === "blocked") continue;
        const doc: Doc = { ...at, loaderId, address, url, site, parent };
        yield doc;
        queue.push({ doc, tree: kid.tree });
      }
  }

  private async root(s: Session, policy: BrowserPolicy): Promise<Root> {
    const top = this.top(s);
    const tree = await this.tree(s, top.sessionId);
    const url = urlOf(tree.frame);
    const { loaderId } = tree.frame;
    return {
      doc: { ...top, loaderId, address: url, url, site: siteAccess(policy, url), parent: null },
      tree,
    };
  }

  private async tree(s: Session, sessionId: string, timeoutMs?: number): Promise<FrameTree> {
    return (await s.cdp.send<{ frameTree: FrameTree }>("Page.getFrameTree", {}, sessionId, timeoutMs))
      .frameTree;
  }

  private async still(s: Session, doc: Doc): Promise<FrameTree["frame"] | null> {
    const tree = await this.tree(s, doc.sessionId).catch(ifClosed);
    const frames = tree ? [tree] : [];
    for (const { frame, childFrames } of frames) {
      if (frame.id === doc.frameId) return frame.loaderId === doc.loaderId ? frame : null;
      frames.push(...(childFrames ?? []));
    }
    return null;
  }

  private async alive(s: Session, t: Target): Promise<boolean> {
    const here = "function () { return this.isConnected && this.ownerDocument === document; }";
    if (!(await this.call<boolean>(s, t.doc, t.objectId, here).catch(() => false))) return false;
    for (let doc: Doc | null = t.doc; doc; doc = /^about:/i.test(doc.address) ? doc.parent : null) {
      const frame = await this.still(s, doc);
      if (!frame || (t.doc.parent && urlOf(frame) !== doc.address)) return false;
    }
    return true;
  }

  /** srcdoc/blank inherits parent origin with its own fragment. */
  private async originUrl(
    s: Session,
    at: At,
    url: string,
    parent: Doc,
    timeoutMs?: number,
  ): Promise<string | undefined> {
    const http = /^https?:/i.test(url);
    if (!http && !/^about:(srcdoc|blank)/i.test(url)) return undefined;
    const origin = await this.eval<string>(s, "self.origin", at, timeoutMs);
    if (http) return origin === new URL(url).origin ? url : undefined;
    return origin !== "null" && origin === (await this.eval<string>(s, "self.origin", parent, timeoutMs))
      ? parent.url + url.replace(/^[^#]*/, "")
      : undefined;
  }

  private async elements(s: Session, root: Root): Promise<{ refs: Ref[]; lines: string[] }> {
    const refs: Ref[] = [];
    const lines: string[] = [];
    const end = Date.now() + FRAMES_TIMEOUT_MS;
    for await (const doc of this.docs(s, policyOf(s), root, end)) {
      const left = ELEMENTS_MAX - refs.length;
      if (left <= 0 || (doc.parent && Date.now() >= end)) break;
      const found = doc.parent
        ? await within(this.controls(s, doc, left), Math.min(FRAME_TIMEOUT_MS, end - Date.now())).catch(
            () => [],
          )
        : await this.controls(s, doc, left);
      if (!found?.length) continue;
      if (doc.parent) lines.push(`In the embedded frame ${new URL(doc.url).origin}:`);
      for (const { backendNodeId, line } of found) {
        const { sessionId, frameId, loaderId } = doc;
        refs.push({ sessionId, frameId, loaderId, backendNodeId });
        lines.push(`[${refs.length}] ${line}`);
      }
    }
    return { refs, lines };
  }

  private async controls(
    s: Session,
    doc: Doc,
    max: number,
  ): Promise<{ backendNodeId: number; line: string }[]> {
    const { nodes } = await s.cdp.send<{ nodes: AxNode[] }>(
      "Accessibility.getFullAXTree",
      { frameId: doc.frameId },
      doc.sessionId,
    );
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const candidates: { backendNodeId: number; role: string }[] = [];
    const stack = nodes.slice(0, 1);
    for (let n = stack.pop(); n; n = stack.pop()) {
      for (const id of (n.childIds ?? []).toReversed()) {
        const child = byId.get(id);
        if (child) stack.push(child);
      }
      const role = String(n.role?.value ?? "");
      const control = !n.ignored && CONTROL_ROLES.has(role);
      const maybe =
        n.properties?.some((p) => p.name === "focusable" && p.value.value === true) ||
        n.ignoredReasons?.some((r) => r.name.startsWith("ariaHidden"));
      if (n.backendDOMNodeId && (control || maybe))
        candidates.push({ backendNodeId: n.backendDOMNodeId, role: control ? role : "" });
    }
    const out: { backendNodeId: number; line: string }[] = [];
    const executionContextId = await this.world(s, doc);
    const objectGroup = `vanr-read-${nextReadSeq()}`;
    try {
      for (let i = 0; i < candidates.length && out.length < max; i += ELEMENTS_MAX) {
        const batch = (
          await Promise.all(
            candidates.slice(i, i + ELEMENTS_MAX).map(async (c) => {
              const objectId = await this.resolve(s, doc, c.backendNodeId, {
                executionContextId,
                objectGroup,
              });
              return objectId ? { ...c, objectId } : null;
            }),
          )
        ).filter((c) => c !== null);
        const lines = await this.call<(string | null)[]>(s, doc, null, LIST_FN, [
          { value: batch.map((c) => c.role) },
          ...batch.map((c) => ({ objectId: c.objectId })),
        ]);
        for (const [j, { backendNodeId }] of batch.entries()) {
          const line = lines[j];
          if (line && out.length < max) out.push({ backendNodeId, line });
        }
      }
    } finally {
      await s.cdp.send("Runtime.releaseObjectGroup", { objectGroup }, doc.sessionId).catch(() => {});
    }
    return (await this.still(s, doc)) ? out : [];
  }

  private async resolve(
    s: Session,
    at: At,
    backendNodeId: number,
    how: { executionContextId: number; objectGroup?: string },
  ): Promise<string | undefined> {
    const r = await s.cdp
      .send<{ object: { objectId?: string } }>(
        "DOM.resolveNode",
        { backendNodeId, ...(how.objectGroup ? {} : this.held(s, at.sessionId)), ...how },
        at.sessionId,
      )
      .catch(() => null);
    return r?.object.objectId;
  }

  private async locate(s: Session, selector: string, policy = policyOf(s)): Promise<Target | null> {
    const root = await this.root(s, policy);
    const ref = REF.exec(selector.trim());
    if (ref) {
      const at = s.refs[Number(ref[1]) - 1];
      if (!at) return null;
      for await (const doc of this.docs(s, policy, root, Date.now() + FRAMES_TIMEOUT_MS)) {
        if (doc.frameId !== at.frameId) continue;
        if (doc.sessionId !== at.sessionId || doc.loaderId !== at.loaderId) return null;
        const executionContextId = await this.world(s, doc);
        const objectId = await this.resolve(s, doc, at.backendNodeId, { executionContextId });
        return objectId && (await this.alive(s, { doc, objectId })) ? { doc, objectId } : null;
      }
      return null;
    }
    const r = await s.cdp.send<{
      result: { objectId?: string };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      {
        expression: `document.querySelector(${JSON.stringify(selector)})`,
        contextId: await this.world(s, root.doc),
        ...this.held(s, root.doc.sessionId),
      },
      root.doc.sessionId,
    );
    if (r.exceptionDetails)
      throw new RunnerError(
        "bad_request",
        r.exceptionDetails.exception?.description ?? r.exceptionDetails.text,
      );
    return r.result.objectId ? { doc: root.doc, objectId: r.result.objectId } : null;
  }

  private async open(s: Session, url: string): Promise<Read> {
    if (!/^https?:\/\//i.test(url)) throw new RunnerError("bad_request", "Only http and https pages");
    const site = siteAccess(policyOf(s), url);
    if (site.kind === "blocked")
      throw new RunnerError("not_allowed", blockMessage(site.reason, hostOf(url), site.category));
    const r = await s.cdp.send<{ errorText?: string; loaderId?: string }>(
      "Page.navigate",
      { url },
      this.page(s).sessionId,
    );
    if (r.errorText) {
      const why = s.blocked.findLast((b) => !b.before);
      return {
        ok: false,
        url,
        title: "",
        text: why
          ? `Blocked before loading: ${blockMessage(why.reason, hostOf(why.url), why.detail)}`
          : `Could not open the page: ${r.errorText}`,
      };
    }
    if (r.loaderId) await this.committed(s, r.loaderId);
    await this.settle(s);
    return this.readable(s);
  }

  private async committed(s: Session, loaderId: string, ms = 10_000) {
    const page = this.page(s);
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const tree = await s.cdp
        .send<{ frameTree: { frame: { loaderId: string } } }>("Page.getFrameTree", {}, page.sessionId)
        .catch(() => null);
      if (tree?.frameTree.frame.loaderId === loaderId) return;
      await sleep(50);
    }
  }

  private async center(s: Session, t: Target): Promise<Point> {
    const pos = await this.call<Point & { frame: boolean }>(
      s,
      t.doc,
      t.objectId,
      `function () {
        this.scrollIntoView({ block: 'center', inline: 'center' }); const r = this.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const hit = this.getRootNode().elementFromPoint(x, y);
        const frame = ${FRAME_TAGS}.test(this.tagName) || (!!hit && hit !== this && !this.contains(hit) && ${FRAME_TAGS}.test(hit.tagName));
        return { x, y, frame }; }`,
    );
    if (pos.frame)
      throw new RunnerError(
        "not_allowed",
        "That spot is inside an embedded frame; act on the numbered elements browser_read lists for it, or open the frame's page with browser_navigate.",
      );
    return { x: pos.x, y: pos.y };
  }

  private async inset(s: Session, doc: Doc, parent: Doc): Promise<Point & { owner: number }> {
    const { backendNodeId: owner } = await s.cdp.send<{ backendNodeId: number }>(
      "DOM.getFrameOwner",
      { frameId: doc.frameId },
      parent.sessionId,
    );
    const { model } = await s.cdp.send<{ model: { content: number[] } }>(
      "DOM.getBoxModel",
      { backendNodeId: owner },
      parent.sessionId,
    );
    const size = await this.eval<{ w: number; h: number }>(s, "({ w: innerWidth, h: innerHeight })", doc);
    const [x = 0, y = 0] = model.content;
    const plain = [x, y, x + size.w, y, x + size.w, y + size.h, x, y + size.h];
    // Transformed elements offset screen coordinates; refuse mismatched click boxes.
    if (!plain.every((v, i) => Math.abs(v - (model.content[i] ?? Number.NaN)) <= 1))
      throw new RunnerError(
        "not_allowed",
        "That embedded frame is scaled or rotated; you cannot click in it.",
      );
    return { x, y, owner };
  }

  /** Scrolling a cross-origin iframe also scrolls its parent asynchronously. */
  private async spot(s: Session, t: Target): Promise<Spot> {
    let spot = await this.measure(s, t);
    for (let i = 0; spot.through.length; i++) {
      if (i === FRAME_SCROLL_TRIES)
        throw new RunnerError("page_changed", "The embedded frame keeps moving; nothing was clicked");
      await sleep(50);
      const next = await this.measure(s, t);
      if (next.tab.x === spot.tab.x && next.tab.y === spot.tab.y) break;
      spot = next;
    }
    return spot;
  }

  private async measure(s: Session, t: Target): Promise<Spot> {
    const own = await this.center(s, t);
    const spot: Spot = { own, drawn: own, tab: own, through: [] };
    // Viewport coords only shift across cross-process session boundaries.
    for (let doc = t.doc; doc.parent; doc = doc.parent) {
      const remote = doc.parent.sessionId !== doc.sessionId;
      if (!remote && doc !== t.doc) continue;
      const { x, y, owner } = await this.inset(s, doc, doc.parent);
      spot.tab = { x: spot.tab.x + x, y: spot.tab.y + y };
      if (remote) spot.through.push({ doc: doc.parent, point: spot.tab, owner });
      else spot.drawn = spot.tab;
    }
    return spot;
  }

  private async click(s: Session, t: Target, action: OpArgs<"browser.act">) {
    const kind = action.action === "check" ? "check" : "click";
    const expect = action.expect ?? (await this.describe(s, kind, t)).fingerprint;
    const spot = await this.spot(s, t);
    const { x, y } = spot.tab;
    const sid = this.page(s, rootOf(t.doc).sessionId).sessionId;
    await s.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sid);
    const { hit, control } = await this.aimed(s, t, spot, kind);
    await this.expectSame(s, { ...action, expect }, kind, t, hit);
    const last = await this.aimed(s, t, spot, kind, control);
    const { fingerprint } = await this.facts(s, t, t.doc, kind === "check" ? t.objectId : last.hit);
    if (fingerprint !== expect)
      throw new RunnerError("page_changed", "The control changed since it was checked; nothing was clicked");
    // Re-check hit target right before press to defeat mid-check DOM swaps.
    await this.aimed(s, t, spot, kind, control);
    this.page(s, sid);
    await s.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x, y, button: "left", clickCount: 1 },
      sid,
    );
    await s.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
      sid,
    );
  }

  private async aimed(
    s: Session,
    t: Target,
    { tab }: Spot,
    kind: "click" | "check",
    was?: string,
  ): Promise<{ hit: string; control: string }> {
    const now = await this.measure(s, t);
    const at = ({ x, y }: Point) => ({ x: x + tab.x - now.tab.x, y: y + tab.y - now.tab.y });
    const hit = await this.hit(s, t, {
      own: at(now.own),
      drawn: at(now.drawn),
      tab,
      through: now.through.map((f) => ({ ...f, point: at(f.point) })),
    });
    const args = [{ objectId: t.objectId }, { value: kind === "check" }, ...(was ? [{ objectId: was }] : [])];
    const control = hit && (await this.nodeOf(s, t.doc, hit, GETS_CLICK_FN, args));
    if (!hit || !control)
      throw new RunnerError("page_changed", "The control is covered or missing; nothing was clicked");
    return { hit, control };
  }

  private async focusInPage(s: Session, at: At = this.top(s)): Promise<string | undefined> {
    const sid = at.sessionId;
    let focused = await s.cdp.send<{ result: { objectId?: string } }>(
      "Runtime.evaluate",
      {
        expression: "document.activeElement",
        contextId: await this.world(s, at),
        ...this.held(s, sid),
      },
      sid,
    );
    let deepest: string | undefined;
    while (focused.result.objectId) {
      deepest = focused.result.objectId;
      const { node } = await s.cdp.send<{
        node: { nodeName: string; shadowRoots?: { backendNodeId: number; shadowRootType: string }[] };
      }>("DOM.describeNode", { objectId: deepest, depth: 1, pierce: true }, sid);
      if (/^(IFRAME|FRAME|FENCEDFRAME)$/.test(node.nodeName))
        throw new RunnerError(
          "not_allowed",
          "The focus is inside an embedded frame from another page; typing there is not allowed.",
        );
      // Skip user-agent shadow roots (Chrome's internal input UI).
      const root = node.shadowRoots?.find((r) => r.shadowRootType !== "user-agent");
      if (!root) break;
      const { object } = await s.cdp.send<{ object: { objectId: string } }>(
        "DOM.resolveNode",
        {
          backendNodeId: root.backendNodeId,
          executionContextId: await this.world(s, at),
          ...this.held(s, sid),
        },
        sid,
      );
      focused = await s.cdp.send(
        "Runtime.callFunctionOn",
        {
          objectId: object.objectId,
          functionDeclaration: "function() { return this.activeElement; }",
        },
        sid,
      );
    }
    return deepest;
  }

  /** Chrome mixes document and flat-tree ownership for slotted elements in editors. */
  private async slottedInEditor(s: Session, t: Target): Promise<boolean> {
    for (let at = t.objectId; ; ) {
      const up = await this.nodeOf(
        s,
        t.doc,
        at,
        `function () {
          const p = this.isContentEditable && !this.matches('input, textarea, select') && this.parentElement;
          return p && p.isContentEditable ? p : null; }`,
        [],
      );
      if (!up) return false;
      const { node } = await s.cdp.send<{ node: { assignedSlot?: object } }>(
        "DOM.describeNode",
        { objectId: at },
        t.doc.sessionId,
      );
      if (node.assignedSlot) return true;
      at = up;
    }
  }

  private async fill(s: Session, t: Target, text: string | undefined) {
    const sid = this.page(s, t.doc.sessionId).sessionId;
    // Unfocused pages defer focus() until typing and may redirect focus elsewhere.
    await s.cdp.send("Page.bringToFront", {}, sid);
    this.page(s, sid);
    await this.call(
      s,
      t.doc,
      t.objectId,
      "function () { this.scrollIntoView({ block: 'center' }); this.focus(); }",
    );
    const focused = async (run = "", text = "") => {
      const focus = await this.focusInPage(s, t.doc);
      if (!focus) return false;
      for (const objectId of [t.objectId, focus])
        if (await this.slottedInEditor(s, { doc: t.doc, objectId })) return false;
      this.page(s, sid);
      return this.call<boolean | "unsupported">(
        s,
        t.doc,
        t.objectId,
        `function (focus, text) {
          const editor = (e) => {
            while (!e.matches('input, textarea, select') && e.parentElement && e.parentElement.isContentEditable)
              e = e.parentElement;
            return e; };
          const own = editor(this);
          // The field is still in this document, the focus still on that node, and that node in the field or its
          // editor. \`run\` checks it again after anything of the page's that runs in between (an event it sends).
          const holds = () => {
            if (!this.isConnected || this.ownerDocument !== document || this.closest('[inert]')) return false;
            for (let e = focus; e; e = e.getRootNode().host) if (e.getRootNode().activeElement !== e) return false;
            let a = focus;
            if (!this.isContentEditable) while (a && a !== this) a = a.parentElement || a.getRootNode().host;
            return !(!a || (this.isContentEditable && !(a.isContentEditable && editor(a) === own))); };
          if (!holds()) return false;
          ${run}
          return true; }`,
        [{ objectId: focus }, { value: text }],
      );
    };
    // selectAll expands to the outermost editor even when focused inside a nested one.
    const cleared = await focused(`if (this.isContentEditable) {
            if (own.select) own.select(); else getSelection().selectAllChildren(own);
            document.execCommand('delete'); return true; }
          const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(this), 'value');
          if (d && d.set) d.set.call(this, ''); else this.value = '';
          this.dispatchEvent(new Event('input', { bubbles: true }));`);
    if (!cleared)
      throw new RunnerError(
        "page_changed",
        "The field did not take the focus, or is in a component inside another editor; nothing was cleared or typed",
      );
    if (!text) return;
    // Check focus atomically and fire beforeinput range first; re-check focus after.
    const typed = await focused(
      `const root = this.getRootNode();
          const selection = root.getSelection ? root.getSelection() : getSelection();
          const targetRanges = this.isContentEditable && selection && selection.rangeCount
            ? [new StaticRange(selection.getRangeAt(0))] : [];
          const before = new InputEvent('beforeinput', { inputType: 'insertText', data: text, targetRanges, bubbles: true, cancelable: true, composed: true });
          if (!focus.dispatchEvent(before)) return true;
          if (!holds()) return false;
          if (!document.execCommand('insertText', false, text)) return 'unsupported';`,
      text,
    );
    if (typed === true) return;
    if (!typed) throw new RunnerError("page_changed", "The field lost the focus; nothing was typed");
    if (!(await focused()))
      throw new RunnerError("page_changed", "The field lost the focus; nothing was typed");
    this.page(s, sid);
    await s.cdp.send("Input.insertText", { text }, sid);
  }

  private async press(s: Session, key: string) {
    const k = KEYS[key];
    if (!k && [...key].length !== 1) throw new RunnerError("bad_request", `Unknown key ${key}`);
    const page = this.page(s);
    const sid = page.sessionId;
    const before = await s.cdp.send<{ frameTree: { frame: { loaderId: string } } }>(
      "Page.getFrameTree",
      {},
      sid,
    );
    await this.focusInPage(s, this.top(s, page));
    await this.sameDocument(s, sid, before.frameTree.frame.loaderId);
    if (!k) {
      await s.cdp.send("Input.insertText", { text: key }, sid);
      return;
    }
    const base = { key: key === "Space" ? " " : key, code: k.code, windowsVirtualKeyCode: k.vk };
    await s.cdp.send(
      "Input.dispatchKeyEvent",
      { type: k.text ? "keyDown" : "rawKeyDown", ...base, ...(k.text ? { text: k.text } : {}) },
      sid,
    );
    const focusFailure = await this.focusInPage(s, this.top(s, page)).then(
      () => null,
      (error: unknown) => ({ error }),
    );
    const after = await s.cdp.send<typeof before>("Page.getFrameTree", {}, sid);
    // keyDown may navigate; skip keyUp if loaderId changed.
    if (after.frameTree.frame.loaderId !== before.frameTree.frame.loaderId) return;
    if (focusFailure) throw focusFailure.error;
    this.page(s, sid);
    await s.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sid);
  }

  private async sameDocument(s: Session, sid: string, loaderId: string) {
    this.page(s, sid);
    const now = await s.cdp.send<{ frameTree: { frame: { loaderId: string } } }>(
      "Page.getFrameTree",
      {},
      sid,
    );
    if (now.frameTree.frame.loaderId !== loaderId)
      throw new RunnerError("page_changed", "The page changed before the key went; nothing was pressed");
    this.page(s, sid);
  }

  private async linkOf(s: Session, t: Target): Promise<string | null> {
    return this.call<string | null>(s, t.doc, t.objectId, LINK_FN);
  }

  private async typeSecret(s: Session, name: string, t: Target | null, selector: string) {
    const found = (await this.opts.secrets.values(s.agent)).find((v) => v.name === name);
    if (!found)
      throw new RunnerError("not_found", `You have no secret named ${name}; ask for it with request_secret`);
    if (!found.browser)
      throw new RunnerError(
        "not_allowed",
        `${name} is not bound to any site, so it cannot be typed in the browser. Ask for it again with request_secret and the sites where it is used.`,
      );
    const { sites, field } = found.browser;
    if (!t) throw missing(selector);
    const r = await this.call<{ ok?: true; err?: string; host?: string; kind?: string }>(
      s,
      t.doc,
      t.objectId,
      TYPE_SECRET_FN,
      [{ value: found.value }, { value: sites }, { value: field }],
    );
    if (r.ok) return;
    if (r.err === "not_found") throw missing(selector);
    if (r.err === "scheme") throw new RunnerError("not_allowed", "Secrets are only typed on https pages.");
    if (r.err === "domain")
      throw new RunnerError(
        "not_allowed",
        `${name} can only be typed on ${sites.join(", ")}, not on ${r.host ?? "this page"}.`,
      );
    throw new RunnerError(
      "not_allowed",
      `${name} only goes into a ${field === "password" ? "password field" : "single-line text field"}; ${selector} is ${r.kind ?? "something else"}.`,
    );
  }

  private async describe(
    s: Session,
    action: InspectAction,
    t: Target | null,
    hit?: string,
  ): Promise<{ url: string; element: ElementFacts | null; fingerprint: string }> {
    const tab = this.page(s, t ? rootOf(t.doc).sessionId : undefined);
    const { url } = await this.info(s, tab);
    // Read-only origins follow links directly without dispatching a mouse click.
    const pressed = t && action === "click" && ![rootOf(t.doc), t.doc].some((d) => d.site.kind === "read");
    const on = pressed ? (hit ?? (await this.hitNow(s, t))) : t?.objectId;
    const seen =
      on || action === "press"
        ? await this.facts(s, t, t?.doc ?? this.top(s, tab), on, action === "click" && !pressed)
        : { url, element: null, fingerprint: fingerprintOf([url], null) };
    this.page(s, tab.sessionId);
    return t?.doc.parent ? { ...seen, url: t.doc.url } : seen;
  }

  private async facts(s: Session, t: Target | null, at: At, on = "", follow = false) {
    const fn = `function (focus, up, follow) {
      const route = [];
      for (let w = window; up--; ) route.push((w = w.parent).location.href);
      const element = (${DESCRIBE_FN}).call(this, focus);
      if (element && follow) element.href = (${LINK_FN}).call(this);
      return { url: location.href, route, element }; }`;
    type Seen = { url: string; route: string[]; element: ElementFacts | null };
    const args = [{ value: !on }, { value: inherits(t?.doc) }, { value: follow }];
    const { url, route, element } = await this.call<Seen>(s, at, on || null, fn, args).catch(async (err) => {
      if (!t || (await this.alive(s, t))) throw err;
      throw new RunnerError("page_changed", "The element's document went away; nothing more was done");
    });
    return { url, element, fingerprint: fingerprintOf([url, ...route], element) };
  }

  /** Hit-test via Chrome to pierce shadow roots and skip pointer-events: none. */
  private async hitNow(s: Session, t: Target): Promise<string | undefined> {
    const spot = await this.spot(s, t).catch(() => null);
    return spot ? this.hit(s, t, spot).catch(() => undefined) : undefined;
  }

  private async hit(s: Session, t: Target, spot: Spot): Promise<string | undefined> {
    for (const { doc, point, owner } of spot.through)
      if ((await this.nodeAt(s, doc, point))?.backendNodeId !== owner) return undefined;
    const node = await this.nodeAt(s, t.doc, spot.drawn);
    if (node?.frameId !== t.doc.frameId) return undefined;
    const executionContextId = await this.world(s, t.doc);
    const objectId = await this.resolve(s, t.doc, node.backendNodeId, { executionContextId });
    if (!objectId) return undefined;
    return this.nodeOf(s, t.doc, objectId, SLOTTED_FN, [{ value: spot.own.x }, { value: spot.own.y }]);
  }

  private async nodeOf(s: Session, at: At, objectId: string, functionDeclaration: string, args: object[]) {
    const r = await s.cdp.send<{ result: { objectId?: string }; exceptionDetails?: object }>(
      "Runtime.callFunctionOn",
      { objectId, functionDeclaration, arguments: args },
      at.sessionId,
    );
    return r.exceptionDetails ? undefined : r.result.objectId;
  }

  private async nodeAt(
    s: Session,
    doc: Doc,
    { x, y }: Point,
  ): Promise<{ backendNodeId: number; frameId: string } | null> {
    let root = doc;
    while (root.parent?.sessionId === doc.sessionId) root = root.parent;
    const scroll = await this.eval<Point>(s, "({ x: scrollX, y: scrollY })", root);
    return s.cdp
      .send<{ backendNodeId: number; frameId: string }>(
        "DOM.getNodeForLocation",
        { x: Math.round(x + scroll.x), y: Math.round(y + scroll.y) },
        doc.sessionId,
      )
      .catch(() => null);
  }

  private async inspect(s: Session, a: OpArgs<"browser.inspect">): Promise<BrowserInspectResult> {
    const policy: BrowserPolicy = { ...a.policy, driver: "agent" };
    const t = a.selector && a.action !== "press" ? await this.locate(s, a.selector, policy) : null;
    const d = await this.describe(s, a.action, t);
    const site = t?.doc.parent ? rootOf(t.doc).site : siteAccess(policy, d.url);
    const readable = actionAllowed(site, "read").ok;
    const mask = browserMasker(await this.opts.secrets.known(s.agent).catch(() => []));
    const url = (u: string) => mask.url(forModel(u));
    const el = readable ? d.element : null;
    return {
      url: url(d.url),
      allowed:
        actionAllowed(site, a.action).ok &&
        (!t?.doc.parent || (IN_FRAME.has(a.action) && actionAllowed(t.doc.site, a.action).ok)),
      element: el && {
        ...el,
        label: mask.text(el.label),
        href: el.href && url(el.href),
        form: el.form && { ...el.form, action: url(el.form.action) },
      },
      fingerprint: d.fingerprint,
    };
  }

  private async expectSame(
    s: Session,
    a: OpArgs<"browser.act">,
    action: InspectAction,
    t: Target | null,
    hit?: string,
  ) {
    if (a.expect === undefined) return null;
    const seen = t && !(await this.alive(s, t)) ? null : await this.describe(s, action, t, hit);
    if (seen?.fingerprint !== a.expect)
      throw new RunnerError(
        "page_changed",
        "The page or the element changed since it was checked; nothing was done. Call browser_read and try again.",
      );
    return seen;
  }

  private async act(s: Session, a: OpArgs<"browser.act">): Promise<Read> {
    const need = (v: string | undefined, what: string) => {
      if (!v) throw new RunnerError("bad_request", `${a.action} needs ${what}`);
      return v;
    };
    const upload =
      a.action === "upload"
        ? readableFile(
            { access: this.opts.access, secrets: this.opts.secrets, agent: s.agent },
            need(a.text, "a file path"),
          ).path
        : null;
    const sid = this.page(s).sessionId;
    let t: Target | null = null;
    if (ACTION_NEEDS[a.action] !== "none") {
      const { info, site } = await this.here(s);
      let verdict = actionAllowed(site, a.action);
      let where = info.url;
      if (ON_ELEMENT.has(a.action) && (verdict.ok || verdict.reason === "read_only"))
        t = await this.locate(s, need(a.selector, "an element"));
      if (t) {
        const root = rootOf(t.doc);
        verdict = actionAllowed(root.site, a.action);
        where = root.url;
        if (verdict.ok && t.doc.parent) {
          if (!IN_FRAME.has(a.action)) throw new RunnerError("not_allowed", FRAME_LIMIT);
          verdict = actionAllowed(t.doc.site, a.action);
          where = t.doc.url;
        }
      }
      if (!verdict.ok) {
        if (verdict.reason === "read_only" && a.action === "click" && t) {
          const seen = await this.expectSame(s, a, "click", t);
          const href = seen ? seen.element?.href : await this.linkOf(s, t);
          this.page(s, rootOf(t.doc).sessionId);
          if (href) return this.open(s, href);
        }
        throw new RunnerError("not_allowed", blockMessage(verdict.reason, hostOf(where), verdict.category));
      }
    }
    const target = () => {
      if (!t) throw missing(a.selector);
      return t;
    };
    switch (a.action) {
      case "read":
        return this.readable(s);
      case "back":
        await this.eval(s, "history.back()");
        await sleep(400);
        await this.settle(s, 5000);
        return (await this.here(s)).info;
      case "tabs": {
        if (a.index !== undefined) await this.activate(s, a.index);
        const info = (await this.here(s)).info;
        return {
          ...info,
          tabs: s.pages.map((p, i) => ({
            url: p.url,
            title: sensitiveCategory(hostOf(p.url).split(":")[0] ?? "") ? "" : p.title,
            active: i === s.active,
          })),
        };
      }
      case "click":
        await this.expectSame(s, a, "click", t);
        await this.click(s, target(), a);
        await sleep(300);
        await this.settle(s, 5000);
        return (await this.here(s)).info;
      case "fill":
        await this.expectSame(s, a, "fill", t);
        await this.fill(s, target(), a.text);
        return this.info(s);
      case "type_secret":
        await this.typeSecret(s, need(a.name, "a secret name"), t, need(a.selector, "an element"));
        return this.info(s);
      case "select": {
        await this.expectSame(s, a, "select", t);
        const { doc, objectId } = target();
        const ok = await this.call<boolean>(
          s,
          doc,
          objectId,
          `function (want) { if (!this.options) return false;
            const i = Array.from(this.options).findIndex((o) => o.text.trim() === want || o.value === want);
            if (i < 0) return false; this.selectedIndex = i;
            this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); return true; }`,
          [{ value: need(a.text, "an option") }],
        );
        if (!ok) throw new RunnerError("not_found", `No option ${a.text} in ${a.selector}`);
        return this.info(s);
      }
      case "check": {
        await this.expectSame(s, a, "check", t);
        const { doc, objectId } = target();
        // Restrict check action to checkbox/radio so it cannot bypass click approval.
        const checked = await this.call<boolean | null>(
          s,
          doc,
          objectId,
          `function () { return this instanceof HTMLInputElement && /^(checkbox|radio)$/i.test(this.type) ? this.checked : null; }`,
        );
        if (checked === null)
          throw new RunnerError(
            "bad_request",
            `${a.selector} is not a checkbox or radio button; use browser_click for other elements`,
          );
        if (checked !== (a.text !== "false")) await this.click(s, target(), a);
        return this.info(s);
      }
      case "press":
        await this.expectSame(s, a, "press", null);
        await this.press(s, need(a.key, "a key"));
        await sleep(200);
        await this.settle(s, 5000);
        return (await this.here(s)).info;
      case "scroll":
        await this.eval(s, `window.scrollBy(0, ${Number(a.dy ?? 800)})`);
        return this.info(s);
      case "wait": {
        const ms = a.ms ?? 2000;
        if (!a.text) {
          await sleep(ms);
          return this.info(s);
        }
        const end = Date.now() + ms;
        const want = JSON.stringify(a.text);
        while (Date.now() < end) {
          if (
            await this.eval<boolean>(
              s,
              `(document.body ? document.body.innerText : '').includes(${want})`,
            ).catch(() => false)
          )
            return this.info(s);
          await sleep(200);
        }
        return { ...(await this.info(s)), ok: false, text: `"${a.text}" did not show up` };
      }
      case "screenshot": {
        const shot = await s.cdp
          .send<{ data: string }>(
            "Page.captureScreenshot",
            { format: "jpeg", quality: 70 },
            sid,
            SHOT_TIMEOUT_MS,
          )
          .catch((err) => {
            if (err instanceof CdpTimeout) return undefined;
            throw err;
          });
        if (!shot) throw new RunnerError("browser_not_running", "The page did not draw; try again");
        return { ...(await this.info(s)), screenshot: shot.data };
      }
      case "upload": {
        const path = need(upload ?? undefined, "a file path");
        await this.expectSame(s, a, "upload", t);
        await s.cdp.send("DOM.setFileInputFiles", { files: [path], objectId: target().objectId }, sid);
        return this.info(s);
      }
    }
  }

  private async startStream(s: Session, fps: number, force = false) {
    const sessionId = this.page(s).sessionId;
    if (s.stream && s.stream.sessionId === sessionId && !force) {
      s.stream.fps = fps;
      s.stream.gate.setFps(fps);
      this.showDialog(s);
      const unsent = s.stream.unsent;
      s.stream.unsent = undefined;
      if (unsent !== undefined) this.ackWhenDrained(s, s.stream, unsent);
      return { streaming: true, fps };
    }
    s.stream?.gate.stop();
    // Timer callback avoids this.page, which throws if the tab closed midway.
    const gate = new FrameGate<StreamFrame>(
      fps,
      ({ ack, ...f }) => {
        const sent = s.send({
          type: "live_view.frame",
          agentId: s.agent.id,
          ...f,
          url: (s.pages[s.active] ?? s.pages[0])?.url,
        });
        if (ack === undefined || !s.stream) return;
        if (sent) this.ackWhenDrained(s, s.stream, ack);
        else s.stream.unsent = ack;
      },
      undefined,
      // Ack dropped/replaced frames immediately so Chrome screencast never stalls.
      ({ ack }) => {
        if (ack !== undefined)
          void s.cdp.send("Page.screencastFrameAck", { sessionId: ack }, sessionId).catch(() => {});
      },
    );
    const stream = { fps, sessionId, gate };
    s.stream = stream;
    if (s.asking.length > 0) this.showDialog(s);
    await s.cdp.send(
      "Page.startScreencast",
      {
        format: "jpeg",
        quality: fps > 5 ? 60 : 50,
        maxWidth: VIEWPORT.width,
        maxHeight: VIEWPORT.height,
        maxFramesInFlight: 1,
        sendLastFrame: true,
      },
      sessionId,
    );
    if (s.stream !== stream) {
      if (s.stream?.sessionId !== sessionId)
        await s.cdp.send("Page.stopScreencast", {}, sessionId).catch(() => {});
      return { streaming: !!s.stream };
    }
    void s.cdp
      .send<{ data: string }>(
        "Page.captureScreenshot",
        { format: "jpeg", quality: 50 },
        sessionId,
        SHOT_TIMEOUT_MS,
      )
      .then(({ data }) => {
        if (data && s.stream === stream) gate.first({ data, width: VIEWPORT.width, height: VIEWPORT.height });
      })
      .catch(() => {});
    return { streaming: true, fps };
  }

  private ackWhenDrained(s: Session, stream: NonNullable<Session["stream"]>, ack: number) {
    if (s.stream !== stream) return;
    if ((this.opts.backlog?.() ?? 0) > 0) {
      setTimeout(() => this.ackWhenDrained(s, stream, ack), ACK_RETRY_MS);
      return;
    }
    void s.cdp.send("Page.screencastFrameAck", { sessionId: ack }, stream.sessionId).catch(() => {});
  }

  private async stopStream(s: Session, reason: "stopped" | "closed" | "error") {
    const st = s.stream;
    s.stream = null;
    st?.gate.stop();
    if (st) await s.cdp.send("Page.stopScreencast", {}, st.sessionId).catch(() => {});
    s.send({ type: "live_view.stream_ended", agentId: s.agent.id, reason });
  }

  private async input(key: string, args: OpArgs<"live_view.input">) {
    const s = this.sessions.get(key);
    if (!s) throw new RunnerError("browser_not_running", "The browser is not open");
    if (s.policy.driver !== "person") return { applied: 0 };
    const sid = this.page(s).sessionId;
    let applied = 0;
    for (const raw of args.events) {
      const parsed = inputEvent.safeParse(raw);
      if (!parsed.success) continue;
      const e = parsed.data;
      if (e.type === "navigate") {
        const url = /^https?:\/\//i.test(e.url) ? e.url : `https://${e.url}`;
        if (siteAccess(policyOf(s), url).kind !== "blocked")
          await s.cdp.send("Page.navigate", { url }, sid).catch(() => {});
      } else if (e.type === "dialog") {
        const d = s.asking.find((x) => x.id === e.id);
        if (!d) continue;
        s.asking = s.asking.filter((x) => x !== d);
        await s.cdp
          .send(
            "Page.handleJavaScriptDialog",
            {
              accept: e.accept,
              ...(d.type === "prompt" && e.accept ? { promptText: e.promptText ?? "" } : {}),
            },
            d.sessionId,
          )
          .catch(() => {});
        this.showDialog(s);
      } else if (e.type === "mouse") {
        const type =
          e.action === "move" ? "mouseMoved" : e.action === "down" ? "mousePressed" : "mouseReleased";
        const held = e.buttons ?? 0;
        // CDP requires held button mask while moving to drag (select, sliders, maps).
        const moving = held & 1 ? "left" : held & 2 ? "right" : held & 4 ? "middle" : "none";
        await s.cdp.send(
          "Input.dispatchMouseEvent",
          {
            type,
            x: e.x,
            y: e.y,
            button: e.action === "move" ? moving : (e.button ?? "left"),
            ...(e.buttons !== undefined ? { buttons: e.buttons } : {}),
            clickCount: e.clickCount ?? 1,
            modifiers: localModifiers(e.modifiers),
          },
          sid,
        );
      } else if (e.type === "wheel") {
        await s.cdp.send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseWheel",
            x: e.x,
            y: e.y,
            deltaX: e.dx,
            deltaY: e.dy,
            modifiers: localModifiers(e.modifiers),
          },
          sid,
        );
      } else if (e.type === "touch") {
        const open = e.action === "start" || e.action === "move";
        if (open && e.points.length === 0) continue;
        await s.cdp.send(
          "Input.dispatchTouchEvent",
          {
            type: TOUCH[e.action],
            touchPoints: open
              ? e.points.map((p) => ({ x: p.x, y: p.y, ...(p.id !== undefined ? { id: p.id } : {}) }))
              : [],
            modifiers: localModifiers(e.modifiers),
          },
          sid,
        );
      } else if (e.type === "key") {
        const k = KEYS[e.key];
        const vk = k?.vk ?? virtualKey(e.key);
        await s.cdp.send(
          "Input.dispatchKeyEvent",
          {
            type: e.action === "up" ? "keyUp" : e.text ? "keyDown" : "rawKeyDown",
            key: e.key,
            code: e.code ?? k?.code ?? "",
            ...(vk ? { windowsVirtualKeyCode: vk } : {}),
            ...(e.action === "down" && e.text ? { text: e.text } : {}),
            modifiers: localModifiers(e.modifiers),
          },
          sid,
        );
      } else await s.cdp.send("Input.insertText", { text: e.text }, sid);
      applied++;
    }
    return { applied };
  }
}
