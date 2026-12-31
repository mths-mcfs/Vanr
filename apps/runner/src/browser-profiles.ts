import { type ChildProcess, spawn } from "node:child_process";
import { join, resolve } from "node:path";
import type { SectorScope } from "@vanr/core/runner-protocol";
import {
  agentDir,
  inside,
  LEASE_OWNER_RE,
  PROFILE_ID_RE,
  type Principal,
  RunnerError,
  real,
  realExisting,
  scopeKey,
  validateLeaseOwner,
  validateProfileId,
} from "./access";
import type { BrowserCapabilities } from "./browser";
import { type DisplayDetectDeps, detectDisplay } from "./browser-display";
import { ensureDir } from "./config";

export { LEASE_OWNER_RE, PROFILE_ID_RE, validateLeaseOwner, validateProfileId };

export const DEFAULT_MAX_CONCURRENT_BROWSERS = 2;
export const DEFAULT_HUMAN_WAIT_TIMEOUT_MS = 15 * 60_000;
export const MAX_HUMAN_WAIT_TIMEOUT_MS = 2_147_483_647;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

export interface HumanTimeoutEvent {
  sessionKey: string;
  agentId: string;
  profileId?: string;
  timeoutMs: number;
}

export interface ProfileLease {
  key: string;
  profileId: string;
  owner: string | null;
  acquiredAt: number;
}

export interface ResolvedProfileRequest {
  agent: Principal;
  key: string;
  profileId?: string;
  leaseOwner?: string;
}

export interface BrowserPoolConfig {
  maxConcurrentBrowsers?: number;
  humanWaitTimeoutMs?: number;
  headed?: boolean;
  headless?: boolean;
  displayDeps?: DisplayDetectDeps;
}

export interface ChromeFlagsInput {
  profile: string;
  headed: boolean;
  viewport: { width: number; height: number };
  proxyPort: number;
  insecureTls?: boolean;
  noSandbox?: boolean;
}

function assertPositiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RunnerError("bad_request", `${name} must be a positive integer`);
  }
  return value;
}

function assertScopeIds(scope: SectorScope): void {
  if (!SAFE_ID_RE.test(scope.workspaceId) || !SAFE_ID_RE.test(scope.sectorId)) {
    throw new RunnerError("bad_request", "Invalid sector scope identity");
  }
}

export function validateBrowserConfig(opts?: BrowserPoolConfig): {
  maxConcurrentBrowsers: number;
  humanWaitTimeoutMs: number;
  defaultHeaded: boolean;
} {
  const maxConcurrentBrowsers = assertPositiveInt(
    opts?.maxConcurrentBrowsers,
    DEFAULT_MAX_CONCURRENT_BROWSERS,
    "maxConcurrentBrowsers",
  );
  const humanWaitTimeoutMs = assertPositiveInt(
    opts?.humanWaitTimeoutMs,
    DEFAULT_HUMAN_WAIT_TIMEOUT_MS,
    "humanWaitTimeoutMs",
  );
  if (humanWaitTimeoutMs > MAX_HUMAN_WAIT_TIMEOUT_MS) {
    throw new RunnerError("bad_request", `humanWaitTimeoutMs must be at most ${MAX_HUMAN_WAIT_TIMEOUT_MS}`);
  }
  if (opts?.headed !== undefined && opts?.headless !== undefined && opts.headed === opts.headless) {
    throw new RunnerError("bad_request", "Conflicting headed and headless browser options");
  }
  const defaultHeaded = opts?.headed === true || opts?.headless === false;
  return { maxConcurrentBrowsers, humanWaitTimeoutMs, defaultHeaded };
}

function readArgField(args: unknown, key: string): unknown {
  if (typeof args !== "object" || args === null || !(key in args)) return undefined;
  return (args as Record<string, unknown>)[key];
}

export interface HeadedMode {
  headed: boolean;
  explicit: boolean;
}

export function resolveHeadedMode(defaultHeaded: boolean, args: unknown): HeadedMode {
  const rawHeaded = readArgField(args, "headed");
  const rawHeadless = readArgField(args, "headless");
  if (rawHeaded !== undefined && typeof rawHeaded !== "boolean") {
    throw new RunnerError("bad_request", "Invalid headed option");
  }
  if (rawHeadless !== undefined && typeof rawHeadless !== "boolean") {
    throw new RunnerError("bad_request", "Invalid headless option");
  }
  if (rawHeaded !== undefined && rawHeadless !== undefined && rawHeaded === rawHeadless) {
    throw new RunnerError("bad_request", "Conflicting headed and headless options");
  }
  if (rawHeaded !== undefined) return { headed: rawHeaded, explicit: true };
  if (rawHeadless !== undefined) return { headed: !rawHeadless, explicit: true };
  return { headed: defaultHeaded, explicit: false };
}

export function sessionKey(agent: Principal, profileId?: string): string {
  const pid =
    profileId !== undefined
      ? validateProfileId(profileId)
      : agent.profileId !== undefined
        ? validateProfileId(agent.profileId)
        : undefined;
  if (pid === undefined) return agent.id;
  if (agent.scope) {
    assertScopeIds(agent.scope);
    return `profile:sector:${scopeKey(agent.scope)}:${pid}`;
  }
  if (agent.sector) throw new RunnerError("bad_request", "A sector acts only inside its scope");
  if (!SAFE_ID_RE.test(agent.handle) || !SAFE_ID_RE.test(agent.id)) {
    throw new RunnerError("bad_request", "Invalid agent identity");
  }
  return `profile:agent:${agent.id}:${pid}`;
}

export function resolveProfileRequest(agent: Principal, args: unknown): ResolvedProfileRequest {
  const rawPrincipalProfile = agent.profileId;
  const rawArgProfile = readArgField(args, "profileId");
  const pProfile = rawPrincipalProfile !== undefined ? validateProfileId(rawPrincipalProfile) : undefined;
  const aProfile = rawArgProfile !== undefined ? validateProfileId(rawArgProfile) : undefined;
  if (pProfile !== undefined && aProfile !== undefined && pProfile !== aProfile) {
    throw new RunnerError("bad_request", "Conflicting profileId between principal and arguments");
  }
  const profileId = pProfile ?? aProfile;

  const rawPrincipalOwner = agent.leaseOwner;
  const rawArgOwner = readArgField(args, "leaseOwner");
  const pOwner = rawPrincipalOwner !== undefined ? validateLeaseOwner(rawPrincipalOwner) : undefined;
  const aOwner = rawArgOwner !== undefined ? validateLeaseOwner(rawArgOwner) : undefined;
  if (pOwner !== undefined && aOwner !== undefined && pOwner !== aOwner) {
    throw new RunnerError("bad_request", "Conflicting leaseOwner between principal and arguments");
  }
  const leaseOwner = pOwner ?? aOwner;

  const effectiveAgent: Principal =
    profileId === agent.profileId && leaseOwner === agent.leaseOwner
      ? agent
      : {
          ...agent,
          ...(profileId !== undefined ? { profileId } : {}),
          ...(leaseOwner !== undefined ? { leaseOwner } : {}),
        };
  const key = sessionKey(effectiveAgent, profileId);
  return {
    agent: effectiveAgent,
    key,
    ...(profileId !== undefined ? { profileId } : {}),
    ...(leaseOwner !== undefined ? { leaseOwner } : {}),
  };
}

export function browserProfileDir(home: string, agent: Principal, profileId?: string): string {
  const browserRoot = resolve(home, "browser");
  const pid =
    profileId !== undefined
      ? validateProfileId(profileId)
      : agent.profileId !== undefined
        ? validateProfileId(agent.profileId)
        : undefined;
  if (agent.scope) assertScopeIds(agent.scope);
  let rel: string;
  if (pid === undefined) {
    rel = agentDir(agent);
  } else if (agent.scope) {
    rel = join(".sectors", agent.scope.workspaceId, agent.scope.sectorId, "profiles", pid);
  } else {
    if (agent.sector) throw new RunnerError("bad_request", "A sector acts only inside its scope");
    if (!SAFE_ID_RE.test(agent.handle) || !SAFE_ID_RE.test(agent.id)) {
      throw new RunnerError("bad_request", "Invalid agent identity");
    }
    rel = join("profiles", agent.id, pid);
  }
  const candidate = join(browserRoot, rel);
  const realRoot = real(browserRoot);
  const realCandidate = real(candidate);
  const expected = join(realRoot, rel);
  if (!inside(realCandidate, realRoot) || realCandidate === realRoot || realCandidate !== expected) {
    throw new RunnerError("outside_work_dir", "Browser profile folder leaves the browser root");
  }
  return realCandidate;
}

export function ensureProfileDir(home: string, agent: Principal, profileId?: string): string {
  const browserRoot = resolve(home, "browser");
  const target = browserProfileDir(home, agent, profileId);
  ensureDir(target);
  const resolvedRoot = realExisting(browserRoot);
  const resolvedTarget = realExisting(target);
  const expected = target.replace(real(browserRoot), resolvedRoot);
  if (
    !inside(resolvedTarget, resolvedRoot) ||
    resolvedTarget === resolvedRoot ||
    resolvedTarget !== expected
  ) {
    throw new RunnerError("outside_work_dir", "Browser profile folder leaves the browser root");
  }
  return resolvedTarget;
}

export function buildChromeFlags(input: ChromeFlagsInput): string[] {
  return [
    input.headed ? "" : "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${input.profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--mute-audio",
    `--window-size=${input.viewport.width},${input.viewport.height}`,
    `--proxy-server=http://127.0.0.1:${input.proxyPort}`,
    "--proxy-bypass-list=<-loopback>",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
    ...(input.insecureTls ? ["--ignore-certificate-errors"] : []),
    ...(input.noSandbox || process.getuid?.() === 0 ? ["--no-sandbox"] : []),
    "about:blank",
  ].filter(Boolean);
}

export function browserCapabilities(
  displayDeps: DisplayDetectDeps | undefined,
  maxConcurrentBrowsers: number,
): BrowserCapabilities {
  const display = detectDisplay(displayDeps);
  return {
    headed: display.available,
    display,
    maxConcurrentBrowsers,
  };
}

export function assertSessionMode(headed: boolean | undefined, mode: HeadedMode): void {
  if (mode.explicit && Boolean(headed) !== mode.headed) {
    throw new RunnerError(
      "unsupported",
      `Session is already running in ${headed ? "headed" : "headless"} mode; close it first`,
    );
  }
}

export function sameScope(open: Principal, asked: Principal): void {
  if (scopeKey(open.scope) !== scopeKey(asked.scope)) {
    throw new RunnerError("not_allowed", "Your browser is open for another sector; close it there first");
  }
}

export async function spawnChrome(
  chrome: string,
  flags: string[],
  timeoutMs: number,
): Promise<{ proc: ChildProcess; wsUrl: string }> {
  const proc = spawn(chrome, flags, { stdio: ["ignore", "ignore", "pipe"] });
  try {
    const wsUrl = await new Promise<string>((resolveUrl, reject) => {
      let buf = "";
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.stderr?.off("data", onData);
        proc.off("error", onError);
        proc.off("exit", onExit);
      };
      const onData = (chunk: Buffer) => {
        buf += chunk.toString();
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
        if (m?.[1]) {
          cleanup();
          resolveUrl(m[1]);
        }
      };
      const onError = (err: Error) => {
        cleanup();
        reject(new RunnerError("browser_not_running", `The browser could not start: ${err.message}`));
      };
      const onExit = () => {
        cleanup();
        const fatal = /FATAL:[^\]]*\]\s*([^\n]{0,200})/.exec(buf)?.[1];
        reject(
          new RunnerError(
            "browser_not_running",
            `The browser closed while starting${fatal ? `: ${fatal}` : ""}`,
          ),
        );
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new RunnerError("browser_not_running", "The browser did not start"));
      }, timeoutMs);
      proc.stderr?.on("data", onData);
      proc.on("error", onError);
      proc.on("exit", onExit);
    });
    return { proc, wsUrl };
  } catch (err) {
    try {
      proc.kill("SIGKILL");
    } catch {}
    throw err;
  }
}

export function terminateChrome(proc: ChildProcess, force = false): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  if (typeof proc.pid !== "number") {
    const killer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }, 2000);
    killer.unref?.();
    proc.once("exit", () => clearTimeout(killer));
    try {
      proc.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {}
    return Promise.resolve();
  }
  return new Promise<void>((resolveExit) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      clearTimeout(hardStop);
      proc.off?.("exit", finish);
      proc.off?.("close", finish);
      resolveExit();
    };
    const killer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }, 2000);
    const hardStop = setTimeout(finish, 4000);
    killer.unref?.();
    hardStop.unref?.();
    proc.once("exit", finish);
    proc.once?.("close", finish);
    try {
      proc.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
      finish();
    }
  });
}

export async function teardownChrome(
  cdp: {
    send: (
      method: string,
      params?: Record<string, unknown>,
      sid?: string,
      timeoutMs?: number,
    ) => Promise<unknown>;
    close: () => void;
  },
  guard: { close: () => void },
  proc: ChildProcess,
  stopWaitMs: number,
): Promise<void> {
  await cdp.send("Browser.close", {}, undefined, stopWaitMs).catch(() => {});
  cdp.close();
  guard.close();
  await terminateChrome(proc);
}

export class BrowserPool {
  readonly maxConcurrentBrowsers: number;
  readonly humanWaitTimeoutMs: number;
  readonly defaultHeaded: boolean;
  private readonly slots = new Set<string>();
  private readonly leases = new Map<string, ProfileLease>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly humanTimers = new Map<string, { token: object; timer: ReturnType<typeof setTimeout> }>();

  constructor(opts?: BrowserPoolConfig) {
    const validated = validateBrowserConfig(opts);
    this.maxConcurrentBrowsers = validated.maxConcurrentBrowsers;
    this.humanWaitTimeoutMs = validated.humanWaitTimeoutMs;
    this.defaultHeaded = validated.defaultHeaded;
  }

  activeCount(sessions?: ReadonlyMap<string, unknown>, starting?: ReadonlyMap<string, unknown>): number {
    const keys = new Set<string>(this.slots);
    for (const k of this.closing.keys()) keys.add(k);
    if (sessions) for (const k of sessions.keys()) keys.add(k);
    if (starting) for (const k of starting.keys()) keys.add(k);
    return keys.size;
  }

  assertLease(key: string, profileId: string | undefined, owner: string): void {
    if (profileId === undefined) return;
    const lease = this.leases.get(key);
    if (!lease || lease.owner === null) return;
    if (owner !== lease.owner) {
      throw new RunnerError(
        "no_slot",
        `Browser profile "${profileId}" is exclusively locked by another owner`,
      );
    }
  }

  claimLease(key: string, profileId: string | undefined, owner: string | null): void {
    if (profileId === undefined) return;
    const existing = this.leases.get(key);
    if (existing) {
      if (existing.owner !== null && owner !== null && existing.owner !== owner) {
        throw new RunnerError(
          "no_slot",
          `Browser profile "${profileId}" is exclusively locked by another owner`,
        );
      }
      if (existing.owner === null && owner !== null) existing.owner = owner;
      return;
    }
    this.leases.set(key, { key, profileId, owner, acquiredAt: Date.now() });
  }

  reserveLaunch(
    key: string,
    profileId: string | undefined,
    owner: string | null,
    sessions?: ReadonlyMap<string, unknown>,
    starting?: ReadonlyMap<string, unknown>,
  ): void {
    if (this.closing.has(key)) {
      throw new RunnerError("no_slot", "Browser session is still closing");
    }
    if (owner !== null) this.assertLease(key, profileId, owner);
    const alreadyCounted = this.slots.has(key) || sessions?.has(key) === true || starting?.has(key) === true;
    if (!alreadyCounted && this.activeCount(sessions, starting) >= this.maxConcurrentBrowsers) {
      throw new RunnerError("no_slot", `Browser concurrency limit reached (${this.maxConcurrentBrowsers})`);
    }
    this.slots.add(key);
    if (profileId !== undefined) this.claimLease(key, profileId, owner);
  }

  syncHumanTimer(key: string, token: object, driver: "agent" | "person", onExpire: () => void): void {
    if (driver !== "person") {
      this.clearHumanTimer(key);
      return;
    }
    const existing = this.humanTimers.get(key);
    if (existing && existing.token === token) return;
    if (existing) clearTimeout(existing.timer);
    const entry: { token: object; timer: ReturnType<typeof setTimeout> } = {
      token,
      timer: setTimeout(() => {
        if (this.humanTimers.get(key) !== entry) return;
        this.humanTimers.delete(key);
        onExpire();
      }, this.humanWaitTimeoutMs),
    };
    entry.timer.unref?.();
    this.humanTimers.set(key, entry);
  }

  clearHumanTimer(key: string): void {
    const existing = this.humanTimers.get(key);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.humanTimers.delete(key);
  }

  preflightAgentAccess(
    key: string,
    profileId: string | undefined,
    owner: string,
    driver: "agent" | "person" | undefined,
  ): void {
    if (driver === "person") {
      throw new RunnerError("person_driving", "A person has control of this browser");
    }
    this.assertLease(key, profileId, owner);
  }

  closeGuard(
    key: string,
    profileId: string | undefined,
    owner: string,
    leaseOwner: string | undefined,
    by: "agent" | undefined,
  ): (driver: "agent" | "person" | undefined) => void {
    return (driver) => {
      if (by === "agent") this.preflightAgentAccess(key, profileId, owner, driver);
      else if (leaseOwner !== undefined) this.assertLease(key, profileId, leaseOwner);
    };
  }

  timeoutEvent(key: string, agent: Principal): HumanTimeoutEvent {
    return {
      sessionKey: key,
      agentId: agent.id,
      ...(agent.profileId !== undefined ? { profileId: agent.profileId } : {}),
      timeoutMs: this.humanWaitTimeoutMs,
    };
  }

  isClosing(key: string): boolean {
    return this.closing.has(key);
  }

  async waitClosing(key: string): Promise<void> {
    while (this.closing.has(key)) {
      await this.closing.get(key);
    }
  }

  closingKeys(): string[] {
    return [...this.closing.keys()];
  }

  runTeardown(key: string, work: () => Promise<void>): Promise<void> {
    this.clearHumanTimer(key);
    const done = work().finally(() => {
      this.release(key);
      if (this.closing.get(key) === done) this.closing.delete(key);
    });
    this.closing.set(key, done);
    return done;
  }

  release(key: string): void {
    this.clearHumanTimer(key);
    this.leases.delete(key);
    this.slots.delete(key);
  }
}
