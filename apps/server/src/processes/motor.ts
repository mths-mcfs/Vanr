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
// - Side effects run once. A connector call claims its `effect_keys` row before going out and records the answer
//   after: a crash in between leaves the key `pending`, and the replay fails the step (`process.effect_unknown`)
//   instead of calling twice. A workspace write runs in the same transaction as its key and the step's success.
// - A step's agent run and decision item carry the run's id (`runs.process_run_id`, `decision_items.process_run_id`)
//   before the step row points at them: the composite FKs refuse anything else.
// - A step waiting on a decision reads the committed `decision_items` row every time it starts or resumes, so a
//   decision resolved before the wait or lost in a fork still moves the run.
// - Effects go through the gate (effects.ts): K3, a deny or the rule of two stop at a person, as a `process_ask`
//   decision whose approval is checked against the payload hash before the effect runs.
// - Its domain events carry `processRunId` (and the routine that launched it), so routines don't fire on what a
//   process they started did.
import { DBOS } from "@dbos-inc/dbos-sdk";
import type {
  ActorRef,
  DomainEventInput,
  ProcessLaunchInput,
  ProcessLaunchPort,
  ProcessLaunchResult,
  ProcessRunRef,
  ProcessRunStatus,
  ProcessWait,
  SectorBudgetPort,
} from "@vanr/contract";
import type { BusinessCIOutcome, BusinessCIPolicy } from "@vanr/engine/business-ci";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { gate } from "@vanr/engine/effects";
import { newId } from "@vanr/engine/ids";
import { type ProcessSpec, type ProcessStep, validateProcessSpec } from "@vanr/engine/process-spec";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { fromProcessAsk } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import { canUseDurable, durableVersion, isDurableActive, trackDurableWorkflow } from "../durable";
import type { BusEvent, Subscriber, WakeTarget } from "../events/bus";
import { conflict } from "../http";
import { log } from "../logger";
import { sectorStopped } from "../sectors";
import { type ProcessRunRow, type ProcessRunStepRow, type Tx, versionOf } from "./service";
import {
  businessCiVerdict,
  contextOf,
  effectCall,
  evaluateTemplate,
  hasEdgeFor,
  outcomeOf,
  runRisk,
  type StepState,
  simulateProcess,
  TemplateError,
  walk,
} from "./simulate";

const { processes, processRuns, processRunSteps, sectors, decisionItems, effectKeys, runs, knowledgePages } =
  schema;

/** The persisted DBOS queue the active steps run on, partitioned by sector. */
export const PROCESS_QUEUE = "vanr_process_steps";
/** Active steps one sector runs at once, by default. */
export const DEFAULT_STEPS_PER_SECTOR = 2;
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
  /** Aborted when the step runs past its time limit. */
  signal: AbortSignal;
}

export interface StepResult {
  output: Record<string, unknown>;
  costUsd?: number;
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
    ctx: StepContext & { instructions: string; agentId: string | null; idempotencyKey: string },
  ): Promise<StepResult & { agentRunId: string | null }>;
}

/** The semantic stage of Business CI. Without one, the deterministic stage decides and text-only policies fail closed. */
export interface BusinessCiPort {
  evaluate(
    ctx: StepContext & { action: string; policyPageIds: string[] },
  ): Promise<{ outcome: BusinessCIOutcome; findings: unknown[]; costUsd?: number }>;
}

/** A debate across sectors; `output.outcome` is its verdict (`approved` lets the run go on). */
export interface DebateCheckPort {
  check(ctx: StepContext & { question: string; sectorIds: string[] }): Promise<StepResult>;
}

/** An outside call. The `idempotencyKey` is the same for the same step attempt, so the connector can drop a repeat. */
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

/** A write to the workspace, in the motor's transaction: it commits with the effect key and the step's success. */
export interface WorkspaceMutationPort {
  apply(
    tx: Tx,
    ctx: StepContext & {
      target: string;
      operation: string;
      input: Record<string, unknown>;
      idempotencyKey: string;
    },
  ): Promise<StepResult>;
}

export interface ProcessExecutors {
  code?: CodeExecutor;
  queryBase?: QueryBasePort;
  agentTask?: AgentTaskPort;
  businessCi?: BusinessCiPort;
  debate?: DebateCheckPort;
  connector?: ConnectorActionPort;
  mutate?: WorkspaceMutationPort;
}

export interface ProcessMotorOptions {
  budget: SectorBudgetPort;
  executors?: ProcessExecutors;
  /** Active steps per sector at once (the queue's `partitionConcurrency`). */
  stepsPerSector?: number;
  /** How often the motor makes sure every open run has a live loop; 0 turns the timer off. */
  sweepEveryMs?: number;
}

interface MotorConfig {
  budget: SectorBudgetPort;
  executors: ProcessExecutors;
  stepsPerSector: number;
}

/** A step that failed for a reason a new attempt won't fix, or one it might. */
export class StepError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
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
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 2_000);

/** The outputs of the steps that succeeded, by step id. */
function outputsOf(latest: Map<string, StepRow>): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const [id, r] of latest) if (r.status === "succeeded" && r.output) out.set(id, r.output);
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
 * Ends the run once, with its event in the same transaction; pending decisions of the run close as canceled. A run
 * that already ended stays as it was.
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
    await insertDomainEvent(tx, runEvent(row, RUN_EVENT[status]));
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
  | { type: "exec"; stepId: string; attempt: number; delayMs: number; sectorId: string }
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
  const stop = await stopReason(deps, cfg, run, spec, stepOf(spec, stepId));
  if (stop) return pauseFor(deps, run, stop);
  if (run.status === "paused" || run.status === "queued")
    await deps.db
      .update(processRuns)
      .set({ status: "running", error: null, errorCode: null, startedAt: run.startedAt ?? deps.now() })
      .where(and(eq(processRuns.id, run.id), inArray(processRuns.status, ["paused", "queued"])));
  return { type: "exec", stepId, attempt, delayMs, sectorId: run.sectorId };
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
    if (isTerminal(run.status)) return { type: "end", status: run.status };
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
      const res = await settleWait(deps, run, spec, waiting);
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
  const policies = await policiesFor(deps.db, run, spec);
  const sim = simulateProcess({ spec, input: run.input, policies, trigger: run.trigger });
  const failedStep = sim.steps.find((s) => s.status === "failed");
  await finishRun(deps, run, sim.status, {
    output: { steps: sim.output },
    wouldDo: sim.wouldDo,
    ...(failedStep ? { errorCode: "process.step_failed", error: failedStep.error } : {}),
  });
}

/** The policy pages the spec's `business_ci` steps name, with their rules: the run's sector's or the workspace's. */
export async function policiesFor(
  db: Db,
  run: Pick<RunRow, "workspaceId" | "sectorId">,
  spec: ProcessSpec,
): Promise<BusinessCIPolicy[]> {
  const ids = [
    ...new Set(spec.steps.flatMap((s) => (s.kind === "business_ci" ? s.config.policyPageIds : []))),
  ];
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: knowledgePages.id, spec: knowledgePages.policySpec, sectorId: knowledgePages.sectorId })
    .from(knowledgePages)
    .where(
      and(
        eq(knowledgePages.workspaceId, run.workspaceId),
        inArray(knowledgePages.id, ids),
        eq(knowledgePages.docKind, "policy"),
        isNull(knowledgePages.deletedAt),
      ),
    );
  return rows
    .filter((r) => r.sectorId === null || r.sectorId === run.sectorId)
    .map((r) => ({ id: r.id, spec: r.spec ?? null }));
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
    let decisionItemId: string | null = null;
    let wait: ProcessWait;
    if (s.kind === "wait_decision") {
      const options = spec.edges
        .filter((e) => e.from === s.id && e.when !== undefined && e.when !== "timeout")
        .map((e) => e.when as string);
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
          allowFreeText: options.length === 0,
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
      .set({ status: "waiting", wait, waitUntil: until, startedAt: run.startedAt ?? at, updatedAt: at })
      .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])));
  });
}

async function decisionOf(db: Db, run: RunRow, id: string | null) {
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
      await db
        .update(processRunSteps)
        .set({ status: "pending" })
        .where(and(eq(processRunSteps.id, row.id), eq(processRunSteps.status, "waiting")));
      await resumeRunning(deps, run);
      return null;
    }
    await failStep(
      deps,
      run,
      row,
      new StepError("process.effect_rejected", "A person did not approve the action"),
    );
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
    await timeoutWait(deps, run, spec, row);
    return null;
  }

  if (step.kind === "wait_decision") {
    // The committed item, read every time the wait starts or resumes: a decision made before `recv`, or one whose
    // wake went to a workflow that forked since, still moves the run.
    const d = await decisionOf(db, run, row.decisionItemId);
    if (!d || d.status === "pending") {
      if (until !== null && now < until) return waitFor("decision");
      if (row.decisionItemId)
        await db
          .update(decisionItems)
          .set({ status: "expired", updatedAt: deps.now() })
          .where(and(eq(decisionItems.id, row.decisionItemId), eq(decisionItems.status, "pending")));
      // The person decided right at the deadline: their answer wins.
      const after = await decisionOf(db, run, row.decisionItemId);
      if (after && after.status !== "pending" && after.status !== "expired") return null;
      await timeoutWait(deps, run, spec, row);
      return null;
    }
    const outcome = d.status === "resolved" ? (d.resolution?.choice ?? "resolved") : d.status;
    await succeedWait(deps, run, row, { outcome, note: d.resolution?.note ?? null });
    return null;
  }

  await failStep(deps, run, row, new StepError("process.bad_wait", `A ${step.kind} step can't wait`));
  return null;
}

async function resumeRunning(deps: AppDeps, run: RunRow) {
  await deps.db
    .update(processRuns)
    .set({ status: "running", wait: null, waitUntil: null, updatedAt: deps.now() })
    .where(and(eq(processRuns.id, run.id), eq(processRuns.status, "waiting")));
}

async function succeedWait(deps: AppDeps, run: RunRow, row: StepRow, output: Record<string, unknown>) {
  const at = deps.now();
  await deps.db.transaction(async (tx) => {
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
  });
}

/** A deadline passed: a `timeout` edge takes it, otherwise the step fails. */
async function timeoutWait(deps: AppDeps, run: RunRow, spec: ProcessSpec, row: StepRow) {
  if (hasEdgeFor(spec, row.stepId, "timeout")) await succeedWait(deps, run, row, { outcome: "timeout" });
  else
    await failStep(deps, run, row, new StepError("process.wait_timeout", "The wait ran past its deadline"));
}

async function failStep(deps: AppDeps, run: RunRow, row: StepRow, err: unknown) {
  const at = deps.now();
  const code = err instanceof StepError ? err.code : "process.step_error";
  const retryable = err instanceof StepError ? err.retryable : true;
  await deps.db.transaction(async (tx) => {
    await tx
      .update(processRunSteps)
      .set({
        status: "failed",
        error: errorText(err),
        output: { errorCode: code, retryable },
        finishedAt: at,
      })
      .where(
        and(
          eq(processRunSteps.id, row.id),
          inArray(processRunSteps.status, ["pending", "running", "waiting"]),
        ),
      );
    await tx
      .update(processRuns)
      .set({ status: "running", wait: null, waitUntil: null, updatedAt: at })
      .where(and(eq(processRuns.id, run.id), eq(processRuns.status, "waiting")));
  });
}

// ---- exec ----

type ExecOutcome = "done" | "failed" | "gone" | "paused" | "waiting";

/**
 * Runs one attempt of an active step. It claims the attempt's row first and does nothing when the row already
 * settled, so a replay after a crash never runs a finished step again; the kill switch and the budget are checked
 * right before, inside the step.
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
  const ctxData = contextOf(step, run.input, outputsOf(latest));
  const at = deps.now();
  await db
    .insert(processRunSteps)
    .values({
      id: newId("pstep"),
      workspaceId: run.workspaceId,
      runId: run.id,
      stepId,
      attempt,
      kind: step.kind,
      status: "pending",
      input: ctxData,
    })
    .onConflictDoNothing();
  const row = await stepRow(db, run.id, stepId, attempt);
  if (!row) return "gone";
  if (row.status !== "pending" && row.status !== "running")
    return row.status === "waiting" ? "waiting" : "done";
  await db
    .update(processRunSteps)
    .set({ status: "running", startedAt: row.startedAt ?? at })
    .where(eq(processRunSteps.id, row.id));

  const controller = new AbortController();
  const limit = step.caps?.timeoutMs ?? spec.caps?.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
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
    signal: controller.signal,
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new StepError("process.step_timeout", `The step ran past ${limit} ms`, true));
      }, limit);
    });
    const result = await Promise.race([runKind(deps, cfg, run, spec, step, row, ctx), timeout]);
    if (result === "waiting" || result === "recorded") return result === "waiting" ? "waiting" : "done";
    await deps.db.transaction((tx) => writeSuccess(tx, deps, run, row, result));
    return "done";
  } catch (err) {
    if (!(err instanceof StepError)) log.warn("process.step_failed", { runId, stepId, attempt, err });
    await failStep(deps, run, row, err);
    return "failed";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type KindResult = (StepResult & { agentRunId?: string | null }) | "recorded" | "waiting";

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
        idempotencyKey: effectKeyOf(run, step, row),
      });
      if (res.agentRunId) await requireLinkedAgentRun(deps.db, run, res.agentRunId);
      return res;
    }
    case "business_ci": {
      const verdict = ex.businessCi
        ? await ex.businessCi.evaluate({
            ...ctx,
            action: step.config.action,
            policyPageIds: step.config.policyPageIds,
          })
        : businessCiVerdict(step, ctx, await policiesFor(deps.db, run, spec), runRisk(run.trigger));
      const out: StepResult = {
        output: { outcome: verdict.outcome, findings: verdict.findings },
        ...("costUsd" in verdict && typeof verdict.costUsd === "number" ? { costUsd: verdict.costUsd } : {}),
      };
      blockUnlessRouted(spec, step, verdict.outcome, "business_ci");
      return out;
    }
    case "debate_check": {
      if (!ex.debate) throw missing("debate runner");
      const res = await ex.debate.check({
        ...ctx,
        question: step.config.question,
        sectorIds: step.config.sectorIds ?? [],
      });
      blockUnlessRouted(spec, step, outcomeOf(res.output) ?? "approved", "debate");
      return res;
    }
    case "connector_action":
      return connectorEffect(deps, cfg, run, step, row, ctx);
    case "mutate_workspace":
      return workspaceEffect(deps, cfg, run, step, row, ctx);
    case "wait_decision":
    case "wait_duration":
    case "wait_event":
      throw new StepError("process.bad_step", "A wait does not execute");
  }
}

/** A check that didn't approve stops the run, unless the spec routes that outcome somewhere (`when: "blocked"`). */
function blockUnlessRouted(spec: ProcessSpec, step: ProcessStep, outcome: string, what: string) {
  if (outcome !== "approved" && !hasEdgeFor(spec, step.id, outcome))
    throw new StepError(`${what}.${outcome}`, `${step.title}: ${outcome}`);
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

const effectKeyOf = (run: RunRow, step: ProcessStep, row: StepRow) =>
  `process:${run.id}:${step.id}:${row.attempt}`;

/**
 * The gate on an effect: allow goes on; deny fails; ask turns the step into a `process_ask` approval and the run
 * waits. Returns true when the effect may run now.
 */
async function gateEffect(
  deps: AppDeps,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "connector_action" | "mutate_workspace" }>,
  row: StepRow,
): Promise<boolean> {
  const decision = gate(runRisk(run.trigger), effectCall(step));
  if (decision.kind === "allow") return true;
  if (decision.kind === "deny")
    throw new StepError("process.effect_denied", `The effect gate denies this action: ${decision.reason}`);
  if (row.decisionItemId) {
    const d = await decisionOf(deps.db, run, row.decisionItemId);
    if (
      d?.status === "resolved" &&
      d.resolution?.choice === "approve" &&
      d.payload.payloadHash === decision.payloadHash
    )
      return true;
    if (d?.status === "pending") return false;
    throw new StepError("process.effect_rejected", "A person did not approve the action");
  }
  const at = deps.now();
  await deps.db.transaction(async (tx) => {
    const { row: item } = await enqueueDecision(tx, {
      ...fromProcessAsk({
        workspaceId: run.workspaceId,
        sectorId: run.sectorId,
        processRunId: run.id,
        stepId: step.id,
        attempt: row.attempt,
        question: `Approve: ${step.title}`,
        options: ["approve", "reject"],
      }),
      effect: decision.effect,
      payload: {
        stepId: step.id,
        attempt: row.attempt,
        options: ["approve", "reject"],
        allowFreeText: false,
        payloadHash: decision.payloadHash,
        reason: decision.reason,
        preview: decision.preview,
      },
    });
    await tx
      .update(processRunSteps)
      .set({ status: "waiting", decisionItemId: item.id })
      .where(eq(processRunSteps.id, row.id));
    await tx
      .update(processRuns)
      .set({
        status: "waiting",
        wait: { kind: "decision", stepId: step.id, decisionItemId: item.id, until: null },
        waitUntil: null,
        updatedAt: at,
      })
      .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])));
  });
  return false;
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

/**
 * An outside call, at most once per step attempt: the key is claimed (committed) before the call and marked done
 * after. A key still `pending` on a replay means the call may have gone out before a crash: the step fails instead
 * of calling again.
 */
async function connectorEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "connector_action" }>,
  row: StepRow,
  ctx: StepContext,
): Promise<KindResult> {
  const port = cfg.executors.connector;
  if (!port) throw missing("connector runner");
  if (!(await gateEffect(deps, run, step, row))) return "waiting";
  const { db } = deps;
  const key = effectKeyOf(run, step, row);
  const tool = `${step.config.service}.${step.config.action}`;
  const [claimed] = await db
    .insert(effectKeys)
    .values({ key, workspaceId: run.workspaceId, tool, runId: run.id, status: "pending" })
    .onConflictDoNothing()
    .returning({ key: effectKeys.key });
  if (!claimed) {
    const [prior] = await db.select().from(effectKeys).where(eq(effectKeys.key, key));
    if (prior?.status === "done") return { output: fromKey(prior.output) };
    if (prior?.status === "failed")
      throw new StepError("process.effect_failed", prior.output?.content ?? "The action failed", true);
    throw new StepError(
      "process.effect_unknown",
      "The action may have gone out before a restart: check it before running the process again",
    );
  }
  let result: StepResult;
  try {
    result = await port.execute({
      ...ctx,
      service: step.config.service,
      action: step.config.action,
      effect: step.config.effect,
      input: step.config.input ?? {},
      idempotencyKey: key,
    });
  } catch (err) {
    await db
      .update(effectKeys)
      .set({ status: "failed", output: { content: errorText(err), isError: true } })
      .where(eq(effectKeys.key, key));
    throw new StepError("process.effect_failed", errorText(err), true);
  }
  await db.transaction(async (tx) => {
    await tx
      .update(effectKeys)
      .set({ status: "done", output: keyOutput(result.output) })
      .where(eq(effectKeys.key, key));
    await writeSuccess(tx, deps, run, row, result);
  });
  return "recorded";
}

/** A workspace write: the write, its key and the step's success commit together, so a replay finds it done. */
async function workspaceEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "mutate_workspace" }>,
  row: StepRow,
  ctx: StepContext,
): Promise<KindResult> {
  const port = cfg.executors.mutate;
  if (!port) throw missing("workspace writer");
  if (!(await gateEffect(deps, run, step, row))) return "waiting";
  const key = effectKeyOf(run, step, row);
  const tool = `workspace.${step.config.target}.${step.config.operation}`;
  await deps.db.transaction(async (tx) => {
    const [claimed] = await tx
      .insert(effectKeys)
      .values({ key, workspaceId: run.workspaceId, tool, runId: run.id, status: "pending" })
      .onConflictDoNothing()
      .returning({ key: effectKeys.key });
    let result: StepResult;
    if (claimed) {
      result = await port.apply(tx, {
        ...ctx,
        target: step.config.target,
        operation: step.config.operation,
        input: step.config.input ?? {},
        idempotencyKey: key,
      });
      await tx
        .update(effectKeys)
        .set({ status: "done", output: keyOutput(result.output) })
        .where(eq(effectKeys.key, key));
    } else {
      const [prior] = await tx.select().from(effectKeys).where(eq(effectKeys.key, key));
      result = { output: fromKey(prior?.output ?? null) };
    }
    await writeSuccess(tx, deps, run, row, result);
  });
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
  const [done] = await tx
    .update(processRunSteps)
    .set({
      status: "succeeded",
      output: result.output,
      costUsd: cost,
      finishedAt: deps.now(),
      ...(result.agentRunId ? { agentRunId: result.agentRunId } : {}),
    })
    .where(and(eq(processRunSteps.id, row.id), inArray(processRunSteps.status, ["pending", "running"])))
    .returning({ id: processRunSteps.id });
  if (done && cost > 0)
    await tx
      .update(processRuns)
      .set({ costUsd: sql`${processRuns.costUsd} + ${cost}` })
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
  const self = DBOS.workflowID ?? processWorkflowId(runId);
  for (;;) {
    const a = await DBOS.runStep(() => stepNext(core().getDeps(), core().cfg, runId), { name: "next" });
    if (a.type === "end") return a.status;
    if (a.type === "wait") {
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
    await handle.getResult();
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
export async function registerProcessQueue(stepsPerSector = DEFAULT_STEPS_PER_SECTOR) {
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

/** At most `n` active steps per sector at once; waits never take a slot. */
class SectorSlots {
  private active = new Map<string, number>();
  private queues = new Map<string, (() => void)[]>();
  constructor(private readonly n: number) {}
  async run<T>(sectorId: string, fn: () => Promise<T>): Promise<T> {
    if ((this.active.get(sectorId) ?? 0) >= this.n)
      await new Promise<void>((r) => this.queues.set(sectorId, [...(this.queues.get(sectorId) ?? []), r]));
    this.active.set(sectorId, (this.active.get(sectorId) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      this.active.set(sectorId, (this.active.get(sectorId) ?? 1) - 1);
      const [next, ...rest] = this.queues.get(sectorId) ?? [];
      this.queues.set(sectorId, rest);
      next?.();
    }
  }
  /** Active steps in the sector now. */
  busy(sectorId: string) {
    return this.active.get(sectorId) ?? 0;
  }
}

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
    this.cfg = {
      budget: opts.budget,
      executors: opts.executors ?? {},
      stepsPerSector: Math.max(1, opts.stepsPerSector ?? DEFAULT_STEPS_PER_SECTOR),
    };
    this.slots = new SectorSlots(this.cfg.stepsPerSector);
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
   * the motor here. `start()` calls it too, for the local loop.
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
    this.register();
    this.durable = canUseDurable(this.getDeps());
    if (this.durable) await registerProcessQueue(this.cfg.stepsPerSector);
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
    for (const l of this.loops.values()) l.box.poke();
    await Promise.allSettled([...this.loops.values()].map((l) => l.done));
    // DBOS may still run a step until it shuts down: the binding stays until another motor takes it.
    if (!this.durable) {
      this.unbind?.();
      this.unbind = null;
    }
  }

  // ---- launching ----

  async launch(input: ProcessLaunchInput): Promise<ProcessLaunchResult> {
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
      if (sectorStopped(sector)) return { ok: false, reason: "sector_paused" };
      if (process.status === "paused") return { ok: false, reason: "process_paused" };
      if (process.version === null) return { ok: false, reason: "not_published" };
      const version = await versionOf(tx, input.workspaceId, process.id, process.version);
      const spec = version ? validateProcessSpec(version.spec) : null;
      if (!spec?.ok) return { ok: false, reason: "not_published" };
      const check = await this.cfg.budget.check({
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
      await insertDomainEvent(tx, runEvent(row, RUN_EVENT.started));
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
    if (topic === "event") await this.recordEvent(runId, payload);
    await this.poke(runId);
  }

  /** Records a domain event on the run's waiting `wait_event` step, when it is the event the step waits for. */
  private async recordEvent(runId: string, payload: Record<string, unknown>): Promise<boolean> {
    const deps = this.getDeps();
    const run = await runById(deps.db, runId);
    if (run?.status !== "waiting" || run.wait?.kind !== "event") return false;
    const spec = await pinnedSpec(deps.db, run);
    const step = spec ? stepOf(spec, run.wait.stepId) : null;
    if (step?.kind !== "wait_event" || payload.eventType !== step.config.event) return false;
    const data = (payload.payload ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(step.config.match ?? {})) if (data[k] !== v) return false;
    const latest = (await latestSteps(deps.db, run)).get(step.id);
    if (latest?.status !== "waiting") return false;
    const [done] = await deps.db
      .update(processRunSteps)
      .set({ output: { event: { id: payload.eventId ?? null, type: payload.eventType, payload: data } } })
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

  /** Sends the run a wake on the topic it waits on. */
  private async poke(runId: string) {
    if (this.stopped || !this.started) return;
    if (!this.durable) {
      this.loop(runId);
      return;
    }
    const run = await runById(this.getDeps().db, runId);
    if (!run?.workflowId) return;
    const topic = run.wait?.kind === "decision" ? "decision" : "wake";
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
    await this.poke(row.id).catch((err) => log.error("process.wake_failed", { runId: row.id, err }));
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

  /** Wakes the process's paused runs after its sector or the process itself resumed. */
  async resumePaused(workspaceId: string, processId: string): Promise<void> {
    const paused = await this.getDeps()
      .db.select({ id: processRuns.id })
      .from(processRuns)
      .where(
        and(
          eq(processRuns.workspaceId, workspaceId),
          eq(processRuns.processId, processId),
          eq(processRuns.status, "paused"),
        ),
      );
    for (const r of paused) await this.poke(r.id);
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

  private async ensure(row: RunRow): Promise<string | null> {
    if (!isDurableActive()) return null;
    const deps = this.getDeps();
    const version = durableVersion();
    const current = row.workflowId ?? processWorkflowId(row.id);
    const status = await DBOS.getWorkflowStatus(current);
    if (!status) {
      await DBOS.startWorkflow(registerProcessWorkflow(), { workflowID: current })(row.id);
      if (!row.workflowId)
        await deps.db.update(processRuns).set({ workflowId: current }).where(eq(processRuns.id, row.id));
      return current;
    }
    if (status.status === "PENDING" || status.status === "ENQUEUED") {
      if (status.applicationVersion === version) return current;
      await DBOS.cancelWorkflow(current);
    }
    const fork = Number(/:f(\d+)$/.exec(current)?.[1] ?? 0) + 1;
    const id = processWorkflowId(row.id, fork);
    await DBOS.forkWorkflow(current, 0, {
      newWorkflowID: id,
      ...(version ? { applicationVersion: version } : {}),
    });
    await deps.db.update(processRuns).set({ workflowId: id }).where(eq(processRuns.id, row.id));
    log.info("process.workflow_forked", { runId: row.id, from: current, to: id, status: status.status });
    return id;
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
        await box.sleep(a.ms);
        continue;
      }
      if (a.delayMs > 0) await box.sleep(a.delayMs);
      if (this.stopped) return;
      const exec = a;
      this.inflight++;
      try {
        await this.slots.run(exec.sectorId, () =>
          stepExecute(this.getDeps(), this.cfg, runId, exec.stepId, exec.attempt),
        );
      } finally {
        this.inflight--;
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

/**
 * The bus subscriber that hands domain events to the runs waiting for them (`wait_event`). Only trusted events: a
 * customer's message never moves a run that didn't come from the desk.
 */
export function processEventWaits(motor: ProcessMotor, db: () => Db): Subscriber {
  return {
    name: "process.event_waits",
    async handle(event) {
      const waiting = await db()
        .select({ id: processRuns.id })
        .from(processRuns)
        .where(
          and(
            eq(processRuns.workspaceId, event.workspaceId),
            eq(processRuns.status, "waiting"),
            sql`${processRuns.wait}->>'kind' = 'event'`,
            sql`${processRuns.wait}->>'eventType' = ${event.type}`,
          ),
        );
      for (const run of waiting)
        await motor.wake(run.id, "event", {
          eventId: event.id,
          eventType: event.type,
          payload: event.payload,
        });
    },
  };
}
