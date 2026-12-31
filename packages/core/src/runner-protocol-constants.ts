import type { JobStatus } from "@vanr/contract";

export const RUNNER_PROTOCOL = 2;
export const BROWSER_GUARD_FEATURE = "browser.guard.1";
export const BROWSER_FILL_EXPECT_FEATURE = "browser.fill_expect.1";
export const BROWSER_HEADED_FEATURE = "browser.headed.1";
export const JOB_DENY_FEATURE = "job.deny.1";
export const CODE_EVAL_FEATURE = "code.eval.1";
export const CODE_MODE_FEATURE = "code.mode.1";
export const SECTOR_SCOPE_FEATURE = "sector.scope.1";
export const SECTOR_PRINCIPAL_FEATURE = "sector.principal.1";
export const SECTOR_HARNESS_FEATURE = "sector.harness.1";
export const SECTOR_BROWSER_FEATURE = "sector.browser.1";
export const INFERENCE_DURABLE_FEATURE = "inference.durable.1";
export const VALIDATE_RUN_FEATURE = "validate.run.1";
export const STAGING_OVERLAY_FEATURE = "staging.overlay.1";
export const INTERACTIVE_TERMINAL_FEATURE = "terminal.interactive.1";
export const ACP_HARNESS_FEATURE = "harness.acp.1";

export const TERMINAL_INPUT_MAX_BYTES = 4096;
export const TERMINAL_COLS_MIN = 20;
export const TERMINAL_COLS_MAX = 300;
export const TERMINAL_ROWS_MIN = 5;
export const TERMINAL_ROWS_MAX = 120;
export const HEARTBEAT_MS = 25_000;
export const MAX_INFLIGHT = 8;

export const RUNNER_TOOLS = [
  "claude",
  "codex",
  "commands",
  "browser",
  "antigravity",
  "acp",
  "opencode",
  "cursor",
  "cline",
  "copilot",
  "hermes",
] as const;
export type RunnerTool = (typeof RUNNER_TOOLS)[number];

export const DOMAIN_RE = /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/;
export const HARNESS_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/;

export const JOB_STATUSES = [
  "queued",
  "running",
  "done",
  "failed",
  "interrupted",
  "canceled",
] as const satisfies readonly JobStatus[];

export const RUNNER_ERROR_CODES = [
  "bad_request",
  "not_found",
  "internal",
  "paused",
  "not_allowed",
  "exec_disabled",
  "outside_work_dir",
  "no_slot",
  "browser_not_running",
  "too_large",
  "timeout",
  "offline",
  "canceled",
  "not_logged_in",
  "plan_limit",
  "harness_failed",
  "sandbox_not_ready",
  "person_driving",
  "page_changed",
  "unsupported",
] as const;
export type RunnerErrorCode = (typeof RUNNER_ERROR_CODES)[number];

const BLOCKED_ENV_EXACT = [
  "AWS_BEARER_TOKEN_BEDROCK",
  "CODEX_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
  "CURSOR_API_KEY",
  "CURSOR_API_KEY_FILE",
  "CURSOR_API_ENDPOINT",
  "GROK_BUILD_API_KEY",
  "OPENCODE_API_KEY",
  "OPENROUTER_API_KEY",
  "CLINE_API_KEY",
  "CLINE_API_KEY_FILE",
  "COPILOT_GITHUB_TOKEN",
  "GITHUB_COPILOT_TOKEN",
];
const BLOCKED_ENV_PREFIX = ["ANTHROPIC_", "CLAUDE_CODE_USE_", "OPENAI_", "COPILOT_PROVIDER_"];
const RESERVED_EXACT = [
  ...BLOCKED_ENV_EXACT,
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PATH",
  "HOME",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "MCP_TOOL_TIMEOUT",
];
const RESERVED_PREFIX = [...BLOCKED_ENV_PREFIX, "DYLD_"];

export const blockedEnv = (name: string) =>
  BLOCKED_ENV_EXACT.includes(name) || BLOCKED_ENV_PREFIX.some((p) => name.startsWith(p));

export const reservedSecretName = (name: string) =>
  RESERVED_EXACT.includes(name) || RESERVED_PREFIX.some((p) => name.startsWith(p));

export const HARNESS_SYSTEM_MAX = 200_000;
export const HARNESS_PROMPT_MAX = 400_000;
export const MAX_SECTOR_SECRETS = 200;
export const MAX_SECTOR_FOLDERS = 200;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_:.-]{8,128}$/;
export const IDEMPOTENT_OPS = [
  "validate.run",
  "staging.create",
  "staging.write",
  "staging.promote",
  "staging.discard",
] as const;
export const SECTOR_BROWSER_OPS = [
  "browser.open",
  "browser.act",
  "browser.inspect",
  "browser.close",
] as const;
export const BROWSER_PROFILE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const BROWSER_LEASE_OWNER_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;
export const BROWSER_HUMAN_WAIT_MAX_MS = 2_147_483_647;
export const SECTOR_PRINCIPAL_OPS = [
  "validate.run",
  "staging.create",
  "staging.write",
  "staging.diff",
  "staging.promote",
  "staging.discard",
  "harness.turn",
  "inference.start",
  "inference.status",
  "inference.cancel",
  ...SECTOR_BROWSER_OPS,
] as const;
export const INFERENCE_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const INFERENCE_TERMINAL_STATUSES = ["completed", "failed", "canceled", "interrupted"] as const;
export type InferenceTerminalStatus = (typeof INFERENCE_TERMINAL_STATUSES)[number];
export const INFERENCE_STATUSES = ["queued", "running", ...INFERENCE_TERMINAL_STATUSES] as const;
export type InferenceStatus = (typeof INFERENCE_STATUSES)[number];
export const INFERENCE_RECONNECT_WINDOW_DEFAULT_MS = 20_000;
export const INFERENCE_RECONNECT_WINDOW_MIN_MS = 50;
export const INFERENCE_RECONNECT_WINDOW_MAX_MS = 120_000;
export const VALIDATE_RUN_DEFAULT_SECONDS = 120;
export const VALIDATE_RUN_MAX_SECONDS = 600;
export const STAGING_ID_RE = /^staging-[A-Za-z0-9]{6}$/;
export const MAX_CODE_MODE_LOGS = 2_000;
