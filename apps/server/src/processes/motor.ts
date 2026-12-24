// The process motor: runs a process's pinned version step by step, durably, and implements `ProcessLaunchPort`.
//
// One loop per run, with a fixed shape (rule 2 in durable.ts):
//
//   next  reads our tables and returns ONE action: end, wait for a wake or a deadline, or execute one step;
//   exec  runs that step on the sector's slot, idempotently (it checks the database before acting);
//   wait  `DBOS.recv` in the workflow body until a wake or the deadline (a backoff before a retry is `DBOS.sleep`).
//
// All the behavior lives inside the steps, so changing the code doesn't change the workflow's shape. On Postgres the
// loop is the DBOS workflow `proc:<runId>`; on PGlite (dev and most tests) the same loop runs in memory and the boot
// recreates it from the tables.
//
// Active work is bounded per sector, idle waits are not (P6). Each `exec` is a child workflow enqueued on the
// persisted queue `vanr_process_steps`, partitioned by sector with `partitionConcurrency` slots; the parent waits
// outside any queue. A run waiting days for a person or an event holds no slot and no database connection (`recv`
// polls and listens on DBOS's shared listener), so it never starves the sector's other runs at `DURABLE_POOL = 4`.
// `ProcessMotor.register()` binds the motor and registers the workflows before DBOS launches; `start()` registers the
// queue once DBOS is up (DBOS stores it in its `queues` table, so a restart dispatches what was left enqueued).
//
// What each run guarantees:
// - It pins `process_runs.version` at launch; publishing or restoring later never changes a run in flight.
// - A launch with a `dedupeKey` already used for the process returns the first run (`process_runs_dedupe_uq`).
// - The sector's and the process's kill switch and the sector's budget are checked at launch and again before
//   every active step, inside the step: a run whose sector or process paused stops as `paused` before its next
//   active step and goes on once both are active again; an archived process ends its runs canceled.
// - Side effects run once per step, whatever the attempt: the key is `process:<runId>:<stepId>`. A connector call
//   claims its `effect_keys` row before going out and records the answer after: a crash in between, a timeout or an
//   error that may have reached the service leaves the step failed for good (`process.effect_unknown`) instead of
//   calling twice; only an error the connector marks as never sent (`dispatched: false`) releases the key for a retry.
//   A workspace write runs in the same transaction as its key and the step's success, and a timed-out one never
//   retries (its transaction may still commit).
// - A check or a person's decision goes the main way only on a yes: a refusal, a dismissal or a blocked verdict
//   fails the step unless an edge is labeled for it (simulate.ts). No person releases a blocked verdict (a paused
//   sector, a spent budget, a policy that forbids it). A Business CI gap or a sector's non-blocking objection that no
//   edge routes waits for a person in the queue instead, one item per attempt, and goes on only on their yes: a gap
//   runs Business CI again first, with the policies the decision brought.
// - A step's agent run and decision item carry the run's id (`runs.process_run_id`, `decision_items.process_run_id`)
//   before the step row points at them: the composite FKs refuse anything else.
// - A step waiting on a decision reads the committed `decision_items` row every time it starts or resumes, so a
//   decision resolved before the wait or lost in a fork still moves the run.
// - Effects go through the gate (effects.ts): K3, a deny, a destination the sector may not reach, a workspace `ask`
//   rule or the rule of two stop at a person, as a `process_ask` decision whose approval is checked against the
//   payload hash before the effect runs. The class is the strictest of the server's, the spec's and a sensitive
//   name's K3; the run's risk carries A (outside content started it or a step read from outside), B (it read a Base
//   or ran an agent) and C (it acted outside). Official policies scoped to the tool (`appliesTo`) are checked there
//   too.
// - Its domain events carry `processRunId` (and the routine that launched it), so routines don't fire on what a
//   process they started did. A dry run emits none.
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
import { type GateCall, gate, type Preview, type RiskFlag, type RiskTracker } from "@vanr/engine/effects";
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
  issues,
  projects,
  debates,
  runners: runnerRows,
} = schema;

/** Evidence lookups a `business_ci` step's port gets per attempt before a missing fact goes to a person. */
export const MAX_EVIDENCE_RETRIES = 1;

/** The persisted DBOS queue the active steps run on, partitioned by sector. */
export const PROCESS_QUEUE = "vanr_process_steps";
/** Active steps one sector runs at once when its execution profile sets no limit. */
export const DEFAULT_SECTOR_CONCURRENCY = 8;
/** Maximum per-sector concurrency cap (and default DBOS queue partition ceiling). */
export const MAX_SECTOR_CONCURRENCY = 50;
/** Active steps one sector runs at once, by default. */
export const DEFAULT_STEPS_PER_SECTOR = DEFAULT_SECTOR_CONCURRENCY;

/** Effective active-step concurrency for a sector, clamped to [1, hardCap]. */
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
/** A wait longer than this wakes to look again (a lost wake costs at most this). */
const MAX_WAIT_MS = 6 * 3600_000;
/** A paused run looks again this often, besides the wake its resume sends. */
const PAUSED_RECHECK_MS = 3600_000;
/** A step's time limit when neither the step nor the process sets one. */
const DEFAULT_STEP_TIMEOUT_MS = 30 * 60_000;
const TERMINAL: readonly ProcessRunStatus[] = ["succeeded", "failed", "canceled"];
const isTerminal = (s: ProcessRunStatus) => TERMINAL.includes(s);
const ACTIVE: ProcessRunStatus[] = ["queued", "running", "waiting", "paused"];

export const processWorkflowId = (runId: string, fork = 0) =>
  fork ? `proc:${runId}:f${fork}` : `proc:${runId}`;

/** The run a `proc:<runId>[:f<N>]` workflow id belongs to. */
export function runIdOfWorkflow(workflowId: string): string | null {
  const m = /^proc:(.+?)(?::f\d+)?$/.exec(workflowId);
  return m?.[1] ?? null;
}

// ---- Ports ----

/** What a step's executor gets. `steps`: the outputs of the steps its context names. */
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
  /** How the run started, and who started it. */
  trigger: string;
  actor: ActorRef | null;
  /** Outside content started the run (a desk customer, a webhook, an email, an untrusted event). */
  untrusted: boolean;
  /** The run's risk so far: A untrusted provenance, B read the workspace's data, C acted outside. */
  risk: { flags: RiskFlag[]; reasons: RiskReason[] };
  /** Aborted when the step runs past its time limit. */
  signal: AbortSignal;
}

/** Server-owned provenance metadata persisted in `process_run_steps.output._risk` and restored by `riskBefore` (S8). */
export interface StepRiskProvenance {
  readExternal?: boolean;
  readPrivate?: boolean;
  sources?: string[];
}

export interface StepResult {
  output: Record<string, unknown>;
  costUsd?: number;
  /** Server-owned provenance raised by worker lookups (persisted as `_risk`, isolated from user output). */
  risk?: StepRiskProvenance;
}

/** Runs a `deterministic_code` step somewhere sandboxed. Without one, the source is a JSON template (simulate.ts). */
export interface CodeExecutor {
  run(ctx: StepContext & { source: string }): Promise<StepResult>;
}

export interface QueryBasePort {
  query(ctx: StepContext & { baseId: string; viewId: string | null; limit: number }): Promise<StepResult>;
}

/**
 * Runs an agent on a step. The agent run it starts must carry `process_run_id = ctx.runId` (and the run's sector):
 * the step links it only then. The same `idempotencyKey` after a restart returns the same run.
 */
export interface AgentTaskPort {
  run(
    ctx: StepContext & {
      instructions: string;
      agentId: string | null;
      tools?: readonly SectorWorkerTool[];
      skills?: readonly string[];
      maxTurns?: number;
      /** The step's model profile; null: the sector's or the product's. */
      model?: ProcessStep["model"] | null;
      idempotencyKey: string;
      /** Attempt row id & persisted checkpoint output for S10 crash-replay safety. */
      stepRowId?: string;
      checkpoint?: Record<string, unknown> | null;
    },
  ): Promise<StepResult & { agentRunId: string | null }>;
}

/** Acquires one sector-wide worker permit up to `cap`, holding it until `fn` settles (S6, S9). */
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
      /** Effective sector-wide concurrency cap (from sector profile clamped to motor hardCap). */
      sectorCap: number;
      /** Unified sector-wide worker admission limiter shared across runs of the sector (S6). */
      admitWorker: WorkerAdmitter;
      /** Attempt row id & persisted checkpoint output for S10 crash-replay safety. */
      stepRowId: string;
      checkpoint: Record<string, unknown> | null;
    },
  ): Promise<StepResult>;
}

/**
 * What a `business_ci` step asks its port to look up when a rule's fact is missing, before a person decides: at
 * most `MAX_EVIDENCE_RETRIES` lookups per attempt.
 */
export interface EvidenceLookup {
  /** The rules' missing facts, as the verdict worded them. */
  missing: string[];
  /** Where to look besides the sector's own Bases: the Bases and pages the step's context names. */
  sources: { bases: string[]; wikiPages: string[] };
  /** This lookup's number, from 1 to `maxLookups`. */
  lookup: number;
  maxLookups: number;
}

/** The semantic stage of Business CI. Without one, the deterministic stage decides and text-only policies fail closed. */
export interface BusinessCiPort {
  evaluate(
    ctx: StepContext & {
      action: string;
      policyPageIds: string[];
      evidence?: EvidenceLookup;
      /** The effects the check gates, as the gate sees them (none: the check gates nothing). */
      calls?: readonly GateCall[];
      /** The step's model profile; null: the reviewer's. */
      model?: ProcessStep["model"] | null;
    },
  ): Promise<CiVerdict>;
}

type CiVerdict = { outcome: BusinessCIOutcome; findings: unknown[]; costUsd?: number };

/**
 * A debate across sectors; `output.outcome` is its verdict (`approved` lets the run go on), and
 * `output.strongestObjection` and `output.synthesis` what a person reads when it doesn't. `output.positions` lists
 * the sectors that spoke: a gap with none goes to no person, it fails the step.
 */
export interface DebateCheckPort {
  check(
    ctx: StepContext & {
      question: string;
      sectorIds: string[];
      /** The step's model profile; null: the sector's or the product's. */
      model?: ProcessStep["model"] | null;
    },
  ): Promise<StepResult>;
}

/**
 * An outside call. The `idempotencyKey` is the same for every attempt of the step, so the connector can drop a
 * repeat. A call that fails before anything left throws an error with `dispatched: false` (`EffectNotSent`): only
 * then may the step retry; any other error, or a timeout, ends the step as `process.effect_unknown`.
 */
export interface ConnectorActionPort {
  execute(
    ctx: StepContext & {
      service: string;
      action: string;
      effect: string;
      input: Record<string, unknown>;
      idempotencyKey: string;
    },
  ): Promise<StepResult>;
}

/**
 * A write to the workspace, in the motor's transaction: it commits with the effect key and the step's success.
 * `afterCommit` runs once that transaction committed (search index, live editors), never after a rollback.
 */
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

/** An error from a connector that proves nothing was sent: the step may retry under the same key. */
export class EffectNotSent extends Error {
  readonly dispatched = false;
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
  /** The sector's runner: `business_ci` checks and staged writes (`runner:<runnerId>` connector steps). */
  runner?: RunnerPort;
}

/** What the server decides about an effect besides the spec. Each answer can only make the gate stricter. */
export interface EffectPolicyPort {
  /**
   * The server's class of a connector action (the connection's tool access); null: the default classifier. It can call
   * a read K0, never less than the spec's class or the K3 of a name that sends, pays or deletes.
   */
  classify?(input: {
    workspaceId: string;
    sectorId: string;
    service: string;
    action: string;
  }): Promise<EffectClass | null>;
  /** Whether the sector may reach the connector's destination. Only on top of a live `use`/`write` grant of it. */
  destinationAllowed?(input: {
    workspaceId: string;
    sectorId: string;
    service: string;
    input: Record<string, unknown>;
  }): Promise<boolean>;
  /** A workspace rule that wants a person on this call (a connection or mailbox in approval mode). */
  approval?(input: { workspaceId: string; sectorId: string; tool: string }): Promise<"ask" | null>;
}

export interface ProcessMotorOptions {
  budget: SectorBudgetPort;
  /** The budget read through the launch's transaction, which holds the sector's lock and its connection. */
  budgetForTx?: (tx: Db) => SectorBudgetPort;
  executors?: ProcessExecutors;
  effects?: EffectPolicyPort;
  /** Active steps per sector at once (the queue's `partitionConcurrency`). */
  stepsPerSector?: number;
  /** How often the motor makes sure every open run has a live loop; 0 turns the timer off. */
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

/** A step that failed for a reason a new attempt won't fix, or one it might. */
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

/** Raised when a sector or process pauses mid-step after draining in-flight workers (S9). */
export class StepPaused extends Error {
  constructor(
    readonly reason: Stop,
    readonly costUsd = 0,
  ) {
    super(`Step paused: ${reason}`);
  }
}

/** Raised when a run is canceled mid-step after draining in-flight workers (S9). */
export class StepCanceled extends Error {
  constructor(readonly costUsd = 0) {
    super("Step canceled");
  }
}

// ---- Reading the run ----

type RunRow = ProcessRunRow;
type StepRow = ProcessRunStepRow;

async function runById(db: Db | Tx, runId: string): Promise<RunRow | null> {
  const [row] = await db.select().from(processRuns).where(eq(processRuns.id, runId));
  return row ?? null;
}

/** The run's pinned version, validated; null if it no longer validates (it always should). */
async function pinnedSpec(db: Db, run: RunRow): Promise<ProcessSpec | null> {
  const row = await versionOf(db, run.workspaceId, run.processId, run.version);
  if (!row) return null;
  const result = validateProcessSpec(row.spec);
  return result.ok ? result.spec : null;
}

/** The latest attempt of each step. */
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

const stepOf = (spec: ProcessSpec, id: string) => spec.steps.find((s) => s.id === id) ?? null;
const isWaitKind = (s: ProcessStep) =>
  s.kind === "wait_duration" || s.kind === "wait_event" || s.kind === "wait_decision";
const maxAttempts = (spec: ProcessSpec, s: ProcessStep) => s.caps?.maxAttempts ?? spec.caps?.maxAttempts ?? 1;
const estimateUsd = (spec: ProcessSpec, s: ProcessStep | null) =>
  ((s?.caps?.maxCostCents ?? spec.caps?.maxCostCents ?? 0) as number) / 100;
const backoffMs = (attempt: number) => Math.min(60_000, 1_000 * 2 ** Math.max(0, attempt - 1));

/** Hides what looks like a credential in an executor's error before it is stored and shown on the run. */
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

/** Strips internal server-owned keys (`_risk`, `_progress`) before exposing step outputs to downstream contexts. */
function stripInternalOutput(output: Record<string, unknown>): Record<string, unknown> {
  if (!("_risk" in output) && !("_progress" in output)) return output;
  const { _risk: _r, _progress: _p, ...clean } = output;
  return clean;
}

/** Attaches server-owned `_risk` provenance to a step output, stripping any untrusted `_risk` / `_progress` keys (S8). */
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

/** Reads server-owned `_risk` provenance persisted on a succeeded step row (S8). */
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

/** The outputs of the steps that succeeded, by step id. */
function outputsOf(latest: Map<string, StepRow>): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const [id, r] of latest)
    if (r.status === "succeeded" && r.output) out.set(id, stripInternalOutput(r.output));
  return out;
}

// ---- Events and the end of a run ----

const RUN_EVENT = {
  started: "process.run_started",
  succeeded: "process.run_completed",
  failed: "process.run_failed",
  canceled: "process.run_canceled",
} as const;

/** A run's domain event, with the provenance routines read to not fire on what a process they started did. */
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

/**
 * Ends the run once, with its event in the same transaction (none for a dry run); pending decisions of the run close
 * as canceled. A run that already ended stays as it was.
 */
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
    // A dry run did nothing a routine or a waiting run may react to.
    if (row.mode !== "dry_run") await insertDomainEvent(tx, runEvent(row, RUN_EVENT[status]));
    return true;
  });
}

// ---- Kill switch and budget ----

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

/** Pauses the run for `stop` (an archived process cancels it instead). Returns the wait, or null when it ended. */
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

// ---- next ----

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

/** The step `next` hands to `exec`, after the kill switch and the budget let it run. */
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

/**
 * Reads the run and decides its one next action. Waits that settled, skips and the end of the run are written here;
 * an active step goes to `exec`. Loops while it makes progress without leaving the step.
 */
export async function stepNext(deps: AppDeps, cfg: MotorConfig, runId: string): Promise<MotorAction> {
  const { db } = deps;
  for (let guard = 0; guard < 1_000; guard++) {
    const run = await runById(db, runId);
    if (!run) return { type: "end", status: "canceled" };
    if (isTerminal(run.status)) {
      // Canceled, failed or done: nothing it staged on a runner will be promoted any more.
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
      await finishDryRun(deps, run, spec);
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
      if (step && failed.output?.retryable === true && failed.attempt < maxAttempts(spec, step)) {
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

    // A step claimed and not finished (a crash in the middle, or an approved effect): `exec` picks it up again.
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
      // The kill switch holds before a wait opens too: an archived process opens no new decision for a person.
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

/** The dry run: the whole walk in one step, with the writes it would make and nothing else. */
async function finishDryRun(deps: AppDeps, run: RunRow, spec: ProcessSpec) {
  const scope = { workspaceId: run.workspaceId, sectorId: run.sectorId };
  const provenance = await provenanceOf(deps.db, run);
  const sim = simulateProcess({
    spec,
    input: run.input,
    policies: await policiesFor(deps.db, scope, spec, null),
    toolPolicies: await toolPoliciesFor(deps.db, scope, effectTools(spec), null),
    allowedServices: await allowedServicesFor(deps.db, scope),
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

/** Marks each page the viewer can't read as restricted; with no viewer (a run's output), any page with an access list. */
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

/** Only official, live policy pages of the run's sector or of the whole workspace count (evaluated against pinned official revision). */
const officialPolicyIn = (scope: Scope) =>
  and(
    eq(knowledgePages.workspaceId, scope.workspaceId),
    hasActiveOfficialSql(),
    officialDocKindIs("policy"),
    isNull(knowledgePages.deletedAt),
    officialSectorScope(scope.sectorId),
  );

/**
 * The official policy pages the spec's `business_ci` steps name, with their rules: the run's sector's or the
 * workspace's. A page `viewer` can't read (any page with an access list when there is no viewer) comes back
 * `restricted`, so its rules still apply while its text stays hidden.
 */
export async function policiesFor(
  db: Db,
  scope: Scope,
  spec: ProcessSpec,
  viewer: WikiViewer | null,
): Promise<ScopedPolicy[]> {
  const ids = spec.steps.flatMap((s) => (s.kind === "business_ci" ? s.config.policyPageIds : []));
  return policiesById(db, scope, ids, viewer);
}

/** The official policy pages among `ids` in the run's scope, as `policiesFor` reads them. */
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

/** The tools of the spec's effect steps. */
export const effectTools = (spec: ProcessSpec) =>
  spec.steps.flatMap((s) =>
    s.kind === "connector_action"
      ? [`${s.config.service}.${s.config.action}`]
      : s.kind === "mutate_workspace"
        ? [`workspace.${s.config.target}.${s.config.operation}`]
        : [],
  );

/** The official policies of the sector or the workspace whose rules name one of `tools` (`appliesTo`). */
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

/**
 * The connector services the sector holds a live grant to write with (`use` or `write`): the destinations
 * allowed for writes when simulating or when no effect policy is wired. A `read` grant allows read-only
 * calls through `sectorCredentials` and `processEffectPolicy`, never writes. A mailbox granted to the sector the
 * same way counts as `mail:<connectionId>`; the effect policy then narrows it to the send's recipients. A runner still
 * in the workspace counts as `runner:<runnerId>`; the effect policy then narrows it to the step's granted folder.
 */
export async function allowedServicesFor(db: Db, scope: Scope): Promise<string[]> {
  const live = (kind: "connection" | "mail_connection" | "runner") =>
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
  return [
    ...new Set([
      ...rows.map((r) => r.connector),
      ...mailboxes.map((m) => `mail:${m.id}`),
      ...machines.map((m) => `runner:${m.id}`),
    ]),
  ];
}

/**
 * Whether outside content started the run, from what the run row keeps: a desk run, an untrusted source event, or a
 * routine fired by a webhook or an email (or whose fire carried outside text). It never changes for a run. A source
 * event or a routine fire that is gone (its routine was deleted while the run waited) can't vouch for the run: it
 * counts as outside content.
 */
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

/**
 * The run's risk before `stepId`: its provenance and what the steps that succeeded did, each connector call with the
 * class the gate gave it (a K0 read raised A and never C).
 */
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
  // S8: Restore server-owned Flag A / Flag B provenance persisted on completed worker / fan_out steps.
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

// ---- Waits ----

function waitMs(step: Extract<ProcessStep, { kind: "wait_decision" | "wait_duration" | "wait_event" }>) {
  return step.kind === "wait_duration" ? step.config.durationMs : step.config.timeoutMs;
}

/**
 * Opens a wait step: its row, the run's `wait_json` and deadline, and for a decision the queue item, created first so
 * the step can point at it (the composite FK checks the item carries this run).
 */
async function openWait(deps: AppDeps, run: RunRow, spec: ProcessSpec, step: ProcessStep) {
  if (!isWaitKind(step)) return;
  const s = step as Extract<ProcessStep, { kind: "wait_decision" | "wait_duration" | "wait_event" }>;
  const at = deps.now();
  const until = new Date(at.getTime() + waitMs(s));
  await deps.db.transaction(async (tx) => {
    // A cancel or an end that committed first wins: no decision opens for a run that is over.
    if (!(await lockLiveRun(tx, run.id))) return;
    let decisionItemId: string | null = null;
    let wait: ProcessWait;
    if (s.kind === "wait_decision") {
      // A yes and a no always, plus every outcome an edge is labeled for.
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

/** Locks the run's row for the rest of the transaction; false when it already ended. */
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

/** Settles the waiting step from the committed state, or returns the wait to go on with (null: it settled). */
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

  // An effect waiting for its approval.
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
    // The staged write the person turned down never reaches the folder: its staging goes now.
    const pin = pinOf(row.output);
    if (pin) await discardStaging(deps, cfg, run, row.id, pin);
    return null;
  }

  // A check a person settles: a Business CI gap or a sector's objection. Only a yes goes on (S4); a no, a
  // dismissal or a cancel fails the step, whatever edge the spec labels.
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
    // Business CI runs again on `exec`, with the policy the decision brought (`approvedGap`).
    if (step.kind === "business_ci") await reopenStep(deps, run, row);
    else if (await consultedStopped(deps, cfg, run, step))
      // A sector that paused or spent its budget while the person decided is a block again (S4).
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
    // The committed item, read every time the wait starts or resumes: a decision made before `recv`, or one whose
    // wake went to a workflow that forked since, still moves the run.
    const d = await decisionOf(db, run, row.decisionItemId);
    if (!d || d.status === "pending") {
      if (until !== null && now < until) return waitFor("decision");
      // The deadline passed: the item expires and the step times out in one transaction. When the item is no
      // longer pending, the person decided right at the deadline: their answer wins on the next look.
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
    // Only a yes takes the main way; a no, a dismissal or a cancel goes where an edge labeled for it leads, or
    // nowhere: the step fails.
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

/** Whether a sector the debate consulted is archived, paused or out of budget now. */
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

/** A waiting step goes back to `exec` and the run leaves `waiting` together, or neither does. */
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

/** A deadline passed: a `timeout` edge takes it, otherwise the step fails. */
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
      // A staging the attempt left on a runner stays named, so the run's end still drops it (`releaseStagings`).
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

// ---- exec ----

type ExecOutcome = "busy" | "done" | "failed" | "gone" | "paused" | "waiting";

type ClaimResult =
  | { kind: "admitted"; row: StepRow }
  | { kind: "busy" }
  | { kind: "gone" }
  | { kind: "settled"; outcome: "done" | "waiting" };

/**
 * Atomically admits an active step under the sector's concurrency cap. Locks the sector row (`FOR NO KEY UPDATE`),
 * counts other live `running` steps of that sector across the database, and marks this step `running` only when a slot
 * is free; otherwise leaves it `pending` and returns `busy` so the caller backs off without failing the step.
 */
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

/**
 * Runs one attempt of an active step. It claims the attempt's row first under the sector's concurrency cap and does
 * nothing when the row already settled, so a replay after a crash never runs a finished step again; the kill switch
 * and the budget are checked right before, inside the step.
 */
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
        reject(timedOut(step, limit, effect));
      }, limit);
    });
    let result: KindResult;
    try {
      result = await Promise.race([work, timeout]);
    } catch (raceErr) {
      // S9: When a fan_out attempt aborts on timeout, wait briefly for in-flight workers to settle before returning.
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
    // An attempt that already handed its step to a person (`waiting`) keeps it: a late timeout doesn't fail it.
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

/** Transitions a running/pending step on mid-step pause or cancel while preserving checkpoint output and cost delta. */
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

/** Whether an effect step claimed its key: past that point a timeout can't tell whether it went out. */
interface EffectProgress {
  claimed: boolean;
}

/**
 * The error of a step that ran past its limit. A plain step may retry; a connector call that claimed its key may
 * have gone out (`process.effect_unknown`), and a workspace write's transaction may still commit: neither retries.
 */
function timedOut(step: ProcessStep, limit: number, effect: EffectProgress): StepError {
  if (step.kind === "connector_action" && effect.claimed)
    return new StepError(
      "process.effect_unknown",
      `The action ran past ${limit} ms and may have gone out: check it before running the process again`,
    );
  if (step.kind === "mutate_workspace")
    return new StepError("process.step_timeout", `The workspace write ran past ${limit} ms`);
  return new StepError("process.step_timeout", `The step ran past ${limit} ms`, true);
}

/** A step output past the cap fails the step for good: running it again gives the same output. */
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
        // An agent run is no outside effect: each attempt starts its own.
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

/** The error of a check whose outcome stops the run. */
const checkFailed = (step: ProcessStep, outcome: string, what: string) =>
  new StepError(`${what}.${outcome.slice(0, 60)}`, `${step.title}: ${outcome.slice(0, 200)}`);

type CiStep = Extract<ProcessStep, { kind: "business_ci" }>;
type DebateStep = Extract<ProcessStep, { kind: "debate_check" }>;

const isGap = (outcome: string): outcome is "gap_criterion" | "gap_evidence" =>
  outcome === "gap_criterion" || outcome === "gap_evidence";

/** The verdict on the step's policies: the port's, or the deterministic stage on the effects the check gates. */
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
  // The policies run on the effects this check gates, as the gate will see them.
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

/**
 * The official policy a person's yes to this attempt's gap brought: the page their decision wrote, when it is an
 * official policy of the run's scope. Null when the attempt asked no one. Other pages don't count: the gap stays.
 */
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

/** What a `gap_evidence` verdict misses that a lookup can find: the messages of rules whose fact was missing. */
function missingEvidence(findings: readonly unknown[]): string[] {
  const out = findings.flatMap((f) => {
    const x = (typeof f === "object" && f !== null ? f : {}) as Record<string, unknown>;
    return x.outcome === "gap_evidence" && typeof x.ruleId === "string" && typeof x.message === "string"
      ? [x.message]
      : [];
  });
  return [...new Set(out)];
}

/** The finding messages a queue item shows: the verdict's own lines (a restricted policy's are generic already). */
function findingText(findings: readonly unknown[], fallback: string): string {
  const lines = findings.flatMap((f) =>
    typeof f === "object" && f !== null && typeof (f as { message?: unknown }).message === "string"
      ? [(f as { message: string }).message]
      : [],
  );
  return ([...new Set(lines)].join("; ") || fallback).slice(0, 2_000);
}

/**
 * The step's `checks`, one `validate.run` after the other on the sector's runner, as the sector itself. Without a
 * runner port no check can run: each one is `unavailable`, never skipped.
 */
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

/** The policies' verdict with the checks': a failed check blocks, one that could not run is a `gap_evidence`. */
function withChecks(verdict: CiVerdict, runs: readonly CheckRun[]): CiVerdict {
  const findings = checkFindings(runs);
  if (findings.length === 0) return verdict;
  return {
    ...verdict,
    outcome: worstOutcome([verdict.outcome, ...findings.map((f) => f.outcome)]),
    findings: [...verdict.findings, ...findings],
  };
}

/**
 * A `business_ci` step. Its checks run once per execution, before the policies. An outcome the spec routes goes that
 * way. A block it doesn't route fails the step: no person releases one (S4), and a failed check's block names the
 * check and what it said. A rule's missing fact gets up to `MAX_EVIDENCE_RETRIES` lookups through the port first. A
 * gap still open (a check that could not run is one) asks a person (`knowledge_gap`, one per attempt) and the step
 * waits; on their yes it runs again, checks included, with the policy the yes brought (`approvedGap`), and a gap
 * still open then fails it instead of asking again.
 */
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

/**
 * A `debate_check` step, its seats on the step's model. An outcome the spec routes goes that way. A block fails the
 * step: a paused or spent sector, or a policy a sector says forbids it, is no objection a person settles (S4). Any
 * other objection asks a person (`cross_sector_debate`, one per attempt) and the step waits for their yes.
 */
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
  // Only a gap a sector actually argued goes to a person: a block, any other outcome, or a refusal before any
  // sector spoke (material too long to show whole) fails closed.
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

/**
 * Hands the running attempt to a person, in one transaction: the decision item first (the step points at it), the
 * step `waiting` with `output` (what the person decides on), and the run waiting on it. A run that ended opens
 * nothing, nor does an attempt whose time ran out: its row already failed, and the next attempt asks instead.
 */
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

/** One key per step, whatever the attempt: a retry finds what the first attempt claimed instead of sending again. */
const effectKeyOf = (run: RunRow, step: ProcessStep) => `process:${run.id}:${step.id}`;

type EffectStep = Extract<ProcessStep, { kind: "connector_action" | "mutate_workspace" }>;

/** The port's class of a connector action; `effectCall` keeps it from going under the spec's or a sensitive K3. */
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

/**
 * The server's view of an effect: its class, whether the sector may reach the destination, a workspace rule. The
 * port only narrows the destination: the sector's grant is needed either way.
 */
async function effectContextFor(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: EffectStep,
): Promise<EffectContext> {
  const port = cfg.effects;
  const where = { workspaceId: run.workspaceId, sectorId: run.sectorId };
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

/**
 * What the gate sees of a staged write instead of the step's input: the staging it pins (`input`, which the payload
 * hash covers), the runner's diff for the person (`preview`), and what the waiting step keeps (`output`). It always
 * asks a person.
 */
interface StagedGate {
  input: Record<string, unknown>;
  preview: Preview;
  output: Record<string, unknown>;
}

/**
 * The gate on an effect: the official policies scoped to its tool first (a block fails the step, a gap asks a
 * person), then the effect gate on the run's risk: allow goes on; deny fails; ask turns the step into a
 * `process_ask` approval and the run waits. Returns the call as the gate saw it when the effect may run now, null
 * while it waits. An attempt that timed out meanwhile opens no approval: its row is no longer `running`.
 */
async function gateEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: EffectStep,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
  staged?: StagedGate,
): Promise<GateCall | null> {
  let call = effectCall(step, await effectContextFor(deps, cfg, run, step));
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
  if (decision.kind === "allow") return call;
  if (decision.kind === "deny")
    throw new StepError("process.effect_denied", `The effect gate denies this action: ${decision.reason}`);
  if (row.decisionItemId) {
    const d = await decisionOf(deps.db, run, row.decisionItemId);
    if (
      d?.status === "resolved" &&
      d.resolution?.choice === "approve" &&
      d.payload.payloadHash === decision.payloadHash
    )
      return call;
    if (d?.status === "pending") return null;
    throw new StepError("process.effect_rejected", "A person did not approve the action");
  }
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

/**
 * An outside call, at most once per step: the key is claimed (committed, and written on the step row) before the
 * call and marked done after. A key that is still `pending` or `failed` when a later attempt or a replay looks at it
 * means the call may have gone out: the step fails for good instead of calling again. Only an error that proves
 * nothing was sent releases the key, and the step may retry.
 */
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
  const call = await gateEffect(deps, cfg, run, step, row, ctx, risk);
  if (!call) return "waiting";
  const { db } = deps;
  const key = effectKeyOf(run, step);
  const tool = `${step.config.service}.${step.config.action}`;
  // An attempt that already ran past its limit claims nothing: the next attempt will.
  if (ctx.signal.aborted) throw new StepError("process.step_timeout", "The step ran past its limit", true);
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
    if (prior?.status === "done") return { output: fromKey(prior.output) };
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
    });
  } catch (err) {
    if (notSent(err)) {
      // Nothing left: the key goes back, and a retry claims it again.
      await db.delete(effectKeys).where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
      throw new StepError("process.effect_failed", errorText(err), true);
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
  const big = outputTooLarge(result.output);
  await db.transaction(async (tx) => {
    await tx
      .update(effectKeys)
      .set({ status: "done", output: keyOutput(big ? { truncated: true } : result.output) })
      .where(eq(effectKeys.key, key));
    if (!big) await writeSuccess(tx, deps, run, row, result);
  });
  // It went out once; its answer was too big to keep, and running it again would send it again.
  if (big) tooLarge(result.output);
  return "recorded";
}

// ---- staged writes on a runner folder ----

/** One staging per attempt: a replay of the attempt (a crash, a restart) gets the same staging back from the runner. */
const stageKeyOf = (run: RunRow, step: ProcessStep, attempt: number) =>
  `process:${run.id}:${step.id}:${attempt}:stage`;

/** The most diff the approval card carries; the pinned hash still covers the whole diff. */
const PREVIEW_DIFF_CHARS = 20_000;

/** The gated call of a staged write: the staging it pins, the runner's diff for the person, the kept pin. */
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

/** A runner failure as the step's error: only an offline or silent runner is worth another attempt. */
function runnerStepError(err: unknown): unknown {
  if (!(err instanceof RunnerPortError)) return err;
  const retryable = err.code === "runner.offline" || err.code === "runner.timeout";
  return new StepError(err.code, err.message.slice(0, 1_000), retryable);
}

/** Drops a staging, best effort: a failure is logged and never changes how the step ended. */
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

/**
 * The errors of a step whose promote may have gone out (a lost answer, a replay that could not ask again, a partial
 * rollback): its staging stays on the runner, since it may hold what could not be put back.
 */
const PROMOTE_UNCERTAIN: ReadonlySet<string> = new Set([
  "process.effect_unknown",
  "process.runner_unanswered",
]);

/** The stagings an ended run's steps still name (none succeeded with them): each goes, best effort. */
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

/**
 * A reversible write of files on a runner folder granted to the sector, at most once per step. The files go to a
 * staging first, then the gate always asks a person, showing the runner's diff and pinning the staging id, each
 * file's staged hash and the diff's hash in the payload hash. On their yes, the staging is read again under the
 * sector's live grants and must be exactly the one approved; then the key is claimed (holding the pin) and the
 * staging promoted under it. A no, a cancel, a failure or a revoked grant before the promote discards the staging,
 * and the folder never sees it. A key already claimed means a promote may have run: it asks the runner again under
 * the same key, which answers with the first result instead of promoting twice.
 */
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
  // The pin this attempt's waiting step kept is what the person decided on.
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

/**
 * Promotes the approved staging under the step's key and records the step; see `stagedEffect`. `replaying` is a key
 * claimed before this attempt: an earlier promote under it may have written the files even though this one never
 * reached the runner, so the key and the staging stay and the outcome is unknown, never "not written".
 */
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
      // This attempt's own claim, refused before the runner saw it (a revoked grant, a paused sector, an offline
      // runner): nothing was ever sent under the key, so nothing changed.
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
      // A replay refused for good (a revoked grant, a gone runner): the earlier promote may have written the files.
      throw new StepError(
        "process.effect_unknown",
        `The runner could not be asked again whether the staged files were written: ${err.message}`.slice(
          0,
          1_000,
        ),
      );
    // It may have reached the runner: the key keeps the pin, and the next attempt asks again under the same key.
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
    // A partial rollback keeps its staging: it holds what could not be put back.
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
  // Written: what is left of the staging on the runner goes.
  await discardStaging(deps, cfg, run, null, pin);
  return "recorded";
}

/** A workspace write: the write, its key and the step's success commit together, so a replay finds it done. */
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
          // Too big rolls the write back with the key: nothing happened, and nothing will on a retry either.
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
  // Committed: the search index and the live editors catch up. A failure there leaves the write standing.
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

// ---- DBOS ----

interface Bound {
  getDeps: () => AppDeps;
  cfg: MotorConfig;
  motor: ProcessMotor;
}

/** The motor of the process that owns DBOS: the workflow's steps find their deps and ports here. */
let bound: Bound | null = null;
const core = (): Bound => {
  if (!bound) throw new Error("the process motor is not running in this process");
  return bound;
};

/**
 * The run's workflow. Stable code: `next` in a loop, then a wait, a backoff or one child workflow on the sector's
 * slot. `DBOS.recv` and `DBOS.sleep` stay here, in the body, never inside a step.
 */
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

/** One active step, on the sector's slot of the queue. */
async function processStepWorkflowFn(runId: string, stepId: string, attempt: number): Promise<string> {
  return trackDurableWorkflow(() =>
    DBOS.runStep(() => stepExecute(core().getDeps(), core().cfg, runId, stepId, attempt), { name: "exec" }),
  );
}

let registeredRun: ((runId: string) => Promise<string>) | null = null;
let registeredStep: ((runId: string, stepId: string, attempt: number) => Promise<string>) | null = null;

/** Registers the process workflows. Call it before DBOS launches (before `assignmentEngine.start()`). */
export function registerProcessWorkflow() {
  registeredRun ??= DBOS.registerWorkflow(processWorkflowFn, { name: "process_run" });
  registeredStep ??= DBOS.registerWorkflow(processStepWorkflowFn, { name: "process_step" });
  return registeredRun;
}

function processStepWorkflow() {
  registerProcessWorkflow();
  return registeredStep as (runId: string, stepId: string, attempt: number) => Promise<string>;
}

/** Registers (or updates) the persisted step queue; DBOS must have launched. */
export async function registerProcessQueue(stepsPerSector = MAX_SECTOR_CONCURRENCY) {
  return DBOS.registerQueue(PROCESS_QUEUE, {
    partitionConcurrency: stepsPerSector,
    onConflict: "always_update",
  });
}

// ---- The local loop (PGlite) ----

/** A local loop's mailbox: a wake that arrives outside the wait isn't lost. */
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

/** At most `limit` active steps/workers per sector at once (dynamically per sector); waits never take a slot. */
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

  /** Active steps/workers in the sector now. */
  busy(sectorId: string) {
    return this.active.get(sectorId) ?? 0;
  }
}

/** Fallback worker slot limiter when `stepExecute` is called standalone outside a `ProcessMotor` instance. */
const defaultWorkerSlots = new SectorSlots();

// ---- The motor ----

/**
 * Starts, wakes, cancels and recovers process runs. On Postgres with DBOS up it drives `proc:<runId>` workflows; on
 * PGlite it runs the same loop in memory.
 */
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

  /** Started and not stopped. */
  get live(): boolean {
    return this.started && !this.stopped;
  }

  get kind(): "dbos" | "local" {
    return this.durable ? "dbos" : "local";
  }

  /**
   * Binds the motor for the workflows' steps and registers the workflows. With DBOS, call it before DBOS launches
   * (before `assignmentEngine.start()`): the launch resumes pending `proc:` workflows at once, and their steps find
   * the motor here. The local loop needs no binding: its steps read this motor, so servers in one process (tests)
   * each keep their own.
   */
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

  /**
   * Starts the motor once DBOS (if any) is up: registers the step queue and makes sure every open run has a live
   * loop.
   */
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
    // DBOS may still run a step until it shuts down: the binding stays until another motor takes it.
    if (!this.durable) {
      this.unbind?.();
      this.unbind = null;
    }
  }

  // ---- launching ----

  /**
   * `authorize`: the person launching from the HTTP route; their role is read again, locked, inside the launch's
   * transaction, so a lead removed after the request's check launches nothing.
   */
  async launch(input: ProcessLaunchInput & { authorize?: { userId: string } }): Promise<ProcessLaunchResult> {
    // `provenanceOf` reads flag A back from these: without one, the run would forget it came from outside.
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
      // Sector, then process, then the run: the order of every process write and of the sector's own.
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
        // Another launch with the same key committed first.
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

  /** Starts a new run's loop; a failure here leaves the run to the sweep. */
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

  // ---- waking ----

  /**
   * Wakes a run. `event`: a domain event a `wait_event` step may be waiting for (`{ eventType, eventId, payload }`):
   * recorded on the step when it matches, then the run wakes to read it. Anything else only wakes the run to look at
   * the tables again (a decision, a resume, a cancel).
   */
  async wake(runId: string, topic = "wake", payload: Record<string, unknown> = {}): Promise<void> {
    // An event that isn't the one the run waits for wakes nothing.
    if (topic === "event" && !(await this.recordEvent(runId, payload))) return;
    await this.poke(runId);
  }

  /**
   * Records a domain event on the run's waiting `wait_event` step, when it is the event the step waits for. The step
   * keeps the event's ids and the fields its `match` named, never the payload: the run's readers may not read where
   * the event came from.
   */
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

  /**
   * Sends the run a wake on the topic it waits on (read from its row), or on every topic in `topics`: a cancel
   * clears the row's wait before it wakes the workflow, so it names the topics itself.
   */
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

  /** The decision wake relay's target (events/bus.ts): the workflow that waits for the run now. */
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

  // ---- runs a person controls ----

  /** Cancels a run in flight: it ends canceled and its open decisions close. */
  async cancel(run: Pick<RunRow, "id" | "workspaceId">, by: ActorRef | null): Promise<RunRow> {
    const deps = this.getDeps();
    const row = await runById(deps.db, run.id);
    if (!row || row.workspaceId !== run.workspaceId) throw conflict("process.run_gone", "The run is gone");
    if (isTerminal(row.status)) throw conflict("process.run_ended", "The run already ended");
    await finishRun(deps, row, "canceled", {
      errorCode: "process.canceled",
      error: by?.type === "person" ? "Canceled by a person" : "Canceled",
    });
    // S9: Abort any in-flight step/workers for this run immediately so they drain and release permits.
    for (const c of this.cfg.controllers?.get(row.id) ?? []) c.abort();
    // The workflow may be in `recv` on either topic (a decision, or a wake for anything else): wake both, so it
    // reads the cancel now instead of at its next deadline.
    await this.poke(row.id, ["decision", "wake"]).catch((err) =>
      log.error("process.wake_failed", { runId: row.id, err }),
    );
    return (await runById(deps.db, row.id)) ?? row;
  }

  /** Wakes a paused run to look again; it goes on once its sector and process are active and the budget allows. */
  async resume(run: Pick<RunRow, "id" | "workspaceId">): Promise<RunRow> {
    const deps = this.getDeps();
    const row = await runById(deps.db, run.id);
    if (!row || row.workspaceId !== run.workspaceId) throw conflict("process.run_gone", "The run is gone");
    if (row.status !== "paused") throw conflict("process.run_not_paused", "The run is not paused");
    await this.poke(row.id);
    return row;
  }

  /**
   * Wakes the process's paused runs after its sector or the process itself resumed. Best effort: the resume already
   * committed, a wake that fails is logged and the run looks again at its next check.
   */
  async resumePaused(workspaceId: string, processId: string): Promise<void> {
    await this.wakePaused(workspaceId, eq(processRuns.processId, processId), { processId });
  }

  /** The same after a sector resumed: every paused run of the sector's processes looks again. */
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

  // ---- recovery ----

  /**
   * Makes sure every open run has a live loop. With DBOS: this version's PENDING workflows resume on their own at
   * launch; one of another version is canceled and forked from step 0 in this one (the state is in our tables, so
   * starting over converges); an ended, failed or missing one starts again. Locally: a loop per open run.
   */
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

  /**
   * Makes sure the run has a live workflow on this version. The newest fork DBOS knows (`findLatestWorkflow`) is
   * the truth, not `process_runs.workflow_id`: a crash between a fork and the row's update left the row behind, and
   * the row is set back to it. A run that ended meanwhile is never forked.
   */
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
    // Read the run again right before forking: a workflow that just ended it (SUCCESS) is left alone.
    const fresh = await runById(deps.db, row.id);
    if (!fresh || isTerminal(fresh.status)) return null;
    const id = processWorkflowId(row.id, latest.fork + 1);
    try {
      await DBOS.forkWorkflow(latest.workflowID, 0, {
        newWorkflowID: id,
        ...(version ? { applicationVersion: version } : {}),
      });
    } catch (err) {
      // Another sweep forked it first: point the row at the fork that exists.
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

  // ---- local loop ----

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
          // S6: Parent fan_out orchestration does not occupy a worker permit while waiting on its own workers;
          // each worker (and planner/reducer) acquires permits from `this.slots` under the sector cap.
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

  /** Active steps the local loop runs in a sector now. */
  busy(sectorId: string): number {
    return this.slots.busy(sectorId);
  }

  /** Tests: until every local loop parked or ended and no step runs. */
  async idle(): Promise<void> {
    for (let quiet = 0; quiet < 3; ) {
      await Bun.sleep(10);
      const parked = [...this.loops.values()].every((l) => l.box.parked);
      quiet = this.inflight === 0 && parked ? quiet + 1 : 0;
    }
  }
}

/** The run a launch's `dedupeKey` already started. */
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

/** Wakes a run through the bound motor (the decision relay's and the event bus's entry point). */
export async function wakeProcessRun(runId: string, topic = "wake", payload: Record<string, unknown> = {}) {
  await bound?.motor.wake(runId, topic, payload);
}

const PAGE_SUBJECTS = new Set(["page", "wiki_page", "knowledge_page"]);

/**
 * Whether a sector's run may hear this event, by the rules routines follow: content from a private channel or a DM
 * (the payload's `channelId`, an issue's or a debate's channel), a page with an access list, a private project, or
 * a payload marked private stays with the people who read it. A `sector` project's issue reaches only runs of that
 * exact sector (`allowedSectorId`), never other sectors.
 */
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

/**
 * The bus subscriber that hands domain events to the runs waiting for them (`wait_event`). Only trusted events (a
 * customer's message never moves a run that didn't come from the desk), only the runs of the event's sector (or any
 * sector's, for an event with none), and only what the event's channel and project let a sector read
 * (`reachesSectorRuns`).
 */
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
