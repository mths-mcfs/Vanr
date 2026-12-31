import type { ActorRef, EffectClass, ProcessRunStatus, RiskReason, SectorBudgetPort } from "@vanr/contract";
import type { BusinessCIOutcome } from "@vanr/core/business-ci";
import type { GateCall, RiskFlag } from "@vanr/core/effects";
import type { ProcessSpec, ProcessStep, SectorWorkerTool } from "@vanr/core/process-spec";
import type { Db } from "@vanr/engine/db";
import type { SectorBrowserPort } from "./browser-step";
import type { SectorSlots } from "./motor-slots";
import type { RunnerPort } from "./runner-port";
import type { ProcessRunRow, ProcessRunStepRow, Tx } from "./service";
import { MAX_STEP_OUTPUT_BYTES, outputTooLarge } from "./simulate";
export const MAX_EVIDENCE_RETRIES = 1;

export const PROCESS_QUEUE = "vanr_process_steps";
export const DEFAULT_SECTOR_CONCURRENCY = 8;
export const MAX_SECTOR_CONCURRENCY = 50;
export const DEFAULT_STEPS_PER_SECTOR = DEFAULT_SECTOR_CONCURRENCY;
export function sectorConcurrencyCap(
  profile: { maxConcurrency?: number | null } | null | undefined,
  hardCap: number,
): number {
  const configured = profile?.maxConcurrency;
  const raw =
    typeof configured === "number" && Number.isInteger(configured) && configured >= 1
      ? Math.min(configured, MAX_SECTOR_CONCURRENCY)
      : DEFAULT_SECTOR_CONCURRENCY;
  return Math.max(1, Math.min(raw, Math.max(1, hardCap)));
}
export const MAX_WAIT_MS = 6 * 3600_000;
export const PAUSED_RECHECK_MS = 3600_000;
export const DEFAULT_STEP_TIMEOUT_MS = 30 * 60_000;
export const TERMINAL: readonly ProcessRunStatus[] = ["succeeded", "failed", "canceled"];
export const isTerminal = (s: ProcessRunStatus) => TERMINAL.includes(s);
export const ACTIVE: ProcessRunStatus[] = ["queued", "running", "waiting", "paused"];

export const processWorkflowId = (runId: string, fork = 0) =>
  fork ? `proc:${runId}:f${fork}` : `proc:${runId}`;

export function runIdOfWorkflow(workflowId: string): string | null {
  const m = /^proc:(.+?)(?::f\d+)?$/.exec(workflowId);
  return m?.[1] ?? null;
}
export interface StepContext {
  workspaceId: string;
  sectorId: string;
  processId: string;
  runId: string;
  version: number;
  stepId: string;
  attempt: number;
  input: Record<string, unknown>;
  steps: Record<string, Record<string, unknown>>;
  trigger: string;
  actor: ActorRef | null;
  untrusted: boolean;
  risk: { flags: RiskFlag[]; reasons: RiskReason[] };
  signal: AbortSignal;
}

export interface StepRiskProvenance {
  readExternal?: boolean;
  readPrivate?: boolean;
  externalEffect?: boolean;
  sources?: string[];
}

export interface StepResult {
  output: Record<string, unknown>;
  costUsd?: number;
  risk?: StepRiskProvenance;
}

export interface CodeExecutor {
  run(ctx: StepContext & { source: string }): Promise<StepResult>;
}

export interface QueryBasePort {
  query(ctx: StepContext & { baseId: string; viewId: string | null; limit: number }): Promise<StepResult>;
}

export interface AgentTaskPort {
  run(
    ctx: StepContext & {
      instructions: string;
      agentId: string | null;
      tools?: readonly SectorWorkerTool[];
      skills?: readonly string[];
      maxTurns?: number;
      model?: ProcessStep["model"] | null;
      idempotencyKey: string;
      stepRowId?: string;
      checkpoint?: Record<string, unknown> | null;
    },
  ): Promise<StepResult & { agentRunId: string | null }>;
}

export type WorkerAdmitter = <T>(
  sectorId: string,
  cap: number,
  fn: () => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

export interface FanOutPort {
  execute(
    ctx: StepContext & {
      mode: "map" | "orchestrate";
      itemsPath?: string;
      instructions: string;
      tools?: readonly SectorWorkerTool[];
      skills?: readonly string[];
      maxTurns?: number;
      maxConcurrency?: number;
      maxItems: number;
      onItemError: "fail_fast" | "continue";
      reduceInstructions?: string;
      model?: ProcessStep["model"] | null;
      idempotencyKey: string;
      sectorCap: number;
      admitWorker: WorkerAdmitter;
      stepRowId: string;
      checkpoint: Record<string, unknown> | null;
    },
  ): Promise<StepResult>;
}

export interface EvidenceLookup {
  missing: string[];
  sources: { bases: string[]; wikiPages: string[] };
  lookup: number;
  maxLookups: number;
}

export interface BusinessCiPort {
  evaluate(
    ctx: StepContext & {
      action: string;
      policyPageIds: string[];
      evidence?: EvidenceLookup;
      calls?: readonly GateCall[];
      model?: ProcessStep["model"] | null;
    },
  ): Promise<CiVerdict>;
}

export type CiVerdict = { outcome: BusinessCIOutcome; findings: unknown[]; costUsd?: number };

export interface DebateCheckPort {
  check(
    ctx: StepContext & {
      question: string;
      sectorIds: string[];
      model?: ProcessStep["model"] | null;
    },
  ): Promise<StepResult>;
}

export interface ConnectorActionPort {
  execute(
    ctx: StepContext & {
      service: string;
      action: string;
      effect: string;
      input: Record<string, unknown>;
      idempotencyKey: string;
      expectedManifestHash?: string;
      expectedAccess?: string;
    },
  ): Promise<StepResult>;
}

export interface WorkspaceMutationPort {
  apply(
    tx: Tx,
    ctx: StepContext & {
      target: string;
      operation: string;
      input: Record<string, unknown>;
      idempotencyKey: string;
      lockProjectIds?: readonly string[];
    },
  ): Promise<StepResult & { afterCommit?: () => Promise<void> }>;
}

const LEGACY_INPUT_REQUIRED = /\binput_required\b|asked for input a process can't give/i;

export type EffectNotSentCode = "input_required" | (string & Record<never, never>);

export interface EffectNotSentOptions {
  retryable?: boolean;
  code?: EffectNotSentCode;
}

export class EffectNotSent extends Error {
  readonly dispatched = false;
  readonly retryable: boolean;
  readonly code?: EffectNotSentCode;
  constructor(message?: string, options: boolean | EffectNotSentOptions = true) {
    super(message);
    const opts = typeof options === "boolean" ? { retryable: options } : options;
    const explicitCode = typeof opts.code === "string" && opts.code.length > 0 ? opts.code : undefined;
    const code =
      explicitCode ??
      (typeof message === "string" && LEGACY_INPUT_REQUIRED.test(message) ? "input_required" : undefined);
    if (code !== undefined) this.code = code;
    this.retryable = code === "input_required" ? false : (opts.retryable ?? true);
  }
}

export const notSent = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as { dispatched?: unknown }).dispatched === false;

export function notSentCode(err: unknown): EffectNotSentCode | null {
  if (!notSent(err)) return null;
  const rec = err as { code?: unknown; message?: unknown };
  if (typeof rec.code === "string" && rec.code.length > 0) return rec.code;
  if (typeof rec.message === "string" && LEGACY_INPUT_REQUIRED.test(rec.message)) return "input_required";
  return null;
}

export function isRetryableNotSent(err: unknown): boolean {
  if (!notSent(err)) return false;
  if (notSentCode(err) === "input_required") return false;
  return (err as { retryable?: unknown }).retryable !== false;
}

export interface ProcessExecutors {
  code?: CodeExecutor;
  queryBase?: QueryBasePort;
  agentTask?: AgentTaskPort;
  fanOut?: FanOutPort;
  businessCi?: BusinessCiPort;
  debate?: DebateCheckPort;
  connector?: ConnectorActionPort;
  mutate?: WorkspaceMutationPort;
  runner?: RunnerPort;
  browser?: SectorBrowserPort;
}

export interface EffectPolicyPort {
  classify?(input: {
    workspaceId: string;
    sectorId: string;
    service: string;
    action: string;
  }): Promise<EffectClass | null>;
  destinationAllowed?(input: {
    workspaceId: string;
    sectorId: string;
    service: string;
    input: Record<string, unknown>;
  }): Promise<boolean>;
  approval?(input: { workspaceId: string; sectorId: string; tool: string }): Promise<"ask" | null>;
  pluginSnapshot?(input: {
    workspaceId: string;
    sectorId: string;
    service: string;
    action: string;
  }): Promise<{
    effect: EffectClass;
    access: string;
    approval: "ask" | null;
    destinationAllowed: boolean;
    manifestHash: string;
  } | null>;
}

export interface ProcessMotorOptions {
  budget: SectorBudgetPort;
  budgetForTx?: (tx: Db) => SectorBudgetPort;
  executors?: ProcessExecutors;
  effects?: EffectPolicyPort;
  stepsPerSector?: number;
  sweepEveryMs?: number;
}

export interface MotorConfig {
  budget: SectorBudgetPort;
  budgetForTx?: (tx: Db) => SectorBudgetPort;
  executors: ProcessExecutors;
  effects?: EffectPolicyPort;
  stepsPerSector: number;
  slots?: SectorSlots;
  controllers?: Map<string, Set<AbortController>>;
}

export class StepError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly costUsd = 0,
  ) {
    super(message);
  }
}

export class StepPaused extends Error {
  constructor(
    readonly reason: Stop,
    readonly costUsd = 0,
  ) {
    super(`Step paused: ${reason}`);
  }
}

export class StepCanceled extends Error {
  constructor(readonly costUsd = 0) {
    super("Step canceled");
  }
}

export type RunRow = ProcessRunRow;
export type StepRow = ProcessRunStepRow;
export const isApprovedPluginStep = (step: ProcessStep, row: StepRow) =>
  row.decisionItemId !== null &&
  step.kind === "connector_action" &&
  step.config.service.startsWith("plugin:");

export const stepOf = (spec: ProcessSpec, id: string) => spec.steps.find((s) => s.id === id) ?? null;
export const isWaitKind = (s: ProcessStep) =>
  s.kind === "wait_duration" || s.kind === "wait_event" || s.kind === "wait_decision";
export const maxAttempts = (spec: ProcessSpec, s: ProcessStep) =>
  s.caps?.maxAttempts ?? spec.caps?.maxAttempts ?? 1;
export const estimateUsd = (spec: ProcessSpec, s: ProcessStep | null) =>
  ((s?.caps?.maxCostCents ?? spec.caps?.maxCostCents ?? 0) as number) / 100;
export const backoffMs = (attempt: number) => Math.min(60_000, 1_000 * 2 ** Math.max(0, attempt - 1));
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [redacted]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(
      /\b((?:x-)?api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|client[_-]?secret|password|passwd|authorization|auth)(["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi,
      "$1$2[redacted]",
    )
    .replace(/([?&](?:key|api[_-]?key|access[_-]?token|token|sig|signature)=)[^\s&#"']+/gi, "$1[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\bwhsec_[A-Za-z0-9+/=_-]+/g, "[redacted]")
    .replace(
      /\b(?:(?:sk|pk|rk|ghp|gho|ghs|ghu|xox[abprs])[-_][A-Za-z0-9_-]{10,}|github_pat_[A-Za-z0-9_]{10,}|AIza[A-Za-z0-9_-]{30,}|ya29\.[A-Za-z0-9._-]{10,}|AKIA[A-Z0-9]{12,})/g,
      "[redacted]",
    );
}

export function errorText(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : String(err);
  return redactSecrets(raw.slice(0, 4_000)).slice(0, 2_000);
}

function stripInternalOutput(output: Record<string, unknown>): Record<string, unknown> {
  if (!("_risk" in output) && !("_progress" in output)) return output;
  const { _risk: _r, _progress: _p, ...clean } = output;
  return clean;
}

export function withServerRisk(
  output: Record<string, unknown>,
  risk?: StepRiskProvenance,
): Record<string, unknown> {
  const clean = stripInternalOutput(output);
  if (!risk?.readExternal && !risk?.readPrivate && !risk?.externalEffect) return clean;
  const meta: StepRiskProvenance = {
    ...(risk.readExternal ? { readExternal: true } : {}),
    ...(risk.readPrivate ? { readPrivate: true } : {}),
    ...(risk.externalEffect ? { externalEffect: true } : {}),
    ...(risk.sources?.length ? { sources: [...new Set(risk.sources)].slice(0, 20) } : {}),
  };
  return { ...clean, _risk: meta };
}

export function readStepRisk(output: Record<string, unknown> | null | undefined): StepRiskProvenance | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const raw = output._risk;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const readExternal = rec.readExternal === true;
  const readPrivate = rec.readPrivate === true;
  const externalEffect = rec.externalEffect === true;
  if (!readExternal && !readPrivate && !externalEffect) return null;
  const sources = Array.isArray(rec.sources)
    ? rec.sources.filter((s): s is string => typeof s === "string" && s.length > 0).slice(0, 20)
    : undefined;
  return {
    ...(readExternal ? { readExternal: true } : {}),
    ...(readPrivate ? { readPrivate: true } : {}),
    ...(externalEffect ? { externalEffect: true } : {}),
    ...(sources?.length ? { sources } : {}),
  };
}
export function outputsOf(latest: Map<string, StepRow>): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const [id, r] of latest)
    if (r.status === "succeeded" && r.output) out.set(id, stripInternalOutput(r.output));
  return out;
}
export type Stop = "archived" | "budget" | "process_paused" | "sector_paused";
export type MotorAction =
  | { type: "end"; status: ProcessRunStatus }
  | {
      type: "exec";
      stepId: string;
      attempt: number;
      delayMs: number;
      sectorId: string;
      stepKind?: ProcessStep["kind"];
    }
  | { type: "wait"; topic: "decision" | "wake"; ms: number };
export type Scope = Pick<RunRow, "workspaceId" | "sectorId">;
export type ExecOutcome = "busy" | "done" | "failed" | "gone" | "paused" | "waiting";

export type ClaimResult =
  | { kind: "admitted"; row: StepRow }
  | { kind: "busy" }
  | { kind: "gone" }
  | { kind: "settled"; outcome: "done" | "waiting" };
export type KindResult = (StepResult & { agentRunId?: string | null }) | "recorded" | "waiting";

export interface EffectProgress {
  claimed: boolean;
}
export function tooLarge(output: unknown) {
  if (outputTooLarge(output))
    throw new StepError(
      "process.output_too_large",
      `The step's output passes ${MAX_STEP_OUTPUT_BYTES} bytes`,
    );
}
export const missing = (what: string) =>
  new StepError("process.executor_missing", `This server has no ${what} for process steps yet`);
export type EffectStep = Extract<ProcessStep, { kind: "connector_action" | "mutate_workspace" }>;
export type GatedStep = EffectStep | Extract<ProcessStep, { kind: "browser_task" }>;
