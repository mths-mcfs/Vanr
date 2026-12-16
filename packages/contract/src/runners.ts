// Runners (paired hosts that run agent tools), pairing, jobs and the sandbox.

import type { HarnessExecutor } from "./agents.ts";

export interface RunnerAccess {
  folders: { agents: string[]; path: string }[];
  tools: {
    browser: boolean;
    claude: boolean;
    codex: boolean;
    commands: boolean;
    antigravity?: boolean;
    acp?: boolean;
    opencode?: boolean;
    cursor?: boolean;
    cline?: boolean;
    copilot?: boolean;
    hermes?: boolean;
  };
}

export interface RunnerCli {
  login: "api_key" | "configured" | "none" | "subscription" | "unknown";
  plan: string | null;
  version: string;
}

/** Isolation of the agent's processes on the runner (sandbox-runtime: bubblewrap or Seatbelt). */
export interface RunnerSandbox {
  engine: "bubblewrap" | "seatbelt" | null;
  reason: string | null;
  /** `off`: the person turned it off on their own runner; `unavailable`: bubblewrap or socat is missing. */
  state: "off" | "on" | "unavailable";
}

/** Domain an agent process tried to reach and the sandbox blocked. Once allowed, it applies to the agent. */
export interface NetworkRequest {
  id: string;
  agentId: string;
  channelId: string | null;
  /** The command or the job title that hit the block. */
  context: string;
  createdAt: string;
  decidedAt: string | null;
  deciderUserId: string | null;
  domain: string;
  messageId: string | null;
  status: "allowed" | "denied" | "pending" | "removed";
  threadId: string | null;
}

export interface Runner {
  id: string;
  access: RunnerAccess;
  agents: string[];
  arch: string;
  browser: boolean;
  /** Login or configuration status of each CLI (`subscription` for personal plans, `configured` for local ACP/Hermes). */
  cli: Partial<Record<HarnessExecutor, RunnerCli>>;
  createdAt: string;
  /** Last rotation of the runner's credential (it rotates on every connection). */
  credentialRotatedAt: string | null;
  /** Executors installed and allowed on the runner. */
  executors: HarnessExecutor[];
  hostname: string;
  lastOnlineAt: string | null;
  manageable: boolean;
  name: string;
  online: boolean;
  os: string;
  /** Name of who paired it (the id is in pairedByUserId). */
  pairedByName: string;
  pairedByUserId: string;
  paused: boolean;
  /** Revoked credential: the runner does not connect until it is paired again. */
  revokedAt: string | null;
  revokedReason: "manual" | "reuse" | null;
  runnerRelease: string;
  /** `null`: older runner that does not report isolation. */
  sandbox: RunnerSandbox | null;
  shellAllowed: boolean;
  workDir: string | null;
}

export interface RunnerPairing {
  arch: string;
  coarseLocation: string | null;
  createdAt: string;
  expiresAt: string;
  hostname: string;
  name: string;
  os: string;
  reconnect: { runnerId: string; workspaceId: string } | null;
  userCode: string;
}

export interface MoveAgentsResult {
  moved: string[];
  queued: number;
  restarted: number;
  skipped: string[];
}

export interface EnvironmentTarget {
  kind: "cloud" | "runner";
  name: string | null;
  online: boolean;
  runnerId: string | null;
}

export interface AgentEnvironment {
  lastUsedAt: string | null;
  network: "allowlist" | "off" | "open";
  status: "archived" | "none" | "running" | "stopped";
  storageGib: number;
  target: EnvironmentTarget | null;
}

export interface SandboxSettings {
  /** The installation has a cloud provider (its key is set). */
  available: boolean;
  cloudIdleMinutes: number;
  cloudMonthlyMinutes: number;
  /** Agents on the cloud machine see and control its screen (the workspace turns it on). */
  cloudScreen: boolean;
  commandTimeoutSec: number;
  enabled: boolean;
  minutesPerDay: number;
  network: "allowlist" | "off" | "open";
  permittedDomains: string[];
  requireApproval: boolean;
  screenAvailable: boolean;
  timeoutCeilingSec: number;
}

export type CommandApprovalMode = "auto" | "manual";
export type CommandRuleAction = "allow" | "ask" | "deny";
export type CommandRuleKind = "command" | "path";
export const COMMAND_APPROVAL_MODES = ["manual", "auto"] as const satisfies readonly CommandApprovalMode[];
export const COMMAND_RULE_ACTIONS = ["allow", "ask", "deny"] as const satisfies readonly CommandRuleAction[];
export const COMMAND_RULE_KINDS = ["command", "path"] as const satisfies readonly CommandRuleKind[];
export const COMMAND_RULES_MAX = 100;

export interface CommandRule {
  action: CommandRuleAction;
  kind: CommandRuleKind;
  /** Command: the start of the command, word by word (`git push`). Path: a folder or a file. */
  prefix: string;
}

/** When the agent's commands and file writes wait for a person, apart from the sandbox. */
export interface AgentCommandPolicy {
  mode: CommandApprovalMode;
  rules: CommandRule[];
  /** The workspace requires approval for every command: every agent runs as in manual. */
  workspaceRequires: boolean;
  /** The sandbox of the agent's runner; `on` for the cloud machine; null without a runner. */
  sandbox: "off" | "on" | "unavailable" | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

/** The agent's cloud machine: its state and the minutes used against the day's limit and the month's budget. */
export interface CloudEnvironmentUsage {
  /** The agent's own budget; null = the workspace's default. */
  agentMonthlyMinutes: number | null;
  dailyMinutes: number;
  idleMinutes: number;
  monthlyMinutes: number;
  state: "none" | "paused" | "running";
  usedMonthMinutes: number;
  usedTodayMinutes: number;
}

export interface JobOutput {
  lines: string[];
  source: "live" | "none" | "stored";
}

export type JobStatus = "canceled" | "done" | "failed" | "interrupted" | "queued" | "running";

export interface Job {
  id: string;
  agentId: string;
  assignmentId: string | null;
  branch: string | null;
  createdAt: string;
  endedAt: string | null;
  exitCode: number | null;
  files: string[];
  lastSignalAt: string | null;
  prUrl: string | null;
  resumedJobId: string | null;
  runnerId: string;
  seconds: number | null;
  startedAt: string | null;
  status: JobStatus;
  tailLine: string | null;
  threadId: string | null;
  title: string;
}

export type RunTerminalReason =
  | "exited"
  | "inactive"
  | "older_runner"
  | "pending"
  | "pipe"
  | "pty"
  | "secrets"
  | "timeout"
  | "unsupported";

/** Interactive PTY availability and keyboard takeover state for a running command. */
export interface RunTerminalStatus {
  active: boolean;
  attemptId: string | null;
  canTakeover: boolean;
  controllerUserId: string | null;
  expiresAt: string | null;
  /** True only when the requesting tab's lease matches the active controller lease. */
  heldByMe: boolean;
  interactive: boolean;
  reason: RunTerminalReason;
}

export interface RunTerminalInputResult {
  expiresAt: string;
  ok: boolean;
}

export interface RunTerminalResizeResult {
  cols: number;
  expiresAt: string;
  rows: number;
}
