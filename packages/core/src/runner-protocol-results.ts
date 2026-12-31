import type { BlockedReason, InferenceFailureClass } from "@vanr/contract";
import { z } from "zod";
import type { ElementFacts } from "./browser-policy";
import {
  type InferenceStatus,
  type InferenceTerminalStatus,
  MAX_CODE_MODE_LOGS,
  type RunnerErrorCode,
} from "./runner-protocol-constants";

export interface InferenceErrorBody {
  code: RunnerErrorCode;
  message: string;
  failureClass: InferenceFailureClass;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
  blocked: string[];
}

export interface CodeEvalResult {
  output: string;
  result: string | null;
  error: string | null;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

export interface CodeModeLogEntry {
  level: "log" | "info" | "warn" | "error";
  text: string;
}

export interface CodeModeUndoBoundary {
  bashRan: boolean;
  bashCalls: number;
  note: string | null;
}

export interface CodeModeMutationSummary {
  filesChanged: string[];
  revertedCount: number;
  undoCalls: number;
  rollbackBoundary: CodeModeUndoBoundary;
}

export interface CodeModeResult {
  kind: "ok" | "error" | "timeout" | "oom" | "killed";
  result: string | null;
  error: string | null;
  output: string;
  logs: CodeModeLogEntry[];
  calls: number;
  readExternal: boolean;
  mutated: boolean;
  bashRan: boolean;
  blocked: string[];
  mutations: CodeModeMutationSummary;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

export const codeModeResult = z.object({
  kind: z.enum(["ok", "error", "timeout", "oom", "killed"]),
  result: z.string().nullable(),
  error: z.string().nullable(),
  output: z.string(),
  logs: z
    .array(z.object({ level: z.enum(["log", "info", "warn", "error"]), text: z.string() }))
    .max(MAX_CODE_MODE_LOGS),
  calls: z.number().int().min(0),
  readExternal: z.boolean(),
  mutated: z.boolean(),
  bashRan: z.boolean(),
  blocked: z.array(z.string().max(253)).max(50),
  mutations: z.object({
    filesChanged: z.array(z.string().max(1024)).max(500),
    revertedCount: z.number().int().min(0),
    undoCalls: z.number().int().min(0),
    rollbackBoundary: z.object({
      bashRan: z.boolean(),
      bashCalls: z.number().int().min(0),
      note: z.string().max(2000).nullable(),
    }),
  }),
  truncated: z.boolean(),
  timedOut: z.boolean(),
  durationMs: z.number().min(0),
}) satisfies z.ZodType<CodeModeResult>;

export interface ReadResult {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
  size: number;
  truncated: boolean;
}

export interface ListResult {
  path: string;
  entries: { name: string; kind: "file" | "dir" | "link" | "other"; size: number }[];
  truncated: boolean;
}

export interface StoredSecretInfo {
  name: string;
  target: "env" | "file";
  updatedAt: string;
}

export interface HarnessTurnResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number };
  model: string | null;
}

export interface InferenceStartResult {
  requestId: string;
  status: InferenceStatus;
  startedAt: string;
  endedAt: string | null;
  deduplicated: boolean;
}

export interface InferenceStatusResult {
  requestId: string;
  status: InferenceStatus;
  hasTools: boolean;
  delivered: boolean;
  startedAt: string | null;
  endedAt: string | null;
  result: HarnessTurnResult | null;
  error: InferenceErrorBody | null;
}

export interface InferenceCancelResult {
  requestId: string;
  status: InferenceTerminalStatus;
  canceled: boolean;
}

export type { InferenceFailureClass };

export interface BlockedLoad {
  url: string;
  reason: BlockedReason;
  detail?: string;
  before?: boolean;
}

export interface BrowserActResult {
  ok: boolean;
  url: string;
  title: string;
  text?: string;
  tabs?: { url: string; title: string; active: boolean }[];
  screenshot?: string;
  blocked?: BlockedLoad[];
  dialogs?: { type: string; message: string }[];
  shot?: string;
}

export interface BrowserInspectResult {
  url: string;
  allowed: boolean;
  element: ElementFacts | null;
  fingerprint: string;
}

export interface ValidateRunResult {
  outcome: "passed" | "failed" | "timed_out" | "canceled";
  started: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  assertions: { kind: "exit_code" | "stdout_includes" | "stderr_includes"; passed: boolean }[];
  snapshot: { sha256: string; files: number; bytes: number; intact: boolean; excluded: number };
  durationMs: number;
}

export interface StagingManifestEntry {
  path: string;
  change: "added" | "modified" | "deleted";
  baseSha256: string | null;
  stagedSha256: string | null;
  size: number;
}

export interface StagingPromoteResult {
  status: "promoted" | "conflicted" | "rolled_back" | "rolled_back_partial";
  promoted: string[];
  rolledBack: string[];
  conflicts: { path: string; phase: "preflight" | "commit" | "rollback"; reason: string; message: string }[];
}
