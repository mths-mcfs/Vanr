// Claude Code and Codex on the plan of whoever paired the runner. The login stays in the CLI itself (the
// runner and the server never see a token). The danger is the CLI swapping the plan for an API key without
// anyone noticing: `ANTHROPIC_API_KEY` in the environment wins over the subscription in `claude -p`, and an
// agent secret with that name would land in the process environment. So the runner starts the CLIs with a
// clean environment, rejects secrets with those names and checks the login before each use (`claude auth
// status`, `codex login status`). If the CLI is not on the plan, the turn does not run.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessExecutor, RunnerCli } from "@vanr/contract";
import {
  blockedEnv as blockedEnvName,
  type CliStates,
  reservedSecretName as reservedName,
} from "@vanr/engine/runner-protocol";
import { PRODUCT } from "@vanr/product";
import { RunnerError } from "./access";
import {
  ACP_BLOCKED_ENV,
  ACP_PRESETS,
  ACP_RESERVED_ENV,
  type AcpAuthMode,
  type CliRun,
  getAcpPreset,
} from "./acp-presets";
import type { AcpConfig } from "./config";

const RUNNER_PREFIX = `${PRODUCT.slug.toUpperCase()}_`;

export const blockedEnv = (name: string) => blockedEnvName(name) || ACP_BLOCKED_ENV.has(name);

/** Names an agent secret may not have (plus the runner's own variables). */
export const reservedSecretName = (name: string) =>
  reservedName(name) ||
  ACP_BLOCKED_ENV.has(name) ||
  ACP_RESERVED_ENV.has(name) ||
  name.startsWith(RUNNER_PREFIX);

/**
 * Environment of a process the runner starts: the runner's own minus the blocked variables, the agent's
 * secrets (no reserved name) and the runner's own variables (`internal`, e.g. the MCP bridge).
 */
export function cliEnv(
  add: {
    secrets?: Record<string, string>;
    internal?: Record<string, string>;
    blocked?: readonly string[];
  } = {},
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const extra = add.blocked?.length ? new Set(add.blocked) : null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && !blockedEnv(k) && !extra?.has(k)) out[k] = v;
  }
  for (const [k, v] of Object.entries(add.secrets ?? {})) {
    if (!reservedSecretName(k) && !extra?.has(k)) out[k] = v;
  }
  Object.assign(out, add.internal ?? {});
  return out;
}

/**
 * An agent command (`execute_code`, a shell job): the `claude` and `codex` called from inside it find an
 * empty config folder, not the login of whoever paired. It does not stop someone who wants around it (the
 * command runs as the runner's user and can read the person's folder); it avoids using the plan by accident.
 */
export function noPlanEnv(root: string): Record<string, string> {
  const claude = join(root, ".cli", "claude");
  const codex = join(root, ".cli", "codex");
  const antigravity = join(root, ".cli", "antigravity");
  for (const dir of [claude, codex, antigravity]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, ANTIGRAVITY_APP_DATA_DIR: antigravity };
}

export type Executor = HarnessExecutor;
export interface CliBins {
  claude: string;
  codex: string;
  antigravity?: string;
  acp?: string;
  opencode?: string;
  cursor?: string;
  cline?: string;
  copilot?: string;
  hermes?: string;
}

type Run = CliRun;

export const createCliRun =
  (baseEnv: Record<string, string | undefined>, extraBlocked?: readonly string[]): Run =>
  (cmd, args, opts) => {
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: opts?.timeoutMs ?? 8000,
      // Always filter explicit opts.env through cliEnv so global and preset blocked env vars can never bypass hygiene.
      env: cliEnv({ blocked: extraBlocked }, opts?.env ?? baseEnv),
    });
    return {
      status: r.status,
      stdout: `${r.stdout ?? ""}`,
      stderr: `${r.stderr ?? ""}`,
      ...(r.error ? { error: r.error } : {}),
    };
  };

const makeDefaultRun = createCliRun;

const word = (v: unknown) => (typeof v === "string" && /^[\w.-]{1,40}$/.test(v) ? v : null);

function versionOf(run: Run, cmd: string): string | null {
  const r = run(cmd, ["--version"]);
  if (r.error || r.status !== 0) return null;
  return r.stdout.trim().split("\n")[0]?.trim().slice(0, 80) || null;
}

/**
 * `claude auth status --json`: `authMethod` `claude.ai` is the subscription login and `oauth_token` is the
 * token from `claude setup-token` (also the plan). `api_key`, `api_key_helper` and `third_party`
 * bill outside the plan.
 */
function claudeState(run: Run, bin: string): RunnerCli | null {
  const version = versionOf(run, bin);
  if (!version) return null;
  const r = run(bin, ["auth", "status", "--json"]);
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(r.stdout.trim() || "null") as Record<string, unknown> | null;
  } catch {
    json = null;
  }
  if (!json || typeof json !== "object")
    return { version, login: r.status === 0 ? "unknown" : "none", plan: null };
  const method = word(json.authMethod);
  const login =
    json.loggedIn !== true || method === "none"
      ? "none"
      : method === "claude.ai" || method === "oauth_token"
        ? "subscription"
        : "api_key";
  return { version, login, plan: login === "subscription" ? word(json.subscriptionType) : null };
}

/**
 * `codex login status` writes "Logged in using ChatGPT" (subscription) or "... an API key" to stderr.
 */
function codexState(run: Run, bin: string): RunnerCli | null {
  const version = versionOf(run, bin);
  if (!version) return null;
  const r = run(bin, ["login", "status"]);
  const text = `${r.stdout}\n${r.stderr ?? ""}`.trim();
  const login = /chatgpt/i.test(text)
    ? "subscription"
    : /api key/i.test(text)
      ? "api_key"
      : r.status === 0
        ? "unknown"
        : "none";
  return { version, login, plan: login === "subscription" ? "chatgpt" : null };
}

const TTL_MS = 10 * 60_000;

export interface CliWatchOptions {
  bins: CliBins;
  installed: HarnessExecutor[] | (() => HarnessExecutor[]);
  acp?: AcpConfig | null | (() => AcpConfig | null | undefined);
  home?: string;
  env?: Record<string, string | undefined>;
  which?: (name: string) => string | null;
  run?: Run;
  now?: () => number;
}

/** State of the CLIs, kept for 10 minutes (`hello` and `cli.changed` carry it to the server). */
export class CliWatch {
  private cache: { at: number; value: CliStates } | null = null;

  constructor(private readonly opts: CliWatchOptions) {}

  private getAcp(): AcpConfig | null {
    const raw = typeof this.opts.acp === "function" ? this.opts.acp() : this.opts.acp;
    return raw ?? null;
  }

  private getInstalled(): HarnessExecutor[] {
    return typeof this.opts.installed === "function" ? this.opts.installed() : this.opts.installed;
  }

  private detect(): CliStates {
    const env = this.opts.env ?? process.env;
    const run = this.opts.run ?? makeDefaultRun(env);
    const installed = this.getInstalled();
    const acp = this.getAcp();
    const home = this.opts.home ?? homedir();
    const now = (this.opts.now ?? Date.now)();
    const out: CliStates = {};
    if (installed.includes("claude_code")) {
      const s = claudeState(run, this.opts.bins.claude);
      if (s) out.claude_code = s;
    }
    if (installed.includes("codex")) {
      const s = codexState(run, this.opts.bins.codex);
      if (s) out.codex = s;
    }
    for (const preset of ACP_PRESETS) {
      if (!installed.includes(preset.executor)) continue;
      const bin = preset.resolveBin({
        bins: this.opts.bins,
        acp,
        env,
        which: this.opts.which,
      });
      if (!bin) continue;
      const presetRun = this.opts.run ?? makeDefaultRun(env, preset.blockedEnv);
      const s = preset.detect({ bin, run: presetRun, acp, home, env, which: this.opts.which, now });
      if (s) out[preset.executor] = s;
    }
    return out;
  }

  states(fresh = false): CliStates {
    const now = (this.opts.now ?? Date.now)();
    if (fresh || !this.cache || now - this.cache.at > TTL_MS) this.cache = { at: now, value: this.detect() };
    return this.cache.value;
  }

  /** Before using any harness executor: checks subscription login or explicit local configuration. */
  requireReady(executor: HarnessExecutor): RunnerCli {
    const preset = getAcpPreset(executor);
    const authMode: AcpAuthMode = preset?.authMode ?? "subscription";
    const expectedLogin = authMode === "configured" ? "configured" : "subscription";
    const name =
      preset?.name ??
      (executor === "codex" ? "Codex" : executor === "claude_code" ? "Claude Code" : executor);

    let state = this.states()[executor];
    if (state?.login !== expectedLogin) state = this.states(true)[executor];

    if (authMode === "configured") {
      if (!state || state.login !== "configured") {
        throw new RunnerError("not_logged_in", `${name} is not configured in this environment`);
      }
      return state;
    }

    if (!state) throw new RunnerError("not_logged_in", `${name} is not installed in this environment`);
    if (state.login === "api_key")
      throw new RunnerError(
        "not_logged_in",
        `${name} in this environment uses an API key, not a plan; log in with your subscription`,
      );
    if (state.login !== "subscription")
      throw new RunnerError("not_logged_in", `${name} in this environment is not logged in to a plan`);
    return state;
  }

  /** Before using the CLI: it must be on the plan. Checks again if the cache says it is not. */
  requireSubscription(executor: "claude_code" | "codex"): RunnerCli {
    return this.requireReady(executor);
  }
}
