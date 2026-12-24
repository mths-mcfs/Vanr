// The cloud machine behind an interface. The server talks to the machine through the same ops it sends a paired
// runner (exec, read, write, list), with the same results: the agent's tools don't know where the command runs.
// E2B is the real provider (only with E2B_API_KEY); tests use a fake one that runs in a temporary folder. The
// screen is an op of its own: an Xvfb on the machine, with xdotool for mouse and keyboard and scrot for the shot.
import { posix } from "node:path";
import { type ComputerAction, SCREEN } from "@vanr/engine/models/computer";
import type {
  ExecResult,
  ListResult,
  NetworkPolicyFrame,
  OpArgs,
  ReadResult,
} from "@vanr/engine/runner-protocol";
import { outsideText } from "../integrations/outside-text";
import { ToolInputError } from "../runtime/tools";

export type CloudOp = "exec" | "read" | "write" | "list";

export interface CloudResults {
  exec: ExecResult;
  read: ReadResult;
  write: { path: string; bytes: number };
  list: ListResult;
}

export interface CloudCallOpts {
  /** A piece of the command's output, in order (it goes to the live terminal). */
  onOutput?: (chunk: string) => void;
  signal?: AbortSignal;
  /** Remaining budget-capped TTL (ms) to pass if the provider must reconnect to the sandbox. */
  connectTimeoutMs?: number;
}

/** A screen action, in the API toolset's fields (`action` is the name of the tool the model called). */
export interface ScreenAction {
  action: ComputerAction;
  coordinate?: [number, number] | undefined;
  start_coordinate?: [number, number] | undefined;
  text?: string | undefined;
  scroll_direction?: "up" | "down" | "left" | "right" | undefined;
  scroll_amount?: number | undefined;
  repeat?: number | undefined;
  duration?: number | undefined;
  region?: [number, number, number, number] | undefined;
}

export interface ScreenResult {
  /** `OK`, the mouse's position, or the screenshot's size. */
  text: string;
  /** A shot of the whole screen, at its size (clicks use the same coordinates). */
  image?: { mediaType: "image/png"; data: string; width: number; height: number };
}

export interface ComputerProvider {
  readonly name: string;
  /** The machine has a screen: without it, screen control doesn't show up for the agent. */
  readonly hasScreen: boolean;
  /** Creates the machine, which pauses on its own after `idleMs` without `keepAlive`. Returns its id. */
  create(input: {
    idleMs: number;
    network: NetworkPolicyFrame;
    metadata: Record<string, string>;
  }): Promise<string>;
  /** Starts the paused machine again (or confirms it is still running). false: it no longer exists. */
  resume(id: string, idleMs: number): Promise<boolean>;
  /** The automatic pause moves to `idleMs` from now. */
  keepAlive(id: string, idleMs: number): Promise<void>;
  setNetwork(id: string, network: NetworkPolicyFrame): Promise<void>;
  pause(id: string): Promise<void>;
  kill(id: string): Promise<void>;
  call<O extends CloudOp>(id: string, op: O, args: OpArgs<O>, opts: CloudCallOpts): Promise<CloudResults[O]>;
  /** An action on the machine's screen (already checked by `screenProblem`). */
  screen(
    id: string,
    action: ScreenAction,
    opts: { signal?: AbortSignal; connectTimeoutMs?: number },
  ): Promise<ScreenResult>;
}

/** The screen action failed on the machine (xdotool failed, time ran out): the model reads it and tries another way. */
export class ScreenActionError extends Error {}

/** Actions that only look: they don't change the screen nor leave the machine. */
export const LOOK_ACTIONS: readonly ComputerAction[] = ["screenshot", "cursor_position", "wait", "zoom"];

const MODIFIERS = /^(shift|ctrl|alt|super)(\+(shift|ctrl|alt|super))*$/;
/** An xdotool key or combination (`Return`, `ctrl+s`, `alt+Tab`): no space, quote or leading `-`. */
const KEYS = /^[A-Za-z0-9][A-Za-z0-9_+-]{0,63}$/;
const TYPE_MAX = 5000;

/** What is wrong with the action, for the model; null when it can be done. */
export function screenProblem(a: ScreenAction): string | null {
  const inside = (c: [number, number] | undefined, field: string) => {
    if (!c) return null;
    const [x, y] = c;
    return Number.isInteger(x) &&
      Number.isInteger(y) &&
      x >= 0 &&
      y >= 0 &&
      x < SCREEN.width &&
      y < SCREEN.height
      ? null
      : `${field} [${x}, ${y}] is outside the ${SCREEN.width}x${SCREEN.height} screen.`;
  };
  const need = (ok: unknown, field: string) => (ok === undefined ? `${a.action} needs ${field}.` : null);
  const mods = () =>
    a.text === undefined || MODIFIERS.test(a.text)
      ? null
      : `"${a.text}" is not a modifier: use shift, ctrl, alt, super or a combination like ctrl+shift.`;
  switch (a.action) {
    case "screenshot":
    case "cursor_position":
    case "left_mouse_down":
    case "left_mouse_up":
      return null;
    case "zoom":
      return "zoom is off on this computer; take a screenshot instead.";
    case "left_click":
    case "right_click":
    case "middle_click":
    case "double_click":
    case "triple_click":
      return inside(a.coordinate, "coordinate") ?? mods();
    case "left_click_drag":
      return (
        need(a.start_coordinate, "start_coordinate") ??
        need(a.coordinate, "coordinate") ??
        inside(a.start_coordinate, "start_coordinate") ??
        inside(a.coordinate, "coordinate") ??
        mods()
      );
    case "mouse_move":
      return need(a.coordinate, "coordinate") ?? inside(a.coordinate, "coordinate");
    case "scroll":
      return (
        need(a.scroll_direction, "scroll_direction") ??
        need(a.scroll_amount, "scroll_amount") ??
        inside(a.coordinate, "coordinate") ??
        mods()
      );
    case "type":
      return (
        need(a.text, "text") ??
        (a.text && a.text.length > TYPE_MAX ? `text is over ${TYPE_MAX} characters; type it in parts.` : null)
      );
    case "key":
    case "hold_key":
      if (a.text === undefined) return `${a.action} needs text.`;
      if (!KEYS.test(a.text)) return `"${a.text}" is not a key name (examples: Return, ctrl+s, alt+Tab).`;
      return a.action === "hold_key" ? need(a.duration, "duration") : null;
    case "wait":
      return need(a.duration, "duration");
    default: {
      const _exhaustive: never = a.action;
      return `Unknown action ${String(_exhaustive)}.`;
    }
  }
}

/** Shell single quotes (typed text never becomes a command). */
export const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

const BUTTON = { left_click: 1, right_click: 3, middle_click: 2, double_click: 1, triple_click: 1 } as const;
const CLICKS = { left_click: 1, right_click: 1, middle_click: 1, double_click: 2, triple_click: 3 } as const;
const WHEEL = { up: 4, down: 5, left: 6, right: 7 } as const;
const TYPE_CHUNK = 100;

/**
 * The shell command that does the action on the machine's Xvfb (DISPLAY=:0), with xdotool. `screenshot` and
 * `zoom` don't go through here; `cursor_position` prints `X=..` and `Y=..`.
 */
export function screenCommand(a: ScreenAction): string {
  const wrap = (parts: string[]) =>
    a.text && MODIFIERS.test(a.text) ? [`keydown ${a.text}`, ...parts, `keyup ${a.text}`] : parts;
  const move = (c: [number, number] | undefined) => (c ? [`mousemove --sync ${c[0]} ${c[1]}`] : []);
  switch (a.action) {
    case "left_click":
    case "right_click":
    case "middle_click":
    case "double_click":
    case "triple_click":
      return `xdotool ${wrap([...move(a.coordinate), `click --repeat ${CLICKS[a.action]} --delay 80 ${BUTTON[a.action]}`]).join(" ")}`;
    case "left_click_drag":
      return `xdotool ${wrap([...move(a.start_coordinate), "mousedown 1", ...move(a.coordinate), "mouseup 1"]).join(" ")}`;
    case "mouse_move":
      return `xdotool ${move(a.coordinate).join(" ")}`;
    case "left_mouse_down":
      return "xdotool mousedown 1";
    case "left_mouse_up":
      return "xdotool mouseup 1";
    case "cursor_position":
      return "xdotool getmouselocation --shell";
    case "scroll":
      return `xdotool ${wrap([...move(a.coordinate), `click --repeat ${a.scroll_amount ?? 1} --delay 50 ${WHEEL[a.scroll_direction ?? "down"]}`]).join(" ")}`;
    case "type": {
      // By code point, so a character outside the BMP (an emoji) isn't split between two commands.
      const chars = Array.from(a.text ?? "");
      const chunks: string[] = [];
      for (let i = 0; i < chars.length; i += TYPE_CHUNK) chunks.push(chars.slice(i, i + TYPE_CHUNK).join(""));
      return chunks.map((c) => `xdotool type --delay 12 -- ${shellQuote(c)}`).join(" && ") || "true";
    }
    case "key":
      return `xdotool key --repeat ${a.repeat ?? 1} --delay 50 ${a.text}`;
    case "hold_key":
      return `xdotool keydown ${a.text} sleep ${a.duration ?? 1} keyup ${a.text}`;
    case "wait":
      return `sleep ${a.duration ?? 1}`;
    case "screenshot":
    case "zoom":
      throw new Error(`${a.action} is not a shell action`);
    default: {
      const _exhaustive: never = a.action;
      throw new Error(`Unknown action ${String(_exhaustive)}`);
    }
  }
}

/** A PNG's width and height (the IHDR header). */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** The text of a `cursor_position` result, from xdotool's `--shell`. */
export function cursorText(out: string): string {
  const x = /^X=(\d+)/m.exec(out)?.[1];
  const y = /^Y=(\d+)/m.exec(out)?.[1];
  return x !== undefined && y !== undefined ? `[${x}, ${y}]` : out.trim();
}

/** The agent's folder on the machine: a relative path starts there. The whole machine is the agent's. */
export const CLOUD_HOME = "/home/user";
export const cloudPath = (path: string) => posix.resolve(CLOUD_HOME, path);

/** Cap of what a command returns and of what streams live to the screen (the runner's own). */
const OUTPUT_MAX = 2_000_000;
const STREAM_MAX = 1_000_000;
const LIST_MAX = 5000;

/** Keeps only the end of the output: a command that prints without end doesn't fill the server's memory. */
class OutputTail {
  private text = "";
  cut = false;
  push(d: string) {
    this.text += d;
    if (this.text.length > 2 * OUTPUT_MAX) {
      this.text = this.text.slice(-OUTPUT_MAX);
      this.cut = true;
    }
  }
  value(): string {
    if (this.text.length <= OUTPUT_MAX) return this.text;
    this.cut = true;
    return this.text.slice(-OUTPUT_MAX);
  }
}

/** UTF-8 text, or null when the bytes aren't (a cut at the end of a character still counts as text). */
function utf8(part: Uint8Array, truncated: boolean): string | null {
  if (part.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(part, { stream: truncated });
  } catch {
    return null;
  }
}

/**
 * Bytes with a NUL, or that aren't UTF-8, are binary: they come back in base64, as on the runner. `size`: the
 * file's size when `bytes` is only its start.
 */
export function readResult(
  path: string,
  bytes: Uint8Array,
  maxBytes: number,
  size = bytes.length,
): ReadResult {
  const truncated = bytes.length > maxBytes;
  const part = truncated ? bytes.subarray(0, maxBytes) : bytes;
  const text = utf8(part, truncated);
  return {
    path,
    content: text ?? Buffer.from(part).toString("base64"),
    encoding: text === null ? "base64" : "utf8",
    size,
    truncated,
  };
}

/** The start of a stream, at most `max` bytes; then it lets go of it, so a big file never sits whole in memory. */
export async function readUpTo(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const out = new Uint8Array(max);
  let total = 0;
  try {
    while (total < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, max - total);
      out.set(value.subarray(0, take), total);
      total += take;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return out.subarray(0, total);
}

/** How many links `targetSize` follows before it gives up (as the kernel's ELOOP). */
const MAX_LINKS = 40;

/** The size of what the path names, following its links: E2B's `getInfo` gives a link's own size. */
async function targetSize(files: E2BSandbox["files"], path: string): Promise<number> {
  let at = path;
  for (let hops = 0; hops <= MAX_LINKS; hops++) {
    const info = await files.getInfo(at);
    if (!info.symlinkTarget) return info.size;
    at = posix.resolve(posix.dirname(at), info.symlinkTarget);
  }
  throw new ToolInputError(`Too many links to follow from ${path}.`);
}

/** The largest screenshot read back from the machine: a bigger one is refused before it fills the server's memory. */
export const SHOT_MAX = 5_000_000;

/** The largest file an append reads back to write it again (E2B has no append). */
export const APPEND_MAX = 5_000_000;

/** The workspace's and agent's network in E2B's shape: off, the list only, or open. */
export function e2bNetwork(network: NetworkPolicyFrame, all: string) {
  // Only the way out: nobody outside reaches a server the agent starts on the machine.
  if (network.mode === "open") return { allowOut: [], denyOut: [], allowPublicTraffic: false };
  return {
    allowOut: network.mode === "allowlist" ? network.domains : [],
    denyOut: [all],
    allowPublicTraffic: false,
  };
}

/** The part of E2B's SDK the provider uses (tests pass a fake one of the same shape). */
export interface E2BSdk {
  ALL_TRAFFIC: string;
  Sandbox: {
    create(template: string, opts: Record<string, unknown>): Promise<E2BSandbox>;
    connect(id: string, opts: Record<string, unknown>): Promise<E2BSandbox>;
    setTimeout(id: string, ms: number, opts: Record<string, unknown>): Promise<void>;
    updateNetwork(id: string, network: Record<string, unknown>, opts: Record<string, unknown>): Promise<void>;
    betaPause(id: string, opts: Record<string, unknown>): Promise<boolean>;
    kill(id: string, opts: Record<string, unknown>): Promise<boolean>;
  };
}

interface E2BRunOpts {
  cwd?: string;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  envs?: Record<string, string>;
  onStdout?: (d: string) => void;
  onStderr?: (d: string) => void;
}

/** The background process: `wait` throws as `run` does (a non-zero code, a timeout). */
export interface E2BCommandHandle {
  wait(): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  kill(): Promise<boolean>;
  disconnect(): Promise<void>;
  /** Set once the machine's end event arrived, even if the stream breaks after it. */
  readonly exitCode?: number;
}

export interface E2BSandbox {
  sandboxId: string;
  commands: {
    run(
      cmd: string,
      opts: E2BRunOpts & { background?: false },
    ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
    /** In the background (Xvfb, XFCE and the agent's commands): returns at once, the process goes on. */
    run(cmd: string, opts: E2BRunOpts & { background: true }): Promise<E2BCommandHandle>;
  };
  files: {
    read(path: string, opts: { format: "stream" }): Promise<ReadableStream<Uint8Array>>;
    /** Of the path itself (a link is not followed): `symlinkTarget` says where a link points. */
    getInfo(path: string): Promise<{ size: number; symlinkTarget?: string }>;
    write(path: string, data: string | ArrayBuffer): Promise<unknown>;
    list(path: string): Promise<{ name: string; type?: string; size?: number }[]>;
    exists(path: string): Promise<boolean>;
  };
}

/** The command's exit error (a non-zero code) and the timeout, as the SDK throws them. */
const exitOf = (err: unknown): { exitCode: number; stdout: string; stderr: string } | null => {
  const e = err as { exitCode?: unknown; stdout?: unknown; stderr?: unknown };
  return typeof e?.exitCode === "number"
    ? { exitCode: e.exitCode, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") }
    : null;
};
const isTimeout = (err: unknown) => (err as { name?: string })?.name === "TimeoutError";
/** The SDK's "no such sandbox" (it expired for good, or was deleted). */
const notFound = (err: unknown) => {
  const name = (err as { name?: string })?.name;
  return name === "NotFoundError" || name === "SandboxNotFoundError";
};

/** The machine's display (the same as E2B's desktop SDK). */
const DISPLAY = ":0";
const SCREEN_ENV = { DISPLAY };
const SHOT_PATH = "/tmp/agent-screen.png";
/** Fallback connect timeout (ms) when a direct caller omits `connectTimeoutMs`, keeping TTL below E2B's 5m default. */
const DEFAULT_CONNECT_MS = 60_000;
const SAFE_CLOUD_ERROR_NAMES = new Set([
  "NotFoundError",
  "SandboxNotFoundError",
  "TimeoutError",
  "SandboxError",
  "SandboxNotRunningError",
  "SandboxUnreachableError",
  "AuthenticationError",
  "RateLimitError",
  "ServiceBusyError",
  "InvalidArgumentError",
]);

/** Collects sanitized error text across `err` and any nested `cause` chain without attaching raw causes. */
export function sanitizeCloudError(err: unknown, apiKey: string): Error {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; depth < 6 && cur !== undefined && cur !== null; depth++) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const piece = outsideText(cur, [apiKey]);
    if (piece && parts[parts.length - 1] !== piece) parts.push(piece);
    cur = cur instanceof Error ? cur.cause : undefined;
  }
  const message = parts.join(": ") || "Cloud provider error";
  if (err instanceof ToolInputError) {
    const out = new ToolInputError(message);
    out.reached = err.reached;
    return out;
  }
  if (err instanceof ScreenActionError) return new ScreenActionError(message);
  const out = new Error(message);
  if (err instanceof Error && SAFE_CLOUD_ERROR_NAMES.has(err.name)) out.name = err.name;
  return out;
}

function assertPositiveTimeout(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) throw new ToolInputError("Your cloud environment has no time left.");
  return Math.ceil(ms);
}

export class E2BProvider implements ComputerProvider {
  readonly name = "e2b";
  /** E2B's `desktop` template brings Xvfb, XFCE, xdotool and scrot; another template may not. */
  readonly hasScreen: boolean;
  private readonly handles = new Map<string, E2BSandbox>();
  private readonly writing = new Map<string, Promise<unknown>>();

  /** One write at a time per machine: two paths can name one file (a link, `a/../b`, a hard link). */
  private async onePerMachine<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const mine = (this.writing.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
    const tail = mine.catch(() => {});
    this.writing.set(key, tail);
    try {
      return await mine;
    } finally {
      if (this.writing.get(key) === tail) this.writing.delete(key);
    }
  }
  /** Machines with Xvfb up, in this process (a pause keeps the memory: it comes back running). */
  private readonly displays = new Set<string>();

  constructor(
    private readonly sdk: E2BSdk,
    private readonly opts: { apiKey: string; template: string; stopWaitMs?: number; now?: () => number },
  ) {
    this.hasScreen = opts.template === "desktop";
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private remainingTimeout(deadlineAt: number): number {
    return assertPositiveTimeout(deadlineAt - this.now());
  }

  private get api() {
    return { apiKey: this.opts.apiKey };
  }

  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw sanitizeCloudError(err, this.opts.apiKey);
    }
  }

  private async handle(
    id: string,
    connectTimeoutMs?: number,
  ): Promise<{ sbx: E2BSandbox; deadlineAt: number }> {
    const explicit = connectTimeoutMs !== undefined;
    const budgetMs = assertPositiveTimeout(explicit ? connectTimeoutMs : DEFAULT_CONNECT_MS);
    const deadlineAt = this.now() + budgetMs;
    const known = this.handles.get(id);
    if (known) return { sbx: known, deadlineAt };
    // Always pass an explicit timeoutMs: omitting it lets E2B extend the sandbox TTL to 5 minutes.
    const sbx = await this.sdk.Sandbox.connect(id, {
      ...this.api,
      timeoutMs: this.remainingTimeout(deadlineAt),
    });
    const afterConnectMs = this.remainingTimeout(deadlineAt);
    if (explicit) {
      // `Sandbox.connect` only extends a running sandbox's timeout; enforce the remaining deadline via `setTimeout`.
      await this.sdk.Sandbox.setTimeout(id, afterConnectMs, this.api);
      this.remainingTimeout(deadlineAt);
    }
    this.handles.set(id, sbx);
    return { sbx, deadlineAt };
  }

  async create(input: { idleMs: number; network: NetworkPolicyFrame; metadata: Record<string, string> }) {
    return this.guard(async () => {
      const timeoutMs = assertPositiveTimeout(input.idleMs);
      const sbx = await this.sdk.Sandbox.create(this.opts.template, {
        ...this.api,
        timeoutMs,
        metadata: input.metadata,
        // Idle pauses (with memory), it doesn't delete: the agent's files stay for the next session.
        lifecycle: { onTimeout: "pause", autoResume: false },
        network: e2bNetwork(input.network, this.sdk.ALL_TRAFFIC),
      });
      this.handles.set(sbx.sandboxId, sbx);
      return sbx.sandboxId;
    });
  }

  async resume(id: string, idleMs: number) {
    return this.guard(async () => {
      const budgetMs = assertPositiveTimeout(idleMs);
      const deadlineAt = this.now() + budgetMs;
      try {
        const sbx = await this.sdk.Sandbox.connect(id, { ...this.api, timeoutMs: budgetMs });
        const afterConnectMs = this.remainingTimeout(deadlineAt);
        // Enforce the remaining deadline if the sandbox was already running with a longer timeout.
        await this.sdk.Sandbox.setTimeout(id, afterConnectMs, this.api);
        this.remainingTimeout(deadlineAt);
        this.handles.set(id, sbx);
        return true;
      } catch (err) {
        this.handles.delete(id);
        if (!notFound(err)) throw err;
        return false;
      }
    });
  }

  async keepAlive(id: string, idleMs: number) {
    return this.guard(async () => {
      const timeoutMs = assertPositiveTimeout(idleMs);
      await this.sdk.Sandbox.setTimeout(id, timeoutMs, this.api);
    });
  }

  async setNetwork(id: string, network: NetworkPolicyFrame) {
    return this.guard(async () => {
      await this.sdk.Sandbox.updateNetwork(id, e2bNetwork(network, this.sdk.ALL_TRAFFIC), this.api);
    });
  }

  async pause(id: string) {
    return this.guard(async () => {
      this.handles.delete(id);
      // `false` is "already paused"; a machine that no longer exists isn't running either (the next op makes another).
      await this.sdk.Sandbox.betaPause(id, this.api).catch((err) => {
        if (!notFound(err)) throw err;
      });
    });
  }

  async kill(id: string) {
    return this.guard(async () => {
      this.handles.delete(id);
      this.displays.delete(id);
      // `false` is "not found": gone either way.
      await this.sdk.Sandbox.kill(id, this.api);
    });
  }

  /** Starts Xvfb and XFCE on the first screen action (the same commands as E2B's desktop SDK). */
  private async display(id: string, sbx: E2BSandbox, deadlineAt: number) {
    if (this.displays.has(id)) {
      this.remainingTimeout(deadlineAt);
      return;
    }
    const up = async (check: string) => {
      const timeoutMs = this.remainingTimeout(deadlineAt);
      return (
        (
          await sbx.commands.run(`${check} >/dev/null 2>&1 && echo up || echo down`, {
            envs: SCREEN_ENV,
            timeoutMs,
          })
        ).stdout.trim() === "up"
      );
    };
    const waitFor = async (check: string, seconds: number) => {
      for (let i = 0; i < seconds * 2; i++) {
        if (await up(check)) return true;
        const leftMs = this.remainingTimeout(deadlineAt);
        await Bun.sleep(Math.min(500, leftMs));
        this.remainingTimeout(deadlineAt);
      }
      return false;
    };
    const startBg = async (cmd: string, envs?: Record<string, string>) => {
      const leftMs = this.remainingTimeout(deadlineAt);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const runPromise = sbx.commands.run(cmd, {
        background: true,
        timeoutMs: 0,
        requestTimeoutMs: leftMs,
        ...(envs ? { envs } : {}),
      });
      // Prevent unhandledRejection and disconnect late handles if the deadline timer wins.
      runPromise.then(
        (late) => {
          if (timedOut) void late.disconnect().catch(() => {});
        },
        () => {},
      );
      const handle = await new Promise<E2BCommandHandle>((resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new ToolInputError("Your cloud environment has no time left."));
        }, leftMs);
        runPromise.then(resolve, reject);
      }).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      await handle.disconnect();
      this.remainingTimeout(deadlineAt);
    };
    if (!(await up(`xdpyinfo -display ${DISPLAY}`))) {
      await startBg(
        `Xvfb ${DISPLAY} -ac -screen 0 ${SCREEN.width}x${SCREEN.height}x24 -retro -dpi 96 -nolisten tcp -nolisten unix`,
      );
      if (!(await waitFor(`xdpyinfo -display ${DISPLAY}`, 10)))
        throw new Error("The screen did not start on the cloud computer (Xvfb).");
    }
    if (!(await up("pgrep -x xfce4-session"))) {
      await startBg("startxfce4", SCREEN_ENV);
      if (!(await waitFor("pgrep -x xfce4-session && pgrep -x xfwm4", 60)))
        throw new Error("The desktop did not start on the cloud computer (XFCE).");
    }
    this.remainingTimeout(deadlineAt);
    this.displays.add(id);
  }

  async screen(
    id: string,
    a: ScreenAction,
    opts?: { signal?: AbortSignal; connectTimeoutMs?: number },
  ): Promise<ScreenResult> {
    return this.guard(async () => {
      const fallbackMs = Math.min(((a.duration ?? 0) + 30) * 1000, DEFAULT_CONNECT_MS);
      const { sbx, deadlineAt } = await this.handle(id, opts?.connectTimeoutMs ?? fallbackMs);
      await this.display(id, sbx, deadlineAt);
      const remainingMs = this.remainingTimeout(deadlineAt);
      if (a.action === "screenshot") {
        await sbx.commands.run(`rm -f ${SHOT_PATH} && scrot --pointer ${SHOT_PATH}`, {
          envs: SCREEN_ENV,
          timeoutMs: remainingMs,
        });
        this.remainingTimeout(deadlineAt);
        const bytes = await readUpTo(await sbx.files.read(SHOT_PATH, { format: "stream" }), SHOT_MAX + 1);
        if (bytes.length > SHOT_MAX) throw new ScreenActionError("The screenshot is too large to send.");
        const size = pngSize(bytes);
        if (!size) throw new Error("The screenshot is not a PNG.");
        return {
          text: `Screenshot ${size.width}x${size.height}`,
          image: { mediaType: "image/png", data: Buffer.from(bytes).toString("base64"), ...size },
        };
      }
      const requestedMs = ((a.duration ?? 0) + 30) * 1000;
      const timeoutMs = Math.min(requestedMs, remainingMs);
      try {
        const out = await sbx.commands.run(screenCommand(a), { envs: SCREEN_ENV, timeoutMs });
        return { text: a.action === "cursor_position" ? cursorText(out.stdout) : "OK" };
      } catch (err) {
        const exit = exitOf(err);
        if (exit)
          throw new ScreenActionError(
            `${a.action} failed: ${outsideText(exit.stderr || exit.stdout, [this.opts.apiKey])}`,
          );
        if (isTimeout(err)) throw new ScreenActionError(`${a.action} timed out.`);
        throw err;
      }
    });
  }

  async call<O extends CloudOp>(
    id: string,
    op: O,
    args: OpArgs<O>,
    opts: CloudCallOpts,
  ): Promise<CloudResults[O]> {
    return this.guard(async () => {
      const fallbackMs =
        op === "exec"
          ? Math.min(((args as OpArgs<"exec">).timeoutSeconds ?? 60) * 1000, DEFAULT_CONNECT_MS)
          : DEFAULT_CONNECT_MS;
      const { sbx, deadlineAt } = await this.handle(id, opts.connectTimeoutMs ?? fallbackMs);
      const remainingMs = opts.connectTimeoutMs !== undefined ? this.remainingTimeout(deadlineAt) : undefined;
      return (await this.run(sbx, op, args, opts, remainingMs)) as CloudResults[O];
    });
  }

  private async run(
    sbx: E2BSandbox,
    op: CloudOp,
    args: OpArgs<CloudOp>,
    opts: CloudCallOpts,
    remainingMs?: number,
  ): Promise<unknown> {
    if (op === "exec") {
      const a = args as OpArgs<"exec">;
      const started = Date.now();
      const out = new OutputTail();
      const err = new OutputTail();
      let streamed = 0;
      // The SDK adds each chunk to its own copy of the output before it calls back: emptied at each chunk, so that
      // copy stays one chunk long and only the tails here keep the output.
      let sdkCopy: { _stdout?: string; _stderr?: string } | null = null;
      const push = (to: OutputTail) => (d: string) => {
        if (sdkCopy) {
          sdkCopy._stdout = "";
          sdkCopy._stderr = "";
        }
        to.push(d);
        if (!opts.onOutput || streamed >= STREAM_MAX) return;
        const chunk = d.slice(0, STREAM_MAX - streamed);
        streamed += chunk.length;
        opts.onOutput(chunk);
      };
      let exitCode: number | null = 0;
      let timedOut = false;
      let canceled = false;
      // Stopped before it went out: nothing starts on the machine.
      if (opts.signal?.aborted)
        return {
          exitCode: 130,
          stdout: "",
          stderr: "",
          truncated: false,
          timedOut: false,
          durationMs: 0,
          blocked: [],
        } satisfies ExecResult;
      // In the background so it can be killed: stopping the run (the `signal`) kills the command on the machine at once.
      const requestedMs = (a.timeoutSeconds ?? 60) * 1000;
      const handle = await sbx.commands.run(a.command, {
        background: true,
        cwd: cloudPath(a.cwd ?? "."),
        timeoutMs: remainingMs !== undefined ? Math.min(requestedMs, remainingMs) : requestedMs,
        onStdout: push(out),
        onStderr: push(err),
      });
      sdkCopy = handle as unknown as typeof sdkCopy;
      const done = handle.wait();
      let onAbort = () => {};
      const aborted = new Promise<void>((resolve) => {
        onAbort = () => {
          canceled = true;
          void handle.kill().catch(() => false);
          resolve();
        };
      });
      if (opts.signal?.aborted) onAbort();
      else opts.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await Promise.race([done, aborted]);
      } catch (e) {
        const exit = exitOf(e);
        if (exit) exitCode = exit.exitCode;
        else if (isTimeout(e)) {
          timedOut = true;
          exitCode = 124;
        } else if (!canceled) throw e;
      } finally {
        opts.signal?.removeEventListener("abort", onAbort);
      }
      if (canceled) {
        // 130 only once the machine says the command ended (a result, an exit code, or the end event the handle
        // already read): a connection that drops before the end says nothing, and the command may still be
        // changing files.
        const exited = () => typeof handle.exitCode === "number";
        const ended = await Promise.race([
          done.then(
            () => true,
            (e) => exitOf(e) !== null || exited(),
          ),
          Bun.sleep(this.opts.stopWaitMs ?? 10_000).then(exited),
        ]);
        if (!ended) {
          const e = new ToolInputError(
            "The run was stopped, but the cloud computer did not confirm that the command ended: it may still be running.",
          );
          e.reached = true;
          throw e;
        }
        exitCode = 130;
      }
      return {
        exitCode,
        stdout: out.value(),
        stderr: err.value(),
        truncated: out.cut || err.cut,
        timedOut,
        durationMs: Date.now() - started,
        // E2B doesn't say which hosts it blocked: the cloud has no domain request.
        blocked: [],
      } satisfies ExecResult;
    }
    if (op === "read") {
      const a = args as OpArgs<"read">;
      const path = cloudPath(a.path);
      const max = a.maxBytes ?? 1_000_000;
      // One byte past the cap says it was cut; only then is the size asked.
      const bytes = await readUpTo(await sbx.files.read(path, { format: "stream" }), max + 1);
      const size = bytes.length > max ? await targetSize(sbx.files, path) : bytes.length;
      return readResult(path, bytes, max, size);
    }
    if (op === "write") {
      const a = args as OpArgs<"write">;
      const path = cloudPath(a.path);
      let bytes: Uint8Array =
        a.encoding === "base64"
          ? new Uint8Array(Buffer.from(a.content, "base64"))
          : new TextEncoder().encode(a.content);
      // E2B has no "append": it reads what is there and writes both, one write at a time per machine, so two appends
      // at once don't both start from the same old content.
      return this.onePerMachine(sbx.sandboxId, async () => {
        if (a.append && (await sbx.files.exists(path))) {
          // What is there is counted as it is read (one byte past the room says it is too big), not by its stated
          // size: through a link, that size is the link's.
          const room = Math.max(0, APPEND_MAX - bytes.length);
          const before = await readUpTo(await sbx.files.read(path, { format: "stream" }), room + 1);
          if (bytes.length > APPEND_MAX || before.length > room)
            throw new ToolInputError("Not written: appending would make the file larger than 5 MB.");
          const joined = new Uint8Array(before.length + bytes.length);
          joined.set(before);
          joined.set(bytes, before.length);
          bytes = joined;
        }
        await sbx.files.write(path, bytes.slice().buffer);
        return { path, bytes: bytes.length };
      });
    }
    const a = args as OpArgs<"list">;
    const path = cloudPath(a.path);
    const entries = await sbx.files.list(path);
    return {
      path,
      entries: entries.slice(0, LIST_MAX).map((e) => ({
        name: e.name,
        kind: e.type === "dir" ? "dir" : e.type === "file" ? "file" : e.type === "symlink" ? "link" : "other",
        size: e.size ?? 0,
      })),
      truncated: entries.length > LIST_MAX,
    } satisfies ListResult;
  }
}

/** The installation's provider: E2B with the key; without it, none (only paired runners). */
export async function cloudProviderFor(
  config: { cloud: { apiKey: string; template: string } | null },
  loadSdk: () => Promise<E2BSdk> = async () => (await import("e2b")) as unknown as E2BSdk,
): Promise<ComputerProvider | null> {
  if (!config.cloud) return null;
  let sdk: E2BSdk;
  try {
    sdk = await loadSdk();
  } catch (err) {
    const safe = sanitizeCloudError(err, config.cloud.apiKey);
    throw new Error(
      `E2B cloud provider is configured, but the \`e2b\` package could not be loaded: ${safe.message}`,
    );
  }
  return new E2BProvider(sdk, { apiKey: config.cloud.apiKey, template: config.cloud.template });
}
