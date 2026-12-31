import type {
  AiLane,
  AiRoute,
  ExecutionMode,
  ExecutionPurpose,
  HarnessExecutor,
  InferenceFailureClass,
  SectorExecutionProfile,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, isNull } from "drizzle-orm";
import type { AgentRow } from "../agents";
import { canUseAiExecutionAccount, listEligibleAccountsForPurpose } from "../runners/ai-accounts";
import { RunnerCallError } from "../runners/hub";
import {
  canUsePlan,
  EXECUTOR_NAME,
  executorProblem,
  type RunHarness,
  runHarnessFor,
  type UnavailableCode,
} from "../runners/plans";
import type { RunnerRow } from "../runners/runners";
import { classifyHarnessFailure, HarnessError, stripRunnerToolsForPrincipal } from "./remote-harness";
import { RunCanceled, type RuntimeHost } from "./state";

const { inferenceAttempts, inferenceRequests, runners } = schema;

export { stripRunnerToolsForPrincipal };

export const isFailureRetryable = (failureClass: InferenceFailureClass): boolean =>
  failureClass === "not_started" || failureClass === "refused";

export function classifyInferenceError(err: unknown): {
  failureClass: InferenceFailureClass;
  errorCode: string;
  errorMessage: string;
} {
  if (err instanceof HarnessError) {
    const failureClass = !err.reached && isFailureRetryable(err.failureClass) ? err.failureClass : "unknown";
    return { failureClass, errorCode: `harness.${err.code}`, errorMessage: err.message };
  }
  if (err instanceof RunnerCallError) {
    return { failureClass: "unknown", errorCode: err.code, errorMessage: err.message };
  }
  if (err instanceof Error) {
    const raw = (err as { code?: unknown }).code;
    return {
      failureClass: "unknown",
      errorCode: typeof raw === "string" ? raw : err.name || "error",
      errorMessage: err.message,
    };
  }
  return { failureClass: "unknown", errorCode: "unknown", errorMessage: String(err) };
}

const isCanceledError = (err: unknown, signal?: AbortSignal) =>
  Boolean(signal?.aborted) ||
  err instanceof RunCanceled ||
  (err instanceof RunnerCallError && err.code === "canceled");

const trimCode = (code: string) => code.slice(0, 128);
const trimMessage = (message: string) => message.slice(0, 2000);

export interface ResolveRouteInput {
  workspaceId: string;
  purpose: ExecutionPurpose;
  sectorId: string | null;
  actorUserId: string | null;
  mode?: ExecutionMode;
  isPrivateDm?: boolean;
  allowPaidFallback?: boolean;
  sectorProfile?: SectorExecutionProfile | null;
  agent?: AgentRow | null;
  explicitRoute?: AiRoute | null;
  preferredModel?: string | null;
  hasApiCandidate?: boolean;
}

export type RemoteRunHarness = Extract<RunHarness, { kind: "remote" }> & { isSharedAccount: boolean };

export interface ResolvedLane {
  lane: AiLane;
  laneIndex: number;
  accountId: string | null;
  isSharedAccount: boolean;
  runner: RunnerRow | null;
  executor: HarnessExecutor | null;
  credentialId: string | null;
  remote: RemoteRunHarness | null;
}

export interface ExecuteInferenceInput<T> {
  workspaceId: string;
  route: AiRoute;
  mode: ExecutionMode;
  actorUserId: string | null;
  agent?: AgentRow | null;
  runId?: string | null;
  processRunId?: string | null;
  isPrivateDm?: boolean;
  signal?: AbortSignal;
  runLane: (resolved: ResolvedLane) => Promise<T>;
}

export type InferenceFailure = {
  ok: false;
  requestId: string;
  failureClass: InferenceFailureClass;
  errorCode: string;
  errorMessage: string;
  paidFallbackBlocked: boolean;
  canceled?: boolean;
  error: unknown;
};

export type InferenceExecutionResult<T> =
  | { ok: true; value: T; requestId: string; attemptNumber: number; lane: AiLane }
  | InferenceFailure;

export interface AgentLoopPort {
  complete<T>(input: Omit<ExecuteInferenceInput<T>, "mode">): Promise<InferenceExecutionResult<T>>;
  runServerManagedLoop<T>(
    input: Omit<ExecuteInferenceInput<T>, "mode">,
  ): Promise<InferenceExecutionResult<T>>;
  runHarnessManagedLoop<T>(
    input: Omit<ExecuteInferenceInput<T>, "mode">,
  ): Promise<InferenceExecutionResult<T>>;
}

export type OpenRunSessionInput = Omit<ExecuteInferenceInput<never>, "runLane">;

export interface RunInferenceSession {
  readonly requestId: string;
  readonly route: AiRoute;
  current: ResolvedLane;
  readonly attemptNumber: number;
  readonly paidFallbackBlocked: boolean;
  beginNextAttempt(): Promise<void>;
  completeCurrent(): Promise<void>;
  cancelCurrent(errorMessage?: string): Promise<void>;
  failover(err: unknown, signal?: AbortSignal): Promise<ResolvedLane | null>;
  closeCompleted(): Promise<void>;
  closeFailed(failureClass: InferenceFailureClass, errorCode: string, errorMessage: string): Promise<void>;
  closeIfOpen(
    status: "completed" | "failed" | "canceled",
    failureClass: InferenceFailureClass | null,
    errorCode: string | null,
    errorMessage: string | null,
  ): Promise<void>;
  lastFailure(): InferenceFailure | null;
}

interface FailureRecord {
  failureClass: InferenceFailureClass;
  errorCode: string;
  errorMessage: string;
  error: unknown;
}

interface AttemptState {
  requestId: string;
  workspaceId: string;
  route: AiRoute;
  actorUserId: string | null;
  agent: AgentRow | null;
  isPrivateDm: boolean;
  attemptNumber: number;
  attemptedHarness: boolean;
  paidFallbackBlocked: boolean;
  lastFailure: FailureRecord | null;
  currentAttemptId: string | null;
  requestClosed: boolean;
}

const makeCanceledRec = (error: unknown, errorMessage = "Canceled"): FailureRecord => ({
  failureClass: "unknown",
  errorCode: "canceled",
  errorMessage,
  error,
});

const toFailure = (state: AttemptState, rec: FailureRecord, canceled = false): InferenceFailure => ({
  ok: false,
  requestId: state.requestId,
  failureClass: rec.failureClass,
  errorCode: rec.errorCode,
  errorMessage: rec.errorMessage,
  paidFallbackBlocked: canceled ? false : state.paidFallbackBlocked,
  ...(canceled ? { canceled: true } : {}),
  error: rec.error,
});

const emptyFailure = (state: AttemptState): FailureRecord => {
  const errorMessage = state.paidFallbackBlocked
    ? "Paid API fallback is disabled for this route"
    : "No eligible execution lane available";
  return {
    failureClass: "refused",
    errorCode: state.paidFallbackBlocked ? "paid_fallback_blocked" : "no_eligible_lane",
    errorMessage,
    error: new Error(errorMessage),
  };
};

export class InferenceService implements AgentLoopPort {
  constructor(private readonly host: RuntimeHost) {}

  async resolveRoute(input: ResolveRouteInput): Promise<AiRoute> {
    if (input.explicitRoute) {
      const lanes = [...input.explicitRoute.lanes].sort((a, b) => a.priority - b.priority);
      return { ...input.explicitRoute, lanes: lanes.map((l) => ({ ...l })) };
    }
    const mode = input.mode ?? "completion";
    const eligible = await listEligibleAccountsForPurpose(this.host.deps.db, {
      workspaceId: input.workspaceId,
      purpose: input.purpose,
      sectorId: input.sectorId,
      actorUserId: input.actorUserId,
    });
    const allowed = eligible.filter(
      ({ account }) =>
        account.sharing !== "personal" || (input.purpose === "principal" && input.isPrivateDm === true),
    );
    const effort = input.sectorProfile?.effort ?? null;
    const preferredHarness: AiLane[] = [];
    const otherHarness: AiLane[] = [];
    const preferredApi: AiLane[] = [];
    const otherApi: AiLane[] = [];
    const seenHarness = new Set<string>();
    for (const { account } of allowed) {
      const model = input.preferredModel ?? account.model ?? input.sectorProfile?.model ?? null;
      if (account.kind === "runner_harness" && account.runnerId && account.executor) {
        seenHarness.add(`${account.runnerId}:${account.executor}`);
        const lane: AiLane = {
          kind: "harness",
          mode,
          accountId: account.id,
          runnerId: account.runnerId,
          executor: account.executor,
          model,
          effort,
          priority: 0,
        };
        (input.sectorProfile?.runnerId === account.runnerId ? preferredHarness : otherHarness).push(lane);
      } else if (account.kind === "api_credential" && account.credentialId) {
        const lane: AiLane = {
          kind: "api",
          mode,
          accountId: account.id,
          credentialId: account.credentialId,
          model,
          effort,
          priority: 0,
        };
        (input.sectorProfile?.credentialId === account.credentialId ? preferredApi : otherApi).push(lane);
      }
    }
    const legacyHarness: AiLane[] = [];
    let personalPlanBlocked = false;
    if (
      input.agent &&
      input.agent.harnessKind !== "model" &&
      !seenHarness.has(`${input.agent.environmentId ?? ""}:${input.agent.harnessKind}`)
    ) {
      const legacy = await runHarnessFor(this.host.deps, input.agent, input.actorUserId, {
        isPrivateDm: input.isPrivateDm,
      });
      if (legacy.kind === "remote") {
        legacyHarness.push({
          kind: "harness",
          mode,
          accountId: legacy.accountId ?? null,
          runnerId: legacy.runner.id,
          executor: legacy.executor,
          model: input.preferredModel ?? legacy.model ?? input.sectorProfile?.model ?? null,
          effort: legacy.effort ?? effort,
          priority: 0,
        });
      } else if (legacy.kind === "unavailable") {
        if (legacy.code === "personal_plan" && preferredHarness.length + otherHarness.length === 0) {
          personalPlanBlocked = true;
        }
        legacyHarness.push({
          kind: "harness",
          mode,
          accountId: null,
          runnerId: legacy.runner?.id ?? null,
          executor: legacy.executor,
          model: input.preferredModel ?? input.agent.harnessModel ?? input.sectorProfile?.model ?? null,
          effort,
          priority: 0,
        });
      }
    }
    const harnessLanes = [...preferredHarness, ...otherHarness, ...legacyHarness];
    const hasHarness = harnessLanes.length > 0;
    const allowPaidFallback = personalPlanBlocked
      ? false
      : hasHarness
        ? (input.allowPaidFallback ?? false)
        : (input.allowPaidFallback ?? true);
    const apiLanes = [...preferredApi, ...otherApi];
    if ((!hasHarness || allowPaidFallback) && input.hasApiCandidate !== false) {
      apiLanes.push({
        kind: "api",
        mode,
        accountId: null,
        credentialId: input.sectorProfile?.credentialId ?? input.agent?.credentialId ?? null,
        model: input.preferredModel ?? input.sectorProfile?.model ?? input.agent?.model ?? null,
        effort,
        priority: 0,
      });
    }
    return {
      allowPaidFallback,
      purpose: input.purpose,
      sectorId: input.sectorId,
      lanes: [...harnessLanes, ...apiLanes].map((lane, index) => ({ ...lane, priority: index * 10 })),
    };
  }

  complete<T>(input: Omit<ExecuteInferenceInput<T>, "mode">): Promise<InferenceExecutionResult<T>> {
    return this.execute({ ...input, mode: "completion" });
  }

  runServerManagedLoop<T>(
    input: Omit<ExecuteInferenceInput<T>, "mode">,
  ): Promise<InferenceExecutionResult<T>> {
    return this.execute({ ...input, mode: "server_managed_loop" });
  }

  runHarnessManagedLoop<T>(
    input: Omit<ExecuteInferenceInput<T>, "mode">,
  ): Promise<InferenceExecutionResult<T>> {
    return this.execute({ ...input, mode: "harness_managed_loop" });
  }

  async execute<T>(input: ExecuteInferenceInput<T>): Promise<InferenceExecutionResult<T>> {
    const opened = await this.openSessionInternal(input);
    if (!opened.ok) return opened.failure;
    const { session } = opened;
    for (;;) {
      const current = session.current;
      const attemptNumber = session.attemptNumber;
      try {
        const value = await input.runLane(current);
        await session.closeCompleted();
        return { ok: true, value, requestId: session.requestId, attemptNumber, lane: current.lane };
      } catch (err) {
        if (await session.failover(err, input.signal)) continue;
        return (
          session.lastFailure() ?? {
            ok: false,
            requestId: session.requestId,
            failureClass: "unknown",
            errorCode: "failed",
            errorMessage: err instanceof Error ? err.message : String(err),
            paidFallbackBlocked: session.paidFallbackBlocked,
            error: err,
          }
        );
      }
    }
  }

  async openRunSession(input: OpenRunSessionInput): Promise<RunInferenceSession> {
    const opened = await this.openSessionInternal(input);
    if (!opened.ok) throw opened.failure.error;
    return opened.session;
  }

  private async openSessionInternal(
    input: OpenRunSessionInput,
  ): Promise<{ ok: true; session: RunInferenceSession } | { ok: false; failure: InferenceFailure }> {
    const lanes = [...input.route.lanes].sort((a, b) => a.priority - b.priority);
    const now = this.host.deps.now();
    const requestId = newId("ir");
    await this.host.deps.db.insert(inferenceRequests).values({
      id: requestId,
      workspaceId: input.workspaceId,
      purpose: input.route.purpose,
      mode: input.mode,
      sectorId: input.route.sectorId,
      actorUserId: input.actorUserId,
      agentId: input.agent?.id ?? null,
      runId: input.runId ?? null,
      processRunId: input.processRunId ?? null,
      status: "running",
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const state: AttemptState = {
      requestId,
      workspaceId: input.workspaceId,
      route: input.route,
      actorUserId: input.actorUserId,
      agent: input.agent ?? null,
      isPrivateDm: input.isPrivateDm === true,
      attemptNumber: 0,
      attemptedHarness: false,
      paidFallbackBlocked: false,
      lastFailure: null,
      currentAttemptId: null,
      requestClosed: false,
    };
    const closeFailedReq = (rec: FailureRecord) =>
      this.finishRequest(state, "failed", rec.failureClass, rec.errorCode, rec.errorMessage, null);
    const cancelReq = async (err: unknown, message = "Canceled") => {
      const rec = makeCanceledRec(err, message);
      await this.finishRequest(state, "canceled", null, "canceled", message, null);
      return toFailure(state, rec, true);
    };
    if (input.signal?.aborted) return { ok: false, failure: await cancelReq(new RunCanceled()) };
    const picked = await this.selectNextEligibleLane(state, lanes, 0, input.signal);
    if (!picked) {
      if (input.signal?.aborted) return { ok: false, failure: await cancelReq(new RunCanceled()) };
      const rec = state.lastFailure ?? emptyFailure(state);
      await closeFailedReq(rec);
      return { ok: false, failure: toFailure(state, rec) };
    }
    await this.startAttempt(state, picked);
    let lastClosedFailure: InferenceFailure | null = null;
    const svc = this;
    const session: RunInferenceSession = {
      requestId,
      route: input.route,
      current: picked,
      get attemptNumber() {
        return state.attemptNumber;
      },
      get paidFallbackBlocked() {
        return state.paidFallbackBlocked;
      },
      lastFailure: () => lastClosedFailure,
      async beginNextAttempt() {
        if (!state.requestClosed && state.currentAttemptId === null) {
          await svc.startAttempt(state, session.current);
        }
      },
      completeCurrent: () => svc.finishAttempt(state, "completed", null, null, null),
      async cancelCurrent(message = "Canceled") {
        await svc.finishAttempt(state, "canceled", null, "canceled", message);
        lastClosedFailure = await cancelReq(new RunCanceled(), message);
      },
      async failover(err, signal) {
        if (state.requestClosed) return null;
        if (isCanceledError(err, signal)) {
          const message = err instanceof Error ? err.message : "Canceled";
          await svc.finishAttempt(state, "canceled", null, "canceled", message);
          lastClosedFailure = await cancelReq(err, message);
          return null;
        }
        const rec: FailureRecord = { ...classifyInferenceError(err), error: err };
        await svc.finishAttempt(state, "failed", rec.failureClass, rec.errorCode, rec.errorMessage);
        state.lastFailure = rec;
        if (!isFailureRetryable(rec.failureClass)) {
          const closed = { ...rec, failureClass: "unknown" as const };
          lastClosedFailure = toFailure(state, closed);
          await closeFailedReq(closed);
          return null;
        }
        const next = await svc.selectNextEligibleLane(state, lanes, session.current.laneIndex + 1, signal);
        if (!next) {
          if (signal?.aborted) {
            lastClosedFailure = await cancelReq(err);
            return null;
          }
          const finalRec = state.lastFailure ?? rec;
          lastClosedFailure = toFailure(state, finalRec);
          await closeFailedReq(finalRec);
          return null;
        }
        session.current = next;
        await svc.startAttempt(state, next);
        return next;
      },
      async closeCompleted() {
        await svc.finishAttempt(state, "completed", null, null, null);
        await svc.finishRequest(state, "completed", null, null, null, session.current.accountId);
      },
      async closeFailed(failureClass, errorCode, errorMessage) {
        await svc.finishAttempt(state, "failed", failureClass, errorCode, errorMessage);
        await svc.finishRequest(state, "failed", failureClass, errorCode, errorMessage, null);
      },
      async closeIfOpen(status, failureClass, errorCode, errorMessage) {
        if (state.requestClosed) return;
        await svc.finishAttempt(state, status, failureClass, errorCode, errorMessage);
        await svc.finishRequest(
          state,
          status,
          failureClass,
          errorCode,
          errorMessage,
          status === "completed" ? session.current.accountId : null,
        );
      },
    };
    return { ok: true, session };
  }

  private async selectNextEligibleLane(
    state: AttemptState,
    lanes: readonly AiLane[],
    startIndex: number,
    signal?: AbortSignal,
  ): Promise<ResolvedLane | null> {
    for (let i = startIndex; i < lanes.length; i++) {
      if (signal?.aborted) return null;
      const lane = lanes[i];
      if (!lane) continue;
      if (lane.kind === "api" && state.attemptedHarness && !state.route.allowPaidFallback) {
        state.paidFallbackBlocked = true;
        continue;
      }
      const checked = await this.validateAndPreflightLane(state, lane, i);
      if (checked) return checked;
    }
    return null;
  }

  private async validateAndPreflightLane(
    state: AttemptState,
    lane: AiLane,
    laneIndex: number,
  ): Promise<ResolvedLane | null> {
    const db = this.host.deps.db;
    const refuse = async (accountId: string | null, code: string, message: string) => {
      if (lane.kind === "harness") state.attemptedHarness = true;
      await this.recordFailure(state, lane, accountId, null, "refused", code, message, new Error(message));
      return null;
    };
    let accountId: string | null = null;
    let isSharedAccount = false;
    let runnerId = lane.runnerId ?? null;
    let executor = lane.executor ?? null;
    let credentialId = lane.credentialId ?? null;
    if (lane.accountId) {
      const access = await canUseAiExecutionAccount(db, {
        workspaceId: state.workspaceId,
        accountId: lane.accountId,
        purpose: state.route.purpose,
        sectorId: state.route.sectorId,
        actorUserId: state.actorUserId,
      });
      if (!access.ok) {
        const dbAccountId = access.reason === "not_found" ? null : lane.accountId;
        return refuse(dbAccountId, access.reason, `Account access refused: ${access.reason}`);
      }
      const { account } = access;
      if (account.sharing === "personal" && (state.route.purpose !== "principal" || !state.isPrivateDm)) {
        return refuse(
          account.id,
          "personal_purpose_forbidden",
          "Personal accounts are only permitted for Principal in the owner's private DM",
        );
      }
      const expectedKind = lane.kind === "harness" ? "runner_harness" : "api_credential";
      if (account.kind !== expectedKind) {
        return refuse(account.id, "account_kind_mismatch", "Account kind does not match route lane");
      }
      if (lane.kind === "harness") {
        if (
          (lane.runnerId && lane.runnerId !== account.runnerId) ||
          (lane.executor && lane.executor !== account.executor)
        ) {
          return refuse(account.id, "account_binding_mismatch", "Harness lane binding mismatch");
        }
        runnerId = account.runnerId;
        executor = account.executor;
      } else {
        if (lane.credentialId && lane.credentialId !== account.credentialId) {
          return refuse(account.id, "account_binding_mismatch", "API lane binding mismatch");
        }
        credentialId = account.credentialId;
      }
      accountId = account.id;
      isSharedAccount = account.sharing === "workspace";
    }
    if (lane.kind !== "harness") {
      return {
        lane,
        laneIndex,
        accountId,
        isSharedAccount,
        runner: null,
        executor: null,
        credentialId,
        remote: null,
      };
    }
    state.attemptedHarness = true;
    const fail = async (code: UnavailableCode, message: string, dbRunnerId: string | null) => {
      const failureClass = classifyHarnessFailure(code, false);
      const err = new HarnessError(code, message, executor ?? "claude_code", runnerId, {
        reached: false,
        failureClass,
      });
      await this.recordFailure(
        state,
        lane,
        accountId,
        dbRunnerId,
        failureClass,
        `harness.${code}`,
        message,
        err,
      );
      return null;
    };
    if (!runnerId || !executor) return fail("no_environment", "No runner configured for this lane", null);
    const [runner] = await db
      .select()
      .from(runners)
      .where(
        and(
          eq(runners.id, runnerId),
          eq(runners.workspaceId, state.workspaceId),
          isNull(runners.removedAt),
          isNull(runners.revokedAt),
        ),
      );
    const label = EXECUTOR_NAME[executor];
    if (!runner) return fail("no_environment", `${label} runner is unavailable`, null);
    if (!accountId) {
      const isPrimary = state.route.purpose === "principal" || Boolean(state.agent?.isPrimary);
      if (!canUsePlan(state.actorUserId, runner, { isPrimary, isPrivateDm: state.isPrivateDm })) {
        return fail("personal_plan", `${label} is not available (personal_plan)`, runner.id);
      }
    }
    if (!this.host.deps.runners.isOnline(runner.id)) {
      return fail("offline", `${label} is not available (offline)`, runner.id);
    }
    if (runner.paused) return fail("paused", `${label} is not available (paused)`, runner.id);
    const problem = executorProblem(runner, executor, (f) => this.host.deps.runners.has(runner.id, f));
    if (problem) return fail(problem, `${label} is not available (${problem})`, runner.id);
    return {
      lane,
      laneIndex,
      accountId,
      isSharedAccount,
      runner,
      executor,
      credentialId: null,
      remote: {
        kind: "remote",
        executor,
        runner,
        model: lane.model ?? null,
        accountId,
        effort: lane.effort ?? null,
        isSharedAccount,
      },
    };
  }

  private async recordFailure(
    state: AttemptState,
    lane: AiLane,
    accountId: string | null,
    runnerId: string | null,
    failureClass: InferenceFailureClass,
    errorCode: string,
    errorMessage: string,
    error: unknown,
  ): Promise<void> {
    const at = this.host.deps.now();
    state.attemptNumber += 1;
    await this.host.deps.db.insert(inferenceAttempts).values({
      id: newId("ia"),
      workspaceId: state.workspaceId,
      requestId: state.requestId,
      attemptNumber: state.attemptNumber,
      laneKind: lane.kind,
      accountId,
      runnerId,
      executor: lane.kind === "harness" ? (lane.executor ?? null) : null,
      model: lane.model ?? null,
      status: "failed",
      failureClass,
      errorCode: trimCode(errorCode),
      errorMessage: trimMessage(errorMessage),
      startedAt: at,
      finishedAt: at,
      createdAt: at,
    });
    state.lastFailure = { failureClass, errorCode, errorMessage, error };
  }

  private async startAttempt(state: AttemptState, picked: ResolvedLane): Promise<number> {
    const at = this.host.deps.now();
    const id = newId("ia");
    state.attemptNumber += 1;
    state.currentAttemptId = id;
    await this.host.deps.db.insert(inferenceAttempts).values({
      id,
      workspaceId: state.workspaceId,
      requestId: state.requestId,
      attemptNumber: state.attemptNumber,
      laneKind: picked.lane.kind,
      accountId: picked.accountId,
      runnerId: picked.runner?.id ?? null,
      executor: picked.executor,
      model: picked.lane.model ?? null,
      status: "running",
      startedAt: at,
      createdAt: at,
    });
    return state.attemptNumber;
  }

  private async finishAttempt(
    state: AttemptState,
    status: "completed" | "failed" | "canceled",
    failureClass: InferenceFailureClass | null,
    errorCode: string | null,
    errorMessage: string | null,
  ): Promise<void> {
    const attemptId = state.currentAttemptId;
    if (!attemptId) return;
    state.currentAttemptId = null;
    await this.host.deps.db
      .update(inferenceAttempts)
      .set({
        status,
        failureClass,
        errorCode: errorCode === null ? null : trimCode(errorCode),
        errorMessage: errorMessage === null ? null : trimMessage(errorMessage),
        finishedAt: this.host.deps.now(),
      })
      .where(eq(inferenceAttempts.id, attemptId));
  }

  private async finishRequest(
    state: AttemptState,
    status: "completed" | "failed" | "canceled",
    failureClass: InferenceFailureClass | null,
    errorCode: string | null,
    errorMessage: string | null,
    selectedAccountId: string | null,
  ): Promise<void> {
    if (state.requestClosed) return;
    state.requestClosed = true;
    const at = this.host.deps.now();
    await this.host.deps.db
      .update(inferenceRequests)
      .set({
        status,
        selectedAccountId,
        failureClass,
        errorCode: errorCode === null ? null : trimCode(errorCode),
        errorMessage: errorMessage === null ? null : trimMessage(errorMessage),
        finishedAt: at,
        updatedAt: at,
      })
      .where(eq(inferenceRequests.id, state.requestId));
  }
}

export const createInferenceService = (host: RuntimeHost): InferenceService => new InferenceService(host);
