import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { HarnessExecutor, RunnerSandbox } from "@vanr/contract";
import { PRODUCT } from "@vanr/product";
import { agentDir, inside, type Principal, protectedUnder, RunnerError } from "./access";
import { which } from "./jobs";

export const WINDOWS_SANDBOX_REASON =
  "No native Windows sandbox yet; run vanr-runner inside WSL2 (Linux) for sandboxed commands, validation, and ACP harnesses";

export type NetworkMode = "off" | "allowlist" | "open";
export interface FsPolicy {
  denyRead: string[];
  allowRead: string[];
  allowWrite: string[];
  denyWrite: string[];
}

export interface WrapInput {
  command: string;
  fs: FsPolicy;
  domains: string[];
  mode: NetworkMode;
  signal?: AbortSignal;
}

export interface Wrapped {
  command: string;
  unchecked?: string[];
  blocked(): string[];
  release(): void;
}

export interface CommandSandbox {
  status(): RunnerSandbox;
  wrap(input: WrapInput): Promise<Wrapped>;
  close(): Promise<void>;
}

function v4Private(ip: string): boolean {
  const [a = 0, b = 0] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function v6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().replace(/%.*$/, "");
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
  if (v4) {
    const [a = 0, b = 0, c = 0, d = 0] = v4.split(".").map(Number);
    text = `${text.slice(0, -v4.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const part = (s: string) => (s ? s.split(":").map((g) => Number.parseInt(g, 16)) : []);
  const left = part(head);
  const right = tail === undefined ? [] : part(tail);
  const zeros = 8 - left.length - right.length;
  if (tail === undefined ? zeros !== 0 : zeros < 0) return null;
  const groups = [...left, ...Array<number>(zeros).fill(0), ...right];
  return groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

const v4Of = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

export function privateIp(ip: string): boolean {
  if (isIP(ip) === 4) return v4Private(ip);
  const g = v6Groups(ip);
  if (!g) return true;
  const [g0 = 0, g1 = 0, g2 = 0, , , g5 = 0, g6 = 0, g7 = 0] = g;
  const zeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeroTo(5) && g5 === 0xffff) return v4Private(v4Of(g6, g7));
  if (zeroTo(6)) return true;
  if (g0 === 0x64 && g1 === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4Private(v4Of(g6, g7));
  if (g0 === 0x2002) return v4Private(v4Of(g1, g2));
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00;
}

/** Resolves here and in proxy; DNS rebinding between them is caught by proxy. */
export async function privateDestination(host: string): Promise<boolean> {
  const bare = host
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  try {
    const ips = (await lookup(bare, { all: true })).map((a) => a.address);
    return ips.length === 0 || ips.some(privateIp);
  } catch {
    return true;
  }
}

const DENIED_DOMAINS = ["169.254.169.254", "metadata.google.internal", "metadata.goog"];

/** Proxy checks dialed IP directly so DNS rebinding cannot reach private ranges. */
export const DENIED_RESOLVED_ADDRESSES = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "fc00::/7",
];

/** Unlisted hosts allowed only while every live process runs in open mode. */
export class NetworkModes {
  private readonly live = new Map<string, NetworkMode>();
  add(id: string, mode: NetworkMode): void {
    this.live.set(id, mode);
  }
  remove(id: string): void {
    this.live.delete(id);
  }
  unlistedAllowed(): boolean {
    if (this.live.size === 0) return false;
    for (const mode of this.live.values()) if (mode !== "open") return false;
    return true;
  }
}

export const CLI_DOMAINS: Record<
  "claude_code" | "codex" | "antigravity" | "opencode" | "cursor" | "cline" | "copilot" | "hermes",
  string[]
> = {
  claude_code: [
    "api.anthropic.com",
    "*.anthropic.com",
    "claude.ai",
    "*.claude.ai",
    "claude.com",
    "*.claude.com",
  ],
  codex: ["chatgpt.com", "*.chatgpt.com", "openai.com", "*.openai.com"],
  antigravity: [
    "*.googleapis.com",
    "googleapis.com",
    "daily-cloudcode-pa.googleapis.com",
    "cloudcode-pa.googleapis.com",
    "accounts.google.com",
    "oauth2.googleapis.com",
  ],
  opencode: [
    "api.anthropic.com",
    "api.openai.com",
    "chatgpt.com",
    "generativelanguage.googleapis.com",
    "cloudcode-pa.googleapis.com",
    "opencode.ai",
    "*.opencode.ai",
    "models.dev",
    "api.githubcopilot.com",
  ],
  cursor: ["cursor.sh", "*.cursor.sh", "api2.cursor.sh", "cursor.com", "*.cursor.com"],
  cline: ["api.cline.bot", "*.cline.bot", "app.cline.bot"],
  copilot: [
    "api.githubcopilot.com",
    "*.githubcopilot.com",
    "api.github.com",
    "copilot-proxy.githubusercontent.com",
  ],
  hermes: [
    "api.anthropic.com",
    "api.openai.com",
    "openrouter.ai",
    "generativelanguage.googleapis.com",
    "api.deepseek.com",
    "api.x.ai",
    "api.mistral.ai",
    "api.moonshot.ai",
    "api.nousresearch.com",
    "*.nousresearch.com",
  ],
};

const SOCKET_DIRS = (uid: number) => [
  `/run/user/${uid}`,
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/run/dbus",
  "/var/run/dbus",
  "/run/snapd.socket",
  "/run/snapd-snap.socket",
  "/tmp/.X11-unix",
  "/tmp/.ICE-unix",
];

const SENSITIVE = [".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".password-store", ".netrc"];

export const SESSION_ENV = [
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "GPG_AGENT_INFO",
  "DBUS_SESSION_BUS_ADDRESS",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "DOCKER_HOST",
];

const HOME_ROOTS = ["/home", "/Users", "/root", "/var/root"];

export interface PolicyContext {
  home: string;
  runnerHome: string;
  uid: number;
  path: string;
  cliDirs?: Partial<
    Record<
      "claude_code" | "codex" | "antigravity" | "opencode" | "cursor" | "cline" | "copilot" | "hermes",
      string
    >
  >;
}

export const defaultPolicyContext = (runnerHome: string): PolicyContext => {
  const cliDirs: NonNullable<PolicyContext["cliDirs"]> = {};
  if (process.env.CLAUDE_CONFIG_DIR) cliDirs.claude_code = resolve(process.env.CLAUDE_CONFIG_DIR);
  if (process.env.CODEX_HOME) cliDirs.codex = resolve(process.env.CODEX_HOME);
  if (process.env.ANTIGRAVITY_APP_DATA_DIR)
    cliDirs.antigravity = resolve(process.env.ANTIGRAVITY_APP_DATA_DIR);
  if (process.env.XDG_DATA_HOME) cliDirs.opencode = join(resolve(process.env.XDG_DATA_HOME), "opencode");
  if (process.env.CURSOR_CONFIG_DIR) cliDirs.cursor = resolve(process.env.CURSOR_CONFIG_DIR);
  else if (process.env.XDG_CONFIG_HOME) cliDirs.cursor = join(resolve(process.env.XDG_CONFIG_HOME), "cursor");
  if (process.env.CLINE_DIR) cliDirs.cline = resolve(process.env.CLINE_DIR);
  if (process.env.COPILOT_HOME) cliDirs.copilot = resolve(process.env.COPILOT_HOME);
  if (process.env.HERMES_HOME) cliDirs.hermes = resolve(process.env.HERMES_HOME);
  return {
    home: homedir(),
    runnerHome,
    uid: typeof process.getuid === "function" ? process.getuid() : 0,
    path: process.env.PATH ?? "",
    cliDirs,
  };
};

const existing = (paths: string[]) => [...new Set(paths.map((p) => resolve(p)))].filter((p) => existsSync(p));

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

const sensitive = (p: string) => p.split("/").some((part) => SENSITIVE.includes(part));

export function pathDirsInHome(ctx: PolicyContext): string[] {
  return ctx.path
    .split(delimiter)
    .filter(Boolean)
    .map((d) => realOrSelf(resolve(d)))
    .filter(
      (d) =>
        inside(d, ctx.home) &&
        d !== resolve(ctx.home) &&
        !inside(d, ctx.runnerHome) &&
        !inside(ctx.runnerHome, d) &&
        !sensitive(d),
    );
}

export const claudeProjectDir = (home: string, cwd: string) =>
  join(home, ".claude", "projects", resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-"));

/** Mount cwd's Claude conversation dir only when cwd belongs to the agent. */
export function cliPaths(
  executor: "claude_code" | "codex",
  ctx: PolicyContext,
  bin: string | null,
  ownCwd: string | null,
): { read: string[]; write: string[]; denyRead: string[]; denyWrite: string[]; ensure: string[] } {
  const binDir = bin ? dirname(realOrSelf(bin)) : null;
  const read = binDir && !inside(binDir, ctx.runnerHome) ? [binDir] : [];
  if (executor === "claude_code") {
    const dir = join(ctx.home, ".claude");
    const own = ownCwd ? [claudeProjectDir(ctx.home, ownCwd)] : [];
    return {
      // Read-only ~/.claude.json prevents mutating MCP servers run outside sandbox.
      read: [...read, join(ctx.home, ".claude.json"), ...own],
      write: [dir, ...own],
      // Hide personal conversations/memory from other projects to keep them out of context.
      denyRead: [
        "projects",
        "history.jsonl",
        "sessions",
        "session-env",
        "shell-snapshots",
        "file-history",
        "paste-cache",
        "todos",
        "backups",
      ].map((f) => join(dir, f)),
      denyWrite: [
        "settings.json",
        "settings.local.json",
        "hooks",
        "commands",
        "agents",
        "skills",
        "plugins",
        "output-styles",
        "CLAUDE.md",
        "keybindings.json",
      ].map((f) => join(dir, f)),
      ensure: existsSync(dir) ? own : [],
    };
  }
  const dir = join(ctx.home, ".codex");
  return {
    read,
    write: [dir],
    denyRead: [],
    denyWrite: ["config.toml", "AGENTS.md", "rules", "prompts", "skills", "hooks.json"].map((f) =>
      join(dir, f),
    ),
    ensure: [],
  };
}

const CLI_STATE = {
  claude_code: {
    name: "Claude Code",
    dir: ".claude",
    login: ".credentials.json",
    env: "CLAUDE_CONFIG_DIR",
    folder: "claude",
  },
  codex: { name: "Codex", dir: ".codex", login: "auth.json", env: "CODEX_HOME", folder: "codex" },
} as const;

export const noLoginFile = (executor: "claude_code" | "codex") =>
  `On this computer ${CLI_STATE[executor].name} keeps its login outside a file (the system keychain), or nobody has signed in to it yet; agent sessions cannot use that login yet.`;

export const personalCliDir = (executor: "claude_code" | "codex", ctx: PolicyContext) =>
  ctx.cliDirs?.[executor] ?? join(ctx.home, CLI_STATE[executor].dir);

const CLI_STATE_FOLDER: Record<HarnessExecutor, string> = {
  claude_code: "claude",
  codex: "codex",
  antigravity: "antigravity",
  acp: "acp",
  opencode: "opencode",
  cursor: "cursor",
  cline: "cline",
  copilot: "copilot",
  hermes: "hermes",
};

export function agentCliStateDir(ctx: PolicyContext, agent: Principal, executor: HarnessExecutor) {
  return join(resolve(ctx.runnerHome), "cli", agentDir(agent), CLI_STATE_FOLDER[executor]);
}

const ANTIGRAVITY_TOKEN_FILES = ["antigravity-oauth-token", "acp_token.json", "oauth_creds.json"] as const;
const ANTIGRAVITY_TOKEN_MAX_BYTES = 256 * 1024;
const RAW_TOKEN_RE = /^[A-Za-z0-9._~+/=-]{8,8192}$/;

export interface AntigravityTokenMatch {
  kind: "subscription" | "api_key";
  path: string;
  filename: (typeof ANTIGRAVITY_TOKEN_FILES)[number];
}

export function personalAntigravityDirs(ctx: Pick<PolicyContext, "home" | "cliDirs">): string[] {
  if (ctx.cliDirs?.antigravity) return [resolve(ctx.cliDirs.antigravity)];
  return [join(ctx.home, ".gemini", "antigravity-cli"), join(ctx.home, ".config", "antigravity-cli")];
}

function nonEmptyField(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return null;
}

function isExpiredToken(obj: Record<string, unknown>, now: number): boolean {
  for (const key of ["expiry_date", "expires_at", "expiresAt", "expires"]) {
    const raw = obj[key];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      const ms = raw < 1e12 ? raw * 1000 : raw;
      return ms <= now;
    }
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed <= now;
    }
  }
  return false;
}

function classifyAntigravityTokenFile(
  path: string,
  filename: (typeof ANTIGRAVITY_TOKEN_FILES)[number],
  now: number,
): AntigravityTokenMatch | null {
  let real: string;
  try {
    real = realpathSync(path);
    const st = statSync(real);
    if (!st.isFile() || st.size === 0 || st.size > ANTIGRAVITY_TOKEN_MAX_BYTES) return null;
  } catch {
    return null;
  }
  let text: string;
  try {
    text = readFileSync(real, "utf8").trim();
  } catch {
    return null;
  }
  if (!text) return null;
  if (text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const method = nonEmptyField(obj, [
      "authMethod",
      "auth_method",
      "authType",
      "auth_type",
      "type",
    ])?.toLowerCase();
    if (method === "api_key" || method === "api-key") return { kind: "api_key", path: real, filename };
    const hasOAuth =
      nonEmptyField(obj, [
        "access_token",
        "accessToken",
        "refresh_token",
        "refreshToken",
        "oauth_token",
        "oauthToken",
        "token",
        "id_token",
        "idToken",
      ]) !== null;
    if (hasOAuth) {
      const hasRefresh = nonEmptyField(obj, ["refresh_token", "refreshToken"]) !== null;
      if (!hasRefresh && isExpiredToken(obj, now)) return null;
      return { kind: "subscription", path: real, filename };
    }
    if (nonEmptyField(obj, ["api_key", "apiKey"]) !== null) return { kind: "api_key", path: real, filename };
    return null;
  }
  if (filename === "antigravity-oauth-token" && RAW_TOKEN_RE.test(text)) {
    return { kind: "subscription", path: real, filename };
  }
  return null;
}

export function findAntigravityTokenFile(input: {
  home: string;
  appDataDir?: string | null;
  now?: number;
}): AntigravityTokenMatch | null {
  const dirs = input.appDataDir
    ? [resolve(input.appDataDir)]
    : [join(input.home, ".gemini", "antigravity-cli"), join(input.home, ".config", "antigravity-cli")];
  const now = input.now ?? Date.now();
  let apiKeyMatch: AntigravityTokenMatch | null = null;
  for (const dir of dirs) {
    for (const filename of ANTIGRAVITY_TOKEN_FILES) {
      const match = classifyAntigravityTokenFile(join(dir, filename), filename, now);
      if (match?.kind === "subscription") return match;
      if (match?.kind === "api_key" && !apiKeyMatch) apiKeyMatch = match;
    }
  }
  return apiKeyMatch;
}

export const noAntigravityLoginFile = () =>
  "Antigravity has no OAuth token file in this environment; sign in with your account so agent sessions can read it in isolation.";

export interface AuthFileMatch {
  kind: "subscription" | "api_key";
  path: string;
  filename: string;
}

export interface OpencodeAuthFileMatch extends AuthFileMatch {
  sanitizedJson?: string;
}

export function personalOpencodeDirs(ctx: Pick<PolicyContext, "home" | "cliDirs">): string[] {
  return [
    ...new Set([
      ...(ctx.cliDirs?.opencode ? [resolve(ctx.cliDirs.opencode)] : []),
      join(ctx.home, ".local", "share", "opencode"),
      join(ctx.home, ".config", "opencode"),
      join(ctx.home, ".local", "state", "opencode"),
    ]),
  ];
}

export function personalCursorDirs(ctx: Pick<PolicyContext, "home" | "cliDirs">): string[] {
  return [
    ...new Set([
      ...(ctx.cliDirs?.cursor ? [resolve(ctx.cliDirs.cursor)] : []),
      join(ctx.home, ".config", "cursor"),
      join(ctx.home, ".cursor"),
    ]),
  ];
}

export function personalClineDirs(ctx: Pick<PolicyContext, "home" | "cliDirs">): string[] {
  return [
    ...new Set([
      ...(ctx.cliDirs?.cline ? [resolve(ctx.cliDirs.cline)] : []),
      join(ctx.home, ".cline"),
      join(ctx.home, ".config", "cline"),
    ]),
  ];
}

/** codex exec still reads auth from CODEX_HOME. */
export function personalCopilotDirs(ctx: Pick<PolicyContext, "home" | "cliDirs">): string[] {
  return [
    ...new Set([
      ...(ctx.cliDirs?.copilot ? [resolve(ctx.cliDirs.copilot)] : []),
      join(ctx.home, ".copilot"),
      join(ctx.home, ".config", "github-copilot"),
    ]),
  ];
}

export function personalHermesDirs(ctx: Pick<PolicyContext, "home" | "cliDirs">): string[] {
  return [
    ...new Set([...(ctx.cliDirs?.hermes ? [resolve(ctx.cliDirs.hermes)] : []), join(ctx.home, ".hermes")]),
  ];
}

function readJsonAuthObject(path: string): { real: string; obj: Record<string, unknown> } | null {
  let real: string;
  try {
    real = realpathSync(path);
    const st = statSync(real);
    if (!st.isFile() || st.size === 0 || st.size > ANTIGRAVITY_TOKEN_MAX_BYTES) return null;
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(real, "utf8").trim());
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  return { real, obj: parsed as Record<string, unknown> };
}

function classifyOpencodeAuthFile(path: string, now: number): OpencodeAuthFileMatch | null {
  const loaded = readJsonAuthObject(path);
  if (!loaded) return null;
  const oauthEntries: Record<string, Record<string, unknown>> = {};
  let hasApiKey = false;
  for (const [provider, val] of Object.entries(loaded.obj)) {
    if (typeof val !== "object" || val === null || Array.isArray(val)) continue;
    const entry = val as Record<string, unknown>;
    const method = nonEmptyField(entry, [
      "method",
      "authMethod",
      "auth_method",
      "authType",
      "auth_type",
      "type",
    ])?.toLowerCase();
    if (method === "oauth" || method === "subscription") {
      const hasToken =
        nonEmptyField(entry, [
          "access",
          "access_token",
          "accessToken",
          "refresh",
          "refresh_token",
          "refreshToken",
          "token",
        ]) !== null;
      if (!hasToken) continue;
      const hasRefresh = nonEmptyField(entry, ["refresh", "refresh_token", "refreshToken"]) !== null;
      if (!hasRefresh && isExpiredToken(entry, now)) continue;
      oauthEntries[provider] = entry;
    } else if (
      method === "api" ||
      method === "api_key" ||
      method === "api-key" ||
      method === "key" ||
      method === "wellknown" ||
      method === "well-known" ||
      nonEmptyField(entry, ["key", "api_key", "apiKey"]) !== null
    ) {
      hasApiKey = true;
    }
  }
  if (Object.keys(oauthEntries).length > 0) {
    return {
      kind: "subscription",
      path: loaded.real,
      filename: "auth.json",
      sanitizedJson: JSON.stringify(oauthEntries),
    };
  }
  if (hasApiKey) return { kind: "api_key", path: loaded.real, filename: "auth.json" };
  return null;
}

export function findOpencodeAuthFile(input: {
  home: string;
  dataDir?: string | null;
  now?: number;
}): OpencodeAuthFileMatch | null {
  const dirs = input.dataDir ? [resolve(input.dataDir)] : [join(input.home, ".local", "share", "opencode")];
  const now = input.now ?? Date.now();
  let apiKeyMatch: OpencodeAuthFileMatch | null = null;
  for (const dir of dirs) {
    const match = classifyOpencodeAuthFile(join(dir, "auth.json"), now);
    if (match?.kind === "subscription") return match;
    if (match?.kind === "api_key" && !apiKeyMatch) apiKeyMatch = match;
  }
  return apiKeyMatch;
}

export const noOpencodeLoginFile = () =>
  "OpenCode has no OAuth auth.json file in this environment; sign in with your subscription account so agent sessions can read it in isolation.";

function classifyCursorAuthFile(path: string, now: number): AuthFileMatch | null {
  const loaded = readJsonAuthObject(path);
  if (!loaded) return null;
  const { obj, real } = loaded;
  const method = nonEmptyField(obj, [
    "authMethod",
    "auth_method",
    "authType",
    "auth_type",
    "method",
    "type",
  ])?.toLowerCase();
  if (method === "api_key" || method === "api-key" || method === "api") {
    return { kind: "api_key", path: real, filename: "auth.json" };
  }
  const hasOAuth =
    nonEmptyField(obj, [
      "accessToken",
      "access_token",
      "refreshToken",
      "refresh_token",
      "authToken",
      "auth_token",
      "oauthToken",
      "oauth_token",
      "token",
      "idToken",
      "id_token",
    ]) !== null;
  if (hasOAuth) {
    const hasRefresh = nonEmptyField(obj, ["refreshToken", "refresh_token"]) !== null;
    if (!hasRefresh && isExpiredToken(obj, now)) return null;
    return { kind: "subscription", path: real, filename: "auth.json" };
  }
  if (nonEmptyField(obj, ["apiKey", "api_key"]) !== null) {
    return { kind: "api_key", path: real, filename: "auth.json" };
  }
  return null;
}

export function findCursorAuthFile(input: {
  home: string;
  configDir?: string | null;
  now?: number;
}): AuthFileMatch | null {
  const dirs = input.configDir
    ? [resolve(input.configDir)]
    : [join(input.home, ".config", "cursor"), join(input.home, ".cursor")];
  const now = input.now ?? Date.now();
  let apiKeyMatch: AuthFileMatch | null = null;
  for (const dir of dirs) {
    const match = classifyCursorAuthFile(join(dir, "auth.json"), now);
    if (match?.kind === "subscription") return match;
    if (match?.kind === "api_key" && !apiKeyMatch) apiKeyMatch = match;
  }
  return apiKeyMatch;
}

export const noCursorLoginFile = () =>
  "Cursor has no OAuth auth.json file in this environment; sign in with your subscription account so agent sessions can read it in isolation.";

export interface ClineAuthFileMatch extends AuthFileMatch {
  relPath: string;
  sanitizedContent?: string;
}

const CLINE_AUTH_REL_PATHS = [
  "data/settings/providers.json",
  "data/secrets.json",
  "secrets.json",
  "auth.json",
  "config.json",
  "auth",
] as const;
const CLINE_OAUTH_TOKEN_KEYS = [
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "idToken",
  "id_token",
  "oauthToken",
  "oauth_token",
  "authToken",
  "auth_token",
] as const;
const CLINE_ACCOUNT_KEYS = ["cline:clineAccountId", "clineAccountId", "cline_account_id"] as const;
const CLINE_EXPIRY_KEYS = ["expiresAt", "expires_at", "expiry_date", "expires"] as const;
const CLINE_METHOD_KEYS = ["authMethod", "auth_method", "authType", "auth_type", "method", "type"] as const;
const CLINE_API_KEY_NAME_RE =
  /(?:api[_-]?key|^key$|(?:openrouter|anthropic|openai|gemini|google|deepseek|xai|mistral|groq|bedrock|vertex|litellm|together|fireworks|aws|azure|cline).*key)/i;
const CLINE_SENSITIVE_KEY_RE = /(?:api[_-]?key|secret|password|private[_-]?key)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeClineOAuthObject(
  obj: Record<string, unknown>,
  now: number,
): { sanitized: Record<string, unknown> | null; hasApiKey: boolean } {
  let hasApiKey = false;
  const method = nonEmptyField(obj, CLINE_METHOD_KEYS)?.toLowerCase();
  if (method === "api_key" || method === "api-key" || method === "api" || method === "key") {
    return { sanitized: null, hasApiKey: true };
  }
  for (const [k, v] of Object.entries(obj)) {
    if (CLINE_API_KEY_NAME_RE.test(k) && typeof v === "string" && v.trim().length > 0) {
      hasApiKey = true;
    }
  }
  const hasToken =
    nonEmptyField(obj, [...CLINE_OAUTH_TOKEN_KEYS, "token", "accountId", "account_id"]) !== null;
  if (!hasToken) return { sanitized: null, hasApiKey };
  const hasRefresh = nonEmptyField(obj, ["refreshToken", "refresh_token"]) !== null;
  if (!hasRefresh && isExpiredToken(obj, now)) return { sanitized: null, hasApiKey };

  const sanitized: Record<string, unknown> = {};
  for (const key of [...CLINE_OAUTH_TOKEN_KEYS, "token", "accountId", "account_id", ...CLINE_EXPIRY_KEYS]) {
    const val = obj[key];
    if (
      (typeof val === "string" && val.trim().length > 0) ||
      (typeof val === "number" && Number.isFinite(val))
    ) {
      sanitized[key] = val;
    }
  }
  if (method === "oauth" || method === "subscription" || method === "cline" || method === "account") {
    for (const key of CLINE_METHOD_KEYS) {
      if (typeof obj[key] === "string" && obj[key].trim().length > 0) sanitized[key] = obj[key];
    }
  }
  return { sanitized, hasApiKey };
}

function sanitizeClineUserInfo(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (CLINE_SENSITIVE_KEY_RE.test(k)) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function classifyClineAuthObject(
  obj: Record<string, unknown>,
  real: string,
  relPath: string,
  now: number,
): ClineAuthFileMatch | null {
  const filename = basename(relPath);
  const rootMethod = nonEmptyField(obj, CLINE_METHOD_KEYS)?.toLowerCase();
  if (rootMethod === "api_key" || rootMethod === "api-key" || rootMethod === "api" || rootMethod === "key") {
    return { kind: "api_key", path: real, filename, relPath };
  }

  let hasApiKey = false;
  for (const [k, v] of Object.entries(obj)) {
    if (CLINE_API_KEY_NAME_RE.test(k) && typeof v === "string" && v.trim().length > 0) {
      hasApiKey = true;
    }
  }

  const sanitized: Record<string, unknown> = {};
  let hasOAuth = false;

  for (const key of CLINE_ACCOUNT_KEYS) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      const trimmed = val.trim();
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (isRecord(parsed)) {
            const inner = sanitizeClineOAuthObject(parsed, now);
            if (inner.hasApiKey) hasApiKey = true;
            if (inner.sanitized) {
              sanitized[key] = JSON.stringify(inner.sanitized);
              hasOAuth = true;
            }
          }
        } catch {}
      } else {
        sanitized[key] = val;
        hasOAuth = true;
      }
    } else if (isRecord(val)) {
      const inner = sanitizeClineOAuthObject(val, now);
      if (inner.hasApiKey) hasApiKey = true;
      if (inner.sanitized) {
        sanitized[key] = inner.sanitized;
        hasOAuth = true;
      }
    }
  }

  const hasRootToken = nonEmptyField(obj, CLINE_OAUTH_TOKEN_KEYS) !== null;
  if (hasRootToken) {
    const hasRefresh = nonEmptyField(obj, ["refreshToken", "refresh_token"]) !== null;
    if (hasRefresh || !isExpiredToken(obj, now)) {
      for (const key of CLINE_OAUTH_TOKEN_KEYS) {
        const val = obj[key];
        if (typeof val === "string" && val.trim().length > 0) sanitized[key] = val;
      }
      hasOAuth = true;
    }
  }

  for (const key of ["oauth", "account", "cline"]) {
    const val = obj[key];
    if (!isRecord(val)) continue;
    const inner = sanitizeClineOAuthObject(val, now);
    if (inner.hasApiKey) hasApiKey = true;
    if (inner.sanitized) {
      sanitized[key] = inner.sanitized;
      hasOAuth = true;
    }
  }

  if (hasOAuth) {
    for (const key of CLINE_EXPIRY_KEYS) {
      const val = obj[key];
      if (
        (typeof val === "string" && val.trim().length > 0) ||
        (typeof val === "number" && Number.isFinite(val))
      ) {
        sanitized[key] = val;
      }
    }
    if (
      rootMethod === "oauth" ||
      rootMethod === "subscription" ||
      rootMethod === "cline" ||
      rootMethod === "account"
    ) {
      for (const key of CLINE_METHOD_KEYS) {
        if (typeof obj[key] === "string" && obj[key].trim().length > 0) sanitized[key] = obj[key];
      }
    }
    for (const key of ["cline:userInfo", "userInfo", "user_info"]) {
      const safeInfo = sanitizeClineUserInfo(obj[key]);
      if (safeInfo) sanitized[key] = safeInfo;
    }
    return {
      kind: "subscription",
      path: real,
      filename,
      relPath,
      sanitizedContent: JSON.stringify(sanitized),
    };
  }
  if (hasApiKey) return { kind: "api_key", path: real, filename, relPath };
  return null;
}

function objectHasClineApiKey(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const method = nonEmptyField(value, CLINE_METHOD_KEYS)?.toLowerCase();
  if (method === "api_key" || method === "api-key" || method === "api" || method === "key") return true;
  for (const [k, v] of Object.entries(value)) {
    if (CLINE_API_KEY_NAME_RE.test(k) && typeof v === "string" && v.trim().length > 0) return true;
    if (isRecord(v) && objectHasClineApiKey(v)) return true;
  }
  return false;
}

function classifyClineProvidersObject(
  obj: Record<string, unknown>,
  real: string,
  relPath: string,
  now: number,
): ClineAuthFileMatch | null {
  const filename = basename(relPath);
  const providers = obj.providers;
  if (!isRecord(providers)) return null;

  let hasApiKey = false;
  for (const val of Object.values(providers)) {
    if (objectHasClineApiKey(val)) hasApiKey = true;
  }

  const clineProvider = providers.cline;
  if (isRecord(clineProvider) && isRecord(clineProvider.settings)) {
    const auth = clineProvider.settings.auth;
    if (typeof auth === "string" && auth.trim().length > 0) {
      const trimmed = auth.trim();
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (isRecord(parsed)) {
            const inner = sanitizeClineOAuthObject(parsed, now);
            if (inner.hasApiKey) hasApiKey = true;
            if (inner.sanitized) {
              return {
                kind: "subscription",
                path: real,
                filename,
                relPath,
                sanitizedContent: JSON.stringify({
                  providers: { cline: { settings: { auth: JSON.stringify(inner.sanitized) } } },
                }),
              };
            }
          }
        } catch {}
      } else if (RAW_TOKEN_RE.test(trimmed)) {
        return {
          kind: "subscription",
          path: real,
          filename,
          relPath,
          sanitizedContent: JSON.stringify({
            providers: { cline: { settings: { auth: trimmed } } },
          }),
        };
      }
    } else if (isRecord(auth)) {
      const inner = sanitizeClineOAuthObject(auth, now);
      if (inner.hasApiKey) hasApiKey = true;
      if (inner.sanitized) {
        return {
          kind: "subscription",
          path: real,
          filename,
          relPath,
          sanitizedContent: JSON.stringify({
            providers: { cline: { settings: { auth: inner.sanitized } } },
          }),
        };
      }
    }
  }

  return hasApiKey ? { kind: "api_key", path: real, filename, relPath } : null;
}

function classifyClineAuthFile(path: string, relPath: string, now: number): ClineAuthFileMatch | null {
  let real: string;
  try {
    real = realpathSync(path);
    const st = statSync(real);
    if (!st.isFile() || st.size === 0 || st.size > ANTIGRAVITY_TOKEN_MAX_BYTES) return null;
  } catch {
    return null;
  }
  let text: string;
  try {
    text = readFileSync(real, "utf8").trim();
  } catch {
    return null;
  }
  if (!text) return null;
  if (text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!isRecord(parsed)) return null;
    if (relPath === "data/settings/providers.json" || isRecord(parsed.providers)) {
      return classifyClineProvidersObject(parsed, real, relPath, now);
    }
    return classifyClineAuthObject(parsed, real, relPath, now);
  }
  if (relPath === "auth" && RAW_TOKEN_RE.test(text)) {
    return { kind: "subscription", path: real, filename: "auth", relPath, sanitizedContent: text };
  }
  return null;
}

export function findClineAuthFile(input: {
  home: string;
  clineDir?: string | null;
  now?: number;
}): ClineAuthFileMatch | null {
  const dirs = input.clineDir
    ? [resolve(input.clineDir)]
    : [join(input.home, ".cline"), join(input.home, ".config", "cline")];
  const now = input.now ?? Date.now();
  let apiKeyMatch: ClineAuthFileMatch | null = null;
  for (const dir of dirs) {
    for (const relPath of CLINE_AUTH_REL_PATHS) {
      const match = classifyClineAuthFile(join(dir, relPath), relPath, now);
      if (match?.kind === "subscription") return match;
      if (match?.kind === "api_key" && !apiKeyMatch) apiKeyMatch = match;
    }
  }
  return apiKeyMatch;
}

export const noClineLoginFile = () =>
  "Cline has no OAuth credential file in this environment; sign in with your Cline account so agent sessions can read it in isolation.";

export interface CopilotAuthFilesMatch {
  kind: "subscription" | "api_key";
  dir: string;
  files: { filename: string; path: string }[];
}

const COPILOT_AUTH_FILES = ["hosts.json", "apps.json", "config.json"] as const;
const COPILOT_TOKEN_KEYS = [
  "oauth_token",
  "oauthToken",
  "access_token",
  "accessToken",
  "refresh_token",
  "refreshToken",
  "token",
] as const;

function classifyCopilotEntry(obj: Record<string, unknown>, now: number): "subscription" | "api_key" | null {
  const method = nonEmptyField(obj, CLINE_METHOD_KEYS)?.toLowerCase();
  if (method === "api_key" || method === "api-key" || method === "api") return "api_key";
  const hasToken = nonEmptyField(obj, COPILOT_TOKEN_KEYS) !== null;
  if (hasToken) {
    const hasRefresh = nonEmptyField(obj, ["refresh_token", "refreshToken"]) !== null;
    if (!hasRefresh && isExpiredToken(obj, now)) return null;
    return "subscription";
  }
  if (nonEmptyField(obj, ["api_key", "apiKey"]) !== null) return "api_key";
  return null;
}

function classifyCopilotJsonFile(
  obj: Record<string, unknown>,
  filename: (typeof COPILOT_AUTH_FILES)[number],
  now: number,
): "subscription" | "api_key" | null {
  const direct = classifyCopilotEntry(obj, now);
  if (direct) return direct;
  if (filename === "config.json") {
    const users = obj.logged_in_users ?? obj.loggedInUsers;
    if (
      Array.isArray(users) &&
      users.some(
        (u) =>
          isRecord(u) &&
          nonEmptyField(u, [
            "login",
            "user",
            "username",
            "oauth_token",
            "oauthToken",
            "access_token",
            "accessToken",
            "token",
          ]) !== null,
      )
    ) {
      return "subscription";
    }
  }
  let hasApiKey = false;
  for (const val of Object.values(obj)) {
    if (!isRecord(val)) continue;
    const nested = classifyCopilotEntry(val, now);
    if (nested === "subscription") return "subscription";
    if (nested === "api_key") hasApiKey = true;
  }
  return hasApiKey ? "api_key" : null;
}

export function findCopilotAuthFiles(input: {
  home: string;
  copilotHome?: string | null;
  now?: number;
}): CopilotAuthFilesMatch | null {
  const dirs = input.copilotHome
    ? [resolve(input.copilotHome)]
    : [join(input.home, ".copilot"), join(input.home, ".config", "github-copilot")];
  const now = input.now ?? Date.now();
  let apiKeyMatch: CopilotAuthFilesMatch | null = null;
  for (const dir of dirs) {
    const files: { filename: string; path: string }[] = [];
    let hasSubscription = false;
    let hasApiKey = false;
    for (const filename of COPILOT_AUTH_FILES) {
      const loaded = readJsonAuthObject(join(dir, filename));
      if (!loaded) continue;
      const kind = classifyCopilotJsonFile(loaded.obj, filename, now);
      if (kind === "subscription") {
        hasSubscription = true;
        files.push({ filename, path: loaded.real });
      } else if (kind === "api_key") {
        hasApiKey = true;
      } else {
        files.push({ filename, path: loaded.real });
      }
    }
    if (hasSubscription && files.length > 0) return { kind: "subscription", dir, files };
    if (hasApiKey && !apiKeyMatch) {
      apiKeyMatch = { kind: "api_key", dir, files };
    }
  }
  return apiKeyMatch;
}

export const noCopilotLoginFile = () =>
  "GitHub Copilot has no local authentication file in this environment; sign in with your Copilot account so agent sessions can read it in isolation.";

export interface HermesConfigFilesMatch {
  dir: string;
  files: { filename: string; path: string }[];
}

const HERMES_CONFIG_FILES = ["config.yaml", "config.yml", "config.json", ".env"] as const;

function isValidHermesConfigFile(
  path: string,
  filename: (typeof HERMES_CONFIG_FILES)[number],
): string | null {
  let real: string;
  try {
    real = realpathSync(path);
    const st = statSync(real);
    if (!st.isFile() || st.size === 0 || st.size > ANTIGRAVITY_TOKEN_MAX_BYTES) return null;
  } catch {
    return null;
  }
  let text: string;
  try {
    text = readFileSync(real, "utf8");
  } catch {
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (filename === "config.json") {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isRecord(parsed) || Object.keys(parsed).length === 0) return null;
      return real;
    } catch {
      return null;
    }
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length === 0) return null;
  if (filename === ".env") {
    const hasEntry = lines.some((l) => /^[A-Za-z_][A-Za-z0-9_]*=\S+/.test(l));
    return hasEntry ? real : null;
  }
  return real;
}

export function findHermesConfigFiles(input: {
  home: string;
  hermesHome?: string | null;
}): HermesConfigFilesMatch | null {
  const dir = input.hermesHome ? resolve(input.hermesHome) : join(input.home, ".hermes");
  const files: { filename: string; path: string }[] = [];
  for (const filename of HERMES_CONFIG_FILES) {
    const real = isValidHermesConfigFile(join(dir, filename), filename);
    if (real) files.push({ filename, path: real });
  }
  return files.length > 0 ? { dir, files } : null;
}

export const noHermesConfigFile = () =>
  "Hermes is not configured in this environment; add a valid config file under ~/.hermes/ so agent sessions can read it in isolation.";

function writeIsolatedFile(dest: string, content: string | Buffer): void {
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = `${dest}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
}

const loginUsers = new Map<string, number>();

/** Hard-link personal login RO into agent state; personal dir never mounts. */
function linkLogin(source: string, dest: string): void {
  const tmp = `${dest}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    linkSync(source, tmp);
    renameSync(tmp, dest);
  } catch (err) {
    rmSync(tmp, { force: true });
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    throw new RunnerError(
      "not_logged_in",
      code === "EXDEV"
        ? "The CLI login and the runner folder are on different disks, so agent sessions cannot read the login"
        : `The CLI login could not be opened for agent sessions (${code})`,
    );
  }
  loginUsers.set(dest, (loginUsers.get(dest) ?? 0) + 1);
}

function unlinkLogin(dest: string): void {
  const left = (loginUsers.get(dest) ?? 1) - 1;
  if (left > 0) {
    loginUsers.set(dest, left);
    return;
  }
  loginUsers.delete(dest);
  rmSync(dest, { force: true });
}

export interface AgentCli {
  kind: "own" | "personal";
  read: string[];
  write: string[];
  denyRead: string[];
  denyWrite: string[];
  ensure: string[];
  innerWrite: string[];
  env: Record<string, string>;
  release(): void;
}

export function agentCli(
  executor: "claude_code" | "codex",
  ctx: PolicyContext,
  bin: string | null,
  agent: Principal,
  ownCwd: string | null,
  sandboxOn: boolean,
): AgentCli {
  const spec = CLI_STATE[executor];
  if (!sandboxOn)
    return {
      kind: "personal",
      ...cliPaths(executor, ctx, bin, ownCwd),
      innerWrite: [],
      env: {},
      release: () => {},
    };
  let source: string | null = null;
  try {
    const real = realpathSync(join(personalCliDir(executor, ctx), spec.login));
    if (statSync(real).isFile()) source = real;
  } catch {
    source = null;
  }
  if (!source) throw new RunnerError("not_logged_in", noLoginFile(executor));
  const binDir = bin ? dirname(realOrSelf(bin)) : null;
  const state = agentCliStateDir(ctx, agent, executor);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const login = join(state, spec.login);
  linkLogin(source, login);
  let released = false;
  return {
    kind: "own",
    read: binDir && !inside(binDir, ctx.runnerHome) ? [binDir] : [],
    write: [],
    denyRead: [],
    denyWrite: [login],
    ensure: [],
    innerWrite: [state],
    env: { [spec.env]: state },
    release: () => {
      if (released) return;
      released = true;
      unlinkLogin(login);
    },
  };
}

const activeTokenLinks = new Map<string, number>();

function stageTokenFile(source: string, dest: string, label: string): void {
  const existing = activeTokenLinks.get(dest) ?? 0;
  if (existing > 0 && existsSync(dest)) {
    activeTokenLinks.set(dest, existing + 1);
    return;
  }
  const tmp = `${dest}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    try {
      linkSync(source, tmp);
    } catch (err) {
      const code = err instanceof Error && "code" in err ? String(err.code) : "";
      if (code !== "EXDEV") throw err;
      writeFileSync(tmp, readFileSync(source), { mode: 0o600 });
      chmodSync(tmp, 0o600);
    }
    renameSync(tmp, dest);
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    throw new RunnerError(
      "not_logged_in",
      `The ${label} OAuth token could not be isolated for agent sessions (${code})`,
    );
  } finally {
    // POSIX rename(2) is a no-op when tmp and dest hard-link the same inode; remove tmp.
    rmSync(tmp, { force: true });
  }
  activeTokenLinks.set(dest, existing + 1);
}

function releaseTokenFile(dest: string): void {
  const left = (activeTokenLinks.get(dest) ?? 1) - 1;
  if (left > 0) {
    activeTokenLinks.set(dest, left);
    return;
  }
  activeTokenLinks.delete(dest);
  rmSync(dest, { force: true });
}

function binDirsFor(bin: string | null, ctx: PolicyContext): string[] {
  if (!bin || (!isAbsolute(bin) && !bin.includes(sep))) return [];
  const home = resolve(ctx.home);
  const runner = resolve(ctx.runnerHome);
  return [...new Set([dirname(resolve(bin)), dirname(realOrSelf(bin))])].filter(
    (d) => d !== home && !inside(d, runner) && !inside(runner, d) && !sensitive(d),
  );
}

export interface AgentAcpState {
  stateDir: string;
  read: string[];
  write: string[];
  denyRead: string[];
  denyWrite: string[];
  innerWrite: string[];
  env: Record<string, string>;
  release(): void;
}

/** Only validated OAuth files mount RO into agent state; unlinked on last release. */
export function agentAcpState(
  executor: Exclude<HarnessExecutor, "claude_code" | "codex">,
  ctx: PolicyContext,
  bin: string | null,
  agent: Principal,
): AgentAcpState {
  const read = binDirsFor(bin, ctx);
  if (executor === "antigravity") {
    const token = findAntigravityTokenFile({
      home: ctx.home,
      appDataDir: ctx.cliDirs?.antigravity,
    });
    if (!token || token.kind !== "subscription") {
      throw new RunnerError(
        "not_logged_in",
        token?.kind === "api_key"
          ? "Antigravity in this environment uses an API key, not a plan; log in with your subscription"
          : noAntigravityLoginFile(),
      );
    }
    const stateDir = agentCliStateDir(ctx, agent, "antigravity");
    const dataDir = join(stateDir, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tokenDest = join(dataDir, token.filename);
    stageTokenFile(token.path, tokenDest, "Antigravity");
    let released = false;
    return {
      stateDir,
      read,
      write: [],
      denyRead: [],
      denyWrite: [tokenDest],
      innerWrite: [stateDir],
      env: { ANTIGRAVITY_APP_DATA_DIR: dataDir },
      release: () => {
        if (released) return;
        released = true;
        releaseTokenFile(tokenDest);
      },
    };
  }
  if (executor === "opencode") {
    const token = findOpencodeAuthFile({
      home: ctx.home,
      dataDir: ctx.cliDirs?.opencode,
    });
    if (!token || token.kind !== "subscription" || !token.sanitizedJson) {
      throw new RunnerError(
        "not_logged_in",
        token?.kind === "api_key"
          ? "OpenCode in this environment uses an API key, not a plan; log in with your subscription"
          : noOpencodeLoginFile(),
      );
    }
    const baseStateDir = agentCliStateDir(ctx, agent, "opencode");
    mkdirSync(baseStateDir, { recursive: true, mode: 0o700 });
    const turnDir = mkdtempSync(join(baseStateDir, "turn-"));
    chmodSync(turnDir, 0o700);
    const dataDir = join(turnDir, "data");
    const opencodeDataDir = join(dataDir, "opencode");
    const configDir = join(turnDir, "config");
    const cacheDir = join(turnDir, "cache");
    const stateHomeDir = join(turnDir, "state");
    const tokenDest = join(opencodeDataDir, token.filename);
    try {
      for (const d of [opencodeDataDir, configDir, cacheDir, stateHomeDir]) {
        mkdirSync(d, { recursive: true, mode: 0o700 });
      }
      const tmp = `${tokenDest}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        writeFileSync(tmp, token.sanitizedJson, { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, tokenDest);
      } finally {
        rmSync(tmp, { force: true });
      }
    } catch (err) {
      rmSync(turnDir, { recursive: true, force: true });
      const code = err instanceof Error && "code" in err ? String(err.code) : "error";
      throw new RunnerError(
        "not_logged_in",
        `The OpenCode OAuth token could not be isolated for agent sessions (${code})`,
      );
    }
    let released = false;
    return {
      stateDir: turnDir,
      read,
      write: [],
      denyRead: [],
      denyWrite: [tokenDest],
      innerWrite: [turnDir],
      env: {
        XDG_DATA_HOME: dataDir,
        XDG_CONFIG_HOME: configDir,
        XDG_CACHE_HOME: cacheDir,
        XDG_STATE_HOME: stateHomeDir,
      },
      release: () => {
        if (released) return;
        released = true;
        rmSync(turnDir, { recursive: true, force: true });
      },
    };
  }
  if (executor === "cursor") {
    const token = findCursorAuthFile({
      home: ctx.home,
      configDir: ctx.cliDirs?.cursor,
    });
    if (!token || token.kind !== "subscription") {
      throw new RunnerError(
        "not_logged_in",
        token?.kind === "api_key"
          ? "Cursor in this environment uses an API key, not a plan; log in with your subscription"
          : noCursorLoginFile(),
      );
    }
    const stateDir = agentCliStateDir(ctx, agent, "cursor");
    const configDir = join(stateDir, "config");
    const cursorConfigDir = join(configDir, "cursor");
    const cacheDir = join(stateDir, "cache");
    const dataDir = join(stateDir, "data");
    const stateHomeDir = join(stateDir, "state");
    for (const d of [cursorConfigDir, cacheDir, dataDir, stateHomeDir]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    const tokenDest = join(cursorConfigDir, token.filename);
    stageTokenFile(token.path, tokenDest, "Cursor");
    let released = false;
    return {
      stateDir,
      read,
      write: [],
      denyRead: [],
      denyWrite: [tokenDest],
      innerWrite: [stateDir],
      env: {
        XDG_CONFIG_HOME: configDir,
        XDG_CACHE_HOME: cacheDir,
        XDG_DATA_HOME: dataDir,
        XDG_STATE_HOME: stateHomeDir,
      },
      release: () => {
        if (released) return;
        released = true;
        releaseTokenFile(tokenDest);
      },
    };
  }
  if (executor === "cline") {
    const token = findClineAuthFile({
      home: ctx.home,
      clineDir: ctx.cliDirs?.cline,
    });
    if (token?.kind !== "subscription" || !token.sanitizedContent) {
      throw new RunnerError(
        "not_logged_in",
        token?.kind === "api_key"
          ? "Cline in this environment uses an API key, not a plan; log in with your subscription"
          : noClineLoginFile(),
      );
    }
    const baseStateDir = agentCliStateDir(ctx, agent, "cline");
    mkdirSync(baseStateDir, { recursive: true, mode: 0o700 });
    const turnDir = mkdtempSync(join(baseStateDir, "turn-"));
    chmodSync(turnDir, 0o700);
    const clineDir = join(turnDir, "cline");
    const configDir = join(turnDir, "config");
    const dataDir = join(turnDir, "data");
    const cacheDir = join(turnDir, "cache");
    const stateHomeDir = join(turnDir, "state");
    const tokenDest = join(clineDir, token.relPath);
    try {
      for (const d of [clineDir, configDir, dataDir, cacheDir, stateHomeDir]) {
        mkdirSync(d, { recursive: true, mode: 0o700 });
      }
      writeIsolatedFile(tokenDest, token.sanitizedContent);
    } catch (err) {
      rmSync(turnDir, { recursive: true, force: true });
      const code = err instanceof Error && "code" in err ? String(err.code) : "error";
      throw new RunnerError(
        "not_logged_in",
        `The Cline OAuth token could not be isolated for agent sessions (${code})`,
      );
    }
    let released = false;
    return {
      stateDir: turnDir,
      read,
      write: [],
      denyRead: [],
      denyWrite: [tokenDest],
      innerWrite: [turnDir],
      env: {
        CLINE_DIR: clineDir,
        XDG_CONFIG_HOME: configDir,
        XDG_DATA_HOME: dataDir,
        XDG_CACHE_HOME: cacheDir,
        XDG_STATE_HOME: stateHomeDir,
      },
      release: () => {
        if (released) return;
        released = true;
        rmSync(turnDir, { recursive: true, force: true });
      },
    };
  }
  if (executor === "copilot") {
    const auth = findCopilotAuthFiles({
      home: ctx.home,
      copilotHome: ctx.cliDirs?.copilot,
    });
    if (auth?.kind !== "subscription") {
      throw new RunnerError(
        "not_logged_in",
        auth?.kind === "api_key"
          ? "GitHub Copilot in this environment uses an API key, not a plan; log in with your subscription"
          : noCopilotLoginFile(),
      );
    }
    const baseStateDir = agentCliStateDir(ctx, agent, "copilot");
    mkdirSync(baseStateDir, { recursive: true, mode: 0o700 });
    const turnDir = mkdtempSync(join(baseStateDir, "turn-"));
    chmodSync(turnDir, 0o700);
    const copilotDir = join(turnDir, "copilot");
    const configDir = join(turnDir, "config");
    const ghCopilotDir = join(configDir, "github-copilot");
    const dataDir = join(turnDir, "data");
    const stateHomeDir = join(turnDir, "state");
    const cacheDir = join(turnDir, "cache");
    const denyWrite: string[] = [];
    try {
      for (const d of [copilotDir, ghCopilotDir, dataDir, stateHomeDir, cacheDir]) {
        mkdirSync(d, { recursive: true, mode: 0o700 });
      }
      for (const file of auth.files) {
        const bytes = readFileSync(file.path);
        const destCopilot = join(copilotDir, file.filename);
        const destXdg = join(ghCopilotDir, file.filename);
        writeIsolatedFile(destCopilot, bytes);
        writeIsolatedFile(destXdg, bytes);
        denyWrite.push(destCopilot, destXdg);
      }
    } catch (err) {
      rmSync(turnDir, { recursive: true, force: true });
      const code = err instanceof Error && "code" in err ? String(err.code) : "error";
      throw new RunnerError(
        "not_logged_in",
        `The GitHub Copilot auth files could not be isolated for agent sessions (${code})`,
      );
    }
    let released = false;
    return {
      stateDir: turnDir,
      read,
      write: [],
      denyRead: [],
      denyWrite,
      innerWrite: [turnDir],
      env: {
        COPILOT_HOME: copilotDir,
        XDG_CONFIG_HOME: configDir,
        XDG_DATA_HOME: dataDir,
        XDG_STATE_HOME: stateHomeDir,
        XDG_CACHE_HOME: cacheDir,
      },
      release: () => {
        if (released) return;
        released = true;
        rmSync(turnDir, { recursive: true, force: true });
      },
    };
  }
  if (executor === "hermes") {
    const cfg = findHermesConfigFiles({
      home: ctx.home,
      hermesHome: ctx.cliDirs?.hermes,
    });
    if (!cfg) {
      throw new RunnerError("not_logged_in", noHermesConfigFile());
    }
    const baseStateDir = agentCliStateDir(ctx, agent, "hermes");
    mkdirSync(baseStateDir, { recursive: true, mode: 0o700 });
    const turnDir = mkdtempSync(join(baseStateDir, "turn-"));
    chmodSync(turnDir, 0o700);
    const hermesDir = join(turnDir, "hermes");
    const denyWrite: string[] = [];
    try {
      mkdirSync(hermesDir, { recursive: true, mode: 0o700 });
      for (const file of cfg.files) {
        const dest = join(hermesDir, file.filename);
        writeIsolatedFile(dest, readFileSync(file.path));
        denyWrite.push(dest);
      }
    } catch (err) {
      rmSync(turnDir, { recursive: true, force: true });
      const code = err instanceof Error && "code" in err ? String(err.code) : "error";
      throw new RunnerError(
        "not_logged_in",
        `The Hermes configuration could not be isolated for agent sessions (${code})`,
      );
    }
    let released = false;
    return {
      stateDir: turnDir,
      read,
      write: [],
      denyRead: [],
      denyWrite,
      innerWrite: [turnDir],
      env: { HERMES_HOME: hermesDir },
      release: () => {
        if (released) return;
        released = true;
        rmSync(turnDir, { recursive: true, force: true });
      },
    };
  }
  const stateDir = agentCliStateDir(ctx, agent, executor);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  return {
    stateDir,
    read,
    write: [],
    denyRead: [],
    denyWrite: [],
    innerWrite: [stateDir],
    env: {},
    release: () => {},
  };
}

export function fsPolicy(
  ctx: PolicyContext,
  input: {
    readable: string[];
    writable: string[];
    liberated?: string[];
    denyRead?: string[];
    denyWrite?: string[];
    runnerInner?: { read: string[]; write: string[] };
  },
): FsPolicy & { unchecked: string[] } {
  const runner = resolve(ctx.runnerHome);
  const keepOut = (p: string) => !inside(resolve(p), runner);
  const secretsOfRunner = runnerSecrets(runner);
  const inner = (p: string) => {
    const r = resolve(p);
    if (r === runner || !inside(r, runner) || secretsOfRunner.some((s) => inside(s, r)))
      throw new RunnerError("internal", `Refusing to open ${r} to an agent process`);
    return r;
  };
  const innerRead = (input.runnerInner?.read ?? []).map(inner);
  const innerWrite = (input.runnerInner?.write ?? []).map(inner);
  const writable = [...input.writable.filter(keepOut), ...innerWrite];
  const readable = [...input.readable.filter(keepOut), ...innerRead, ...writable, ...pathDirsInHome(ctx)];
  const scan = protectedUnder(input.writable.filter(keepOut), input.liberated ?? []);
  const personal = [
    personalCliDir("claude_code", ctx),
    personalCliDir("codex", ctx),
    ...personalAntigravityDirs(ctx),
    ...personalOpencodeDirs(ctx),
    ...personalCursorDirs(ctx),
    ...personalClineDirs(ctx),
    ...personalCopilotDirs(ctx),
    ...personalHermesDirs(ctx),
  ];
  return {
    denyRead: existing([
      ...HOME_ROOTS,
      ctx.home,
      runner,
      ...personal,
      ...personal.map(realOrSelf),
      ...SOCKET_DIRS(ctx.uid),
      ...(input.denyRead ?? []),
    ]),
    allowRead: [...new Set(readable.map((p) => resolve(p)))],
    allowWrite: [...new Set(writable.map((p) => resolve(p)))],
    denyWrite: [...new Set([...scan.paths, ...(input.denyWrite ?? []), ...secretsOfRunner])],
    unchecked: scan.unchecked,
  };
}

const runnerSecrets = (runner: string) =>
  ["config.json", "secrets", "jobs", "agents.json", "bin"].map((f) => join(runner, f));

export function blockedHost(line: string): string | null {
  const m = /^deny network-outbound (\S+):(\d+) /.exec(line);
  if (!m) return null;
  const host = (m[1] as string).replace(/^\[|\]$/g, "").toLowerCase();
  return host.length <= 253 ? host : null;
}

const SOCAT_ENV = `${PRODUCT.slug.toUpperCase()}_RUNNER_SOCAT`;
const BWRAP_ENV = `${PRODUCT.slug.toUpperCase()}_RUNNER_BWRAP`;

type SrtModule = typeof import("@anthropic-ai/sandbox-runtime");

export interface SandboxOptions {
  disabled: boolean;
  socatPath?: string | null;
  bwrapPath?: string | null;
  log?: (line: string) => void;
  platform?: NodeJS.Platform;
}

/** Single shared srt instance per process across runners. */
let shared: Promise<SrtSandbox> | null = null;

export const sandboxOff = (): CommandSandbox => ({
  status: () => ({ state: "off", engine: null, reason: "Turned off in this environment" }),
  wrap: async () => {
    throw new RunnerError("sandbox_not_ready", "The sandbox is turned off");
  },
  close: async () => {},
});

export async function openSandbox(opts: SandboxOptions): Promise<CommandSandbox> {
  if (opts.disabled) return sandboxOff();
  if ((opts.platform ?? process.platform) === "win32") {
    return {
      status: () => ({ state: "unavailable", engine: null, reason: WINDOWS_SANDBOX_REASON }),
      wrap: async () => {
        throw new RunnerError("sandbox_not_ready", WINDOWS_SANDBOX_REASON);
      },
      close: async () => {},
    };
  }
  shared ??= SrtSandbox.create(opts);
  return shared;
}

class SrtSandbox implements CommandSandbox {
  private constructor(
    private readonly srt: SrtModule | null,
    private readonly state: RunnerSandbox,
    private readonly ownRead: string[] = [],
  ) {}

  readonly modes = new NetworkModes();

  static async create(opts: SandboxOptions): Promise<SrtSandbox> {
    const off = (state: "off" | "unavailable", reason: string) =>
      new SrtSandbox(null, { state, engine: null, reason });
    if (opts.disabled) return off("off", "Turned off in this environment");
    const linux = process.platform === "linux";
    if (!linux && process.platform !== "darwin")
      return off("unavailable", `No sandbox for ${process.platform} yet`);
    const socat = linux ? (opts.socatPath ?? process.env[SOCAT_ENV] ?? which("socat")) : null;
    const bwrap = linux ? (opts.bwrapPath ?? process.env[BWRAP_ENV] ?? which("bwrap")) : null;
    if (linux && !bwrap) return off("unavailable", "Install bubblewrap (bwrap) to run commands in a sandbox");
    if (linux && !socat) return off("unavailable", "Install socat to run commands in a sandbox");
    const failed = (err: unknown) =>
      off("unavailable", `The sandbox did not start: ${err instanceof Error ? err.message : String(err)}`);
    let srt: SrtModule;
    try {
      srt = await import("@anthropic-ai/sandbox-runtime");
    } catch (err) {
      return failed(err);
    }
    const sandbox = new SrtSandbox(
      srt,
      { state: "on", engine: linux ? "bubblewrap" : "seatbelt", reason: null },
      socat ? [dirname(realOrSelf(socat))] : [],
    );
    try {
      await srt.SandboxManager.initialize(
        {
          network: {
            allowedDomains: [],
            deniedDomains: DENIED_DOMAINS,
            deniedResolvedAddresses: DENIED_RESOLVED_ADDRESSES,
            // Keep seccomp socket filter off for MCP Unix sockets; block session sockets by path.
            allowAllUnixSockets: true,
          },
          filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
          ...(socat ? { socatPath: socat } : {}),
          ...(bwrap ? { bwrapPath: bwrap } : {}),
        },
        async ({ host }) => {
          if (!sandbox.modes.unlistedAllowed())
            return { allow: false, reason: "host is not on the allow list" };
          if (await privateDestination(host)) return { allow: false, reason: "private or loopback address" };
          return true;
        },
      );
      await sandbox.probe();
    } catch (err) {
      await srt.SandboxManager.reset().catch(() => {});
      return failed(err);
    }
    opts.log?.(`sandbox on (${sandbox.state.engine})`);
    return sandbox;
  }

  private async probe(): Promise<void> {
    const w = await this.wrap({
      command: "true",
      fs: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      domains: [],
      mode: "off",
    });
    try {
      const r = await new Promise<{ code: number | null; err: string }>((done) => {
        const child = spawn("/bin/sh", ["-c", w.command], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        child.stderr.setEncoding("utf8").on("data", (s: string) => {
          err = (err + s).slice(-500);
        });
        const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
        child.on("error", (e) => {
          err = e.message;
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          done({ code, err });
        });
      });
      if (r.code !== 0) throw new Error(r.err.trim() || `exit ${r.code}`);
    } finally {
      w.release();
    }
  }

  status(): RunnerSandbox {
    return this.state;
  }

  async wrap(input: WrapInput): Promise<Wrapped> {
    const srt = this.srt;
    if (!srt)
      throw new RunnerError("sandbox_not_ready", this.state.reason ?? "No sandbox in this environment");
    const id = randomBytes(16).toString("base64url");
    const manager = srt.SandboxManager;
    manager.registerCommandNetworkLists(id, { allowedDomains: input.domains });
    this.modes.add(id, input.mode);
    const allowRead = [...input.fs.allowRead, ...this.ownRead];
    let denyRead = input.fs.denyRead;
    if (this.state.engine === "bubblewrap") {
      // srt emits allowWrite before allowRead; re-bind writable child dirs under RO parents.
      const readOnlyAncestors = allowRead.filter((r) => !input.fs.allowWrite.some((w) => inside(r, w)));
      const extraUnits: string[] = [];
      for (const w of input.fs.allowWrite) {
        if (denyRead.some((d) => d === w)) continue;
        if (input.fs.denyWrite.some((dw) => inside(w, dw))) continue;
        if (input.fs.allowWrite.some((other) => other !== w && inside(w, other))) continue;
        const shadowedByReadOnlyParent = readOnlyAncestors.some(
          (r) => r !== w && inside(w, r) && denyRead.some((d) => d !== r && inside(r, d)),
        );
        if (!shadowedByReadOnlyParent) continue;
        if (denyRead.some((d) => inside(w, d) && readOnlyAncestors.some((r) => r !== d && inside(d, r))))
          continue;
        try {
          if (statSync(w).isDirectory()) extraUnits.push(w);
        } catch {}
      }
      if (extraUnits.length > 0) denyRead = [...denyRead, ...extraUnits];
    }
    let command: string;
    try {
      command = await manager.wrapWithSandbox(
        input.command,
        undefined,
        { filesystem: { ...input.fs, denyRead, allowRead } },
        input.signal,
        { commandId: id, commandText: input.command.slice(0, 2000) },
      );
    } catch (err) {
      manager.unregisterCommandNetworkLists(id);
      this.modes.remove(id);
      throw new RunnerError("sandbox_not_ready", err instanceof Error ? err.message : String(err));
    }
    let released = false;
    return {
      command,
      blocked: () => [
        ...new Set(
          manager
            .getSandboxViolationStore()
            .getViolationsForCommand(id)
            .map((v) => blockedHost(v.line))
            .filter((h): h is string => !!h),
        ),
      ],
      release: () => {
        if (released) return;
        released = true;
        manager.unregisterCommandNetworkLists(id);
        this.modes.remove(id);
        manager.cleanupAfterCommand();
      },
    };
  }

  async close(): Promise<void> {}
}

export const isolated = (s: RunnerSandbox) => s.state === "on";

export const shellLine = (cmd: string, args: string[]) =>
  [cmd, ...args].map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
