// Durable loop (`proc:<runId>` on DBOS, in-memory on PGlite) with idempotent steps and effect keys.
import { DBOS } from "@dbos-inc/dbos-sdk";
import type {
  ActorRef,
  DomainEventInput,
  EffectClass,
  ProcessLaunchInput,
  ProcessLaunchPort,
  ProcessLaunchResult,
  ProcessRunRef,
  ProcessRunStatus,
  ProcessWait,
  RiskReason,
  SectorBudgetPort,
} from "@vanr/contract";
import { type BusinessCIOutcome, worstOutcome } from "@vanr/engine/business-ci";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import {
  type GateCall,
  gate,
  type Preview,
  payloadHash,
  type RiskFlag,
  type RiskTracker,
} from "@vanr/engine/effects";
import { newId } from "@vanr/engine/ids";
import {
  type ProcessSpec,
  type ProcessStep,
  type SectorWorkerTool,
  validateProcessSpec,
} from "@vanr/engine/process-spec";
import { and, eq, inArray, isNull, ne, notInArray, or, type SQL, sql } from "drizzle-orm";
import { isPublicChannel } from "../channels";
import type { AppDeps } from "../context";
import { pgCode } from "../db-errors";
import {
  type DecisionInput,
  fromCrossSectorDebate,
  fromKnowledgeGap,
  fromProcessAsk,
} from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import {
  canUseDurable,
  durableVersion,
  findLatestWorkflow,
  isDurableActive,
  trackDurableWorkflow,
} from "../durable";
import type { BusEvent, Subscriber, WakeTarget } from "../events/bus";
import { conflict } from "../http";
import { ProjectLockRetryError } from "../issues";
import { log } from "../logger";
import { sectorStopped } from "../sectors";
import {
  hasActiveOfficialSql,
  officialColumns,
  officialDocKindIs,
  officialRev,
  officialRevisionJoinOn,
  officialSectorScope,
  parsePolicySpec,
} from "../wiki";
import { canReadPage, type WikiViewer } from "../wiki-access";
import {
  type CheckRun,
  checkFindings,
  pinOf,
  type RunnerPort,
  RunnerPortError,
  type StagedChange,
  type StagedWrite,
  type StagingPin,
  samePin,
  stagedWriteOf,
} from "./runner-port";
import { type ProcessRunRow, type ProcessRunStepRow, stillManages, type Tx, versionOf } from "./service";
import {
  appliesToTool,
  businessCiVerdict,
  checkRouted,
  contextOf,
  type EffectContext,
  effectCall,
  evaluateTemplate,
  gatedEffects,
  hasEdgeFor,
  isAffirmative,
  MAX_STEP_OUTPUT_BYTES,
  outcomeOf,
  outputTooLarge,
  type Provenance,
  policyVerdict,
  riskOf,
  type ScopedPolicy,
  type StepState,
  simulateProcess,
  TemplateError,
  walk,
} from "./simulate";

const {
  processes,
  processRuns,
  processRunSteps,
  sectors,
  decisionItems,
  effectKeys,
  runs,
  knowledgePages,
  domainEvents,
  routineExecutions,
  sectorGrants,
  connections,
  mailConnections,
  pluginInstallations,
  issues,
  projects,
  debates,
  runners: runnerRows,
} = schema;

export const MAX_EVIDENCE_RETRIES = 1;

export const PROCESS_QUEUE = "vanr_process_steps";
export const DEFAULT_SECTOR_CONCURRENCY = 8;
export const MAX_SECTOR_CONCURRENCY = 50;
export const DEFAULT_STEPS_PER_SECTOR = DEFAULT_SECTOR_CONCURRENCY;

function sectorConcurrencyCap(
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

async function sectorCapFor(db: Db, sectorId: string, hardCap: number): Promise<number> {
  const [row] = await db
    .select({ executionProfile: sectors.executionProfile })
    .from(sectors)
    .where(eq(sectors.id, sectorId));
  return sectorConcurrencyCap(row?.executionProfile, hardCap);
}
const MAX_WAIT_MS = 6 * 3600_000;
const PAUSED_RECHECK_MS = 3600_000;
const DEFAULT_STEP_TIMEOUT_MS = 30 * 60_000;
const TERMINAL: readonly ProcessRunStatus[] = ["succeeded", "failed", "canceled"];
const isTerminal = (s: ProcessRunStatus) => TERMINAL.includes(s);
const ACTIVE: ProcessRunStatus[] = ["queued", "running", "waiting", "paused"];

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
  /** Cumulative risk flags: A untrusted provenance, B workspace read, C external action. */
  risk: { flags: RiskFlag[]; reasons: RiskReason[] };
  signal: AbortSignal;
}

/** Server-owned provenance persisted in `output._risk` and restored by `riskBefore`. */
export interface StepRiskProvenance {
  readExternal?: boolean;
  readPrivate?: boolean;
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

type CiVerdict = { outcome: BusinessCIOutcome; findings: unknown[]; costUsd?: number };

export interface DebateCheckPort {
  check(
    ctx: StepContext & {
      question: string;
      sectorIds: string[];
      model?: ProcessStep["model"] | null;
    },
  ): Promise<StepResult>;
}

/** Same key across retries; only `EffectNotSent` allows retry, else `process.effect_unknown`. */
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

export class EffectNotSent extends Error {
  readonly dispatched = false;
  readonly retryable: boolean;
  constructor(message?: string, retryable = true) {
    super(message);
    this.retryable = retryable;
  }
}

const notSent = (err: unknown) =>
  typeof err === "object" && err !== null && (err as { dispatched?: unknown }).dispatched === false;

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
}

export interface EffectPolicyPort {
  /** Server classification can mark reads K0, never below spec class or sensitive K3. */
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

interface MotorConfig {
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

type RunRow = ProcessRunRow;
type StepRow = ProcessRunStepRow;

async function runById(db: Db | Tx, runId: string): Promise<RunRow | null> {
  const [row] = await db.select().from(processRuns).where(eq(processRuns.id, runId));
  return row ?? null;
}

async function pinnedSpec(db: Db, run: RunRow): Promise<ProcessSpec | null> {
  const row = await versionOf(db, run.workspaceId, run.processId, run.version);
  if (!row) return null;
  const result = validateProcessSpec(row.spec);
  return result.ok ? result.spec : null;
}

async function latestSteps(db: Db | Tx, run: RunRow): Promise<Map<string, StepRow>> {
  const rows = await db
    .select()
    .from(processRunSteps)
    .where(and(eq(processRunSteps.workspaceId, run.workspaceId), eq(processRunSteps.runId, run.id)));
  const latest = new Map<string, StepRow>();
  for (const r of rows) {
    const cur = latest.get(r.stepId);
    if (!cur || r.attempt > cur.attempt) latest.set(r.stepId, r);
  }
  return latest;
}

async function stepRow(db: Db | Tx, runId: string, stepId: string, attempt: number): Promise<StepRow | null> {
  const [row] = await db
    .select()
    .from(processRunSteps)
    .where(
      and(
        eq(processRunSteps.runId, runId),
        eq(processRunSteps.stepId, stepId),
        eq(processRunSteps.attempt, attempt),
      ),
    );
  return row ?? null;
}

const isApprovedPluginStep = (step: ProcessStep, row: StepRow) =>
  row.decisionItemId !== null &&
  step.kind === "connector_action" &&
  step.config.service.startsWith("plugin:");

const stepOf = (spec: ProcessSpec, id: string) => spec.steps.find((s) => s.id === id) ?? null;
const isWaitKind = (s: ProcessStep) =>
  s.kind === "wait_duration" || s.kind === "wait_event" || s.kind === "wait_decision";
const maxAttempts = (spec: ProcessSpec, s: ProcessStep) => s.caps?.maxAttempts ?? spec.caps?.maxAttempts ?? 1;
const estimateUsd = (spec: ProcessSpec, s: ProcessStep | null) =>
  ((s?.caps?.maxCostCents ?? spec.caps?.maxCostCents ?? 0) as number) / 100;
const backoffMs = (attempt: number) => Math.min(60_000, 1_000 * 2 ** Math.max(0, attempt - 1));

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
      /\b(?:(?:sk|pk|rk|ghp|gho|ghs|ghu|xox[abprs])[-_][A-Za-z0-9_-]{10,}|ya29\.[A-Za-z0-9._-]{10,}|AKIA[A-Z0-9]{12,})/g,
      "[redacted]",
    );
}

const errorText = (err: unknown) =>
  redactSecrets((err instanceof Error ? err.message : String(err)).slice(0, 4_000)).slice(0, 2_000);

function stripInternalOutput(output: Record<string, unknown>): Record<string, unknown> {
  if (!("_risk" in output) && !("_progress" in output)) return output;
  const { _risk: _r, _progress: _p, ...clean } = output;
  return clean;
}

function withServerRisk(output: Record<string, unknown>, risk?: StepRiskProvenance): Record<string, unknown> {
  const clean = stripInternalOutput(output);
  if (!risk?.readExternal && !risk?.readPrivate) return clean;
  const meta: StepRiskProvenance = {
    ...(risk.readExternal ? { readExternal: true } : {}),
    ...(risk.readPrivate ? { readPrivate: true } : {}),
    ...(risk.sources?.length ? { sources: [...new Set(risk.sources)].slice(0, 20) } : {}),
  };
  return { ...clean, _risk: meta };
}

function readStepRisk(output: Record<string, unknown> | null | undefined): StepRiskProvenance | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const raw = output._risk;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const readExternal = rec.readExternal === true;
  const readPrivate = rec.readPrivate === true;
  if (!readExternal && !readPrivate) return null;
  const sources = Array.isArray(rec.sources)
    ? rec.sources.filter((s): s is string => typeof s === "string" && s.length > 0).slice(0, 20)
    : undefined;
  return {
    ...(readExternal ? { readExternal: true } : {}),
    ...(readPrivate ? { readPrivate: true } : {}),
    ...(sources?.length ? { sources } : {}),
  };
}

function outputsOf(latest: Map<string, StepRow>): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const [id, r] of latest)
    if (r.status === "succeeded" && r.output) out.set(id, stripInternalOutput(r.output));
  return out;
}

const RUN_EVENT = {
  started: "process.run_started",
  succeeded: "process.run_completed",
  failed: "process.run_failed",
  canceled: "process.run_canceled",
} as const;

function runEvent(run: RunRow, type: string): DomainEventInput {
  return {
    workspaceId: run.workspaceId,
    sectorId: run.sectorId,
    type,
    subjectKind: "process_run",
    subjectId: run.id,
    actor: run.startedBy ?? null,
    payload: {
      processRunId: run.id,
      processId: run.processId,
      version: run.version,
      status: run.status,
      mode: run.mode,
      trigger: run.trigger,
      ...(run.routineId ? { routineId: run.routineId } : {}),
      ...(run.routineExecutionId ? { routineExecutionId: run.routineExecutionId } : {}),
      origin: { kind: "process", processRunId: run.id },
    },
    dedupeKey: `${type}:${run.id}`,
  };
}

async function finishRun(
  deps: AppDeps,
  run: RunRow,
  status: "canceled" | "failed" | "succeeded",
  extra: {
    output?: Record<string, unknown> | null;
    error?: string | null;
    errorCode?: string | null;
    wouldDo?: RunRow["wouldDo"];
  } = {},
): Promise<boolean> {
  const at = deps.now();
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .update(processRuns)
      .set({
        status,
        finishedAt: at,
        updatedAt: at,
        wait: null,
        waitUntil: null,
        output: extra.output ?? null,
        error: extra.error ?? null,
        errorCode: extra.errorCode ?? null,
        ...(extra.wouldDo !== undefined ? { wouldDo: extra.wouldDo } : {}),
      })
      .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])))
      .returning();
    if (!row) return false;
    await tx
      .update(decisionItems)
      .set({ status: "canceled", updatedAt: at })
      .where(
        and(
          eq(decisionItems.workspaceId, run.workspaceId),
          eq(decisionItems.processRunId, run.id),
          eq(decisionItems.status, "pending"),
        ),
      );
    // Dry runs emit no events so routines/waiters never react.
    if (row.mode !== "dry_run") await insertDomainEvent(tx, runEvent(row, RUN_EVENT[status]));
    return true;
  });
}

type Stop = "archived" | "budget" | "process_paused" | "sector_paused";

async function stopReason(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: ProcessStep | null,
): Promise<Stop | null> {
  const [row] = await deps.db
    .select({
      processStatus: processes.status,
      sectorStatus: sectors.status,
      sectorArchivedAt: sectors.archivedAt,
    })
    .from(processes)
    .innerJoin(
      sectors,
      and(eq(sectors.workspaceId, processes.workspaceId), eq(sectors.id, processes.sectorId)),
    )
    .where(and(eq(processes.workspaceId, run.workspaceId), eq(processes.id, run.processId)));
  if (!row || row.processStatus === "archived") return "archived";
  if (sectorStopped({ status: row.sectorStatus, archivedAt: row.sectorArchivedAt })) return "sector_paused";
  if (row.processStatus === "paused") return "process_paused";
  const check = await cfg.budget.check({
    workspaceId: run.workspaceId,
    sectorId: run.sectorId,
    estimateUsd: estimateUsd(spec, step),
    at: deps.now(),
  });
  if (!check.ok) return check.reason === "paused" ? "sector_paused" : "budget";
  return null;
}

const STOP_TEXT: Record<Stop, string> = {
  archived: "The process was archived",
  budget: "The sector's monthly budget is used up",
  process_paused: "The process is paused",
  sector_paused: "The sector is paused",
};

async function pauseFor(deps: AppDeps, run: RunRow, stop: Stop): Promise<MotorAction | null> {
  if (stop === "archived") {
    await finishRun(deps, run, "canceled", { errorCode: "process.archived", error: STOP_TEXT.archived });
    return null;
  }
  await deps.db
    .update(processRuns)
    .set({ status: "paused", errorCode: stop, error: STOP_TEXT[stop], updatedAt: deps.now() })
    .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])));
  return { type: "wait", topic: "wake", ms: PAUSED_RECHECK_MS };
}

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

async function execAction(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  stepId: string,
  attempt: number,
  delayMs: number,
): Promise<MotorAction | null> {
  const step = stepOf(spec, stepId);
  const stop = await stopReason(deps, cfg, run, spec, step);
  if (stop) return pauseFor(deps, run, stop);
  if (run.status === "paused" || run.status === "queued")
    await deps.db
      .update(processRuns)
      .set({ status: "running", error: null, errorCode: null, startedAt: run.startedAt ?? deps.now() })
      .where(and(eq(processRuns.id, run.id), inArray(processRuns.status, ["paused", "queued"])));
  return {
    type: "exec",
    stepId,
    attempt,
    delayMs,
    sectorId: run.sectorId,
    ...(step ? { stepKind: step.kind } : {}),
  };
}

export async function stepNext(deps: AppDeps, cfg: MotorConfig, runId: string): Promise<MotorAction> {
  const { db } = deps;
  for (let guard = 0; guard < 1_000; guard++) {
    const run = await runById(db, runId);
    if (!run) return { type: "end", status: "canceled" };
    if (isTerminal(run.status)) {
      await releaseStagings(deps, cfg, run);
      return { type: "end", status: run.status };
    }
    const spec = await pinnedSpec(db, run);
    if (!spec) {
      await finishRun(deps, run, "failed", {
        errorCode: "process.spec_invalid",
        error: "The run's version no longer validates",
      });
      continue;
    }
    if (run.mode === "dry_run") {
      await finishDryRun(deps, cfg, run, spec);
      continue;
    }
    const latest = await latestSteps(db, run);
    const rows = [...latest.values()];

    const waiting = rows.find((r) => r.status === "waiting");
    if (waiting) {
      const res = await settleWait(deps, cfg, run, spec, waiting);
      if (res) return res;
      continue;
    }

    const failed = rows.find((r) => r.status === "failed");
    if (failed) {
      const step = stepOf(spec, failed.stepId);
      if (
        step &&
        !isApprovedPluginStep(step, failed) &&
        failed.output?.retryable === true &&
        failed.attempt < maxAttempts(spec, step)
      ) {
        const a = await execAction(
          deps,
          cfg,
          run,
          spec,
          step.id,
          failed.attempt + 1,
          backoffMs(failed.attempt),
        );
        if (a) return a;
        continue;
      }
      await finishRun(deps, run, "failed", {
        output: { steps: Object.fromEntries(outputsOf(latest)) },
        errorCode:
          typeof failed.output?.errorCode === "string" ? failed.output.errorCode : "process.step_failed",
        error: failed.error ?? `Step ${failed.stepId} failed`,
      });
      continue;
    }

    const open = rows.find((r) => r.status === "running" || r.status === "pending");
    if (open) {
      const a = await execAction(deps, cfg, run, spec, open.stepId, open.attempt, 0);
      if (a) return a;
      continue;
    }

    const states = new Map<string, StepState>(
      rows.map((r) => [
        r.stepId,
        { status: r.status === "canceled" ? "failed" : r.status, outcome: outcomeOf(r.output) },
      ]),
    );
    const next = walk(spec, states);
    if (next.skipped.length > 0) await recordSkips(deps, run, spec, next.skipped);
    if (!next.ready) {
      if (next.complete)
        await finishRun(deps, run, "succeeded", { output: { steps: Object.fromEntries(outputsOf(latest)) } });
      else await finishRun(deps, run, "failed", { errorCode: "process.stuck", error: "No step can run" });
      continue;
    }
    if (isWaitKind(next.ready)) {
      const stop = await stopReason(deps, cfg, run, spec, next.ready);
      if (stop) {
        const a = await pauseFor(deps, run, stop);
        if (a) return a;
        continue;
      }
      await openWait(deps, run, spec, next.ready);
      continue;
    }
    const a = await execAction(deps, cfg, run, spec, next.ready.id, 1, 0);
    if (a) return a;
  }
  throw new Error(`process motor: run ${runId} made no progress`);
}

async function recordSkips(deps: AppDeps, run: RunRow, spec: ProcessSpec, ids: string[]) {
  const at = deps.now();
  await deps.db
    .insert(processRunSteps)
    .values(
      ids.map((stepId) => ({
        id: newId("pstep"),
        workspaceId: run.workspaceId,
        runId: run.id,
        stepId,
        kind: stepOf(spec, stepId)?.kind ?? "unknown",
        status: "skipped" as const,
        finishedAt: at,
      })),
    )
    .onConflictDoNothing();
}

async function finishDryRun(deps: AppDeps, cfg: MotorConfig, run: RunRow, spec: ProcessSpec) {
  const scope = { workspaceId: run.workspaceId, sectorId: run.sectorId };
  const provenance = await provenanceOf(deps.db, run);
  const effectContexts: Record<string, EffectContext> = {};
  for (const s of spec.steps) {
    if (s.kind === "connector_action" && s.config.service.startsWith("plugin:")) {
      effectContexts[s.id] = await effectContextFor(deps, cfg, run, s);
    }
  }
  const sim = simulateProcess({
    spec,
    input: run.input,
    policies: await policiesFor(deps.db, scope, spec, null),
    toolPolicies: await toolPoliciesFor(deps.db, scope, effectTools(spec), null),
    allowedServices: await allowedServicesFor(deps.db, scope),
    effectContexts,
    trigger: run.trigger,
    untrusted: provenance.untrusted,
    untrustedSource: provenance.source,
  });
  const failedStep = sim.steps.find((s) => s.status === "failed");
  await finishRun(deps, run, sim.status, {
    output: { steps: sim.output },
    wouldDo: sim.wouldDo,
    ...(failedStep ? { errorCode: "process.step_failed", error: failedStep.error } : {}),
  });
}

type Scope = Pick<RunRow, "workspaceId" | "sectorId">;

async function scoped(
  db: Db,
  workspaceId: string,
  rows: { id: string; spec: unknown; access: Parameters<typeof canReadPage>[2]["access"] }[],
  viewer: WikiViewer | null,
): Promise<ScopedPolicy[]> {
  const out: ScopedPolicy[] = [];
  for (const r of rows) {
    const readable = viewer
      ? await canReadPage(db, viewer, { workspaceId, access: r.access ?? null })
      : r.access == null;
    out.push({ id: r.id, spec: r.spec ?? null, ...(readable ? {} : { restricted: true }) });
  }
  return out;
}

const officialPolicyIn = (scope: Scope) =>
  and(
    eq(knowledgePages.workspaceId, scope.workspaceId),
    hasActiveOfficialSql(),
    officialDocKindIs("policy"),
    isNull(knowledgePages.deletedAt),
    officialSectorScope(scope.sectorId),
  );

export async function policiesFor(
  db: Db,
  scope: Scope,
  spec: ProcessSpec,
  viewer: WikiViewer | null,
): Promise<ScopedPolicy[]> {
  const ids = spec.steps.flatMap((s) => (s.kind === "business_ci" ? s.config.policyPageIds : []));
  return policiesById(db, scope, ids, viewer);
}

async function policiesById(
  db: Db,
  scope: Scope,
  ids: readonly string[],
  viewer: WikiViewer | null,
): Promise<ScopedPolicy[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: knowledgePages.id, spec: officialColumns.policySpec, access: knowledgePages.access })
    .from(knowledgePages)
    .leftJoin(officialRev, officialRevisionJoinOn())
    .where(and(officialPolicyIn(scope), inArray(knowledgePages.id, [...new Set(ids)])));
  return scoped(
    db,
    scope.workspaceId,
    rows.map((r) => ({ ...r, spec: parsePolicySpec(r.spec) })),
    viewer,
  );
}

export const effectTools = (spec: ProcessSpec) =>
  spec.steps.flatMap((s) =>
    s.kind === "connector_action"
      ? [`${s.config.service}.${s.config.action}`]
      : s.kind === "mutate_workspace"
        ? [`workspace.${s.config.target}.${s.config.operation}`]
        : [],
  );

export async function toolPoliciesFor(
  db: Db,
  scope: Scope,
  tools: readonly string[],
  viewer: WikiViewer | null,
): Promise<ScopedPolicy[]> {
  if (tools.length === 0) return [];
  const rows = await db
    .select({ id: knowledgePages.id, spec: officialColumns.policySpec, access: knowledgePages.access })
    .from(knowledgePages)
    .leftJoin(officialRev, officialRevisionJoinOn())
    .where(
      and(
        officialPolicyIn(scope),
        or(
          ...tools.map(
            (t) => sql`${officialColumns.policySpec}->'appliesTo'->'tools' @> ${JSON.stringify([t])}::jsonb`,
          ),
        ),
      ),
    );
  const policies = await scoped(
    db,
    scope.workspaceId,
    rows.map((r) => ({ ...r, spec: parsePolicySpec(r.spec) })),
    viewer,
  );
  return policies.filter((p) => tools.some((t) => appliesToTool(p, t)));
}

/** `use`/`write` grants allow writes; `read` allows reads only. Runners narrow to granted folders. */
export async function allowedServicesFor(db: Db, scope: Scope): Promise<string[]> {
  const live = (kind: "connection" | "mail_connection" | "runner" | "plugin") =>
    and(
      eq(sectorGrants.workspaceId, scope.workspaceId),
      eq(sectorGrants.sectorId, scope.sectorId),
      eq(sectorGrants.resourceKind, kind),
      inArray(sectorGrants.mode, ["use", "write"]),
      isNull(sectorGrants.revokedAt),
    );
  const rows = await db
    .select({ connector: connections.connector })
    .from(sectorGrants)
    .innerJoin(
      connections,
      and(eq(connections.id, sectorGrants.resourceId), eq(connections.workspaceId, sectorGrants.workspaceId)),
    )
    .where(and(live("connection"), isNull(connections.revokedAt)));
  const mailboxes = await db
    .select({ id: mailConnections.id })
    .from(sectorGrants)
    .innerJoin(
      mailConnections,
      and(
        eq(mailConnections.id, sectorGrants.resourceId),
        eq(mailConnections.workspaceId, sectorGrants.workspaceId),
      ),
    )
    .where(live("mail_connection"));
  const machines = await db
    .select({ id: runnerRows.id })
    .from(sectorGrants)
    .innerJoin(
      runnerRows,
      and(eq(runnerRows.id, sectorGrants.resourceId), eq(runnerRows.workspaceId, sectorGrants.workspaceId)),
    )
    .where(and(live("runner"), isNull(runnerRows.revokedAt), isNull(runnerRows.removedAt)));
  const plugins = await db
    .select({ id: pluginInstallations.id })
    .from(sectorGrants)
    .innerJoin(
      pluginInstallations,
      and(
        eq(pluginInstallations.id, sectorGrants.resourceId),
        eq(pluginInstallations.workspaceId, sectorGrants.workspaceId),
      ),
    )
    .where(
      and(
        live("plugin"),
        eq(pluginInstallations.status, "active"),
        isNull(pluginInstallations.uninstalledAt),
      ),
    );
  return [
    ...new Set([
      ...rows.map((r) => r.connector),
      ...mailboxes.map((m) => `mail:${m.id}`),
      ...machines.map((m) => `runner:${m.id}`),
      ...plugins.map((p) => `plugin:${p.id}`),
    ]),
  ];
}

/** Missing source event or routine fire fails closed as untrusted (Flag A). */
export async function provenanceOf(db: Db | Tx, run: RunRow): Promise<Provenance> {
  if (run.trigger === "desk") return { untrusted: true, source: "desk" };
  if (run.sourceEventId) {
    const [event] = await db
      .select({ untrusted: domainEvents.untrusted, source: domainEvents.source, type: domainEvents.type })
      .from(domainEvents)
      .where(and(eq(domainEvents.workspaceId, run.workspaceId), eq(domainEvents.id, run.sourceEventId)));
    if (!event) return { untrusted: true, source: "a deleted event" };
    if (event.untrusted) return { untrusted: true, source: event.source ?? `event ${event.type}` };
  }
  if (run.routineExecutionId) {
    const [fire] = await db
      .select({ trigger: routineExecutions.trigger, payload: routineExecutions.payload })
      .from(routineExecutions)
      .where(eq(routineExecutions.id, run.routineExecutionId));
    if (!fire) return { untrusted: true, source: "a deleted routine" };
    if (fire.trigger === "webhook" || fire.trigger === "email")
      return { untrusted: true, source: `routine ${fire.trigger}` };
    if (fire.payload?.untrusted) return { untrusted: true, source: fire.payload.untrusted };
  }
  return { untrusted: false, source: null };
}

async function riskBefore(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  latest: Map<string, StepRow>,
) {
  const succeededRows = [...latest.values()].filter((r) => r.status === "succeeded");
  const done = succeededRows.map((r) => stepOf(spec, r.stepId)).filter((s): s is ProcessStep => s !== null);
  const classes = new Map<string, EffectClass | null>();
  for (const s of done)
    if (s.kind === "connector_action") classes.set(s.id, await serverClassOf(cfg, run, s));
  const risk = riskOf({ trigger: run.trigger, ...(await provenanceOf(deps.db, run)) }, done, (s) => ({
    serverEffect: classes.get(s.id) ?? null,
  }));
  // Restore server-owned Flag A / Flag B provenance from completed worker and fan_out steps.
  for (const r of succeededRows) {
    const meta = readStepRisk(r.output);
    if (!meta) continue;
    if (meta.readExternal) {
      const sources = meta.sources?.length ? meta.sources : [`${r.kind} ${r.stepId}`];
      for (const src of sources) risk.raise({ flag: "A", source: src });
    }
    if (meta.readPrivate) {
      risk.raise({ flag: "B", source: `${r.kind} ${r.stepId}` });
    }
  }
  return risk;
}

function waitMs(step: Extract<ProcessStep, { kind: "wait_decision" | "wait_duration" | "wait_event" }>) {
  return step.kind === "wait_duration" ? step.config.durationMs : step.config.timeoutMs;
}

async function openWait(deps: AppDeps, run: RunRow, spec: ProcessSpec, step: ProcessStep) {
  if (!isWaitKind(step)) return;
  const s = step as Extract<ProcessStep, { kind: "wait_decision" | "wait_duration" | "wait_event" }>;
  const at = deps.now();
  const until = new Date(at.getTime() + waitMs(s));
  await deps.db.transaction(async (tx) => {
    // Concurrent cancel/end wins: open no decision on a finished run.
    if (!(await lockLiveRun(tx, run.id))) return;
    let decisionItemId: string | null = null;
    let wait: ProcessWait;
    if (s.kind === "wait_decision") {
      const labeled = spec.edges
        .filter((e) => e.from === s.id && e.when !== undefined && e.when !== "timeout")
        .map((e) => e.when as string);
      const options = [...new Set(["approve", "reject", ...labeled])];
      const { row } = await enqueueDecision(
        tx,
        fromProcessAsk({
          workspaceId: run.workspaceId,
          sectorId: run.sectorId,
          processRunId: run.id,
          stepId: s.id,
          attempt: 1,
          question: s.config.question,
          options,
          allowFreeText: false,
          dueAt: until,
        }),
      );
      decisionItemId = row.id;
      wait = { kind: "decision", stepId: s.id, decisionItemId: row.id, until: until.toISOString() };
    } else if (s.kind === "wait_event") {
      wait = { kind: "event", stepId: s.id, eventType: s.config.event, until: until.toISOString() };
    } else {
      wait = { kind: "duration", stepId: s.id, until: until.toISOString() };
    }
    await tx
      .insert(processRunSteps)
      .values({
        id: newId("pstep"),
        workspaceId: run.workspaceId,
        runId: run.id,
        stepId: s.id,
        kind: s.kind,
        status: "waiting",
        input: { until: until.toISOString() },
        decisionItemId,
        startedAt: at,
      })
      .onConflictDoNothing();
    await tx
      .update(processRuns)
      .set({
        status: "waiting",
        wait,
        waitUntil: until,
        error: null,
        errorCode: null,
        startedAt: run.startedAt ?? at,
        updatedAt: at,
      })
      .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])));
  });
}

async function lockLiveRun(tx: Tx, runId: string): Promise<boolean> {
  const [row] = await tx
    .select({ status: processRuns.status })
    .from(processRuns)
    .where(eq(processRuns.id, runId))
    .for("update");
  return !!row && !isTerminal(row.status);
}

async function decisionOf(db: Db | Tx, run: RunRow, id: string | null) {
  if (!id) return null;
  const [row] = await db
    .select({
      status: decisionItems.status,
      resolution: decisionItems.resolution,
      payload: decisionItems.payload,
    })
    .from(decisionItems)
    .where(and(eq(decisionItems.workspaceId, run.workspaceId), eq(decisionItems.id, id)));
  return row ?? null;
}

async function settleWait(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  row: StepRow,
): Promise<MotorAction | null> {
  const { db } = deps;
  const step = stepOf(spec, row.stepId);
  const now = deps.now().getTime();
  const untilText = typeof row.input?.until === "string" ? row.input.until : null;
  const until = untilText ? new Date(untilText).getTime() : null;
  const waitFor = (topic: "decision" | "wake"): MotorAction => ({
    type: "wait",
    topic,
    ms: Math.max(1, Math.min(MAX_WAIT_MS, until === null ? MAX_WAIT_MS : until - now)),
  });
  if (!step) {
    await failStep(deps, run, row, new StepError("process.step_missing", "The step left the pinned version"));
    return null;
  }

  if (step.kind === "connector_action" || step.kind === "mutate_workspace") {
    const d = await decisionOf(db, run, row.decisionItemId);
    if (d?.status === "pending") return waitFor("decision");
    if (d?.status === "resolved" && d.resolution?.choice === "approve") {
      await reopenStep(deps, run, row);
      return null;
    }
    await failStep(
      deps,
      run,
      row,
      new StepError("process.effect_rejected", "A person did not approve the action"),
    );
    const pin = pinOf(row.output);
    if (pin) await discardStaging(deps, cfg, run, row.id, pin);
    return null;
  }

  // Checks only advance on yes; no/dismiss/cancel fails the step regardless of labeled edges.
  if (step.kind === "business_ci" || step.kind === "debate_check") {
    const d = await decisionOf(db, run, row.decisionItemId);
    if (d?.status === "pending") return waitFor("decision");
    if (d?.status !== "resolved" || d.resolution?.choice !== "approve") {
      await failStep(
        deps,
        run,
        row,
        new StepError("process.decision_rejected", `${step.title}: a person did not approve going on`),
      );
      return null;
    }
    if (step.kind === "business_ci") await reopenStep(deps, run, row);
    else if (await consultedStopped(deps, cfg, run, step))
      await failStep(
        deps,
        run,
        row,
        new StepError("debate.blocked", `${step.title}: a consulted sector is paused or out of budget`),
      );
    else
      await succeedWait(deps, run, row, {
        ...row.output,
        outcome: "approved",
        objection: outcomeOf(row.output),
        note: d.resolution?.note ?? null,
      });
    return null;
  }

  if (step.kind === "wait_duration") {
    if (until !== null && now < until) return waitFor("wake");
    await succeedWait(deps, run, row, { outcome: "done" });
    return null;
  }

  if (step.kind === "wait_event") {
    if (row.output && "event" in row.output) {
      await succeedWait(deps, run, row, { ...row.output, outcome: "matched" });
      return null;
    }
    if (until !== null && now < until) return waitFor("wake");
    await db.transaction((tx) => timeoutWait(tx, deps, run, spec, row));
    return null;
  }

  if (step.kind === "wait_decision") {
    // Always re-read committed decision item so wakes sent to forked workflows never stall.
    const d = await decisionOf(db, run, row.decisionItemId);
    if (!d || d.status === "pending") {
      if (until !== null && now < until) return waitFor("decision");
      // Expire item and time out step atomically; if no longer pending, decision wins.
      await db.transaction(async (tx) => {
        if (row.decisionItemId) {
          const [expired] = await tx
            .update(decisionItems)
            .set({ status: "expired", updatedAt: deps.now() })
            .where(and(eq(decisionItems.id, row.decisionItemId), eq(decisionItems.status, "pending")))
            .returning({ id: decisionItems.id });
          if (!expired) return;
        }
        await timeoutWait(tx, deps, run, spec, row);
      });
      return null;
    }
    if (d.status === "expired") {
      await db.transaction((tx) => timeoutWait(tx, deps, run, spec, row));
      return null;
    }
    const outcome = d.status === "resolved" ? (d.resolution?.choice ?? "resolved") : d.status;
    if (!isAffirmative(outcome) && !hasEdgeFor(spec, step.id, outcome)) {
      await failStep(
        deps,
        run,
        row,
        new StepError("process.decision_rejected", `${step.title}: the answer was ${outcome.slice(0, 200)}`),
      );
      return null;
    }
    await succeedWait(deps, run, row, { outcome, note: d.resolution?.note ?? null });
    return null;
  }

  await failStep(deps, run, row, new StepError("process.bad_wait", `A ${step.kind} step can't wait`));
  return null;
}

async function consultedStopped(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "debate_check" }>,
): Promise<boolean> {
  const ids = step.config.sectorIds?.length ? step.config.sectorIds : [run.sectorId];
  for (const sectorId of ids) {
    const [row] = await deps.db
      .select({ status: sectors.status, archivedAt: sectors.archivedAt })
      .from(sectors)
      .where(and(eq(sectors.workspaceId, run.workspaceId), eq(sectors.id, sectorId)));
    if (!row || sectorStopped(row)) return true;
    const check = await cfg.budget.check({
      workspaceId: run.workspaceId,
      sectorId,
      estimateUsd: 0,
      at: deps.now(),
    });
    if (!check.ok) return true;
  }
  return false;
}

const reopenStep = (deps: AppDeps, run: RunRow, row: StepRow) =>
  deps.db.transaction(async (tx) => {
    await tx
      .update(processRunSteps)
      .set({ status: "pending" })
      .where(and(eq(processRunSteps.id, row.id), eq(processRunSteps.status, "waiting")));
    await tx
      .update(processRuns)
      .set({ status: "running", wait: null, waitUntil: null, updatedAt: deps.now() })
      .where(and(eq(processRuns.id, run.id), eq(processRuns.status, "waiting")));
  });

async function succeedWaitIn(
  tx: Tx,
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  output: Record<string, unknown>,
) {
  const at = deps.now();
  const [done] = await tx
    .update(processRunSteps)
    .set({ status: "succeeded", output, finishedAt: at })
    .where(and(eq(processRunSteps.id, row.id), eq(processRunSteps.status, "waiting")))
    .returning({ id: processRunSteps.id });
  if (!done) return;
  await tx
    .update(processRuns)
    .set({ status: "running", wait: null, waitUntil: null, updatedAt: at })
    .where(and(eq(processRuns.id, run.id), eq(processRuns.status, "waiting")));
}

const succeedWait = (deps: AppDeps, run: RunRow, row: StepRow, output: Record<string, unknown>) =>
  deps.db.transaction((tx) => succeedWaitIn(tx, deps, run, row, output));

async function timeoutWait(tx: Tx, deps: AppDeps, run: RunRow, spec: ProcessSpec, row: StepRow) {
  if (hasEdgeFor(spec, row.stepId, "timeout"))
    await succeedWaitIn(tx, deps, run, row, { outcome: "timeout" });
  else
    await failStepIn(
      tx,
      deps,
      run,
      row,
      new StepError("process.wait_timeout", "The wait ran past its deadline"),
    );
}

async function failStepIn(
  tx: Tx,
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  err: unknown,
  from: StepRow["status"][] = ["pending", "running", "waiting"],
) {
  const at = deps.now();
  const code = err instanceof StepError ? err.code : "process.step_error";
  const retryable = err instanceof StepError ? err.retryable : true;
  const reportedCost =
    err instanceof StepError && Number.isFinite(err.costUsd) ? Math.max(0, err.costUsd) : 0;
  const [cur] = await tx
    .select({ costUsd: processRunSteps.costUsd })
    .from(processRunSteps)
    .where(eq(processRunSteps.id, row.id))
    .for("update");
  const prevCost = cur?.costUsd ?? 0;
  const nextCost = Math.max(prevCost, reportedCost);
  const costDelta = Math.max(0, nextCost - prevCost);
  const [failed] = await tx
    .update(processRunSteps)
    .set({
      status: "failed",
      error: errorText(err),
      costUsd: nextCost,
      output: sql`jsonb_build_object('errorCode', ${code}::text, 'retryable', ${retryable}::boolean) || case when ${processRunSteps.output} -> 'staging' is null then '{}'::jsonb else jsonb_build_object('staging', ${processRunSteps.output} -> 'staging') end`,
      finishedAt: at,
    })
    .where(and(eq(processRunSteps.id, row.id), inArray(processRunSteps.status, from)))
    .returning({ id: processRunSteps.id });
  if (!failed) return;
  if (costDelta > 0) {
    await tx
      .update(processRuns)
      .set({ costUsd: sql`${processRuns.costUsd} + ${costDelta}` })
      .where(eq(processRuns.id, run.id));
  }
  await tx
    .update(processRuns)
    .set({ status: "running", wait: null, waitUntil: null, updatedAt: at })
    .where(and(eq(processRuns.id, run.id), eq(processRuns.status, "waiting")));
}

const failStep = (deps: AppDeps, run: RunRow, row: StepRow, err: unknown, from?: StepRow["status"][]) =>
  deps.db.transaction((tx) => failStepIn(tx, deps, run, row, err, from));

type ExecOutcome = "busy" | "done" | "failed" | "gone" | "paused" | "waiting";

type ClaimResult =
  | { kind: "admitted"; row: StepRow }
  | { kind: "busy" }
  | { kind: "gone" }
  | { kind: "settled"; outcome: "done" | "waiting" };

/** Locks sector `FOR NO KEY UPDATE` and claims `running` only under cap, else returns `busy`. */
async function claimStep(
  db: Db,
  run: RunRow,
  step: ProcessStep,
  attempt: number,
  ctxData: { input: Record<string, unknown>; steps: Record<string, Record<string, unknown>> },
  at: Date,
  hardCap: number,
): Promise<ClaimResult> {
  return db.transaction(async (tx) => {
    const [sectorRow] = await tx
      .select({ id: sectors.id, executionProfile: sectors.executionProfile })
      .from(sectors)
      .where(and(eq(sectors.workspaceId, run.workspaceId), eq(sectors.id, run.sectorId)))
      .for("no key update");
    if (!sectorRow) return { kind: "gone" };

    const [liveRun] = await tx
      .select({ status: processRuns.status })
      .from(processRuns)
      .where(eq(processRuns.id, run.id));
    if (!liveRun || isTerminal(liveRun.status)) return { kind: "gone" };

    await tx
      .insert(processRunSteps)
      .values({
        id: newId("pstep"),
        workspaceId: run.workspaceId,
        runId: run.id,
        stepId: step.id,
        attempt,
        kind: step.kind,
        status: "pending",
        input: ctxData,
      })
      .onConflictDoNothing();
    const row = await stepRow(tx, run.id, step.id, attempt);
    if (!row) return { kind: "gone" };
    if (row.status === "running") {
      if (row.startedAt) return { kind: "admitted", row };
      const [claimed] = await tx
        .update(processRunSteps)
        .set({ startedAt: at })
        .where(eq(processRunSteps.id, row.id))
        .returning();
      return claimed ? { kind: "admitted", row: claimed } : { kind: "gone" };
    }
    if (row.status !== "pending")
      return { kind: "settled", outcome: row.status === "waiting" ? "waiting" : "done" };

    const cap = sectorConcurrencyCap(sectorRow.executionProfile, hardCap);
    const [active] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(processRunSteps)
      .innerJoin(
        processRuns,
        and(
          eq(processRuns.workspaceId, processRunSteps.workspaceId),
          eq(processRuns.id, processRunSteps.runId),
        ),
      )
      .where(
        and(
          eq(processRuns.workspaceId, run.workspaceId),
          eq(processRuns.sectorId, run.sectorId),
          notInArray(processRuns.status, [...TERMINAL]),
          eq(processRunSteps.status, "running"),
          ne(processRunSteps.id, row.id),
        ),
      );
    if ((active?.n ?? 0) >= cap) return { kind: "busy" };

    const [claimed] = await tx
      .update(processRunSteps)
      .set({ status: "running", startedAt: row.startedAt ?? at })
      .where(eq(processRunSteps.id, row.id))
      .returning();
    if (!claimed) return { kind: "gone" };
    return { kind: "admitted", row: claimed };
  });
}

export async function stepExecute(
  deps: AppDeps,
  cfg: MotorConfig,
  runId: string,
  stepId: string,
  attempt: number,
): Promise<ExecOutcome> {
  const { db } = deps;
  const run = await runById(db, runId);
  if (!run || isTerminal(run.status)) return "gone";
  const spec = await pinnedSpec(db, run);
  const step = spec ? stepOf(spec, stepId) : null;
  if (!spec || !step) return "gone";
  const stop = await stopReason(deps, cfg, run, spec, step);
  if (stop) {
    await pauseFor(deps, run, stop);
    return "paused";
  }
  const latest = await latestSteps(db, run);
  const ctxData = contextOf(spec, step, run.input, outputsOf(latest));
  const at = deps.now();
  const claim = await claimStep(db, run, step, attempt, ctxData, at, cfg.stepsPerSector);
  if (claim.kind === "gone") return "gone";
  if (claim.kind === "busy") return "busy";
  if (claim.kind === "settled") return claim.outcome;
  const { row } = claim;

  const controller = new AbortController();
  const activeSet = cfg.controllers?.get(runId) ?? new Set<AbortController>();
  if (cfg.controllers) {
    activeSet.add(controller);
    cfg.controllers.set(runId, activeSet);
  }
  const limit = step.caps?.timeoutMs ?? spec.caps?.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const risk = await riskBefore(deps, cfg, run, spec, latest);
    const provenance = await provenanceOf(db, run);
    const ctx: StepContext = {
      workspaceId: run.workspaceId,
      sectorId: run.sectorId,
      processId: run.processId,
      runId: run.id,
      version: run.version,
      stepId,
      attempt,
      input: ctxData.input,
      steps: ctxData.steps,
      trigger: run.trigger,
      actor: run.startedBy ?? null,
      untrusted: provenance.untrusted || risk.flags.has("A"),
      risk: { flags: [...risk.flags], reasons: [...risk.reasons] },
      signal: controller.signal,
    };
    const effect: EffectProgress = { claimed: false };
    const work = runKind(deps, cfg, run, spec, step, row, ctx, risk, effect);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(timedOut(step, limit, effect, row));
      }, limit);
    });
    let result: KindResult;
    try {
      result = await Promise.race([work, timeout]);
    } catch (raceErr) {
      if (step.kind === "fan_out") {
        await Promise.race([work.catch(() => {}), Bun.sleep(5_000)]);
      }
      throw raceErr;
    }
    if (result === "waiting" || result === "recorded") return result === "waiting" ? "waiting" : "done";
    const output = withServerRisk(result.output, result.risk);
    tooLarge(output);
    await deps.db.transaction((tx) => writeSuccess(tx, deps, run, row, { ...result, output }));
    return "done";
  } catch (err) {
    if (err instanceof StepPaused) {
      await recordStepTransition(deps, run, row, "pending", err.costUsd);
      await pauseFor(deps, run, err.reason);
      return "paused";
    }
    if (err instanceof StepCanceled) {
      await recordStepTransition(deps, run, row, "canceled", err.costUsd);
      return "gone";
    }
    if (!(err instanceof StepError)) log.warn("process.step_failed", { runId, stepId, attempt, err });
    // Guard statuses so a late timeout never fails a step already handed to `waiting`.
    await failStep(deps, run, row, err, ["pending", "running"]);
    return "failed";
  } finally {
    if (timer) clearTimeout(timer);
    if (cfg.controllers) {
      activeSet.delete(controller);
      if (activeSet.size === 0) cfg.controllers.delete(runId);
    }
  }
}

async function recordStepTransition(
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  nextStatus: "pending" | "canceled",
  reportedCost: number,
) {
  const cost = Number.isFinite(reportedCost) ? Math.max(0, reportedCost) : 0;
  await deps.db.transaction(async (tx) => {
    const [cur] = await tx
      .select({ costUsd: processRunSteps.costUsd })
      .from(processRunSteps)
      .where(eq(processRunSteps.id, row.id))
      .for("update");
    const prevCost = cur?.costUsd ?? 0;
    const nextCost = Math.max(prevCost, cost);
    const delta = Math.max(0, nextCost - prevCost);
    await tx
      .update(processRunSteps)
      .set({
        status: nextStatus,
        costUsd: nextCost,
        ...(nextStatus === "canceled" ? { finishedAt: deps.now() } : {}),
      })
      .where(and(eq(processRunSteps.id, row.id), inArray(processRunSteps.status, ["pending", "running"])));
    if (delta > 0) {
      await tx
        .update(processRuns)
        .set({ costUsd: sql`${processRuns.costUsd} + ${delta}` })
        .where(eq(processRuns.id, run.id));
    }
  });
}

type KindResult = (StepResult & { agentRunId?: string | null }) | "recorded" | "waiting";

interface EffectProgress {
  claimed: boolean;
}

/** Timeouts after claiming an effect key fail as `process.effect_unknown` (non-retryable). */
function timedOut(step: ProcessStep, limit: number, effect: EffectProgress, row: StepRow): StepError {
  if (step.kind === "connector_action" && effect.claimed)
    return new StepError(
      "process.effect_unknown",
      `The action ran past ${limit} ms and may have gone out: check it before running the process again`,
    );
  if (step.kind === "mutate_workspace")
    return new StepError("process.step_timeout", `The workspace write ran past ${limit} ms`);
  if (isApprovedPluginStep(step, row))
    return new StepError("process.step_timeout", `The approved action ran past ${limit} ms`, false);
  return new StepError("process.step_timeout", `The step ran past ${limit} ms`, true);
}

function tooLarge(output: unknown) {
  if (outputTooLarge(output))
    throw new StepError(
      "process.output_too_large",
      `The step's output passes ${MAX_STEP_OUTPUT_BYTES} bytes`,
    );
}

const missing = (what: string) =>
  new StepError("process.executor_missing", `This server has no ${what} for process steps yet`);

async function runKind(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: ProcessStep,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
  effect: EffectProgress,
): Promise<KindResult> {
  const ex = cfg.executors;
  switch (step.kind) {
    case "deterministic_code": {
      if (ex.code) return ex.code.run({ ...ctx, source: step.config.source });
      try {
        return { output: evaluateTemplate(step.config.source, { input: ctx.input, steps: ctx.steps }) };
      } catch (err) {
        if (err instanceof TemplateError) throw new StepError("process.code_error", err.message);
        throw err;
      }
    }
    case "query_base":
      if (!ex.queryBase) throw missing("Base reader");
      return ex.queryBase.query({
        ...ctx,
        baseId: step.config.baseId,
        viewId: step.config.viewId ?? null,
        limit: step.config.limit ?? 100,
      });
    case "agent_task": {
      if (!ex.agentTask) throw missing("agent runner");
      const res = await ex.agentTask.run({
        ...ctx,
        instructions: step.config.instructions,
        agentId: step.config.agentId ?? null,
        ...(step.config.tools ? { tools: step.config.tools } : {}),
        ...(step.config.skills ? { skills: step.config.skills } : {}),
        ...(step.config.maxTurns !== undefined ? { maxTurns: step.config.maxTurns } : {}),
        model: step.model ?? null,
        idempotencyKey: `process:${run.id}:${step.id}:${row.attempt}`,
        stepRowId: row.id,
        checkpoint: row.output ?? null,
      });
      if (res.agentRunId) await requireLinkedAgentRun(deps.db, run, res.agentRunId);
      return res;
    }
    case "fan_out": {
      if (!ex.fanOut) throw missing("fan-out runner");
      const sectorCap = await sectorCapFor(deps.db, run.sectorId, cfg.stepsPerSector);
      const slots = cfg.slots ?? defaultWorkerSlots;
      return ex.fanOut.execute({
        ...ctx,
        mode: step.config.mode,
        ...(step.config.itemsPath !== undefined ? { itemsPath: step.config.itemsPath } : {}),
        instructions: step.config.instructions,
        ...(step.config.tools ? { tools: step.config.tools } : {}),
        ...(step.config.skills ? { skills: step.config.skills } : {}),
        ...(step.config.maxTurns !== undefined ? { maxTurns: step.config.maxTurns } : {}),
        ...(step.config.maxConcurrency !== undefined ? { maxConcurrency: step.config.maxConcurrency } : {}),
        maxItems: step.config.maxItems ?? 50,
        onItemError: step.config.onItemError ?? "continue",
        ...(step.config.reduceInstructions !== undefined
          ? { reduceInstructions: step.config.reduceInstructions }
          : {}),
        model: step.model ?? null,
        idempotencyKey: `process:${run.id}:${step.id}:${row.attempt}`,
        sectorCap,
        admitWorker: (sectorId, cap, fn, signal) => slots.run(sectorId, cap, fn, signal),
        stepRowId: row.id,
        checkpoint: row.output ?? null,
      });
    }
    case "business_ci":
      return businessCiStep(deps, cfg, run, spec, step, row, ctx, risk);
    case "debate_check":
      return debateStep(deps, cfg, run, spec, step, row, ctx);
    case "connector_action":
      return connectorEffect(deps, cfg, run, spec, step, row, ctx, risk, effect);
    case "mutate_workspace":
      return workspaceEffect(deps, cfg, run, spec, step, row, ctx, risk);
    case "wait_decision":
    case "wait_duration":
    case "wait_event":
      throw new StepError("process.bad_step", "A wait does not execute");
  }
}

const checkFailed = (step: ProcessStep, outcome: string, what: string) =>
  new StepError(`${what}.${outcome.slice(0, 60)}`, `${step.title}: ${outcome.slice(0, 200)}`);

type CiStep = Extract<ProcessStep, { kind: "business_ci" }>;
type DebateStep = Extract<ProcessStep, { kind: "debate_check" }>;

const isGap = (outcome: string): outcome is "gap_criterion" | "gap_evidence" =>
  outcome === "gap_criterion" || outcome === "gap_evidence";

async function ciVerdict(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: CiStep,
  ctx: StepContext,
  risk: RiskTracker,
  evidence: EvidenceLookup | null,
): Promise<CiVerdict> {
  const calls = await Promise.all(
    gatedEffects(spec, step.id).map(async (s) => effectCall(s, await effectContextFor(deps, cfg, run, s))),
  );
  const port = cfg.executors.businessCi;
  if (port)
    return port.evaluate({
      ...ctx,
      action: step.config.action,
      policyPageIds: step.config.policyPageIds,
      calls,
      model: step.model ?? null,
      ...(evidence ? { evidence } : {}),
    });
  const scope = { workspaceId: run.workspaceId, sectorId: run.sectorId };
  return businessCiVerdict(
    step,
    ctx,
    await policiesById(deps.db, scope, step.config.policyPageIds, null),
    risk,
    calls,
  );
}

/** Only an official policy written by this attempt's approved decision clears a gap. */
async function approvedGap(deps: AppDeps, run: RunRow, row: StepRow): Promise<string[] | null> {
  if (!row.decisionItemId) return null;
  const [d] = await deps.db
    .select({ status: decisionItems.status, resolution: decisionItems.resolution })
    .from(decisionItems)
    .where(and(eq(decisionItems.workspaceId, run.workspaceId), eq(decisionItems.id, row.decisionItemId)));
  if (d?.status !== "resolved" || d.resolution?.choice !== "approve")
    throw new StepError("process.decision_rejected", "A person did not approve going on");
  const written = d.resolution.wikiPageId;
  if (!written) return [];
  const pages = await deps.db
    .select({ id: knowledgePages.id })
    .from(knowledgePages)
    .leftJoin(officialRev, officialRevisionJoinOn())
    .where(and(officialPolicyIn(run), eq(knowledgePages.id, written)));
  return pages.map((p) => p.id);
}

function missingEvidence(findings: readonly unknown[]): string[] {
  const out = findings.flatMap((f) => {
    const x = (typeof f === "object" && f !== null ? f : {}) as Record<string, unknown>;
    return x.outcome === "gap_evidence" && typeof x.ruleId === "string" && typeof x.message === "string"
      ? [x.message]
      : [];
  });
  return [...new Set(out)];
}

function findingText(findings: readonly unknown[], fallback: string): string {
  const lines = findings.flatMap((f) =>
    typeof f === "object" && f !== null && typeof (f as { message?: unknown }).message === "string"
      ? [(f as { message: string }).message]
      : [],
  );
  return ([...new Set(lines)].join("; ") || fallback).slice(0, 2_000);
}

async function runChecks(cfg: MotorConfig, step: CiStep, ctx: StepContext): Promise<CheckRun[]> {
  const port = cfg.executors.runner;
  const runs: CheckRun[] = [];
  for (const check of step.config.checks ?? [])
    runs.push(
      port
        ? await port.check(ctx, check)
        : { name: check.name, outcome: "unavailable", reason: "this server runs no runner checks" },
    );
  return runs;
}

function withChecks(verdict: CiVerdict, runs: readonly CheckRun[]): CiVerdict {
  const findings = checkFindings(runs);
  if (findings.length === 0) return verdict;
  return {
    ...verdict,
    outcome: worstOutcome([verdict.outcome, ...findings.map((f) => f.outcome)]),
    findings: [...verdict.findings, ...findings],
  };
}

async function businessCiStep(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: CiStep,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
): Promise<KindResult> {
  const brought = await approvedGap(deps, run, row);
  const checked: CiStep = brought?.length
    ? {
        ...step,
        config: { ...step.config, policyPageIds: [...new Set([...step.config.policyPageIds, ...brought])] },
      }
    : step;
  const checks = await runChecks(cfg, step, ctx);
  let verdict = withChecks(await ciVerdict(deps, cfg, run, spec, checked, ctx, risk, null), checks);
  let costUsd = verdict.costUsd;
  let lookups = 0;
  while (
    cfg.executors.businessCi &&
    verdict.outcome === "gap_evidence" &&
    lookups < MAX_EVIDENCE_RETRIES &&
    !checkRouted(spec, step, verdict.outcome)
  ) {
    const missing = missingEvidence(verdict.findings);
    if (missing.length === 0) break;
    lookups++;
    verdict = withChecks(
      await ciVerdict(deps, cfg, run, spec, checked, ctx, risk, {
        missing,
        sources: { bases: step.context?.bases ?? [], wikiPages: step.context?.wikiPages ?? [] },
        lookup: lookups,
        maxLookups: MAX_EVIDENCE_RETRIES,
      }),
      checks,
    );
    if (typeof verdict.costUsd === "number") costUsd = (costUsd ?? 0) + verdict.costUsd;
  }
  const output = {
    outcome: verdict.outcome,
    findings: verdict.findings,
    ...(checks.length > 0 ? { checks } : {}),
    ...(lookups > 0 ? { evidenceLookups: lookups } : {}),
  };
  if (checkRouted(spec, step, verdict.outcome))
    return { output, ...(typeof costUsd === "number" ? { costUsd } : {}) };
  if (!isGap(verdict.outcome)) {
    const failed = checkFailed(step, verdict.outcome, "business_ci");
    const said = checkFindings(checks).filter((f) => f.outcome === verdict.outcome);
    if (said.length === 0) throw failed;
    throw new StepError(failed.code, `${failed.message}: ${findingText(said, "")}`.slice(0, 2_000));
  }
  if (brought)
    throw new StepError(
      "business_ci.gap_unresolved",
      `${step.title}: still ${verdict.outcome} after a person approved; write the missing policy or fact as official`,
    );
  tooLarge(output);
  return suspendStep(
    deps,
    run,
    row,
    ctx,
    fromKnowledgeGap({
      workspaceId: run.workspaceId,
      sectorId: run.sectorId,
      processRunId: run.id,
      processId: run.processId,
      gap: verdict.outcome,
      question: `${step.title}: ${verdict.outcome === "gap_evidence" ? "a fact is missing" : "no policy decides this"}`,
      detail: findingText(verdict.findings, verdict.outcome),
      subjectKind: "process_step",
      subjectId: step.id,
      attempt: row.attempt,
    }),
    output,
  );
}

async function debateStep(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: DebateStep,
  row: StepRow,
  ctx: StepContext,
): Promise<KindResult> {
  const port = cfg.executors.debate;
  if (!port) throw missing("debate runner");
  const sectorIds = step.config.sectorIds ?? [];
  const res = await port.check({
    ...ctx,
    question: step.config.question,
    sectorIds,
    model: step.model ?? null,
  });
  const outcome = outcomeOf(res.output) ?? "approved";
  const result = { ...res, output: { ...res.output, outcome } };
  if (checkRouted(spec, step, outcome)) return result;
  // Only a gap with >=1 speaking sector escalates to a person; others fail closed.
  const spoke = Array.isArray(res.output.positions) && res.output.positions.length > 0;
  if (!isGap(outcome) || !spoke) throw checkFailed(step, outcome, "debate");
  tooLarge(result.output);
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return suspendStep(
    deps,
    run,
    row,
    ctx,
    fromCrossSectorDebate({
      subjectKind: "process_step",
      workspaceId: run.workspaceId,
      sectorId: run.sectorId,
      processRunId: run.id,
      processId: run.processId,
      stepId: step.id,
      attempt: row.attempt,
      question: step.config.question,
      synthesis: text(res.output.synthesis).slice(0, 4_000),
      objection: (text(res.output.strongestObjection) || outcome).slice(0, 2_000),
      sectors: sectorIds.length > 0 ? sectorIds : [run.sectorId],
    }),
    result.output,
  );
}

async function suspendStep(
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  ctx: StepContext,
  item: DecisionInput,
  output?: Record<string, unknown>,
): Promise<"waiting"> {
  if (ctx.signal.aborted) throw new StepError("process.step_timeout", "The step ran past its limit", true);
  await deps.db.transaction(async (tx) => {
    if (!(await lockLiveRun(tx, run.id))) throw new StepError("process.run_ended", "The run ended");
    const [mine] = await tx
      .update(processRunSteps)
      .set({ status: "waiting", ...(output ? { output } : {}) })
      .where(and(eq(processRunSteps.id, row.id), eq(processRunSteps.status, "running")))
      .returning({ id: processRunSteps.id });
    if (!mine) throw new StepError("process.step_timeout", "The step ran past its limit", true);
    const { row: queued } = await enqueueDecision(tx, item);
    await tx.update(processRunSteps).set({ decisionItemId: queued.id }).where(eq(processRunSteps.id, row.id));
    await tx
      .update(processRuns)
      .set({
        status: "waiting",
        wait: { kind: "decision", stepId: row.stepId, decisionItemId: queued.id, until: null },
        waitUntil: null,
        updatedAt: deps.now(),
      })
      .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])));
  });
  return "waiting";
}

async function requireLinkedAgentRun(db: Db, run: RunRow, agentRunId: string) {
  const [linked] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(eq(runs.workspaceId, run.workspaceId), eq(runs.id, agentRunId), eq(runs.processRunId, run.id)),
    );
  if (!linked)
    throw new StepError("process.agent_run_unlinked", "The agent run does not carry this process run's id");
}

const effectKeyOf = (run: RunRow, step: ProcessStep) => `process:${run.id}:${step.id}`;

type EffectStep = Extract<ProcessStep, { kind: "connector_action" | "mutate_workspace" }>;

async function serverClassOf(
  cfg: MotorConfig,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "connector_action" }>,
): Promise<EffectClass | null> {
  const { service, action } = step.config;
  return (
    (await cfg.effects?.classify?.({
      workspaceId: run.workspaceId,
      sectorId: run.sectorId,
      service,
      action,
    })) ?? null
  );
}

async function effectContextFor(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: EffectStep,
): Promise<EffectContext> {
  const port = cfg.effects;
  const where = { workspaceId: run.workspaceId, sectorId: run.sectorId };
  if (step.kind === "connector_action" && step.config.service.startsWith("plugin:")) {
    const snap = port?.pluginSnapshot
      ? await port.pluginSnapshot({
          ...where,
          service: step.config.service,
          action: step.config.action,
        })
      : null;
    if (!snap) {
      return { serverEffect: null, destinationAllowed: false, policy: null };
    }
    return {
      serverEffect: snap.effect,
      destinationAllowed: snap.destinationAllowed,
      policy: snap.approval,
      pluginManifestHash: snap.manifestHash,
      pluginAccess: snap.access,
      pluginEffect: snap.effect,
    };
  }
  const tool =
    step.kind === "connector_action"
      ? `${step.config.service}.${step.config.action}`
      : `workspace.${step.config.target}.${step.config.operation}`;
  const policy = (await port?.approval?.({ ...where, tool })) ?? null;
  if (step.kind !== "connector_action") return { destinationAllowed: true, policy };
  const { service } = step.config;
  const serverEffect = await serverClassOf(cfg, run, step);
  const granted = (await allowedServicesFor(deps.db, where)).includes(service);
  const destinationAllowed =
    granted &&
    (port?.destinationAllowed
      ? await port.destinationAllowed({ ...where, service, input: step.config.input ?? {} })
      : true);
  return { serverEffect, destinationAllowed, policy };
}

interface StagedGate {
  input: Record<string, unknown>;
  preview: Preview;
  output: Record<string, unknown>;
}

async function gateEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: EffectStep,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
  staged?: StagedGate,
  preloadedContext?: EffectContext,
): Promise<GateCall | null> {
  const effectiveEc = preloadedContext ?? (await effectContextFor(deps, cfg, run, step));
  if (
    step.kind === "connector_action" &&
    step.config.service.startsWith("plugin:") &&
    (!effectiveEc.pluginManifestHash || !effectiveEc.pluginAccess)
  ) {
    throw new StepError("process.effect_denied", "The sector holds no active authorization for this plugin");
  }
  let call = effectCall(step, effectiveEc);
  if (staged) call = { ...call, input: staged.input, preview: staged.preview, policy: "ask" };
  const policies = await toolPoliciesFor(
    deps.db,
    { workspaceId: run.workspaceId, sectorId: run.sectorId },
    [call.tool],
    null,
  );
  if (policies.length > 0) {
    const verdict = policyVerdict({
      calls: [call],
      ctx,
      policies,
      risk,
    });
    if (verdict.outcome === "blocked")
      throw new StepError(
        "process.policy_blocked",
        `A policy blocks ${call.tool}: ${verdict.findings.map((f) => f.message).join("; ")}`.slice(0, 1_000),
      );
    if (verdict.outcome !== "approved") call = { ...call, policy: "ask" };
  }
  const decision = gate(risk, call);
  if (decision.kind === "deny")
    throw new StepError("process.effect_denied", `The effect gate denies this action: ${decision.reason}`);
  if (row.decisionItemId) {
    const d = await decisionOf(deps.db, run, row.decisionItemId);
    const currentHash = decision.kind === "ask" ? decision.payloadHash : payloadHash(call.tool, call.input);
    if (
      d?.status === "resolved" &&
      d.resolution?.choice === "approve" &&
      d.payload.payloadHash === currentHash
    )
      return call;
    if (d?.status === "pending") return null;
    throw new StepError("process.effect_rejected", "A person did not approve the action");
  }
  if (decision.kind === "allow") return call;
  const destination = call.destination.kind === "external" ? call.destination.target : call.destination.kind;
  await suspendStep(
    deps,
    run,
    row,
    ctx,
    {
      ...fromProcessAsk({
        workspaceId: run.workspaceId,
        sectorId: run.sectorId,
        processRunId: run.id,
        stepId: step.id,
        attempt: row.attempt,
        question: `Approve: ${step.title}`,
        options: ["approve", "reject"],
      }),
      summary: `${call.tool} → ${destination}`,
      effect: decision.effect,
      payload: {
        stepId: step.id,
        attempt: row.attempt,
        options: ["approve", "reject"],
        allowFreeText: false,
        payloadHash: decision.payloadHash,
        reason: decision.reason,
        flags: decision.flags,
        tool: call.tool,
        destination,
        preview: decision.preview,
      },
    },
    staged?.output,
  );
  return null;
}

type KeyOutput = { content: string; isError: boolean };
const keyOutput = (output: Record<string, unknown>): KeyOutput => ({
  content: JSON.stringify(output),
  isError: false,
});
const fromKey = (o: KeyOutput | null): Record<string, unknown> => {
  try {
    const v = JSON.parse(o?.content ?? "{}");
    return typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};

const effectUnknown = () =>
  new StepError(
    "process.effect_unknown",
    "The action may have gone out: check it before running the process again",
  );

/** Claims key before call; `pending`/`failed` fails closed. Only `EffectNotSent` releases it. */
async function connectorEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  _spec: ProcessSpec,
  step: Extract<ProcessStep, { kind: "connector_action" }>,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
  effect: EffectProgress,
): Promise<KindResult> {
  const staged = stagedWriteOf(step);
  if (staged && !staged.ok) throw new StepError("process.runner_input_invalid", staged.error);
  if (staged) return stagedEffect(deps, cfg, run, step, row, ctx, risk, effect, staged.write);
  const port = cfg.executors.connector;
  if (!port) throw missing("connector runner");
  const ec = await effectContextFor(deps, cfg, run, step);
  const call = await gateEffect(deps, cfg, run, step, row, ctx, risk, undefined, ec);
  if (!call) return "waiting";
  const { db } = deps;
  const key = effectKeyOf(run, step);
  const tool = `${step.config.service}.${step.config.action}`;
  if (ctx.signal.aborted)
    throw new StepError(
      "process.step_timeout",
      "The step ran past its limit",
      !isApprovedPluginStep(step, row),
    );
  const readSources = (call.raises ?? []).filter((r) => r.flag === "A").map((r) => r.source);
  const claimed = await db.transaction(async (tx) => {
    const [mine] = await tx
      .insert(effectKeys)
      .values({ key, workspaceId: run.workspaceId, tool, runId: run.id, status: "pending" })
      .onConflictDoNothing()
      .returning({ key: effectKeys.key });
    if (mine) await tx.update(processRunSteps).set({ effectKey: key }).where(eq(processRunSteps.id, row.id));
    return !!mine;
  });
  if (!claimed) {
    const [prior] = await db.select().from(effectKeys).where(eq(effectKeys.key, key));
    if (prior?.status === "done") {
      const output = fromKey(prior.output);
      if (step.config.service.startsWith("plugin:")) {
        const cachedRisk = readStepRisk(output);
        if (cachedRisk || readSources.length > 0) {
          return {
            output,
            risk: {
              ...cachedRisk,
              ...(cachedRisk?.readExternal || readSources.length > 0 ? { readExternal: true } : {}),
              sources: [...(cachedRisk?.sources ?? []), ...readSources],
            },
          };
        }
      }
      return { output };
    }
    throw effectUnknown();
  }
  effect.claimed = true;
  let result: StepResult;
  try {
    result = await port.execute({
      ...ctx,
      service: step.config.service,
      action: step.config.action,
      effect: call.effect,
      input: step.config.input ?? {},
      idempotencyKey: key,
      ...(ec.pluginManifestHash ? { expectedManifestHash: ec.pluginManifestHash } : {}),
      ...(ec.pluginAccess ? { expectedAccess: ec.pluginAccess } : {}),
    });
  } catch (err) {
    if (notSent(err)) {
      await db.delete(effectKeys).where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
      const retryable =
        (err instanceof EffectNotSent ? err.retryable : true) &&
        !(row.decisionItemId && step.config.service.startsWith("plugin:"));
      throw new StepError("process.effect_failed", errorText(err), retryable);
    }
    await db
      .update(effectKeys)
      .set({ status: "failed", output: { content: errorText(err), isError: true } })
      .where(eq(effectKeys.key, key));
    throw new StepError(
      "process.effect_unknown",
      `The action failed after it may have gone out: ${errorText(err)}`.slice(0, 2_000),
    );
  }
  const persistedOutput =
    readSources.length > 0 && step.config.service.startsWith("plugin:")
      ? withServerRisk(result.output, {
          ...result.risk,
          readExternal: true,
          sources: [...(result.risk?.sources ?? []), ...readSources],
        })
      : result.output;
  const persistedResult: StepResult = { ...result, output: persistedOutput };
  const big = outputTooLarge(persistedOutput);
  await db.transaction(async (tx) => {
    await tx
      .update(effectKeys)
      .set({ status: "done", output: keyOutput(big ? { truncated: true } : persistedOutput) })
      .where(eq(effectKeys.key, key));
    if (!big) await writeSuccess(tx, deps, run, row, persistedResult);
  });
  // Call already fired; oversize output must fail non-retryably to avoid double-send.
  if (big) tooLarge(persistedOutput);
  return "recorded";
}

const stageKeyOf = (run: RunRow, step: ProcessStep, attempt: number) =>
  `process:${run.id}:${step.id}:${attempt}:stage`;

const PREVIEW_DIFF_CHARS = 20_000;

function stagedGate(
  step: Extract<ProcessStep, { kind: "connector_action" }>,
  pin: StagingPin,
  change: StagedChange | null,
): StagedGate {
  const files = pin.manifest.map((f) => `${f.change} ${f.path}`);
  const cut = change ? change.truncated || change.diff.length > PREVIEW_DIFF_CHARS : false;
  return {
    input: {
      runnerId: pin.runnerId,
      folder: pin.folder,
      stagingId: pin.stagingId,
      diffSha256: pin.diffSha256,
      files: pin.manifest,
    },
    preview: {
      title: step.title,
      body: `Tool: ${step.config.service}.${step.config.action}\nFolder: ${pin.folder}\nStaging: ${pin.stagingId}\nFiles:\n${files.join("\n")}`,
      ...(change
        ? {
            diff: `${change.diff.slice(0, PREVIEW_DIFF_CHARS)}${cut ? "\n[… diff cut; the approval pins all of it …]" : ""}`,
          }
        : {}),
    },
    output: { staging: pin },
  };
}

function runnerStepError(err: unknown): unknown {
  if (!(err instanceof RunnerPortError)) return err;
  const retryable = err.code === "runner.offline" || err.code === "runner.timeout";
  return new StepError(err.code, err.message.slice(0, 1_000), retryable);
}

async function discardStaging(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  rowId: string | null,
  pin: Pick<StagingPin, "runnerId" | "stagingId">,
): Promise<void> {
  const port = cfg.executors.runner;
  if (!port) return;
  try {
    await port.discard({ workspaceId: run.workspaceId, sectorId: run.sectorId }, pin);
    if (rowId)
      await deps.db
        .update(processRunSteps)
        .set({ output: sql`${processRunSteps.output} - 'staging'` })
        .where(and(eq(processRunSteps.id, rowId), ne(processRunSteps.status, "succeeded")));
  } catch (err) {
    log.warn("process.staging_discard_failed", { runId: run.id, stagingId: pin.stagingId, err });
  }
}

/** Errors where promote may have happened: keep staging on runner in case rollback was partial. */
const PROMOTE_UNCERTAIN: ReadonlySet<string> = new Set([
  "process.effect_unknown",
  "process.runner_unanswered",
]);

async function releaseStagings(deps: AppDeps, cfg: MotorConfig, run: RunRow): Promise<void> {
  if (!cfg.executors.runner) return;
  const rows = await deps.db
    .select({ id: processRunSteps.id, output: processRunSteps.output })
    .from(processRunSteps)
    .where(and(eq(processRunSteps.runId, run.id), ne(processRunSteps.status, "succeeded")));
  for (const row of rows) {
    const pin = pinOf(row.output);
    const code = (row.output as { errorCode?: unknown } | null)?.errorCode;
    if (pin && !(typeof code === "string" && PROMOTE_UNCERTAIN.has(code)))
      await discardStaging(deps, cfg, run, row.id, pin);
  }
}

/** Stages files, pins diff/hashes on approval, rechecks grants, claims key, promotes once. */
async function stagedEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "connector_action" }>,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
  effect: EffectProgress,
  write: StagedWrite,
): Promise<KindResult> {
  const port = cfg.executors.runner;
  if (!port) throw missing("runner");
  const { db } = deps;
  const key = effectKeyOf(run, step);
  const claimedBefore = async (): Promise<KindResult> => {
    const [prior] = await db.select().from(effectKeys).where(eq(effectKeys.key, key));
    if (prior?.status === "done") return { output: fromKey(prior.output) };
    const pin = prior?.status === "pending" ? pinOf(fromKey(prior.output)) : null;
    if (!pin) throw effectUnknown();
    effect.claimed = true;
    return promoteStaged(deps, cfg, port, run, row, ctx, pin, key, true);
  };
  const [prior] = await db.select({ key: effectKeys.key }).from(effectKeys).where(eq(effectKeys.key, key));
  if (prior) return claimedBefore();
  let pin: StagingPin | null = row.decisionItemId ? pinOf(row.output) : null;
  try {
    let change: StagedChange | null = null;
    if (!pin) {
      change = await port.stage(ctx, write, stageKeyOf(run, step, row.attempt));
      pin = change.pin;
    }
    const call = await gateEffect(deps, cfg, run, step, row, ctx, risk, stagedGate(step, pin, change));
    if (!call) return "waiting";
    const now = await port.diff(ctx, pin);
    if (!samePin(now.pin, pin))
      throw new StepError("process.staging_changed", "The staged files are no longer the ones approved");
    if (ctx.signal.aborted) throw new StepError("process.step_timeout", "The step ran past its limit", true);
  } catch (err) {
    if (pin) await discardStaging(deps, cfg, run, row.id, pin);
    throw runnerStepError(err);
  }
  const claimed = await db.transaction(async (tx) => {
    const [mine] = await tx
      .insert(effectKeys)
      .values({
        key,
        workspaceId: run.workspaceId,
        tool: `${step.config.service}.${step.config.action}`,
        runId: run.id,
        status: "pending",
        output: keyOutput({ staging: pin }),
      })
      .onConflictDoNothing()
      .returning({ key: effectKeys.key });
    if (mine) await tx.update(processRunSteps).set({ effectKey: key }).where(eq(processRunSteps.id, row.id));
    return !!mine;
  });
  if (!claimed) return claimedBefore();
  effect.claimed = true;
  return promoteStaged(deps, cfg, port, run, row, ctx, pin, key, false);
}

async function promoteStaged(
  deps: AppDeps,
  cfg: MotorConfig,
  port: RunnerPort,
  run: RunRow,
  row: StepRow,
  ctx: StepContext,
  pin: StagingPin,
  key: string,
  replaying: boolean,
): Promise<KindResult> {
  const { db } = deps;
  let result: Awaited<ReturnType<RunnerPort["promote"]>>;
  try {
    result = await port.promote(ctx, pin, key);
  } catch (err) {
    if (err instanceof RunnerPortError && !err.reached && !replaying) {
      // Refused before runner saw it: release our pending key.
      await db.delete(effectKeys).where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
      await discardStaging(deps, cfg, run, row.id, pin);
      throw new StepError(err.code, `The staged files were not written: ${err.message}`.slice(0, 1_000));
    }
    if (
      err instanceof RunnerPortError &&
      !err.reached &&
      err.code !== "runner.offline" &&
      err.code !== "runner.timeout"
    )
      // Replay refused permanently: earlier promote may have written files.
      throw new StepError(
        "process.effect_unknown",
        `The runner could not be asked again whether the staged files were written: ${err.message}`.slice(
          0,
          1_000,
        ),
      );
    throw new StepError(
      "process.runner_unanswered",
      `The runner did not confirm the write: ${errorText(err)}`.slice(0, 1_000),
      true,
    );
  }
  if (result.status !== "promoted") {
    const partial = result.status === "rolled_back_partial";
    await db
      .update(effectKeys)
      .set({
        status: "failed",
        output: { content: JSON.stringify({ staging: pin, promote: result }), isError: true },
      })
      .where(eq(effectKeys.key, key));
    // Partial rollback retains staging because it may hold un-reverted files.
    if (!partial) await discardStaging(deps, cfg, run, row.id, pin);
    const why = result.conflicts.map((c) => `${c.path}: ${c.message}`).join("; ");
    throw new StepError(
      partial ? "process.effect_unknown" : "process.staging_conflicted",
      `The staged files were ${partial ? "only partly put back" : "not written"} (${result.status}): ${why}`.slice(
        0,
        2_000,
      ),
    );
  }
  const output = { staging: pin, promoted: result.promoted };
  await db.transaction(async (tx) => {
    await tx
      .update(effectKeys)
      .set({ status: "done", output: keyOutput(output) })
      .where(eq(effectKeys.key, key));
    await writeSuccess(tx, deps, run, row, { output });
  });
  await discardStaging(deps, cfg, run, null, pin);
  return "recorded";
}

async function workspaceEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  _spec: ProcessSpec,
  step: Extract<ProcessStep, { kind: "mutate_workspace" }>,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
): Promise<KindResult> {
  const port = cfg.executors.mutate;
  if (!port) throw missing("workspace writer");
  if (!(await gateEffect(deps, cfg, run, step, row, ctx, risk))) return "waiting";
  const key = effectKeyOf(run, step);
  const tool = `workspace.${step.config.target}.${step.config.operation}`;
  if (ctx.signal.aborted) throw new StepError("process.step_timeout", "The step ran past its limit");
  const lockProjectIds = new Set<string>();
  let afterCommit: (() => Promise<void>) | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      afterCommit = await deps.db.transaction(async (tx) => {
        const [claimed] = await tx
          .insert(effectKeys)
          .values({ key, workspaceId: run.workspaceId, tool, runId: run.id, status: "pending" })
          .onConflictDoNothing()
          .returning({ key: effectKeys.key });
        let result: StepResult;
        let commit: (() => Promise<void>) | undefined;
        if (claimed) {
          const applied = await port.apply(tx, {
            ...ctx,
            target: step.config.target,
            operation: step.config.operation,
            input: step.config.input ?? {},
            idempotencyKey: key,
            lockProjectIds: [...lockProjectIds].sort(),
          });
          commit = applied.afterCommit;
          result = {
            output: applied.output,
            ...(applied.costUsd !== undefined ? { costUsd: applied.costUsd } : {}),
          };
          tooLarge(result.output);
          await tx
            .update(effectKeys)
            .set({ status: "done", output: keyOutput(result.output) })
            .where(eq(effectKeys.key, key));
        } else {
          const [prior] = await tx.select().from(effectKeys).where(eq(effectKeys.key, key));
          if (prior?.status !== "done") throw effectUnknown();
          result = { output: fromKey(prior.output) };
        }
        await tx.update(processRunSteps).set({ effectKey: key }).where(eq(processRunSteps.id, row.id));
        await writeSuccess(tx, deps, run, row, result);
        return commit;
      });
      break;
    } catch (err) {
      if (err instanceof ProjectLockRetryError) {
        for (const projectId of err.projectIds) lockProjectIds.add(projectId);
        if (attempt >= 4) throw conflict("version.stale", "This issue changed concurrently; try again");
        continue;
      }
      throw err;
    }
  }
  await afterCommit?.().catch((err) => log.error("process.after_commit_failed", { runId: run.id, err }));
  return "recorded";
}

async function writeSuccess(
  tx: Tx,
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  result: StepResult & { agentRunId?: string | null },
) {
  const cost = Number.isFinite(result.costUsd) ? Math.max(0, result.costUsd ?? 0) : 0;
  const [cur] = await tx
    .select({ costUsd: processRunSteps.costUsd })
    .from(processRunSteps)
    .where(eq(processRunSteps.id, row.id))
    .for("update");
  const prevCost = cur?.costUsd ?? 0;
  const nextCost = Math.max(prevCost, cost);
  const delta = Math.max(0, nextCost - prevCost);
  const [done] = await tx
    .update(processRunSteps)
    .set({
      status: "succeeded",
      output: result.output,
      costUsd: nextCost,
      finishedAt: deps.now(),
      ...(result.agentRunId ? { agentRunId: result.agentRunId } : {}),
    })
    .where(and(eq(processRunSteps.id, row.id), inArray(processRunSteps.status, ["pending", "running"])))
    .returning({ id: processRunSteps.id });
  if (done && delta > 0)
    await tx
      .update(processRuns)
      .set({ costUsd: sql`${processRuns.costUsd} + ${delta}` })
      .where(eq(processRuns.id, run.id));
}

interface Bound {
  getDeps: () => AppDeps;
  cfg: MotorConfig;
  motor: ProcessMotor;
}

let bound: Bound | null = null;
const core = (): Bound => {
  if (!bound) throw new Error("the process motor is not running in this process");
  return bound;
};

/** DBOS workflow: keep `DBOS.recv` and `DBOS.sleep` outside steps (stable code). */
async function processWorkflowFn(runId: string): Promise<string> {
  let execs = 0;
  let busyBackoff = 0;
  const self = DBOS.workflowID ?? processWorkflowId(runId);
  for (;;) {
    const a = await DBOS.runStep(() => stepNext(core().getDeps(), core().cfg, runId), { name: "next" });
    if (a.type === "end") return a.status;
    if (a.type === "wait") {
      busyBackoff = 0;
      await DBOS.recv<unknown>(a.topic, Math.max(1, a.ms) / 1000);
      continue;
    }
    if (a.delayMs > 0) await DBOS.sleep(a.delayMs);
    execs++;
    const handle = await DBOS.startWorkflow(processStepWorkflow(), {
      workflowID: `pstep:${self}:${execs}`,
      queueName: PROCESS_QUEUE,
      enqueueOptions: { queuePartitionKey: a.sectorId },
    })(runId, a.stepId, a.attempt);
    const outcome = await handle.getResult();
    if (outcome === "busy") {
      busyBackoff++;
      await DBOS.sleep(Math.min(2_000, 50 * 2 ** Math.min(busyBackoff - 1, 5)));
    } else {
      busyBackoff = 0;
    }
  }
}

async function processStepWorkflowFn(runId: string, stepId: string, attempt: number): Promise<string> {
  return trackDurableWorkflow(() =>
    DBOS.runStep(() => stepExecute(core().getDeps(), core().cfg, runId, stepId, attempt), { name: "exec" }),
  );
}

let registeredRun: ((runId: string) => Promise<string>) | null = null;
let registeredStep: ((runId: string, stepId: string, attempt: number) => Promise<string>) | null = null;

/** Register before DBOS launches (before `assignmentEngine.start()`). */
export function registerProcessWorkflow() {
  registeredRun ??= DBOS.registerWorkflow(processWorkflowFn, { name: "process_run" });
  registeredStep ??= DBOS.registerWorkflow(processStepWorkflowFn, { name: "process_step" });
  return registeredRun;
}

function processStepWorkflow() {
  registerProcessWorkflow();
  return registeredStep as (runId: string, stepId: string, attempt: number) => Promise<string>;
}

export async function registerProcessQueue(stepsPerSector = MAX_SECTOR_CONCURRENCY) {
  return DBOS.registerQueue(PROCESS_QUEUE, {
    partitionConcurrency: stepsPerSector,
    onConflict: "always_update",
  });
}

class Mailbox {
  private pending = false;
  private resolve: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  get parked() {
    return this.resolve !== null;
  }
  poke() {
    const r = this.resolve;
    if (!r) {
      this.pending = true;
      return;
    }
    this.resolve = null;
    if (this.timer) clearTimeout(this.timer);
    r();
  }
  sleep(ms: number): Promise<void> {
    if (this.pending) {
      this.pending = false;
      return Promise.resolve();
    }
    return new Promise((r) => {
      this.resolve = r;
      this.timer = setTimeout(() => {
        this.resolve = null;
        r();
      }, ms);
    });
  }
}

class SectorSlots {
  private active = new Map<string, number>();
  private caps = new Map<string, number>();
  private queues = new Map<string, (() => void)[]>();

  async run<T>(sectorId: string, limit: number, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new Error("Aborted");
    const cap = Math.max(1, limit);
    this.caps.set(sectorId, cap);
    this.grant(sectorId);
    const q = this.queues.get(sectorId);
    const cur = this.active.get(sectorId) ?? 0;
    if (cur < cap && (!q || q.length === 0)) {
      this.active.set(sectorId, cur + 1);
    } else {
      await new Promise<void>((resolve, reject) => {
        const list = this.queues.get(sectorId) ?? [];
        const onAbort = () => {
          const idx = list.indexOf(wake);
          if (idx >= 0) {
            list.splice(idx, 1);
            if (list.length === 0) this.queues.delete(sectorId);
            reject(new Error("Aborted"));
          }
        };
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        list.push(wake);
        this.queues.set(sectorId, list);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    try {
      return await fn();
    } finally {
      const left = Math.max(0, (this.active.get(sectorId) ?? 1) - 1);
      if (left === 0) this.active.delete(sectorId);
      else this.active.set(sectorId, left);
      this.grant(sectorId);
      if (!this.active.has(sectorId) && !this.queues.has(sectorId)) this.caps.delete(sectorId);
    }
  }

  private grant(sectorId: string) {
    const q = this.queues.get(sectorId);
    if (!q || q.length === 0) return;
    const cap = this.caps.get(sectorId) ?? 1;
    let cur = this.active.get(sectorId) ?? 0;
    while (cur < cap && q.length > 0) {
      const wake = q.shift();
      if (!wake) break;
      cur++;
      this.active.set(sectorId, cur);
      wake();
    }
    if (q.length === 0) this.queues.delete(sectorId);
  }

  busy(sectorId: string) {
    return this.active.get(sectorId) ?? 0;
  }
}

const defaultWorkerSlots = new SectorSlots();

export class ProcessMotor implements ProcessLaunchPort {
  private readonly cfg: MotorConfig;
  private durable = false;
  private started = false;
  private stopped = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private readonly loops = new Map<string, { box: Mailbox; done: Promise<void> }>();
  private readonly slots: SectorSlots;
  private inflight = 0;
  private unbind: (() => void) | null = null;

  constructor(
    private readonly getDeps: () => AppDeps,
    private readonly opts: ProcessMotorOptions,
  ) {
    this.slots = new SectorSlots();
    this.cfg = {
      budget: opts.budget,
      ...(opts.budgetForTx ? { budgetForTx: opts.budgetForTx } : {}),
      executors: opts.executors ?? {},
      ...(opts.effects ? { effects: opts.effects } : {}),
      stepsPerSector: Math.max(1, opts.stepsPerSector ?? MAX_SECTOR_CONCURRENCY),
      slots: this.slots,
      controllers: new Map(),
    };
  }

  get live(): boolean {
    return this.started && !this.stopped;
  }

  get kind(): "dbos" | "local" {
    return this.durable ? "dbos" : "local";
  }

  /** With DBOS, register before launch so resumed `proc:` workflows find this motor bound. */
  register(): void {
    if (bound?.motor === this) return;
    if (bound?.motor.live) throw new Error("another process motor is running in this process");
    const mine: Bound = { getDeps: this.getDeps, cfg: this.cfg, motor: this };
    bound = mine;
    this.unbind = () => {
      if (bound === mine) bound = null;
    };
    registerProcessWorkflow();
  }

  async start(): Promise<void> {
    this.durable = canUseDurable(this.getDeps());
    if (this.durable) {
      this.register();
      await registerProcessQueue(this.cfg.stepsPerSector);
    }
    this.started = true;
    await this.sweep();
    const every = this.opts.sweepEveryMs ?? 5 * 60_000;
    if (every > 0)
      this.sweepTimer = setInterval(() => {
        void this.sweep().catch((err) => log.error("process.sweep_failed", { err }));
      }, every);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const set of this.cfg.controllers?.values() ?? []) {
      for (const c of set) c.abort();
    }
    for (const l of this.loops.values()) l.box.poke();
    await Promise.allSettled([...this.loops.values()].map((l) => l.done));
    // DBOS may still run a step until shutdown: keep binding until replaced.
    if (!this.durable) {
      this.unbind?.();
      this.unbind = null;
    }
  }

  async launch(input: ProcessLaunchInput & { authorize?: { userId: string } }): Promise<ProcessLaunchResult> {
    // Without a linked source, `provenanceOf` would lose Flag A on reload.
    if (input.untrusted && input.trigger !== "desk" && !input.sourceEventId && !input.routineExecutionId)
      throw new Error("An untrusted launch needs the event or routine fire it came from");
    const deps = this.getDeps();
    const { db } = deps;
    const [found] = await db
      .select({ id: processes.id, sectorId: processes.sectorId })
      .from(processes)
      .where(and(eq(processes.workspaceId, input.workspaceId), eq(processes.id, input.processId)));
    if (!found) return { ok: false, reason: "not_found" };
    const dedupeKey = input.dedupeKey ?? null;
    if (dedupeKey) {
      const dup = await runByKey(db, input.workspaceId, found.id, dedupeKey);
      if (dup) return { ok: true, duplicate: true, run: refOf(dup) };
    }
    const at = deps.now();
    type Out = ProcessLaunchResult & { row?: RunRow };
    const out: Out = await db.transaction(async (tx): Promise<Out> => {
      // Lock order: sector -> process -> run.
      const [sector] = await tx
        .select({ status: sectors.status, archivedAt: sectors.archivedAt })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, input.workspaceId), eq(sectors.id, found.sectorId)))
        .for("share");
      if (!sector) return { ok: false, reason: "not_found" };
      const [process] = await tx
        .select()
        .from(processes)
        .where(and(eq(processes.workspaceId, input.workspaceId), eq(processes.id, found.id)))
        .for("share");
      if (!process || process.status === "archived" || process.sectorId !== found.sectorId)
        return { ok: false, reason: "not_found" };
      if (input.authorize)
        await stillManages(tx, input.workspaceId, process.sectorId, input.authorize.userId);
      if (sectorStopped(sector)) return { ok: false, reason: "sector_paused" };
      if (process.status === "paused") return { ok: false, reason: "process_paused" };
      if (process.version === null) return { ok: false, reason: "not_published" };
      const version = await versionOf(tx, input.workspaceId, process.id, process.version);
      const spec = version ? validateProcessSpec(version.spec) : null;
      if (!spec?.ok) return { ok: false, reason: "not_published" };
      const budget = this.cfg.budgetForTx?.(tx) ?? this.cfg.budget;
      const check = await budget.check({
        workspaceId: input.workspaceId,
        sectorId: process.sectorId,
        estimateUsd: estimateUsd(spec.spec, null),
        at,
      });
      if (!check.ok) return { ok: false, reason: check.reason === "paused" ? "sector_paused" : "budget" };
      const id = newId("prun");
      const [row] = await tx
        .insert(processRuns)
        .values({
          id,
          workspaceId: input.workspaceId,
          sectorId: process.sectorId,
          processId: process.id,
          version: process.version,
          status: "queued",
          mode: input.mode ?? "live",
          trigger: input.trigger,
          routineId: input.routineId ?? null,
          routineExecutionId: input.routineExecutionId ?? null,
          sourceEventId: input.sourceEventId ?? null,
          dedupeKey,
          workflowId: processWorkflowId(id),
          input: input.input,
          startedBy: input.startedBy ?? null,
          createdAt: at,
          updatedAt: at,
        })
        .onConflictDoNothing()
        .returning();
      if (!row) {
        const dup = dedupeKey ? await runByKey(tx, input.workspaceId, process.id, dedupeKey) : null;
        if (dup) return { ok: true, duplicate: true, run: refOf(dup) };
        throw new Error("process run insert returned nothing");
      }
      if (row.mode !== "dry_run") await insertDomainEvent(tx, runEvent(row, RUN_EVENT.started));
      return { ok: true, duplicate: false, run: refOf(row), row };
    });
    if (out.ok && !out.duplicate && out.row) {
      const row = out.row;
      await this.begin(row).catch((err) => log.error("process.start_failed", { runId: row.id, err }));
    }
    if (out.ok) return { ok: true, duplicate: out.duplicate, run: out.run };
    return out;
  }

  private async begin(row: RunRow) {
    if (!this.started || this.stopped) return;
    if (this.durable) {
      await DBOS.startWorkflow(registerProcessWorkflow(), {
        workflowID: row.workflowId ?? processWorkflowId(row.id),
      })(row.id);
      return;
    }
    this.loop(row.id);
  }

  async wake(runId: string, topic = "wake", payload: Record<string, unknown> = {}): Promise<void> {
    if (topic === "event" && !(await this.recordEvent(runId, payload))) return;
    await this.poke(runId);
  }

  /** Stores matched fields/ids only (never full payload) to avoid leaking restricted event data. */
  private async recordEvent(runId: string, payload: Record<string, unknown>): Promise<boolean> {
    const deps = this.getDeps();
    const run = await runById(deps.db, runId);
    if (run?.status !== "waiting" || run.wait?.kind !== "event") return false;
    const spec = await pinnedSpec(deps.db, run);
    const step = spec ? stepOf(spec, run.wait.stepId) : null;
    if (step?.kind !== "wait_event" || payload.eventType !== step.config.event) return false;
    const data = (payload.payload ?? {}) as Record<string, unknown>;
    const matched: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(step.config.match ?? {})) {
      if (!Object.hasOwn(data, k) || data[k] !== v) return false;
      Object.defineProperty(matched, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    const latest = (await latestSteps(deps.db, run)).get(step.id);
    if (latest?.status !== "waiting") return false;
    const text = (v: unknown) => (typeof v === "string" ? v : null);
    const event = {
      id: text(payload.eventId),
      type: payload.eventType,
      subjectKind: text(payload.subjectKind),
      subjectId: text(payload.subjectId),
      occurredAt: text(payload.occurredAt),
      match: matched,
    };
    const [done] = await deps.db
      .update(processRunSteps)
      .set({ output: { event } })
      .where(
        and(
          eq(processRunSteps.id, latest.id),
          eq(processRunSteps.status, "waiting"),
          isNull(processRunSteps.output),
        ),
      )
      .returning({ id: processRunSteps.id });
    return !!done;
  }

  private async poke(runId: string, topics?: readonly ("decision" | "wake")[]) {
    if (this.stopped || !this.started) return;
    if (!this.durable) {
      this.loop(runId);
      return;
    }
    const run = await runById(this.getDeps().db, runId);
    if (!run?.workflowId) return;
    for (const topic of topics ?? [run.wait?.kind === "decision" ? "decision" : "wake"])
      await DBOS.send(run.workflowId, { kind: "wake" }, topic);
  }

  wakeTarget(): WakeTarget {
    return {
      send: async (workflowId, message, topic, idempotencyKey) => {
        if (this.durable) {
          await DBOS.send(workflowId, message, topic, idempotencyKey);
          return;
        }
        const runId = runIdOfWorkflow(workflowId);
        if (runId) await this.poke(runId);
      },
      workflowFor: async (event: BusEvent) => {
        const runId =
          typeof event.payload.processRunId === "string"
            ? event.payload.processRunId
            : runIdOfWorkflow(String(event.payload.workflowId ?? ""));
        if (!runId) return null;
        const run = await runById(this.getDeps().db, runId);
        if (!run || isTerminal(run.status) || run.workspaceId !== event.workspaceId) return null;
        return run.workflowId ?? processWorkflowId(run.id);
      },
    };
  }

  async cancel(run: Pick<RunRow, "id" | "workspaceId">, by: ActorRef | null): Promise<RunRow> {
    const deps = this.getDeps();
    const row = await runById(deps.db, run.id);
    if (!row || row.workspaceId !== run.workspaceId) throw conflict("process.run_gone", "The run is gone");
    if (isTerminal(row.status)) throw conflict("process.run_ended", "The run already ended");
    await finishRun(deps, row, "canceled", {
      errorCode: "process.canceled",
      error: by?.type === "person" ? "Canceled by a person" : "Canceled",
    });
    for (const c of this.cfg.controllers?.get(row.id) ?? []) c.abort();
    // Clear wait clears topic, so wake both `decision` and `wake` to exit `recv` immediately.
    await this.poke(row.id, ["decision", "wake"]).catch((err) =>
      log.error("process.wake_failed", { runId: row.id, err }),
    );
    return (await runById(deps.db, row.id)) ?? row;
  }

  async resume(run: Pick<RunRow, "id" | "workspaceId">): Promise<RunRow> {
    const deps = this.getDeps();
    const row = await runById(deps.db, run.id);
    if (!row || row.workspaceId !== run.workspaceId) throw conflict("process.run_gone", "The run is gone");
    if (row.status !== "paused") throw conflict("process.run_not_paused", "The run is not paused");
    await this.poke(row.id);
    return row;
  }

  async resumePaused(workspaceId: string, processId: string): Promise<void> {
    await this.wakePaused(workspaceId, eq(processRuns.processId, processId), { processId });
  }

  async resumeSectorPaused(workspaceId: string, sectorId: string): Promise<void> {
    await this.wakePaused(workspaceId, eq(processRuns.sectorId, sectorId), { sectorId });
  }

  private async wakePaused(workspaceId: string, scope: SQL, what: Record<string, string>): Promise<void> {
    let paused: { id: string }[];
    try {
      paused = await this.getDeps()
        .db.select({ id: processRuns.id })
        .from(processRuns)
        .where(and(eq(processRuns.workspaceId, workspaceId), scope, eq(processRuns.status, "paused")));
    } catch (err) {
      log.error("process.resume_failed", { ...what, err });
      return;
    }
    for (const r of paused)
      await this.poke(r.id).catch((err) => log.error("process.wake_failed", { runId: r.id, err }));
  }

  async sweep(): Promise<void> {
    if (!this.started || this.stopped) return;
    const rows = await this.getDeps()
      .db.select()
      .from(processRuns)
      .where(inArray(processRuns.status, ACTIVE));
    for (const row of rows) {
      if (this.stopped) return;
      if (!this.durable) {
        this.loop(row.id);
        continue;
      }
      await this.ensure(row).catch((err) => log.error("process.ensure_failed", { runId: row.id, err }));
    }
  }

  /** `findLatestWorkflow` is authoritative; stale DB `workflow_id` may lag a crash mid-fork. */
  private async ensure(row: RunRow): Promise<string | null> {
    if (!isDurableActive()) return null;
    const deps = this.getDeps();
    const version = durableVersion();
    const point = async (workflowId: string) => {
      await deps.db
        .update(processRuns)
        .set({ workflowId })
        .where(and(eq(processRuns.id, row.id), notInArray(processRuns.status, [...TERMINAL])));
      return workflowId;
    };
    const latest = await findLatestWorkflow(processWorkflowId(row.id));
    if (!latest) {
      const fresh = await runById(deps.db, row.id);
      if (!fresh || isTerminal(fresh.status)) return null;
      const id = processWorkflowId(row.id);
      await DBOS.startWorkflow(registerProcessWorkflow(), { workflowID: id })(row.id);
      return point(id);
    }
    if (latest.status === "PENDING" || latest.status === "ENQUEUED") {
      if (latest.applicationVersion === version)
        return row.workflowId === latest.workflowID ? latest.workflowID : point(latest.workflowID);
      await DBOS.cancelWorkflow(latest.workflowID);
    }
    // Re-read right before forking so a run that just completed is left alone.
    const fresh = await runById(deps.db, row.id);
    if (!fresh || isTerminal(fresh.status)) return null;
    const id = processWorkflowId(row.id, latest.fork + 1);
    try {
      await DBOS.forkWorkflow(latest.workflowID, 0, {
        newWorkflowID: id,
        ...(version ? { applicationVersion: version } : {}),
      });
    } catch (err) {
      const now = await findLatestWorkflow(processWorkflowId(row.id));
      if (!now || now.fork < latest.fork + 1) throw err;
      log.info("process.workflow_fork_raced", { runId: row.id, to: now.workflowID, code: pgCode(err) });
      return point(now.workflowID);
    }
    log.info("process.workflow_forked", {
      runId: row.id,
      from: latest.workflowID,
      to: id,
      status: latest.status,
    });
    return point(id);
  }

  private loop(runId: string) {
    if (!this.started || this.stopped) return;
    const cur = this.loops.get(runId);
    if (cur) {
      cur.box.poke();
      return;
    }
    const box = new Mailbox();
    const done = this.runLocal(runId, box)
      .catch((err) => log.error("process.loop_failed", { runId, err }))
      .finally(() => {
        if (this.loops.get(runId)?.box === box) this.loops.delete(runId);
      });
    this.loops.set(runId, { box, done });
  }

  private async runLocal(runId: string, box: Mailbox): Promise<void> {
    let busyBackoff = 0;
    while (!this.stopped) {
      this.inflight++;
      let a: MotorAction;
      try {
        a = await stepNext(this.getDeps(), this.cfg, runId);
      } finally {
        this.inflight--;
      }
      if (a.type === "end" || this.stopped) return;
      if (a.type === "wait") {
        busyBackoff = 0;
        await box.sleep(a.ms);
        continue;
      }
      if (a.delayMs > 0) await box.sleep(a.delayMs);
      if (this.stopped) return;
      const exec = a;
      let outcome: ExecOutcome;
      this.inflight++;
      try {
        if (exec.stepKind === "fan_out") {
          // Parent fan_out holds no permit while waiting; workers/planner/reducer acquire from `this.slots`.
          outcome = await stepExecute(this.getDeps(), this.cfg, runId, exec.stepId, exec.attempt);
        } else {
          const cap = await sectorCapFor(this.getDeps().db, exec.sectorId, this.cfg.stepsPerSector);
          outcome = await this.slots.run(exec.sectorId, cap, () =>
            stepExecute(this.getDeps(), this.cfg, runId, exec.stepId, exec.attempt),
          );
        }
      } finally {
        this.inflight--;
      }
      if (outcome === "busy") {
        busyBackoff++;
        await box.sleep(Math.min(500, 25 * 2 ** Math.min(busyBackoff - 1, 4)));
      } else {
        busyBackoff = 0;
      }
    }
  }

  busy(sectorId: string): number {
    return this.slots.busy(sectorId);
  }

  async idle(): Promise<void> {
    for (let quiet = 0; quiet < 3; ) {
      await Bun.sleep(10);
      const parked = [...this.loops.values()].every((l) => l.box.parked);
      quiet = this.inflight === 0 && parked ? quiet + 1 : 0;
    }
  }
}

async function runByKey(db: Db | Tx, workspaceId: string, processId: string, dedupeKey: string) {
  const [row] = await db
    .select()
    .from(processRuns)
    .where(
      and(
        eq(processRuns.workspaceId, workspaceId),
        eq(processRuns.processId, processId),
        eq(processRuns.dedupeKey, dedupeKey),
      ),
    );
  return row ?? null;
}

const refOf = (row: RunRow): ProcessRunRef => ({
  id: row.id,
  processId: row.processId,
  sectorId: row.sectorId,
  status: row.status,
  version: row.version,
});

export async function wakeProcessRun(runId: string, topic = "wake", payload: Record<string, unknown> = {}) {
  await bound?.motor.wake(runId, topic, payload);
}

const PAGE_SUBJECTS = new Set(["page", "wiki_page", "knowledge_page"]);

/** Enforces routine visibility rules; sector project issues reach only `allowedSectorId`. */
async function reachesSectorRuns(
  db: Db,
  event: BusEvent,
): Promise<{ ok: true; allowedSectorId: string | null } | { ok: false }> {
  const p = event.payload;
  if (p.private === true || p.visibility === "private") return { ok: false };
  let channelId = typeof p.channelId === "string" ? p.channelId : null;
  let projectId = typeof p.projectId === "string" ? p.projectId : null;
  if (event.subjectId && event.subjectKind === "issue") {
    const [issue] = await db
      .select({ channelId: issues.channelId, projectId: issues.projectId })
      .from(issues)
      .where(and(eq(issues.workspaceId, event.workspaceId), eq(issues.id, event.subjectId)));
    if (issue) {
      if (!channelId) channelId = issue.channelId;
      if (issue.projectId) projectId = issue.projectId;
    }
  }
  let allowedSectorId: string | null = null;
  if (projectId) {
    const [project] = await db
      .select({ visibility: projects.visibility, sectorId: projects.sectorId })
      .from(projects)
      .where(and(eq(projects.workspaceId, event.workspaceId), eq(projects.id, projectId)));
    if (!project || project.visibility === "private") return { ok: false };
    if (project.visibility === "sector") {
      if (!project.sectorId) return { ok: false };
      allowedSectorId = project.sectorId;
    }
  }
  if (!channelId && event.subjectId && event.subjectKind === "debate") {
    const [debate] = await db
      .select({ channelId: debates.channelId })
      .from(debates)
      .where(and(eq(debates.workspaceId, event.workspaceId), eq(debates.id, event.subjectId)));
    channelId = debate?.channelId ?? null;
  }
  if (channelId && !(await isPublicChannel(db, event.workspaceId, channelId))) return { ok: false };
  if (event.subjectId && event.subjectKind && PAGE_SUBJECTS.has(event.subjectKind)) {
    const [page] = await db
      .select({ access: knowledgePages.access })
      .from(knowledgePages)
      .where(and(eq(knowledgePages.workspaceId, event.workspaceId), eq(knowledgePages.id, event.subjectId)));
    if (page?.access) return { ok: false };
  }
  return { ok: true, allowedSectorId };
}

/** Trusted events only (non-desk runs ignore customer messages), scoped by sector and visibility. */
export function processEventWaits(motor: ProcessMotor, db: () => Db): Subscriber {
  return {
    name: "process.event_waits",
    async handle(event) {
      if (event.untrusted) return;
      const waiting = await db()
        .select({ id: processRuns.id, sectorId: processRuns.sectorId })
        .from(processRuns)
        .where(
          and(
            eq(processRuns.workspaceId, event.workspaceId),
            event.sectorId ? eq(processRuns.sectorId, event.sectorId) : undefined,
            eq(processRuns.status, "waiting"),
            sql`${processRuns.wait}->>'kind' = 'event'`,
            sql`${processRuns.wait}->>'eventType' = ${event.type}`,
          ),
        );
      if (waiting.length === 0) return;
      const reach = await reachesSectorRuns(db(), event);
      if (!reach.ok) return;
      for (const run of waiting) {
        if (reach.allowedSectorId && run.sectorId !== reach.allowedSectorId) continue;
        await motor.wake(run.id, "event", {
          eventId: event.id,
          eventType: event.type,
          subjectKind: event.subjectKind,
          subjectId: event.subjectId,
          occurredAt: event.occurredAt,
          payload: event.payload,
        });
      }
    },
  };
}
