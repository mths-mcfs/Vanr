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
  hasManagedAccountBinding,
  type RunHarness,
  runHarnessFor,
  type UnavailableCode,
} from "../runners/plans";
import type { RunnerRow } from "../runners/runners";
import { classifyHarnessFailure, HarnessError, stripRunnerToolsForPrincipal } from "./remote-harness";
import { RunCanceled, type RuntimeHost } from "./state";

const { inferenceAttempts, inferenceRequests, runners } = schema;

export { stripRunnerToolsForPrincipal };

export const isFailureRetryable = (c: InferenceFailureClass): boolean =>
  c === "not_started" || c === "refused";

export class RefusedBeforeDispatchError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RefusedBeforeDispatchError";
  }
}

export function classifyInferenceError(err: unknown): {
  failureClass: InferenceFailureClass;
  errorCode: string;
  errorMessage: string;
} {
  if (err instanceof RefusedBeforeDispatchError)
    return { failureClass: "refused", errorCode: err.code, errorMessage: err.message };
  if (err instanceof HarnessError) {
    const failureClass = !err.reached && isFailureRetryable(err.failureClass) ? err.failureClass : "unknown";
    return { failureClass, errorCode: `harness.${err.code}`, errorMessage: err.message };
  }
  if (err instanceof RunnerCallError)
    return { failureClass: "unknown", errorCode: err.code, errorMessage: err.message };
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
  runLane: (resolved: ResolvedLane, session: RunInferenceSession) => Promise<T>;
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

type PortCall = <T>(input: Omit<ExecuteInferenceInput<T>, "mode">) => Promise<InferenceExecutionResult<T>>;
export interface AgentLoopPort {
  complete: PortCall;
  runServerManagedLoop: PortCall;
  runHarnessManagedLoop: PortCall;
}

export type OpenRunSessionInput = Omit<ExecuteInferenceInput<never>, "runLane">;

export interface RunInferenceSession {
  readonly requestId: string;
  readonly route: AiRoute;
  current: ResolvedLane;
  readonly attemptNumber: number;
  readonly paidFallbackBlocked: boolean;
  beginNextAttempt(): Promise<void>;
  revalidateCurrent(): Promise<void>;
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
  mode: ExecutionMode;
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

const toFailure = (
  state: Pick<AttemptState, "requestId" | "paidFallbackBlocked">,
  rec: FailureRecord,
  canceled = false,
): InferenceFailure => ({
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
  const errorCode = state.paidFallbackBlocked ? "paid_fallback_blocked" : "no_eligible_lane";
  return { failureClass: "refused", errorCode, errorMessage, error: new Error(errorMessage) };
};
interface LaneFailure {
  accountId: string | null;
  dbRunnerId: string | null;
  failureClass: InferenceFailureClass;
  code: string;
  message: string;
  err: Error;
}
const errPatch = (fc: InferenceFailureClass | null, code: string | null, msg: string | null) => ({
  failureClass: fc,
  errorCode: code === null ? null : code.slice(0, 128),
  errorMessage: msg === null ? null : msg.slice(0, 2000),
});
const msgOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const harnessErr = (
  code: UnavailableCode,
  msg: string,
  exec: HarnessExecutor | null,
  rid: string | null,
  fc: InferenceFailureClass,
) => new HarnessError(code, msg, exec ?? "claude_code", rid, { reached: false, failureClass: fc });

export class InferenceService implements AgentLoopPort {
  constructor(private readonly host: RuntimeHost) {}

  async resolveRoute(input: ResolveRouteInput): Promise<AiRoute> {
    if (input.explicitRoute) {
      return {
        ...input.explicitRoute,
        lanes: [...input.explicitRoute.lanes].sort((a, b) => a.priority - b.priority).map((l) => ({ ...l })),
      };
    }
    const mode = input.mode ?? "completion";
    const { workspaceId, purpose, sectorId, actorUserId } = input;
    const eligible = await listEligibleAccountsForPurpose(this.host.deps.db, {
      workspaceId,
      purpose,
      sectorId,
      actorUserId,
    });
    const allowed = eligible.filter(
      ({ account }) =>
        account.sharing !== "personal" || (purpose === "principal" && input.isPrivateDm === true),
    );
    const effort = input.sectorProfile?.effort ?? null;
    const seenHarness = new Set<string>();
    const [pHarness, oHarness, pApi, oApi] = [[], [], [], []] as [AiLane[], AiLane[], AiLane[], AiLane[]];
    for (const { account: a } of allowed) {
      const model = input.preferredModel ?? a.model ?? input.sectorProfile?.model ?? null;
      const base = { mode, accountId: a.id, model, priority: 0 };
      if (a.kind === "runner_harness" && a.runnerId && a.executor) {
        seenHarness.add(`${a.runnerId}:${a.executor}`);
        const target = input.sectorProfile?.runnerId === a.runnerId ? pHarness : oHarness;
        target.push({ ...base, kind: "harness", runnerId: a.runnerId, executor: a.executor, effort: null });
      } else if (a.kind === "api_credential" && a.credentialId) {
        const target = input.sectorProfile?.credentialId === a.credentialId ? pApi : oApi;
        target.push({ ...base, kind: "api", credentialId: a.credentialId, effort });
      }
    }
    const legacyHarness: AiLane[] = [];
    let personalPlanBlocked = false;
    let managedHarnessBlocked = false;
    const { agent } = input;
    if (
      agent &&
      agent.harnessKind !== "model" &&
      !seenHarness.has(`${agent.environmentId ?? ""}:${agent.harnessKind}`)
    ) {
      if (
        await hasManagedAccountBinding(this.host.deps.db, workspaceId, agent.environmentId, agent.harnessKind)
      ) {
        managedHarnessBlocked = true;
      } else {
        const legacy = await runHarnessFor(this.host.deps, agent, input.actorUserId, {
          isPrivateDm: input.isPrivateDm,
          sectorId: input.sectorId,
        });
        if (legacy.kind === "remote" || legacy.kind === "unavailable") {
          if (
            legacy.kind === "unavailable" &&
            legacy.code === "personal_plan" &&
            pHarness.length + oHarness.length === 0
          )
            personalPlanBlocked = true;
          const legacyModel = legacy.kind === "remote" ? legacy.model : agent.harnessModel;
          legacyHarness.push({
            kind: "harness",
            mode,
            accountId: legacy.kind === "remote" ? (legacy.accountId ?? null) : null,
            runnerId: legacy.runner?.id ?? null,
            executor: legacy.executor,
            model: input.preferredModel ?? legacyModel ?? input.sectorProfile?.model ?? null,
            effort: null,
            priority: 0,
          });
        }
      }
    }
    const hasAccountHarness = pHarness.length + oHarness.length > 0;
    const hasManagedBlock = managedHarnessBlocked && !hasAccountHarness;
    const harnessLanes = [...pHarness, ...oHarness, ...legacyHarness];
    const hasHarness = harnessLanes.length > 0;
    const allowPaidFallback = personalPlanBlocked
      ? false
      : hasAccountHarness || hasManagedBlock
        ? (input.allowPaidFallback ?? false)
        : legacyHarness.length > 0
          ? (input.allowPaidFallback ?? Boolean(agent?.harnessFallback))
          : (input.allowPaidFallback ?? true);
    const apiLanes = hasManagedBlock && !allowPaidFallback ? [] : [...pApi, ...oApi];
    if (((!hasHarness && !hasManagedBlock) || allowPaidFallback) && input.hasApiCandidate !== false) {
      const credentialId = input.sectorProfile?.credentialId ?? agent?.credentialId ?? null;
      const model = input.preferredModel ?? input.sectorProfile?.model ?? agent?.model ?? null;
      apiLanes.push({ kind: "api", mode, accountId: null, credentialId, model, effort, priority: 0 });
    }
    const lanes = [...harnessLanes, ...apiLanes].map((lane, i) => ({ ...lane, priority: i * 10 }));
    return { allowPaidFallback, purpose, sectorId, lanes };
  }

  complete<T>(i: Omit<ExecuteInferenceInput<T>, "mode">) {
    return this.execute({ ...i, mode: "completion" });
  }
  runServerManagedLoop<T>(i: Omit<ExecuteInferenceInput<T>, "mode">) {
    return this.execute({ ...i, mode: "server_managed_loop" });
  }
  runHarnessManagedLoop<T>(i: Omit<ExecuteInferenceInput<T>, "mode">) {
    return this.execute({ ...i, mode: "harness_managed_loop" });
  }

  async execute<T>(input: ExecuteInferenceInput<T>): Promise<InferenceExecutionResult<T>> {
    const opened = await this.openSessionInternal(input);
    if (!opened.ok) return opened.failure;
    const { session } = opened;
    const cancel = async (): Promise<InferenceFailure> => {
      await session.cancelCurrent();
      const err: FailureRecord = {
        failureClass: "unknown",
        errorCode: "canceled",
        errorMessage: "Canceled",
        error: new RunCanceled(),
      };
      return (
        session.lastFailure() ??
        toFailure({ requestId: session.requestId, paidFallbackBlocked: false }, err, true)
      );
    };
    for (;;) {
      const { current, attemptNumber } = session;
      try {
        if (input.signal?.aborted) return await cancel();
        await session.revalidateCurrent();
        if (input.signal?.aborted) return await cancel();
        const value = await input.runLane(current, session);
        if (input.signal?.aborted) return await cancel();
        await session.closeCompleted();
        return { ok: true, value, requestId: session.requestId, attemptNumber, lane: current.lane };
      } catch (err) {
        if (await session.failover(err, input.signal)) continue;
        return (
          session.lastFailure() ??
          toFailure(
            { requestId: session.requestId, paidFallbackBlocked: session.paidFallbackBlocked },
            { failureClass: "unknown", errorCode: "failed", errorMessage: msgOf(err), error: err },
          )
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
      mode: input.mode,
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
    const cancelReq = async (err: unknown, errorMessage = "Canceled") => {
      await this.finishRequest(state, "canceled", null, "canceled", errorMessage, null);
      return toFailure(
        state,
        { failureClass: "unknown", errorCode: "canceled", errorMessage, error: err },
        true,
      );
    };
    let picked: ResolvedLane | null = null;
    try {
      if (input.signal?.aborted) return { ok: false, failure: await cancelReq(new RunCanceled()) };
      picked = await this.selectNextEligibleLane(state, lanes, 0, input.signal);
      if (input.signal?.aborted) return { ok: false, failure: await cancelReq(new RunCanceled()) };
      if (!picked) {
        const rec = state.lastFailure ?? emptyFailure(state);
        await closeFailedReq(rec);
        return { ok: false, failure: toFailure(state, rec) };
      }
      await this.startAttempt(state, picked);
    } catch (err) {
      await this.finishRequest(state, "failed", "unknown", "init_error", msgOf(err), null).catch(() => {});
      throw err;
    }
    let lastClosedFailure: InferenceFailure | null = null;
    const svc = this;
    const closeIfOpen: RunInferenceSession["closeIfOpen"] = async (status, fc, code, msg) => {
      if (state.requestClosed) return;
      await svc.finishAttempt(state, status, fc, code, msg);
      await svc.finishRequest(
        state,
        status,
        fc,
        code,
        msg,
        status === "completed" ? session.current.accountId : null,
      );
    };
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
        if (!state.requestClosed && state.currentAttemptId === null)
          await svc.startAttempt(state, session.current);
      },
      async revalidateCurrent() {
        if (state.requestClosed)
          throw new RefusedBeforeDispatchError("request_closed", "Inference request is closed");
        await svc.revalidateResolvedLane(state, session.current);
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
        try {
          const next = await svc.selectNextEligibleLane(state, lanes, session.current.laneIndex + 1, signal);
          if (!next || signal?.aborted) {
            if (signal?.aborted) lastClosedFailure = await cancelReq(err);
            else {
              const finalRec = state.lastFailure ?? rec;
              lastClosedFailure = toFailure(state, finalRec);
              await closeFailedReq(finalRec);
            }
            return null;
          }
          await svc.startAttempt(state, next);
          session.current = next;
          return next;
        } catch (initErr) {
          await svc
            .finishRequest(state, "failed", "unknown", "attempt_init_error", msgOf(initErr), null)
            .catch(() => {});
          throw initErr;
        }
      },
      closeCompleted: () => closeIfOpen("completed", null, null, null),
      closeFailed: (fc, code, msg) => closeIfOpen("failed", fc, code, msg),
      closeIfOpen,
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
      const checked = await this.checkLane(state, lane, i, async (f) => {
        await this.recordFailure(state, lane, f);
        return null;
      });
      if (checked) return checked;
    }
    return null;
  }

  private async revalidateResolvedLane(state: AttemptState, resolved: ResolvedLane): Promise<void> {
    const fresh = await this.checkLane(state, resolved.lane, resolved.laneIndex, async (f) => {
      throw f.err;
    });
    const same =
      fresh &&
      fresh.accountId === resolved.accountId &&
      (fresh.runner?.id ?? null) === (resolved.runner?.id ?? null) &&
      fresh.executor === resolved.executor &&
      fresh.credentialId === resolved.credentialId;
    if (same) return;
    const msg = "Lane authorization binding changed before dispatch";
    if (resolved.lane.kind === "harness")
      throw harnessErr("tool_off", msg, resolved.executor, resolved.runner?.id ?? null, "refused");
    throw new RefusedBeforeDispatchError("lane_binding_changed", msg);
  }

  private async checkLane(
    state: AttemptState,
    lane: AiLane,
    laneIndex: number,
    onFailure: (info: LaneFailure) => Promise<null>,
  ): Promise<ResolvedLane | null> {
    const db = this.host.deps.db;
    const refuse = (
      accountId: string | null,
      code: string,
      message: string,
      hCode: UnavailableCode = "tool_off",
    ) => {
      if (lane.kind === "harness") state.attemptedHarness = true;
      const err =
        lane.kind === "harness"
          ? harnessErr(hCode, message, lane.executor ?? null, lane.runnerId ?? null, "refused")
          : new RefusedBeforeDispatchError(code, message);
      return onFailure({ accountId, dbRunnerId: null, failureClass: "refused", code, message, err });
    };
    let accountId: string | null = null;
    let isSharedAccount = false;
    let runnerId = lane.runnerId ?? null;
    let executor = lane.executor ?? null;
    let credentialId = lane.credentialId ?? null;
    const { workspaceId, route, actorUserId } = state;
    if (lane.accountId !== undefined && lane.accountId !== null) {
      const access = await canUseAiExecutionAccount(db, {
        workspaceId,
        accountId: lane.accountId,
        purpose: route.purpose,
        sectorId: route.sectorId,
        actorUserId,
      });
      if (!access.ok) {
        const dbAid =
          access.reason === "not_found" || access.reason === "invalid_input" ? null : lane.accountId;
        return refuse(dbAid, access.reason, `Account access refused: ${access.reason}`);
      }
      const { account } = access;
      if (account.sharing === "personal" && (state.route.purpose !== "principal" || !state.isPrivateDm)) {
        const m = "Personal accounts are only permitted for Principal in the owner's private DM";
        return refuse(account.id, "personal_purpose_forbidden", m, "personal_plan");
      }
      const expected = lane.kind === "harness" ? "runner_harness" : "api_credential";
      if (account.kind !== expected)
        return refuse(account.id, "account_kind_mismatch", "Account kind does not match route lane");
      if (lane.kind === "harness") {
        if (
          (lane.runnerId && lane.runnerId !== account.runnerId) ||
          (lane.executor && lane.executor !== account.executor)
        )
          return refuse(account.id, "account_binding_mismatch", "Harness lane binding mismatch");
        runnerId = account.runnerId;
        executor = account.executor;
      } else {
        if (lane.credentialId && lane.credentialId !== account.credentialId)
          return refuse(account.id, "account_binding_mismatch", "API lane binding mismatch");
        credentialId = account.credentialId;
      }
      accountId = account.id;
      isSharedAccount = account.sharing === "workspace";
    }
    if (state.mode === "server_managed_loop" && lane.kind === "harness")
      return refuse(
        accountId,
        "mode_unsupported",
        "Harness lanes do not support server_managed_loop tool turns",
      );
    if (lane.kind !== "harness")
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
    state.attemptedHarness = true;
    const fail = (code: UnavailableCode, message: string, rid: string | null, errCode = `harness.${code}`) =>
      onFailure({
        accountId,
        dbRunnerId: rid,
        failureClass: classifyHarnessFailure(code, false),
        code: errCode,
        message,
        err: harnessErr(code, message, executor, runnerId, classifyHarnessFailure(code, false)),
      });
    if (!runnerId || !executor) return fail("no_environment", "No runner configured for this lane", null);
    const where = and(
      eq(runners.id, runnerId),
      eq(runners.workspaceId, state.workspaceId),
      isNull(runners.removedAt),
      isNull(runners.revokedAt),
    );
    const [runner] = await db.select().from(runners).where(where);
    const label = EXECUTOR_NAME[executor];
    if (!runner) return fail("no_environment", `${label} runner is unavailable`, null);
    const no = (code: UnavailableCode, msg = `${label} is not available (${code})`, ec?: string) =>
      fail(code, msg, runner.id, ec);
    if (!accountId) {
      if (await hasManagedAccountBinding(db, state.workspaceId, runner.id, executor))
        return no("personal_plan", `${label} requires an active managed account`, "managed_account_required");
      const isPrimary = state.route.purpose === "principal" || Boolean(state.agent?.isPrimary);
      if (!canUsePlan(state.actorUserId, runner, { isPrimary, isPrivateDm: state.isPrivateDm }))
        return no("personal_plan");
    }
    if (!this.host.deps.runners.isOnline(runner.id)) return no("offline");
    if (runner.paused) return no("paused");
    const problem = executorProblem(runner, executor, (f) => this.host.deps.runners.has(runner.id, f));
    if (problem) return no(problem);
    const remote: RemoteRunHarness = {
      kind: "remote",
      executor,
      runner,
      model: lane.model ?? null,
      accountId,
      effort: null,
      isSharedAccount,
    };
    return { lane, laneIndex, accountId, isSharedAccount, runner, executor, credentialId: null, remote };
  }

  private async recordFailure(state: AttemptState, lane: AiLane, f: LaneFailure): Promise<void> {
    const at = this.host.deps.now();
    state.attemptNumber += 1;
    const executor = lane.kind === "harness" ? (lane.executor ?? null) : null;
    await this.host.deps.db.insert(inferenceAttempts).values({
      id: newId("ia"),
      workspaceId: state.workspaceId,
      requestId: state.requestId,
      attemptNumber: state.attemptNumber,
      laneKind: lane.kind,
      accountId: f.accountId,
      runnerId: f.dbRunnerId,
      executor,
      model: lane.model ?? null,
      status: "failed",
      ...errPatch(f.failureClass, f.code, f.message),
      startedAt: at,
      finishedAt: at,
      createdAt: at,
    });
    state.lastFailure = {
      failureClass: f.failureClass,
      errorCode: f.code,
      errorMessage: f.message,
      error: f.err,
    };
  }

  private async startAttempt(state: AttemptState, picked: ResolvedLane): Promise<number> {
    const at = this.host.deps.now();
    const id = newId("ia");
    if (state.mode !== "completion") {
      const next: ExecutionMode =
        picked.lane.kind === "harness" ? "harness_managed_loop" : "server_managed_loop";
      if (next !== state.mode) {
        await this.host.deps.db
          .update(inferenceRequests)
          .set({ mode: next, updatedAt: at })
          .where(eq(inferenceRequests.id, state.requestId));
        state.mode = next;
      }
    }
    state.attemptNumber += 1;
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
    state.currentAttemptId = id;
    return state.attemptNumber;
  }

  private async finishAttempt(
    state: AttemptState,
    status: "completed" | "failed" | "canceled",
    fc: InferenceFailureClass | null,
    code: string | null,
    msg: string | null,
  ): Promise<void> {
    const attemptId = state.currentAttemptId;
    if (!attemptId) return;
    await this.host.deps.db
      .update(inferenceAttempts)
      .set({ status, ...errPatch(fc, code, msg), finishedAt: this.host.deps.now() })
      .where(eq(inferenceAttempts.id, attemptId));
    if (state.currentAttemptId === attemptId) state.currentAttemptId = null;
  }

  private async finishRequest(
    state: AttemptState,
    status: "completed" | "failed" | "canceled",
    fc: InferenceFailureClass | null,
    code: string | null,
    msg: string | null,
    selectedAccountId: string | null,
  ): Promise<void> {
    if (state.requestClosed) return;
    const at = this.host.deps.now();
    await this.host.deps.db
      .update(inferenceRequests)
      .set({ status, selectedAccountId, ...errPatch(fc, code, msg), finishedAt: at, updatedAt: at })
      .where(eq(inferenceRequests.id, state.requestId));
    state.requestClosed = true;
  }
}

export const createInferenceService = (host: RuntimeHost): InferenceService => new InferenceService(host);
