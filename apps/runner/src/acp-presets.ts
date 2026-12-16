// Declarative registry of ACP harness presets for the runner.
// Each preset describes binary discovery, ACP launch arguments, sandbox network domains,
// blocked/reserved environment variables, and clean login/configuration detection.
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import type { HarnessExecutor, RunnerCli } from "@vanr/contract";
import { DOMAIN_RE, type RunnerTool } from "@vanr/engine/runner-protocol";
import type { AcpConfig } from "./config";
import {
  CLI_DOMAINS,
  findAntigravityTokenFile,
  findClineAuthFile,
  findCopilotAuthFiles,
  findHermesConfigFiles,
} from "./sandbox";

export type AcpExecutor = Exclude<HarnessExecutor, "claude_code" | "codex">;
export type AcpAuthMode = "subscription" | "configured";

export type CliRun = (
  cmd: string,
  args: string[],
  opts?: { env?: Record<string, string>; timeoutMs?: number },
) => { status: number | null; stdout: string; stderr?: string; error?: Error };

export interface AcpResolveContext {
  bins?: Partial<Record<AcpExecutor, string>>;
  acp?: AcpConfig | null;
  env?: Record<string, string | undefined>;
  which?: (name: string) => string | null;
}

export interface AcpArgsContext {
  acp?: AcpConfig | null;
  stateDir?: string;
}

export interface AcpDetectContext {
  bin: string;
  run: CliRun;
  acp?: AcpConfig | null;
  home: string;
  env: Record<string, string | undefined>;
  which?: (name: string) => string | null;
  now?: number;
}

export interface AcpPreset {
  readonly executor: AcpExecutor;
  readonly name: string;
  readonly tool: RunnerTool;
  readonly authMode: AcpAuthMode;
  readonly defaultBin?: string;
  readonly blockedEnv: readonly string[];
  readonly reservedEnv: readonly string[];
  readonly resolveBin: (ctx: AcpResolveContext) => string | null;
  readonly acpArgs: (ctx: AcpArgsContext) => string[];
  readonly domains: (ctx: { acp?: AcpConfig | null }) => string[];
  readonly detect: (ctx: AcpDetectContext) => RunnerCli | null;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a command name (via PATH or an injected lookup) or explicit file path to an executable.
 * Returns `null` when missing, a directory, or not executable.
 */
export function resolveExecutable(
  command: string,
  env: Record<string, string | undefined> = process.env,
  whichFn?: (name: string) => string | null,
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes(sep)) {
    const target = isAbsolute(trimmed) ? trimmed : resolve(trimmed);
    return isExecutableFile(target) ? target : null;
  }
  if (whichFn) return whichFn(trimmed);
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, trimmed);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function firstLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed.slice(0, 80);
  }
  return null;
}

function versionOf(run: CliRun, bin: string, timeoutMs?: number): string | null {
  const r = run(bin, ["--version"], timeoutMs ? { timeoutMs } : undefined);
  if (r.error || r.status !== 0) return null;
  return firstLine(r.stdout);
}

function extractCursorVersion(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^tip:/i.test(trimmed)) continue;
    return trimmed.slice(0, 80);
  }
  return firstLine(stdout);
}

const CURSOR_PATH_SEGMENT_RE = /^\.?cursor([._-].*)?$/i;

function isCursorInstallPath(candidate: string): boolean {
  const paths = [candidate];
  try {
    const real = realpathSync(candidate);
    if (real !== candidate) paths.push(real);
  } catch {
    // ignore unresolvable realpath; check candidate path only
  }
  return paths.some((p) => p.split(/[\\/]+/).some((seg) => CURSOR_PATH_SEGMENT_RE.test(seg)));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractCredentialMode(entry: Record<string, unknown>): string | null {
  for (const key of ["method", "authMethod", "auth_method", "authType", "auth_type", "type", "kind"]) {
    const val = entry[key];
    if (typeof val !== "string") continue;
    const normalized = val.trim().toLowerCase();
    if (!normalized || normalized === "credential") continue;
    return normalized;
  }
  return null;
}

/**
 * Strictly classifies stdout from `opencode auth list --format json --standalone`.
 * OpenCode exits 0 with `[]` when no credentials exist; only OAuth/subscription entries count as `"subscription"`.
 */
export function classifyOpencodeAuthList(rawStdout: string): "subscription" | "api_key" | "none" {
  const trimmed = rawStdout.trim();
  if (!trimmed) return "none";
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return "none";
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return "none";

  let hasOAuth = false;
  let hasApiKey = false;
  for (const item of parsed) {
    if (!isPlainRecord(item)) continue;
    const records: Record<string, unknown>[] = Array.isArray(item.connections)
      ? item.connections.filter(isPlainRecord)
      : [item];
    for (const rec of records) {
      const mode = extractCredentialMode(rec);
      if (mode === "oauth" || mode === "subscription") {
        hasOAuth = true;
      } else if (
        mode === "api" ||
        mode === "api_key" ||
        mode === "api-key" ||
        mode === "key" ||
        mode === "wellknown" ||
        mode === "well-known" ||
        mode === "env"
      ) {
        hasApiKey = true;
      }
    }
  }
  if (hasOAuth) return "subscription";
  if (hasApiKey) return "api_key";
  return "none";
}

function parseCursorStatus(r: { status: number | null; stdout: string; stderr?: string; error?: Error }): {
  recognized: boolean;
  login: "subscription" | "api_key" | "none";
} {
  if (r.error) return { recognized: false, login: "none" };
  const combined = `${r.stdout}\n${r.stderr ?? ""}`.trim();
  const jsonStart = r.stdout.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(r.stdout.slice(jsonStart).trim()) as unknown;
      if (isPlainRecord(parsed)) {
        const hasAuthShape =
          typeof parsed.isAuthenticated === "boolean" ||
          parsed.status === "authenticated" ||
          parsed.status === "unauthenticated";
        if (hasAuthShape) {
          const mode = extractCredentialMode(parsed);
          if (mode === "api_key" || mode === "api-key" || mode === "api" || mode === "key") {
            return { recognized: true, login: "api_key" };
          }
          if (parsed.isAuthenticated === true || parsed.status === "authenticated") {
            return { recognized: true, login: "subscription" };
          }
          return { recognized: true, login: "none" };
        }
      }
    } catch {
      // fall through to text parsing
    }
  }

  if (/api[\s_-]?key/i.test(combined)) return { recognized: true, login: "api_key" };
  if (/not (logged|signed) in|unauthenticated|logged out/i.test(combined)) {
    return { recognized: true, login: "none" };
  }
  if (r.status === 0 && /(logged in|signed in|authenticated)/i.test(combined)) {
    return { recognized: true, login: "subscription" };
  }
  return { recognized: /cursor/i.test(combined), login: "none" };
}

const antigravityPreset: AcpPreset = {
  executor: "antigravity",
  name: "Antigravity",
  tool: "antigravity",
  authMode: "subscription",
  defaultBin: "agy",
  blockedEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
  reservedEnv: ["ANTIGRAVITY_APP_DATA_DIR"],
  resolveBin: (ctx) => {
    const explicit = ctx.bins?.antigravity?.trim();
    if (explicit) return explicit;
    return resolveExecutable("agy", ctx.env, ctx.which);
  },
  acpArgs: ({ stateDir }) => [
    "acp",
    "--stdio",
    "--disable-telemetry",
    ...(stateDir ? ["--gemini-dir", stateDir, "--app-data-dir", "data"] : []),
  ],
  domains: () => [...CLI_DOMAINS.antigravity],
  detect: ({ bin, run, home, env, now }) => {
    const version = versionOf(run, bin);
    if (!version) return null;
    const token = findAntigravityTokenFile({
      home,
      appDataDir: env.ANTIGRAVITY_APP_DATA_DIR,
      now,
    });
    if (token?.kind === "subscription") return { version, login: "subscription", plan: null };
    if (token?.kind === "api_key") return { version, login: "api_key", plan: null };

    const status = run(bin, ["login", "--status"], { timeoutMs: 4000 });
    const text = `${status.stdout}\n${status.stderr ?? ""}`.trim();
    if (/api[\s_-]?key/i.test(text)) return { version, login: "api_key", plan: null };
    if (!status.error && status.status === 0 && !/not (signed|logged) in/i.test(text)) {
      return { version, login: "subscription", plan: null };
    }
    return { version, login: "none", plan: null };
  },
};

const genericAcpPreset: AcpPreset = {
  executor: "acp",
  name: "ACP Agent",
  tool: "acp",
  authMode: "configured",
  blockedEnv: [],
  reservedEnv: [],
  resolveBin: (ctx) => {
    const command = ctx.acp?.command?.trim();
    if (!command) return null;
    return resolveExecutable(command, ctx.env, ctx.which);
  },
  acpArgs: ({ acp }) => [...(acp?.args ?? [])],
  domains: ({ acp }) => [
    ...new Set((acp?.domains ?? []).map((d) => d.trim().toLowerCase()).filter((d) => DOMAIN_RE.test(d))),
  ],
  detect: ({ acp, env, which }) => {
    if (!acp?.command?.trim()) return null;
    if (!resolveExecutable(acp.command, env, which)) return null;
    return { version: "configured", login: "configured", plan: null };
  },
};

const opencodePreset: AcpPreset = {
  executor: "opencode",
  name: "OpenCode",
  tool: "opencode",
  authMode: "subscription",
  defaultBin: "opencode",
  blockedEnv: [
    "OPENCODE_API_KEY",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "XAI_API_KEY",
    "GROQ_API_KEY",
    "MISTRAL_API_KEY",
    "DEEPSEEK_API_KEY",
  ],
  reservedEnv: [
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_CONFIG_DIR",
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
  ],
  resolveBin: (ctx) => {
    const explicit = ctx.bins?.opencode?.trim();
    if (explicit) return explicit;
    return resolveExecutable("opencode", ctx.env, ctx.which);
  },
  acpArgs: () => ["acp"],
  domains: () => [...CLI_DOMAINS.opencode],
  detect: ({ bin, run, env }) => {
    const version = versionOf(run, bin);
    if (!version) return null;
    const auth = run(bin, ["auth", "list", "--format", "json", "--standalone"], { timeoutMs: 8000 });
    const classified = !auth.error && auth.status === 0 ? classifyOpencodeAuthList(auth.stdout) : "none";
    if (classified === "subscription") return { version, login: "subscription", plan: null };
    if (classified === "api_key") return { version, login: "api_key", plan: null };
    if (env.OPENCODE_API_KEY?.trim()) return { version, login: "api_key", plan: null };
    return { version, login: "none", plan: null };
  },
};

const cursorPreset: AcpPreset = {
  executor: "cursor",
  name: "Cursor",
  tool: "cursor",
  authMode: "subscription",
  defaultBin: "cursor-agent",
  blockedEnv: ["CURSOR_API_KEY", "CURSOR_API_KEY_FILE", "CURSOR_API_ENDPOINT", "GROK_BUILD_API_KEY"],
  reservedEnv: [
    "CURSOR_AUTH_TOKEN",
    "CURSOR_CONFIG_DIR",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
  ],
  resolveBin: (ctx) => {
    const explicit = ctx.bins?.cursor?.trim();
    if (explicit) return explicit;
    const primary = resolveExecutable("cursor-agent", ctx.env, ctx.which);
    if (primary) return primary;
    const fallback = resolveExecutable("agent", ctx.env, ctx.which);
    return fallback && isCursorInstallPath(fallback) ? fallback : null;
  },
  acpArgs: () => ["acp"],
  domains: () => [...CLI_DOMAINS.cursor],
  detect: ({ bin, run, env }) => {
    const versionRun = run(bin, ["--version"]);
    if (versionRun.error || versionRun.status !== 0) return null;
    const version = extractCursorVersion(versionRun.stdout);
    if (!version) return null;

    const versionRaw = `${versionRun.stdout}\n${versionRun.stderr ?? ""}`;
    if (!/cursor/i.test(versionRaw)) {
      const help = run(bin, ["--help"], { timeoutMs: 4000 });
      const helpText = `${help.stdout}\n${help.stderr ?? ""}`;
      if (help.error || !/cursor/i.test(helpText)) return null;
    }

    if (env.CURSOR_API_KEY?.trim() || env.CURSOR_API_KEY_FILE?.trim() || env.GROK_BUILD_API_KEY?.trim()) {
      return { version, login: "api_key", plan: null };
    }

    const status = run(bin, ["status"], { timeoutMs: 4000 });
    return { version, login: parseCursorStatus(status).login, plan: null };
  },
};

function parseAuthStatusOutput(r: {
  status: number | null;
  stdout: string;
  stderr?: string;
  error?: Error;
}): {
  recognized: boolean;
  login: "subscription" | "api_key" | "none";
} {
  if (r.error) return { recognized: false, login: "none" };
  const combined = `${r.stdout}\n${r.stderr ?? ""}`.trim();
  if (!combined) return { recognized: false, login: "none" };
  const jsonStart = r.stdout.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(r.stdout.slice(jsonStart).trim()) as unknown;
      if (isPlainRecord(parsed)) {
        const hasAuthShape =
          typeof parsed.isAuthenticated === "boolean" ||
          typeof parsed.loggedIn === "boolean" ||
          parsed.status === "authenticated" ||
          parsed.status === "unauthenticated" ||
          parsed.status === "logged_out";
        if (hasAuthShape) {
          const mode = extractCredentialMode(parsed);
          if (mode === "api_key" || mode === "api-key" || mode === "api" || mode === "key") {
            return { recognized: true, login: "api_key" };
          }
          if (
            parsed.isAuthenticated === false ||
            parsed.loggedIn === false ||
            parsed.status === "unauthenticated" ||
            parsed.status === "logged_out"
          ) {
            return { recognized: true, login: "none" };
          }
          if (
            parsed.isAuthenticated === true ||
            parsed.loggedIn === true ||
            parsed.status === "authenticated"
          ) {
            return { recognized: true, login: "subscription" };
          }
          return { recognized: true, login: "none" };
        }
      }
    } catch {
      // fall through to text parsing
    }
  }

  // Always check negative states before positives so "Not logged in" never matches "logged in".
  if (
    /not (logged|signed) in|not authenticated|unauthenticated|logged out|no (active )?(account|auth|credentials|login)/i.test(
      combined,
    )
  ) {
    return { recognized: true, login: "none" };
  }
  if (/api[\s_-]?key|using (environment|env) token|token from env/i.test(combined)) {
    return { recognized: true, login: "api_key" };
  }
  if (r.status === 0 && /(logged in|signed in|authenticated)/i.test(combined)) {
    return { recognized: true, login: "subscription" };
  }
  return { recognized: false, login: "none" };
}

const BARE_VERSION_RE = /^v?\d+(?:\.\d+)+(?:[-+][A-Za-z0-9._-]+)?$/;

/**
 * Confirms product identity via `--version` (matching `productRe`), or via `--help` only when
 * `--version` prints a bare version number without another product name.
 */
function verifyProductVersion(run: CliRun, bin: string, productRe: RegExp): string | null {
  const versionRun = run(bin, ["--version"]);
  if (versionRun.error || versionRun.status !== 0) return null;
  const version = firstLine(versionRun.stdout);
  if (!version) return null;
  const versionRaw = `${versionRun.stdout}\n${versionRun.stderr ?? ""}`;
  if (productRe.test(versionRaw)) return version;
  if (!BARE_VERSION_RE.test(version)) return null;
  const help = run(bin, ["--help"], { timeoutMs: 4000 });
  const helpText = `${help.stdout}\n${help.stderr ?? ""}`;
  if (help.error || !productRe.test(helpText)) return null;
  return version;
}

const clinePreset: AcpPreset = {
  executor: "cline",
  name: "Cline",
  tool: "cline",
  authMode: "subscription",
  defaultBin: "cline",
  blockedEnv: [
    "CLINE_API_KEY",
    "CLINE_API_KEY_FILE",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "XAI_API_KEY",
    "DEEPSEEK_API_KEY",
    "MISTRAL_API_KEY",
    "GROQ_API_KEY",
  ],
  reservedEnv: ["CLINE_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"],
  resolveBin: (ctx) => {
    const explicit = ctx.bins?.cline?.trim();
    if (explicit) return explicit;
    return resolveExecutable("cline", ctx.env, ctx.which);
  },
  acpArgs: () => ["--acp"],
  domains: () => [...CLI_DOMAINS.cline],
  detect: ({ bin, run, home, env, now }) => {
    const version = verifyProductVersion(run, bin, /cline/i);
    if (!version) return null;
    if (env.CLINE_API_KEY?.trim() || env.CLINE_API_KEY_FILE?.trim()) {
      return { version, login: "api_key", plan: null };
    }
    const token = findClineAuthFile({ home, clineDir: env.CLINE_DIR, now });
    if (token?.kind === "api_key") return { version, login: "api_key", plan: null };

    const status = run(bin, ["auth", "status"], { timeoutMs: 4000 });
    const parsed = parseAuthStatusOutput(status);
    if (token?.kind === "subscription") {
      if (parsed.recognized && parsed.login !== "subscription") {
        return { version, login: parsed.login, plan: null };
      }
      return { version, login: "subscription", plan: null };
    }
    // Without a mountable local OAuth file, turns cannot authenticate; never report "subscription".
    return { version, login: parsed.login === "api_key" ? "api_key" : "none", plan: null };
  },
};

const copilotPreset: AcpPreset = {
  executor: "copilot",
  name: "GitHub Copilot",
  tool: "copilot",
  authMode: "subscription",
  defaultBin: "copilot",
  blockedEnv: [
    "COPILOT_GITHUB_TOKEN",
    "GITHUB_COPILOT_TOKEN",
    "COPILOT_PROVIDER_API_KEY",
    "COPILOT_PROVIDER_BASE_URL",
    "COPILOT_PROVIDER_BEARER_TOKEN",
    "COPILOT_PROVIDER_TYPE",
    "COPILOT_PROVIDER_WIRE_API",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ],
  reservedEnv: ["COPILOT_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"],
  resolveBin: (ctx) => {
    const explicit = ctx.bins?.copilot?.trim();
    if (explicit) return explicit;
    return resolveExecutable("copilot", ctx.env, ctx.which);
  },
  acpArgs: () => ["--acp"],
  domains: () => [...CLI_DOMAINS.copilot],
  detect: ({ bin, run, home, env, now }) => {
    const version = verifyProductVersion(run, bin, /copilot/i);
    if (!version) return null;
    if (
      env.COPILOT_PROVIDER_API_KEY?.trim() ||
      env.COPILOT_PROVIDER_BASE_URL?.trim() ||
      env.COPILOT_PROVIDER_BEARER_TOKEN?.trim()
    ) {
      return { version, login: "api_key", plan: null };
    }
    const auth = findCopilotAuthFiles({ home, copilotHome: env.COPILOT_HOME, now });
    if (auth?.kind === "api_key") return { version, login: "api_key", plan: null };
    if (auth?.kind === "subscription") {
      const status = run(bin, ["auth", "status"], { timeoutMs: 4000 });
      const parsed = parseAuthStatusOutput(status);
      if (parsed.recognized && parsed.login !== "subscription") {
        return { version, login: parsed.login, plan: null };
      }
      return { version, login: "subscription", plan: null };
    }
    if (env.COPILOT_GITHUB_TOKEN?.trim() || env.GITHUB_COPILOT_TOKEN?.trim()) {
      return { version, login: "api_key", plan: null };
    }

    // Without mountable local auth files, turns fail closed with not_logged_in; never report "subscription".
    const status = run(bin, ["auth", "status"], { timeoutMs: 4000 });
    const parsed = parseAuthStatusOutput(status);
    return { version, login: parsed.login === "api_key" ? "api_key" : "none", plan: null };
  },
};

// Hermes operates under the "configured" model: local configuration controlled by the machine owner in ~/.hermes/.
const hermesPreset: AcpPreset = {
  executor: "hermes",
  name: "Hermes",
  tool: "hermes",
  authMode: "configured",
  defaultBin: "hermes",
  blockedEnv: [],
  reservedEnv: ["HERMES_HOME"],
  resolveBin: (ctx) => {
    const explicit = ctx.bins?.hermes?.trim();
    if (explicit) return explicit;
    return resolveExecutable("hermes", ctx.env, ctx.which);
  },
  acpArgs: () => ["acp"],
  domains: () => [...CLI_DOMAINS.hermes],
  detect: ({ bin, run, home, env }) => {
    const version = verifyProductVersion(run, bin, /hermes/i);
    if (!version) return null;
    const cfg = findHermesConfigFiles({ home, hermesHome: env.HERMES_HOME });
    return { version, login: cfg ? "configured" : "none", plan: null };
  },
};

export const ACP_PRESETS: readonly AcpPreset[] = [
  antigravityPreset,
  genericAcpPreset,
  opencodePreset,
  cursorPreset,
  clinePreset,
  copilotPreset,
  hermesPreset,
];

const PRESETS_BY_EXECUTOR = new Map<string, AcpPreset>(ACP_PRESETS.map((p) => [p.executor, p]));

export function getAcpPreset(executor: string): AcpPreset | null {
  return PRESETS_BY_EXECUTOR.get(executor) ?? null;
}

export function registeredAcpTools(): RunnerTool[] {
  return ACP_PRESETS.map((p) => p.tool);
}

export function detectAcpExecutors(ctx: AcpResolveContext): AcpExecutor[] {
  const found: AcpExecutor[] = [];
  for (const preset of ACP_PRESETS) {
    if (preset.resolveBin(ctx)) found.push(preset.executor);
  }
  return found;
}

/**
 * Env vars stripped only for presets that declare them (e.g. `copilot`), never blocked globally
 * so ordinary agents can still store and use `GITHUB_TOKEN`/`GH_TOKEN` secrets.
 */
const PRESET_SCOPED_BLOCKED_ENV: ReadonlySet<string> = new Set(["GH_TOKEN", "GITHUB_TOKEN"]);

export const ACP_BLOCKED_ENV: ReadonlySet<string> = new Set(
  ACP_PRESETS.flatMap((p) => p.blockedEnv).filter((name) => !PRESET_SCOPED_BLOCKED_ENV.has(name)),
);

export const ACP_RESERVED_ENV: ReadonlySet<string> = new Set(ACP_PRESETS.flatMap((p) => p.reservedEnv));
