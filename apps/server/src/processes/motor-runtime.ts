import { DBOS } from "@dbos-inc/dbos-sdk";
import type {
  ActorRef,
  ProcessLaunchInput,
  ProcessLaunchPort,
  ProcessLaunchResult,
  ProcessRunRef,
} from "@vanr/contract";
import { validateProcessSpec } from "@vanr/core/process-spec";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray, isNull, notInArray, type SQL, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { pgCode } from "../db-errors";
import { DeskIntentClaimedError } from "../desk/intent-queries";
import {
  canUseDurable,
  durableVersion,
  findLatestWorkflow,
  isDurableActive,
  trackDurableWorkflow,
} from "../durable";
import type { BusEvent, WakeTarget } from "../events/bus";
import { conflict } from "../http";
import { log } from "../logger";
import { sectorStopped } from "../sectors";
import { stepExecute } from "./motor-exec";
import { stepNext } from "./motor-next";
import {
  ACTIVE,
  type ExecOutcome,
  estimateUsd,
  isTerminal,
  MAX_SECTOR_CONCURRENCY,
  type MotorAction,
  type MotorConfig,
  PROCESS_QUEUE,
  type ProcessMotorOptions,
  processWorkflowId,
  type RunRow,
  runIdOfWorkflow,
  stepOf,
  TERMINAL,
} from "./motor-ports";
import { finishRun, latestSteps, pinnedSpec, RUN_EVENT, runById, runEvent, sectorCapFor } from "./motor-read";
import { Mailbox, SectorSlots } from "./motor-slots";
import { stillManages, type Tx, versionOf } from "./service";

const { deskIntents, processes, processRuns, processRunSteps, sectors } = schema;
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

  motorConfig(): MotorConfig {
    return this.cfg;
  }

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
    if (!this.durable) {
      this.unbind?.();
      this.unbind = null;
    }
  }

  async launch(
    input: ProcessLaunchInput & {
      authorize?: { userId: string };
      deskIntentClaim?: { intentId: string; claimToken: string };
    },
  ): Promise<ProcessLaunchResult> {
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
      if (input.deskIntentClaim) {
        const [claimedIntent] = await tx
          .select({
            status: deskIntents.status,
            claimToken: deskIntents.claimToken,
            leaseLive: sql<boolean>`(${deskIntents.leaseUntil} is not null and ${deskIntents.leaseUntil} > clock_timestamp())`,
          })
          .from(deskIntents)
          .where(
            and(
              eq(deskIntents.workspaceId, input.workspaceId),
              eq(deskIntents.id, input.deskIntentClaim.intentId),
            ),
          )
          .for("update");
        if (
          claimedIntent?.status !== "requested" ||
          claimedIntent.claimToken !== input.deskIntentClaim.claimToken ||
          !claimedIntent.leaseLive
        ) {
          throw new DeskIntentClaimedError(input.deskIntentClaim.intentId);
        }
      }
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
      if (input.deskIntentClaim) {
        await tx
          .update(deskIntents)
          .set({
            status: "started",
            processRunId: row.id,
            claimToken: null,
            leaseUntil: null,
            updatedAt: at,
          })
          .where(
            and(
              eq(deskIntents.workspaceId, input.workspaceId),
              eq(deskIntents.id, input.deskIntentClaim.intentId),
              eq(deskIntents.status, "requested"),
              eq(deskIntents.claimToken, input.deskIntentClaim.claimToken),
            ),
          );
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
