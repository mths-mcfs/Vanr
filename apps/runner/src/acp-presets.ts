// Declarative registry of ACP harness presets for the runner.
// Each preset describes binary discovery, ACP launch arguments, sandbox network domains,
// blocked/reserved environment variables, and clean login/configuration detection.
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import type { HarnessExecutor, RunnerCli } from "@vanr/contract";
import { DOMAIN_RE, type RunnerTool } from "@vanr/engine/runner-protocol";
import type { AcpConfig } from "./config";
import { CLI_DOMAINS, findAntigravityTokenFile } from "./sandbox";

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

export const ACP_PRESETS: readonly AcpPreset[] = [antigravityPreset, genericAcpPreset];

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

export const ACP_BLOCKED_ENV: ReadonlySet<string> = new Set(ACP_PRESETS.flatMap((p) => p.blockedEnv));

export const ACP_RESERVED_ENV: ReadonlySet<string> = new Set(ACP_PRESETS.flatMap((p) => p.reservedEnv));
