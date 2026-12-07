// The agent's browser on the environment's Chrome/Chromium, through the DevTools protocol (CDP).
// Each agent has its own headless Chrome, with a persistent profile in the runner folder (the login
// the person did through the browser request keeps working). The elements get numbers in `read`: the page's,
// with its open shadow roots, and those of the iframes the agent may read. The actions take that number or a
// CSS selector of the page.
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import {
  ACTION_NEEDS,
  actionAllowed,
  type BrowserPolicy,
  blockMessage,
  type ElementFacts,
  type SiteVerdict,
  sensitiveCategory,
  siteAccess,
} from "@vanr/engine/browser-policy";
import type {
  BlockedLoad,
  BrowserActResult,
  BrowserInspectResult,
  OpArgs,
  RunnerFrame,
  RunnerOp,
} from "@vanr/engine/runner-protocol";
import { z } from "zod";
import { type Access, agentDir, type Principal, RunnerError, scopeKey } from "./access";
import type { BrowserDriver } from "./browser";
import { Cdp, CdpTimeout, sleep, within } from "./cdp-connection";
import { ensureDir } from "./config";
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

const VIEWPORT = { width: 1280, height: 800 };
/** Chrome only returns the screenshot after drawing a frame; a tab that does not draw does not hang the op. */
const SHOT_TIMEOUT_MS = 5000;

/** Only documents (page and iframes) stop at Fetch: that is where the origin rule applies. */
const DOCUMENTS = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }];
const BLOCKED_MAX = 10;
const DIALOGS_MAX = 5;
const DIALOG_TYPES = new Set(["alert", "confirm", "prompt", "beforeunload"]);
/** Over this many bytes waiting on the server's socket, the frame's ack waits (the network can't keep up). */
const ACK_RETRY_MS = 50;
const TOUCH = { start: "touchStart", move: "touchMove", end: "touchEnd", cancel: "touchCancel" } as const;
/**
 * A watcher's Cmd on a Mac becomes Ctrl on an agent's computer that isn't a Mac: Cmd+A, Cmd+C and Cmd+Z do
 * what the person expects. Alt=1, Ctrl=2, Meta=4, Shift=8.
 */
export function localModifiers(m: number | undefined, platform: string = process.platform): number {
  const mods = m ?? 0;
  return platform !== "darwin" && mods & 4 ? (mods & ~4) | 2 : mods;
}
/** Windows key code for a letter or digit (Chrome needs it for a shortcut such as Ctrl+A). */
const virtualKey = (key: string): number | undefined =>
  /^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : undefined;
/** An action that does not come back (a page in a loop, a dialog nobody answered) releases the browser after this. */
const OP_TIMEOUT_MS = 55_000;
/** A cold Chrome on a busy machine (a CI runner, a small VPS) takes well over 20 s to open its DevTools. */
const LAUNCH_TIMEOUT_MS = 45_000;
/** How long a canceled op waits for Chrome to confirm it stopped the load before it answers. */
const STOP_WAIT_MS = 2000;
const SETTLE_TRY_MS = 1000;
const ELEMENTS_MAX = 300;
/** A frame of another process that does not answer is left out, instead of holding the page's read or click. */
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
  /** The tab already showed a document of its own (a new tab opened by the page starts with none). */
  shown: boolean;
}

/** CDP session of a tab or of a cross-origin iframe, with Fetch on. */
interface Frame {
  targetId: string;
  /** Tab: the main frame has the target id. Iframe: everything in it is a subframe. */
  kind: "page" | "iframe";
}

interface FrameTree {
  frame: { id: string; parentId?: string; loaderId: string; url: string; urlFragment?: string };
  childFrames?: FrameTree[];
}

const urlOf = ({ url, urlFragment = "" }: FrameTree["frame"]) => url + urlFragment;

/** Chrome's answer about a tab or a frame that closed, or moved on, with the command on the way. */
const ifClosed = (err: unknown) => {
  const gone = /^(Session with given id not found|Inspected target navigated or closed)/;
  if (err instanceof Error && gone.test(err.message)) return null;
  throw err;
};

/** A document, by its frame and the CDP session that reaches it. */
interface At {
  sessionId: string;
  frameId: string;
}

/** A document of the active tab the agent may read: the page or, with `parent`, an iframe under its own origin's rule. */
interface Doc extends At {
  loaderId: string;
  /** Where the frame is; `url` is whose rule applies, with the frame's own fragment (a srcdoc has its parent's). */
  address: string;
  url: string;
  site: SiteVerdict;
  parent: Doc | null;
}

/**
 * An element the last `read` numbered. Chrome repeats node ids from one process to another, so the id only holds
 * with the document it came from.
 */
interface Ref extends At {
  loaderId: string;
  backendNodeId: number;
}

/** A result with the numbers it gives; they only count once the agent gets the result. */
type Read = BrowserActResult & { refs?: Ref[] };

/**
 * On an op's result: what the runner does once the result frame was written to the server's socket, and only
 * then (the client calls it). A result that never goes out (the socket closed, the frame did not validate)
 * leaves it uncalled.
 */
export const ON_SENT = Symbol("vanr.onSent");

/** The hook a result carries for when it goes out, if any. */
export function sentHook(data: unknown): (() => void) | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const hook = (data as { [ON_SENT]?: unknown })[ON_SENT];
  return typeof hook === "function" ? (hook as () => void) : undefined;
}

/** The element of an action, in the runner's isolated world of its document. */
interface Target {
  doc: Doc;
  objectId: string;
}

/** The tab's own document, around an iframe's. */
const rootOf = (doc: Doc): Doc => (doc.parent ? rootOf(doc.parent) : doc);

/** How many documents up a srcdoc or blank iframe inherits its address from, all of its own origin. */
const inherits = (doc?: Doc): number =>
  doc?.parent && /^about:/i.test(doc.address) ? 1 + inherits(doc.parent) : 0;

interface Point {
  x: number;
  y: number;
}

/** A click point: in the element's document, in the viewport its session draws, and in the tab, where the mouse goes. */
interface Spot {
  own: Point;
  drawn: Point;
  tab: Point;
  /** The frames of other processes the mouse goes through: each must be what is at the point, in its parent. */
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
  /** The screencast frame's id: its ack goes out only after the frame went to the server (`ackWhenDrained`). */
  ack?: number;
}

type DialogType = "alert" | "confirm" | "prompt" | "beforeunload";

/** A native dialog waiting for the person who drives to answer through the live view. */
interface PendingDialog {
  /** The person's answer names the dialog it answers: with two tabs, each can have its own. */
  id: string;
  type: DialogType;
  message: string;
  defaultPrompt?: string;
  sessionId: string | undefined;
  /** The dialog page's site: from a sensitive site, the agent doesn't get the text. */
  host: string;
}

let dialogSeq = 0;
let readSeq = 0;
let groupSeq = 0;

interface Session {
  agent: Principal;
  /** Opened by a person's live view before any agent action: an agent of another scope may take its place. */
  watchOnly?: boolean;
  proc: ChildProcess;
  cdp: Cdp;
  pages: Page[];
  active: number;
  /** `unsent`: the ack of a frame the socket refused, sent when the server starts the stream again. */
  stream: { fps: number; sessionId: string; gate: FrameGate<StreamFrame>; unsent?: number } | null;
  /** The server's watch that started the stream last (`live_view.start`'s `view`). */
  view: number;
  send: (frame: RunnerFrame) => boolean;
  lock: Promise<unknown>;
  /**
   * Who drives now, by the server's last notice (`browser.policy`, the stream and the agent's
   * action while it drives). The person's mouse and keyboard only get through with `driver: person` here.
   */
  policy: BrowserPolicy;
  /** Policy of the agent's action in progress: it applies in place of the one above until the action ends (`policyOf`). */
  op: BrowserPolicy | null;
  guard: NetGuard;
  frames: Map<string, Frame>;
  /** What the last `read` that reached the agent numbered, in order: element 1 is the first. */
  refs: Ref[];
  /** The read whose numbers `refs` holds; an older one that goes out late does not replace newer numbers. */
  refsSeq: number;
  /** The remote objects of the op in progress: one group, released in each session that got some when it ends. */
  group: { name: string; sessions: Set<string> } | null;
  /** What was blocked since the last answer to the agent (including between one action and the next). */
  blocked: BlockedLoad[];
  /** Dialogs the page opened since the last answer to the agent. */
  dialogs: { type: string; message: string }[];
  /**
   * Dialogs open while a person drives, in order: they see the first and answer it by its id. Each tab has
   * at most one.
   */
  asking: PendingDialog[];
  /** The signal of the op in progress (its request's); `null` between ops. */
  signal: AbortSignal | null;
  /** The work of aborted ops still settling: no command that acts on the page goes meanwhile. */
  unwinding: Set<Promise<void>>;
}

/**
 * The commands that act on the page: once the op's request is aborted, none of them goes (the next step of an
 * action does not happen). Reading, the network rule (Fetch) and stopping the load still go.
 */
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
/** How long a new op waits for an aborted one to finish unwinding. */
const UNWIND_WAIT_MS = 15_000;

/**
 * Runs an op of the browser under its request's signal. Invariant: once the request is aborted, the op counts
 * as aborted until all of its work has settled, not only until it answers: no command that acts on the page
 * goes after the abort (the guard on each command, while the op is unwinding), the load in progress is
 * stopped (`Page.stopLoading` still goes) and no result comes back. The next op waits for an aborted one to
 * finish unwinding before it begins. What the browser already got (a click already dispatched, a page
 * already loaded) is not undone. `timeoutMs` aborts pending effects and rejects with `timeout`.
 */
async function underSignal<T>(
  s: Session,
  signal: AbortSignal | undefined,
  page: string | undefined,
  work: () => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  if (signal?.aborted) throw canceled();
  if (s.unwinding.size) {
    // Waiting for an aborted op to unwind, this op answers its own abort at once.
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
  // The op's own work, however long it takes after its answer: the signal stays on until it settles.
  const unwind = inner.then(
    () => {},
    () => {},
  );
  void unwind.then(() => {
    if (s.signal === signal) s.signal = null;
  });
  // Once the abort starts, the op answers only after Chrome confirmed it stopped the load (a response that
  // comes after it no longer commits), and with the abort's own reason, even if the work settles first.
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

/**
 * The rule that applies now. During an agent action, the agent's, even if the person takes over midway:
 * the page the action opened does not start counting as if the person had opened it.
 */
const policyOf = (s: Session): BrowserPolicy => s.op ?? s.policy;

/** The URL of a sensitive site goes to the model with only the origin (path and query may carry the person's data). */
const forModel = (url: string): string => {
  try {
    const u = new URL(url);
    return sensitiveCategory(u.hostname) ? `${u.origin}/` : url;
  } catch {
    return url;
  }
};

/** Alt=1, Ctrl=2, Meta/Cmd=4, Shift=8, as in CDP. */
const modifiers = z.number().int().min(0).max(15).optional();
const inputEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("mouse"),
    action: z.enum(["move", "down", "up"]),
    x: z.number(),
    y: z.number(),
    button: z.enum(["left", "right", "middle"]).optional(),
    /** Buttons held (left=1, right=2, middle=4): moving with a button held drags. */
    buttons: z.number().int().min(0).max(7).optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
    modifiers,
  }),
  z.object({
    type: z.literal("wheel"),
    x: z.number(),
    y: z.number(),
    dx: z.number().default(0),
    dy: z.number(),
    modifiers,
  }),
  z.object({
    type: z.literal("key"),
    action: z.enum(["down", "up"]),
    key: z.string().max(40),
    code: z.string().max(40).optional(),
    text: z.string().max(4).optional(),
    modifiers,
  }),
  /** A phone's or tablet's touch: end and cancel go without points, as CDP asks. */
  z.object({
    type: z.literal("touch"),
    action: z.enum(["start", "move", "end", "cancel"]),
    points: z
      .array(z.object({ x: z.number(), y: z.number(), id: z.number().int().min(0).max(31).optional() }))
      .max(5)
      .default([]),
    modifiers,
  }),
  /** The person's answer to the open native dialog (alert, confirm, prompt, leave warning). */
  z.object({
    type: z.literal("dialog"),
    id: z.string().min(1).max(64),
    accept: z.boolean(),
    promptText: z.string().max(2000).optional(),
  }),
  z.object({ type: z.literal("text"), text: z.string().max(2000) }),
  /** Address bar of whoever took over control (it goes through the same origin rule and the proxy). */
  z.object({ type: z.literal("navigate"), url: z.string().max(4000) }),
]);

const hostOf = (url: string) => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

type InspectAction = OpArgs<"browser.inspect">["action"];
type Action = OpArgs<"browser.act">["action"];

/** Actions on an element; the others act on the page or on the focus. */
const ON_ELEMENT: ReadonlySet<Action> = new Set([
  "click",
  "fill",
  "type_secret",
  "select",
  "check",
  "upload",
]);
/** What the agent does inside an iframe. Text, files and secrets only go to the page itself. */
const IN_FRAME: ReadonlySet<Action> = new Set(["click", "select", "check"]);
const FRAME_LIMIT =
  "Inside an embedded frame you can only click, check and select. Open the frame's page with browser_navigate to do the rest.";
const REF = /^@?(\d+)$/;

const missing = (selector: string | undefined) =>
  new RunnerError("not_found", `No element ${selector} on the page; call browser_read again`);

const targetInfo = z.object({ targetId: z.string(), type: z.string(), url: z.string(), title: z.string() });
const maybeString = z.string().optional().catch(undefined);

/**
 * The Chrome events the runner reads, with the fields it reads. A frame of the live view is checked as a
 * whole too: `data` is only checked to be a string (the JPEG is not decoded here).
 */
const CDP_EVENTS = {
  "Fetch.requestPaused": z.object({
    requestId: z.string(),
    request: z.object({ url: z.string() }),
    frameId: z.string().optional(),
  }),
  "Page.javascriptDialogOpening": z.object({
    type: maybeString,
    url: maybeString,
    message: maybeString,
    defaultPrompt: maybeString,
  }),
  "Target.attachedToTarget": z.object({
    sessionId: z.string(),
    targetInfo,
    waitingForDebugger: z.boolean().optional().catch(undefined),
  }),
  "Target.detachedFromTarget": z.object({ sessionId: z.string() }),
  "Target.targetDestroyed": z.object({ targetId: z.string() }),
  "Target.targetInfoChanged": z.object({ targetInfo: targetInfo.omit({ type: true }) }),
  "Page.frameNavigated": z.object({ frame: z.object({ id: z.string(), parentId: z.string().optional() }) }),
  "Page.screencastFrame": z.object({
    sessionId: z.number(),
    data: z.string(),
    metadata: z.object({ deviceWidth: z.number(), deviceHeight: z.number() }),
  }),
} as const;

const personDriving = () => new RunnerError("person_driving", "A person has control of this browser");

/**
 * The person's and the server's control of a browser, sent without a scope: a close by a person, the site rules
 * and who drives (`browser.policy`) and the live view.
 */
function isControl(op: RunnerOp, args: unknown, agent: Principal): boolean {
  if (op === "browser.close") return (args as OpArgs<"browser.close">).driver !== "agent";
  return !agent.scope && (op === "browser.policy" || op.startsWith("live_view."));
}

/** The agent's browser is open in another scope (a sector, or outside one): this request does not touch it. */
function sameScope(open: Principal, asked: Principal) {
  if (scopeKey(open.scope) !== scopeKey(asked.scope))
    throw new RunnerError("not_allowed", "Your browser is open for another sector; close it there first");
}

export interface CdpBrowserOptions {
  chrome: string;
  home: string;
  access: Access;
  secrets: SecretStore;
  headless?: boolean;
  /** Without Chrome's sandbox. Only by explicit choice (a Linux that blocks namespaces, a container). */
  noSandbox?: boolean;
  /** Tests: name resolver of the proxy, to point test names at local addresses. */
  resolve?: (host: string) => Promise<string[]>;
  /** Tests: accepts the self-signed certificate of the https test pages. */
  insecureTls?: boolean;
  /** Tests: a shorter deadline for an action that does not come back. */
  opTimeoutMs?: number;
  /** Tests: told of each block when it is noted (a signal that it happened, instead of a wait). */
  onBlocked?: (agentId: string, load: BlockedLoad) => void;
  /**
   * Bytes waiting on the server's socket. Until they are all written, the frame's ack waits: Chrome stops
   * producing frames instead of a queue growing on a slow network, and the next frame is the latest.
   */
  backlog?: () => number;
}

export class CdpBrowser implements BrowserDriver {
  private readonly sessions = new Map<string, Session>();
  /** Chrome starting: whoever asks for the session meanwhile waits for the same one, instead of opening another on the same profile. */
  private readonly starting = new Map<string, Promise<Session>>();
  /** Who is launching each browser in `starting`: its scope counts before the session exists. */
  private readonly launching = new Map<string, Principal>();
  /** Agents whose browser is launching for a person's live view only (see `Session.watchOnly`). */
  private readonly watching = new Set<string>();
  private closing = false;

  constructor(private readonly opts: CdpBrowserOptions) {}

  async handle(
    op: RunnerOp,
    agent: Principal,
    args: unknown,
    send: (frame: RunnerFrame) => boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) throw canceled();
    // One browser per agent, bound to the scope that opened it: a request from another sector neither drives it
    // nor reads it. The person's and the server's control (a close by a person, the site rules and who drives,
    // the live view, all sent without a scope) reaches it from anywhere.
    let open = this.sessions.get(agent.id)?.agent ?? this.launching.get(agent.id);
    const control = isControl(op, args, agent);
    // A browser a person's live view opened, with no person driving it, gives way to the agent's action of
    // another scope instead of keeping that scope out.
    if (
      (op === "browser.open" || op === "browser.act") &&
      open &&
      scopeKey(open.scope) !== scopeKey(agent.scope)
    ) {
      if (this.watchedOnly(agent.id)) {
        await this.closeSession(agent.id, "closed", signal);
        open = this.sessions.get(agent.id)?.agent ?? this.launching.get(agent.id);
      }
    }
    if (open && !control) sameScope(open, agent);
    switch (op) {
      case "browser.close": {
        // The agent does not close a browser a person took over; the person (without `driver`) closes it.
        const by = (args as OpArgs<"browser.close">).driver;
        if (by === "agent" && this.sessions.get(agent.id)?.policy.driver === "person") throw personDriving();
        await this.closeSession(agent.id, "closed", signal);
        return { closed: true };
      }
      case "live_view.stop": {
        const s = this.sessions.get(agent.id);
        const { view } = args as OpArgs<"live_view.stop">;
        // A stop for an older watch came after the next one started: that one keeps streaming.
        if (s?.stream && (view === undefined || view >= s.view)) await this.stopStream(s, "stopped");
        return { streaming: !!s?.stream };
      }
      case "browser.policy": {
        const s = this.sessions.get(agent.id);
        if (s) this.setPolicy(s, (args as OpArgs<"browser.policy">).policy);
        return { applied: !!s };
      }
      case "live_view.input": {
        const s = this.sessions.get(agent.id);
        return s
          ? underSignal(s, signal, this.page(s).sessionId, () =>
              this.input(agent, args as OpArgs<"live_view.input">),
            )
          : this.input(agent, args as OpArgs<"live_view.input">);
      }
      case "live_view.start": {
        const a = args as OpArgs<"live_view.start">;
        const watch = control && !this.sessions.has(agent.id) && !this.starting.has(agent.id);
        if (watch) this.watching.add(agent.id);
        let s: Session;
        try {
          s = await this.session(agent, send, a.policy, control);
        } finally {
          if (watch) this.watching.delete(agent.id);
        }
        if (watch) s.watchOnly = true;
        // Aborted while the browser started: the stream does not start (the browser stays open).
        if (signal?.aborted) throw canceled();
        if (a.view !== undefined) s.view = a.view;
        this.setPolicy(s, a.policy);
        return this.startStream(s, a.fps);
      }
      case "browser.inspect": {
        const a = args as OpArgs<"browser.inspect">;
        const s = this.sessions.get(agent.id);
        if (!s) throw new RunnerError("not_found", "Your browser is not open; call browser_navigate first");
        const run = s.lock.then(async () => {
          if (s.policy.driver === "person") throw personDriving();
          const r = await underSignal(
            s,
            signal,
            this.page(s).sessionId,
            () => this.holding(s, () => this.inspect(s, a)),
            this.opts.opTimeoutMs ?? OP_TIMEOUT_MS,
          );
          return r;
        });
        s.lock = run.catch(() => {});
        return run;
      }
      case "browser.open":
      case "browser.act": {
        const a = args as OpArgs<"browser.open"> | OpArgs<"browser.act">;
        const policy: BrowserPolicy = { ...a.policy, driver: "agent" };
        const s = await this.session(agent, send, policy);
        const run = s.lock.then(async () => {
          // Aborted while the browser started or another action ran: this one does not begin.
          if (signal?.aborted) throw canceled();
          // The person took over after the server checked: the action does not happen (the server waits for them to hand it back).
          if (s.policy.driver === "person") throw personDriving();
          // The secrets and folders this action may use are this request's (a sector narrowed since the launch
          // narrows the open browser too).
          s.agent = agent;
          s.watchOnly = false;
          this.setPolicy(s, policy);

          const work = () =>
            this.holding(s, async () => {
              s.op = policy;
              s.blocked = s.blocked.map((b) => ({ ...b, before: true }));
              try {
                return await (op === "browser.open"
                  ? this.open(s, (a as OpArgs<"browser.open">).url)
                  : this.act(s, a as OpArgs<"browser.act">));
              } finally {
                s.op = null;
              }
            });
          const { refs, ...r } = await underSignal<Read>(
            s,
            signal,
            this.page(s).sessionId,
            work,
            this.opts.opTimeoutMs ?? OP_TIMEOUT_MS,
          );
          const out = await this.forAgent(s, await this.withEvidence(s, r));
          if (!refs) return out;
          // The numbers count from when the agent can have them: the client calls this once the result went
          // out. Until then (and for good, if it never goes), a number resolves against the read the agent has.
          const seq = ++readSeq;
          const commit = () => {
            if (signal?.aborted || this.sessions.get(agent.id) !== s || seq < s.refsSeq) return;
            s.refs = refs;
            s.refsSeq = seq;
          };
          return Object.assign(out, { [ON_SENT]: commit });
        });
        s.lock = run.catch(() => {});
        return run;
      }
      default:
        throw new RunnerError("bad_request", `Unknown browser op ${op}`);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const id of new Set([...this.sessions.keys(), ...this.starting.keys()]))
      await this.closeSession(id, "closed");
  }

  /**
   * Runs an op's work with its own object group: the elements, hits and focus it resolves are remote objects
   * that hold their nodes alive in the page (removed ones too). They are released in every session that got
   * some when the work ends, however it ends (an error, a cancel, a timeout that the work outlives).
   */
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

  /** The op's object group for what is resolved in that session (none outside an op). */
  private held(s: Session, sessionId: string): { objectGroup?: string } {
    if (!s.group) return {};
    s.group.sessions.add(sessionId);
    return { objectGroup: s.group.name };
  }

  /**
   * What the model reads: without the value of any secret (neither encoded in the URL, nor with the spaces
   * collapsed by the page text) and, from a sensitive site, only the origin of the URL.
   */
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

  /** What was blocked during the action and the page thumbnail for the per-step log. */
  private async withEvidence(s: Session, r: BrowserActResult): Promise<BrowserActResult> {
    // This action's first: the cap cuts what the page tried before, not what the action ran into.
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

  /** Screen thumbnail (half size). A page the agent may not see (a sensitive site) gets none. */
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

  // ---- session (one Chrome per agent) ----

  // The agent opens the page and someone starts watching at the same time: both operations arrive
  // before Chrome finishes starting and need the same session.
  private async session(
    agent: Principal,
    send: (frame: RunnerFrame) => boolean,
    policy: BrowserPolicy,
    control = false,
  ): Promise<Session> {
    if (this.closing) throw canceled();
    const live = this.sessions.get(agent.id);
    if (live && !live.cdp.closed) {
      if (!control) sameScope(live.agent, agent);
      live.send = send;
      return live;
    }
    let start = this.starting.get(agent.id);
    if (!start) {
      start = this.launch(agent, send, policy).finally(() => {
        this.starting.delete(agent.id);
        this.launching.delete(agent.id);
      });
      this.starting.set(agent.id, start);
      this.launching.set(agent.id, agent);
    }
    const s = await start;
    if (this.closing) throw canceled();
    if (!control) sameScope(s.agent, agent);
    s.send = send;
    return s;
  }

  private async launch(
    agent: Principal,
    send: (frame: RunnerFrame) => boolean,
    policy: BrowserPolicy,
  ): Promise<Session> {
    const profile = join(this.opts.home, "browser", agentDir(agent));
    ensureDir(profile);
    // The proxy reads the session policy on each connection; before the session exists, the one that asked for Chrome.
    let ref: Session | null = null;
    const guard = await startNetGuard({
      ranges: () => (ref ? policyOf(ref) : policy).privateRanges,
      resolve: this.opts.resolve,
      onBlock: (b) => {
        if (ref) this.netBlocked(ref, b);
      },
    });
    const flags = [
      this.opts.headless === false ? "" : "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--mute-audio",
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      // Every connection through the proxy, including localhost (which Chrome skips by default); no name
      // resolved by Chrome (if something escapes the proxy, it does not find the target); WebRTC without direct UDP;
      // no QUIC, which Alt-Svc would open outside the proxy.
      `--proxy-server=http://127.0.0.1:${guard.port}`,
      "--proxy-bypass-list=<-loopback>",
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-quic",
      ...(this.opts.insecureTls ? ["--ignore-certificate-errors"] : []),
      ...(this.opts.noSandbox || process.getuid?.() === 0 ? ["--no-sandbox"] : []),
      "about:blank",
    ].filter(Boolean);
    const proc = spawn(this.opts.chrome, flags, { stdio: ["ignore", "ignore", "pipe"] });
    let cdp: Cdp | null = null;
    try {
      const url = await new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(
          () => reject(new RunnerError("browser_not_running", "The browser did not start")),
          LAUNCH_TIMEOUT_MS,
        );
        proc.stderr?.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
          if (m?.[1]) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
        proc.on("exit", () => {
          clearTimeout(timer);
          const fatal = /FATAL:[^\]]*\]\s*([^\n]{0,200})/.exec(buf)?.[1];
          reject(
            new RunnerError(
              "browser_not_running",
              `The browser closed while starting${fatal ? `: ${fatal}` : ""}`,
            ),
          );
        });
      });
      cdp = await Cdp.connect(url);
      const s: Session = {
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
        guard.close();
        if (this.sessions.get(agent.id) !== s) return;
        this.sessions.delete(agent.id);
        const st = s.stream;
        s.stream = null;
        st?.gate.stop();
        if (st) s.send({ type: "live_view.stream_ended", agentId: agent.id, reason: "error" });
      });
      cdp.on((method, params, sessionId) => this.onEvent(s, method, params, sessionId));
      await cdp.send("Target.setDiscoverTargets", { discover: true });
      // A new tab (target=_blank, window.open) and a cross-origin iframe are born paused until Fetch
      // is on in them: the first navigation already goes through the origin rule.
      await cdp.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "page" }, { exclude: true }],
      });
      await this.firstPage(s);
      // It only enters the list with the tab ready: before that, whoever arrives waits in `starting`.
      this.sessions.set(agent.id, s);
      return s;
    } catch (err) {
      // Started halfway (no DevTools, no tab): outside `sessions` nobody would close this Chrome,
      // and it would hold the profile for the next start.
      cdp?.close();
      guard.close();
      proc.kill("SIGKILL");
      throw err;
    }
  }

  /** Waits for the tab that already exists to arrive through auto-attach; with none, opens one. */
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

  /**
   * An attached tab or iframe. Fetch goes on before anything else and only then the target proceeds: one that could not
   * turn Fetch on is closed, instead of navigating without a rule.
   */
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
      // A new tab opened by the page after startup: it becomes the active one, as in a browser.
      if (page && this.sessions.get(s.agent.id) === s) await this.activate(s, s.pages.indexOf(page));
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

  /** Before a document request goes out: the origin rule decides. */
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
    // An iframe of a site outside the list loads (the agent neither reads it nor acts inside it); sensitive,
    // private network and an odd scheme, not even in an iframe.
    const block = site.kind === "blocked" && (main || site.reason !== "not_allowed");
    if (block)
      this.noteBlocked(s, { url, reason: site.reason, ...(site.category ? { detail: site.category } : {}) });
    // A tab that already shows a page: `Aborted` cancels the navigation and it stays where it was. A tab that
    // has not shown anything yet (the page's new tab, Chrome's first one) and an iframe: `BlockedByClient`
    // puts up the error page; a tab with no document does not even draw and its screenshot never comes back.
    void s.cdp
      .send(
        block ? "Fetch.failRequest" : "Fetch.continueRequest",
        block ? { requestId, errorReason: shown ? "Aborted" : "BlockedByClient" } : { requestId },
        sessionId,
      )
      .catch(() => {});
  }

  private netBlocked(s: Session, b: NetBlock) {
    // A name that does not resolve is not a rule block (and Chrome makes background requests all the time).
    if (b.kind === "unresolved") return;
    const host = b.host.includes(":") && !b.host.startsWith("[") ? `[${b.host}]` : b.host;
    this.noteBlocked(s, { url: `${host}:${b.port}`, reason: "private_network", detail: b.kind });
  }

  /**
   * Keeps the block for the op's answer, without repeating (Chrome tries the same target again). What
   * came before the action does not count: the action that runs into the same target has its own block.
   */
  private noteBlocked(s: Session, b: BlockedLoad) {
    const now = s.blocked.filter((o) => !o.before);
    if (now.length >= BLOCKED_MAX) return;
    if (now.some((o) => o.url === b.url && o.reason === b.reason)) return;
    s.blocked.push(b);
    this.opts.onBlocked?.(s.agent.id, b);
  }

  /**
   * A native dialog (alert, confirm, prompt, leave warning): the page stops until someone answers, and with it
   * every following action. With a person driving, they answer it through the live view: they see the whole
   * page, sensitive site included, so they see the whole text. With the agent driving, the runner answers
   * right away (`answerForAgent`).
   */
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

  /** Shows whoever watches the first dialog in the queue, or none. */
  private showDialog(s: Session) {
    // A closing Chrome still reports dialogs after its stream ended: they no longer go out.
    if (this.sessions.get(s.agent.id) !== s) return;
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

  /** That tab's dialog closed (answered, tab closed, the page moved on): it leaves the queue. */
  private dropDialogs(s: Session, sessionId: string | undefined) {
    const head = s.asking[0];
    s.asking = s.asking.filter((d) => d.sessionId !== sessionId);
    if (s.asking[0] !== head) this.showDialog(s);
  }

  /**
   * The runner's answer while the agent drives: it accepts the alert and the leave warning, cancels confirm
   * and prompt (the agent does not confirm what it did not see) and tells the agent what the dialog said.
   */
  private answerForAgent(s: Session, type: string, message: string, sessionId: string | undefined) {
    void s.cdp
      .send("Page.handleJavaScriptDialog", { accept: type === "alert" || type === "beforeunload" }, sessionId)
      .catch(() => {});
    if (s.dialogs.length >= DIALOGS_MAX) return;
    s.dialogs.push({ type, message: message.slice(0, 300) });
  }

  /**
   * Who drives changed. The person handed back (or the request expired) with a dialog open: the runner
   * answers it as it would for the agent, or the page would sit waiting for someone who already left.
   */
  private setPolicy(s: Session, policy: BrowserPolicy) {
    s.policy = policy;
    if (s.asking.length === 0 || policy.driver === "person") return;
    const left = s.asking;
    s.asking = [];
    this.showDialog(s);
    for (const d of left)
      this.answerForAgent(s, d.type, sensitiveCategory(d.host) ? "" : d.message, d.sessionId);
  }

  private onEvent(
    s: Session,
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
  ) {
    switch (method) {
      case "Fetch.requestPaused": {
        // An invalid one stays paused: the request never goes out without the origin rule.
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

  /** The active tab; with a session, it must still be that one. */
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
    if (wasStreaming) await this.startStream(s, wasStreaming.fps, true);
  }

  /** The agent's browser was opened only for a person to watch, and no person is driving it. */
  private watchedOnly(agentId: string): boolean {
    const s = this.sessions.get(agentId);
    if (s) return s.watchOnly === true && s.policy.driver !== "person";
    return this.starting.has(agentId) && this.watching.has(agentId);
  }

  private async closeSession(agentId: string, reason: "closed" | "error", signal?: AbortSignal) {
    // Closing while Chrome starts: waits for it to start so it really closes.
    await this.starting.get(agentId)?.catch(() => {});
    if (signal?.aborted) throw canceled();
    const s = this.sessions.get(agentId);
    if (!s) return;
    this.sessions.delete(agentId);
    // Frames that still arrive while Chrome closes no longer go out after ended.
    const st = s.stream;
    s.stream = null;
    st?.gate.stop();
    if (st) s.send({ type: "live_view.stream_ended", agentId, reason });
    await s.cdp.send("Browser.close").catch(() => {});
    s.cdp.close();
    s.guard.close();
    const killer = setTimeout(() => s.proc.kill("SIGKILL"), 2000);
    s.proc.once("exit", () => clearTimeout(killer));
    s.proc.kill("SIGTERM");
  }

  // ---- page ----

  /** The active tab's own document. */
  private top(s: Session, page = this.page(s)): At {
    return { sessionId: page.sessionId, frameId: page.targetId };
  }

  /**
   * Context of the isolated world in the frame's current document. The runner's scripts run there: the page does not
   * swap `querySelector` or `getBoundingClientRect` to divert a click, nor read what goes through there.
   */
  private async world(s: Session, at: At = this.top(s), timeoutMs?: number): Promise<number> {
    const { executionContextId } = await s.cdp.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      { frameId: at.frameId, worldName: WORLD },
      at.sessionId,
      timeoutMs,
    );
    return executionContextId;
  }

  /** `timeoutMs` bounds each command: one that runs out leaves nothing waiting on Chrome's answer. */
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

  /**
   * A function on an element (`on`) or on the document, with arguments by value or by object: what goes in the
   * arguments does not enter the script text.
   */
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
      // Chrome loses the answer now and then while the page's iframes change process: ask again.
      // Bounded as a whole (the try ends on time) and per command (a lost answer leaves nothing waiting).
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

  /** The page the agent is on and what it may do there. Sensitive: not even the title goes to the model. */
  private async here(s: Session): Promise<{ info: BrowserActResult; site: SiteVerdict }> {
    const info = await this.info(s);
    const site = siteAccess(policyOf(s), info.url);
    if (site.kind === "blocked" && site.reason === "sensitive") info.title = "";
    return { info, site };
  }

  /**
   * The page text only if the agent may read there. Address, title, text and numbers are of one document, at one
   * address; a page that never stops changing its address is given with the last one.
   */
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
          // From the document itself: another tab may be the active one by now.
          info: { ...info, ...(await this.eval<{ url: string; title: string }>(s, ADDRESS, root.doc)) },
        });
        const got = await read().catch(async (err) => {
          // A navigation takes the document's context with it: the next try reads the new one.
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

  // ---- documents and elements ----

  /**
   * The documents the agent may read in the active tab: the page first, then the iframes, each under its own
   * origin's rule and only inside a document that passed. An iframe the rule blocks, one whose origin is not
   * known (a data: URL, a sandboxed frame, an error page) and everything inside them stay out of what the
   * agent sees and of what it acts on.
   */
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
        // The whole check within the frame's time, and each of its commands too (none is left waiting).
        const ms = left();
        const url = await within(this.originUrl(s, at, address, parent, ms), ms).catch(() => undefined);
        const site = url ? siteAccess(policy, url) : null;
        if (!url || !site || site.kind === "blocked") continue;
        const doc: Doc = { ...at, loaderId, address, url, site, parent };
        yield doc;
        queue.push({ doc, tree: kid.tree });
      }
  }

  /** The active tab's own document, with its frames. */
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

  /** The frame still shows the document the rule was checked on: what was taken from it since is that document's. */
  private async still(s: Session, doc: Doc): Promise<FrameTree["frame"] | null> {
    const tree = await this.tree(s, doc.sessionId).catch(ifClosed);
    const frames = tree ? [tree] : [];
    for (const { frame, childFrames } of frames) {
      if (frame.id === doc.frameId) return frame.loaderId === doc.loaderId ? frame : null;
      frames.push(...(childFrames ?? []));
    }
    return null;
  }

  /** The element is still in the document it was taken from; in a frame, its `url` still holds too. */
  private async alive(s: Session, t: Target): Promise<boolean> {
    const here = "function () { return this.isConnected && this.ownerDocument === document; }";
    if (!(await this.call<boolean>(s, t.doc, t.objectId, here).catch(() => false))) return false;
    for (let doc: Doc | null = t.doc; doc; doc = /^about:/i.test(doc.address) ? doc.parent : null) {
      const frame = await this.still(s, doc);
      if (!frame || (t.doc.parent && urlOf(frame) !== doc.address)) return false;
    }
    return true;
  }

  /**
   * The URL whose rule applies to an iframe: its own or, for a srcdoc or blank one of the same origin, the parent's
   * with the iframe's fragment after it.
   */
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

  /** Numbers what the agent can use, document by document, and keeps where each number is. */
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

  /**
   * The controls of one document, in page order, from the accessibility tree: it goes through shadow roots and knows
   * the role of what is not a native control. Only the role and the node come from it (`LIST_FN` says why).
   */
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
      // A page that hides from screen readers what it shows still shows it.
      const maybe =
        n.properties?.some((p) => p.name === "focusable" && p.value.value === true) ||
        n.ignoredReasons?.some((r) => r.name.startsWith("ariaHidden"));
      if (n.backendDOMNodeId && (control || maybe))
        candidates.push({ backendNodeId: n.backendDOMNodeId, role: control ? role : "" });
    }
    const out: { backendNodeId: number; line: string }[] = [];
    const executionContextId = await this.world(s, doc);
    // Its own: a frame that ran out of time still releases its group, while another frame uses the next one.
    const objectGroup = `vanr-read-${++readSeq}`;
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

  /** The node in the document's isolated world; none if it left the document or is of another one. */
  private async resolve(
    s: Session,
    at: At,
    backendNodeId: number,
    how: { executionContextId: number; objectGroup?: string },
  ): Promise<string | undefined> {
    const r = await s.cdp
      .send<{ object: { objectId?: string } }>(
        "DOM.resolveNode",
        // A caller with its own group (a read's list) releases it; the rest go in the op's.
        { backendNodeId, ...(how.objectGroup ? {} : this.held(s, at.sessionId)), ...how },
        at.sessionId,
      )
      .catch(() => null);
    return r?.object.objectId;
  }

  /**
   * The element the agent named: a number of the last `read`, in the same document as then and only while the rule
   * still lets the agent read it, or a CSS selector of the page.
   */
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

  /**
   * Waits for the new document to enter the tab. Without it, the `readyState` read right after navigate may
   * be the old document's (an error page, for example) and the answer would go out with the wrong URL.
   */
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

  /** Scrolls to the element and says where its center is, in its document. */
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

  /** Where the iframe's document starts in the viewport its parent's session draws, and the iframe element. */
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
    // Scaled or turned, a point of the document is somewhere else on the screen: the click would hit another element.
    if (!plain.every((v, i) => Math.abs(v - (model.content[i] ?? Number.NaN)) <= 1))
      throw new RunnerError(
        "not_allowed",
        "That embedded frame is scaled or rotated; you cannot click in it.",
      );
    return { x, y, owner };
  }

  /**
   * The element's click point, when it stands still: scrolling a frame of another process into view also scrolls its
   * parent, a moment later.
   */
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

  /** The element's click point now, through the frames around it. */
  private async measure(s: Session, t: Target): Promise<Spot> {
    const own = await this.center(s, t);
    const spot: Spot = { own, drawn: own, tab: own, through: [] };
    // A session places everything it draws in one viewport: after the element's own iframe, the point only moves
    // again when it enters the viewport of another session.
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
    // Once more, now that the check took its time: the mouse is about to press the same control, with the same facts.
    const last = await this.aimed(s, t, spot, kind, control);
    const { fingerprint } = await this.facts(s, t, t.doc, kind === "check" ? t.objectId : last.hit);
    if (fingerprint !== expect)
      throw new RunnerError("page_changed", "The control changed since it was checked; nothing was clicked");
    // The point is checked last, right before the press: the facts took their time, and a page that moves the
    // control (or puts something over it) in that time gets no click. `was` holds it to the same control node.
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

  /**
   * The node at the click point and its control, with the page as it is now; it must give the click to the element.
   * An element that moved a little (a button that lifts under the mouse) is still at the point; one that left it gets
   * no click. With `was`, the control that was there before, it must still be that one.
   */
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

  /**
   * The node with the focus, inside open and closed components too. Keys and text go to it: if the page moved the
   * focus into an iframe, they do not go.
   */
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
      // What Chrome draws inside a field of its own is that field.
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

  /**
   * Whether a component inside an editor shows the element in its slot: by the document it is of that editor, by what
   * is drawn of the component, and Chrome mixes the two. The page's scripts do not see the slot of a closed component.
   */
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
    // A page without the focus only hears of `focus()` when the text comes, and may then move it elsewhere.
    await s.cdp.send("Page.bringToFront", {}, sid);
    this.page(s, sid);
    await this.call(
      s,
      t.doc,
      t.objectId,
      "function () { this.scrollIntoView({ block: 'center' }); this.focus(); }",
    );
    // What clears an editor and the text go to the focus: it must be in the field, or on the editor it is part of.
    // Another editor around that one ends where something not editable, or a shadow root, stands between them; a field
    // inside an editor is its own. Chrome may give an editor the focus that was on something in it when the tab comes to
    // the front: an inert part still takes no text. `run` goes in the same call, if the focus is still on that node.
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
    // `selectAll` would go up to the outermost editor, even with the focus on one inside it.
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
    // The text goes in the same call that finds the focus still in the field: no script of the page runs
    // between the check and the typing to move the focus elsewhere (another field, an iframe of another site).
    // Chrome's editing command does not send `beforeinput`: it goes first, as typing would send it, with the
    // range the text will replace in an editor (a field's is empty, as Chrome's own), and a page that cancels it
    // (a field that refuses digits, an editor that inserts the text itself) keeps its say. Its listeners may
    // move the focus: the check runs again right before the text goes.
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
    // A field that takes no editing command: typed by Chrome, right after the same check.
    if (!(await focused()))
      throw new RunnerError("page_changed", "The field lost the focus; nothing was typed");
    this.page(s, sid);
    await s.cdp.send("Input.insertText", { text }, sid);
  }

  /**
   * A key goes to the tab whose focus was checked, while it is still the one in front and shows the same
   * document: the check, the tab and the document are taken once, and confirmed again right before the key.
   */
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
    // A keyDown can replace the document and destroy its focus context. Its keyUp must not act on the new page.
    if (after.frameTree.frame.loaderId !== before.frameTree.frame.loaderId) return;
    if (focusFailure) throw focusFailure.error;
    this.page(s, sid);
    await s.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sid);
  }

  /** The tab is still the one in front and shows the document `loaderId`: what was checked on it still holds. */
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

  /** The link to follow without clicking on a read-only origin, when no check came with the action. */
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

  /**
   * The page and the element the action will hit now, with the fingerprint of both. `url` is that of the element's
   * document: what happens inside an iframe happens on its site.
   */
  private async describe(
    s: Session,
    action: InspectAction,
    t: Target | null,
    hit?: string,
  ): Promise<{ url: string; element: ElementFacts | null; fingerprint: string }> {
    const tab = this.page(s, t ? rootOf(t.doc).sessionId : undefined);
    const { url } = await this.info(s, tab);
    // On a read-only page no mouse goes out: the link itself is followed, whatever is drawn at its center.
    const pressed = t && action === "click" && ![rootOf(t.doc), t.doc].some((d) => d.site.kind === "read");
    const on = pressed ? (hit ?? (await this.hitNow(s, t))) : t?.objectId;
    const seen =
      on || action === "press"
        ? await this.facts(s, t, t?.doc ?? this.top(s, tab), on, action === "click" && !pressed)
        : { url, element: null, fingerprint: fingerprintOf([url], null) };
    this.page(s, tab.sessionId);
    return t?.doc.parent ? { ...seen, url: t.doc.url } : seen;
  }

  /**
   * What a node (without one, the focus) is and its document's addresses at that moment, with their fingerprint. For
   * a link to `follow`, the address is the node's own: a label's field may be inside a link the label is not in.
   */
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

  /**
   * What really gets the click: the node at the element's center (where `click` presses), taken by
   * Chrome, which sees inside a shadow root (`querySelector` stops at the component host) and skips what
   * has `pointer-events: none`, like the click. Without the node, no click is approved.
   */
  private async hitNow(s: Session, t: Target): Promise<string | undefined> {
    const spot = await this.spot(s, t).catch(() => null);
    return spot ? this.hit(s, t, spot).catch(() => undefined) : undefined;
  }

  /** The node of the element's document at the point, if nothing on the way covers its frames. */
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

  /** The node a function on another one gives. */
  private async nodeOf(s: Session, at: At, objectId: string, functionDeclaration: string, args: object[]) {
    const r = await s.cdp.send<{ result: { objectId?: string }; exceptionDetails?: object }>(
      "Runtime.callFunctionOn",
      { objectId, functionDeclaration, arguments: args },
      at.sessionId,
    );
    return r.exceptionDetails ? undefined : r.result.objectId;
  }

  /** The node at a point of the viewport the document's session draws. Chrome takes the point of its root document. */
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

  /**
   * For the server to classify the action before the gate. A page the agent does not read (a sensitive site,
   * outside the list) comes back without the element and with only the origin; the fingerprint holds anyway, and the action
   * that comes with it is rejected by the rule or by the page that changed.
   */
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

  /**
   * Click, key and upload only happen on the element the server checked (`expect`): the one the action holds. It
   * returns what was compared; without `expect`, nothing was.
   */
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
    // The file to upload passes the same check as read_file (the agent's folders, the secret files, the
    // symlinks), before any command to the browser.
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
        // The rules of the page it was found in, which may be another tab's by now, and of its frame.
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
        // A read-only origin: a link becomes a navigation (the rule checks the target), without a click event.
        if (verdict.reason === "read_only" && a.action === "click" && t) {
          // The address that was checked, not a second look at the link: it may have changed in between.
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
        // Only a checkbox and a radio: on another element the click here would bypass the click
        // check (a purchase button marked as a "checkbox").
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

  // ---- live view ----

  private async startStream(s: Session, fps: number, force = false) {
    const sessionId = this.page(s).sessionId;
    if (s.stream && s.stream.sessionId === sessionId && !force) {
      s.stream.fps = fps;
      s.stream.gate.setFps(fps);
      // The server may have lost the last dialog frame with a dropped connection: send where it stands.
      this.showDialog(s);
      const unsent = s.stream.unsent;
      s.stream.unsent = undefined;
      if (unsent !== undefined) this.ackWhenDrained(s, s.stream, unsent);
      return { streaming: true, fps };
    }
    s.stream?.gate.stop();
    // It runs from a timer: without `this.page`, which throws when the tab goes away midway.
    const gate = new FrameGate<StreamFrame>(
      fps,
      ({ ack, ...f }) => {
        const sent = s.send({
          type: "live_view.frame",
          agentId: s.agent.id,
          ...f,
          url: (s.pages[s.active] ?? s.pages[0])?.url,
        });
        // A stopped gate doesn't emit: the stream now is this gate's. A frame the socket refused keeps its ack.
        if (ack === undefined || !s.stream) return;
        if (sent) this.ackWhenDrained(s, s.stream, ack);
        else s.stream.unsent = ack;
      },
      undefined,
      // A frame that won't go out (replaced by a newer one, or the stream stopped): its ack goes now.
      ({ ack }) => {
        if (ack !== undefined)
          void s.cdp.send("Page.screencastFrameAck", { sessionId: ack }, sessionId).catch(() => {});
      },
    );
    s.stream = { fps, sessionId, gate };
    // A dialog waiting for the person since before anyone watched (or before the stream restarted).
    if (s.asking.length > 0) this.showDialog(s);
    await s.cdp.send(
      "Page.startScreencast",
      {
        format: "jpeg",
        quality: fps > 5 ? 60 : 50,
        maxWidth: VIEWPORT.width,
        maxHeight: VIEWPORT.height,
        // One frame in flight at a time; what the page changed while the ack waited goes out once it lands.
        maxFramesInFlight: 1,
        sendLastFrame: true,
      },
      sessionId,
    );
    // The screencast only sends a frame when the page changes: the first one goes out right away, without waiting. The capture
    // never answers if the stream restarts midway (the browser_navigate that started Chrome switches
    // the active tab), and the stream request would be stuck until the server gave up.
    const stream = s.stream;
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

  /** The frame's ack once the server's socket wrote everything; a stream that stopped or restarted gets none. */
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

  /** Mouse and keyboard of whoever took over control (the server only relays from whoever has control). */
  private async input(agent: Principal, args: OpArgs<"live_view.input">) {
    const s = this.sessions.get(agent.id);
    if (!s) throw new RunnerError("browser_not_running", "The browser is not open");
    // Input that arrives after the person hands back (or before the server says they took over)
    // does not count: only the server's notice says a person drives.
    if (s.policy.driver !== "person") return { applied: 0 };
    const sid = this.page(s).sessionId;
    let applied = 0;
    for (const raw of args.events) {
      const parsed = inputEvent.safeParse(raw);
      if (!parsed.success) continue;
      const e = parsed.data;
      if (e.type === "navigate") {
        const url = /^https?:\/\//i.test(e.url) ? e.url : `https://${e.url}`;
        // The person goes to any public site; the rule (with the current driver) and the proxy check it.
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
        // Moving with a button held drags (select text, a slider, a map): CDP wants the button too.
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
