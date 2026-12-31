import type {
  BrowserInterventionKind,
  BrowserProfile,
  BrowserSessionLease,
  EffectClass,
  InjectionSignal,
} from "@vanr/contract";
import { actionAllowed, type BrowserPolicy, consequenceOf, siteAccess } from "@vanr/core/browser-policy";
import { type GateCall, type GateDecision, gate, type RunRisk } from "@vanr/core/effects";
import {
  BROWSER_FILL_EXPECT_FEATURE,
  BROWSER_HEADED_FEATURE,
  type BrowserInspectResult,
  SECTOR_BROWSER_FEATURE,
} from "@vanr/core/runner-protocol";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { recordStep } from "../runners/browser-guard";
import {
  adaptBrowserRunnerHub,
  type BrowserRunnerHub,
  type ExpiredBrowserIntervention,
  type ExpireProcessBrowserInterventionsInput,
  expireProcessBrowserInterventions,
  openProcessBrowserIntervention,
  type ProcessBrowserInterventionDeps,
  type ResumeProcessBrowserInterventionInput,
  type ResumeProcessBrowserInterventionResult,
  resumeProcessBrowserIntervention,
} from "../runners/browser-interventions";
import {
  clearProfilePendingCloses,
  finalizeTaskBrowserLease,
  reconcileStrandedRunnerLeases,
  recoverStrandedRunnerLeases,
} from "../runners/browser-interventions-runner";
import { acquireBrowserSessionLease, getBrowserProfile } from "../runners/browser-profiles";
import { RunnerCallError, type RunnerHub } from "../runners/hub";
import {
  type AuthorizedSectorScope,
  authorizeSectorPrincipal,
  sectorPolicyOf,
} from "../runners/sector-scope";
import {
  AUTH_MESSAGES,
  acquireRefusal,
  actionDetails,
  consequenceDetailOf,
  fingerprintOf,
  gateCallOf,
  httpUrl,
  inspectActionOf,
  isAimed,
  mapRunnerError,
  type PageResult,
  type Refused,
  refused,
  riskOf,
  SITE_REFUSALS,
  sameHttpOrigin,
  sensitiveHit,
  signalsOf,
  validFingerprint,
} from "./browser-runner-helpers";
import {
  type ApprovedBrowserTaskInput,
  type BrowserTaskAction,
  type BrowserTaskInput,
  type BrowserTaskOutcome,
  classifyBrowserTaskEffect,
  resolveSectorProcessBrowserPolicy,
  type SectorBrowserPort,
  validateBrowserTaskPreconditions,
  verifyBrowserResumeState,
} from "./browser-step";

type RunnerHubLike = Pick<RunnerHub, "isOnline" | "has" | "call">;
type PageState = { url: string; fingerprint: string | null };
type ActionCheck = { ok: true; url: string; expect?: string } | { ok: false; outcome: BrowserTaskOutcome };

const MAX_WAIT_ACTION_MS = 30_000;
const WAIT_CALL_ALLOWANCE_MS = 10_000;
const INSTRUCTIONS_MAX = 4_000;
const SUMMARY_MAX = 4_000;

class DispatchRefusedError extends Error {
  constructor(
    readonly url: string,
    readonly reason: { sensitive: string } | { refusal: Refused; blocked: boolean },
  ) {
    super("Browser dispatch was refused");
  }
}

export interface SectorBrowserPortDeps {
  db: Db;
  runners: BrowserRunnerHub | RunnerHubLike;
  now?: () => Date;
  blobs?: AppDeps["blobs"];
  maxConcurrentBrowsers?: number;
  leaseTtlMs?: number;
  humanWaitMs?: number;
  evaluateEffect?: (run: RunRisk, call: GateCall) => GateDecision;
  onInterventionResumed?: (
    resumed: Extract<ResumeProcessBrowserInterventionResult, { ok: true }>,
  ) => Promise<void>;
}

export interface SectorBrowserRuntimePort extends SectorBrowserPort {
  resumeIntervention(
    input: ResumeProcessBrowserInterventionInput,
  ): Promise<ResumeProcessBrowserInterventionResult>;
  settleInterventionDecision(
    input: ResumeProcessBrowserInterventionInput,
  ): Promise<ResumeProcessBrowserInterventionResult>;
  expireInterventions(input?: ExpireProcessBrowserInterventionsInput): Promise<ExpiredBrowserIntervention[]>;
}

interface LeasedTask {
  input: BrowserTaskInput;
  profile: BrowserProfile;
  lease: BrowserSessionLease;
  url: string;
  markRunnerUsed?: () => void;
  markActDispatched?: () => void;
  wasActDispatched?: () => boolean;
  allowSensitive?: boolean;
}

interface RunnableTask extends LeasedTask {
  headed: boolean;
}

interface PauseInput {
  kind: BrowserInterventionKind;
  effectClass: EffectClass;
  instructions: string;
  page: PageState;
  summary?: string;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createSectorBrowserPort(deps: SectorBrowserPortDeps): SectorBrowserRuntimePort {
  const getNow = deps.now ?? (() => new Date());
  const hub = adaptBrowserRunnerHub(deps.runners as RunnerHubLike);
  const evaluateEffect = deps.evaluateEffect ?? gate;
  const interventionDeps: ProcessBrowserInterventionDeps = {
    db: deps.db,
    now: getNow,
    runners: deps.runners,
  };

  async function authorizeRunner(
    ctx: BrowserTaskInput["ctx"],
    runnerId: string,
  ): Promise<{ ok: true; scope: AuthorizedSectorScope } | { ok: false; refusal: Refused }> {
    const { workspaceId, sectorId } = ctx;
    const auth = await authorizeSectorPrincipal(deps.db, { workspaceId, sectorId, runnerId });
    if (auth.ok) return auth;
    const code = auth.reason === "runner_gone" ? "runner_offline" : "runner_error";
    return { ok: false, refusal: refused(code, AUTH_MESSAGES[auth.reason]) };
  }

  async function holdsLease(task: LeasedTask): Promise<boolean> {
    const { browserSessions } = schema;
    const { workspaceId, sectorId } = task.input.ctx;
    const [row] = await deps.db
      .select()
      .from(browserSessions)
      .where(
        and(
          eq(browserSessions.workspaceId, workspaceId),
          eq(browserSessions.sectorId, sectorId),
          eq(browserSessions.id, task.lease.id),
        ),
      );
    return (
      row !== undefined &&
      row.state === "active" &&
      row.releasedAt === null &&
      row.generation === task.lease.generation &&
      row.expiresAt.getTime() > getNow().getTime()
    );
  }

  async function prepareDispatch(
    task: RunnableTask,
    targetUrl: string,
    action: BrowserTaskAction,
  ): Promise<{ scope: AuthorizedSectorScope; policy: BrowserPolicy }> {
    const { ctx } = task.input;
    const { runnerId } = task.profile;
    const refuse = (refusal: Refused, blocked = false) =>
      new DispatchRefusedError(targetUrl, { refusal, blocked });
    const auth = await authorizeRunner(ctx, runnerId);
    if (!auth.ok) throw refuse(auth.refusal);
    const sectorPolicy = await sectorPolicyOf(deps.db, ctx.workspaceId, ctx.sectorId);
    const policy = resolveSectorProcessBrowserPolicy(sectorPolicy, "agent");
    if (!(await holdsLease(task))) {
      throw refuse(refused("runner_error", "Browser session lease is no longer active"));
    }
    if (!hub.isOnline(runnerId)) throw refuse(refused("runner_offline", "Assigned runner is offline"));
    const verdict = actionAllowed(siteAccess(policy, targetUrl), action === "navigate" ? "read" : action);
    if (verdict.ok) return { scope: auth.scope, policy };
    if (verdict.reason === "sensitive") {
      if (task.allowSensitive && sameHttpOrigin(targetUrl, task.url)) return { scope: auth.scope, policy };
      throw new DispatchRefusedError(targetUrl, { sensitive: verdict.category ?? "sensitive" });
    }
    throw refuse(SITE_REFUSALS[verdict.reason], true);
  }

  async function callRunner<T>(
    task: RunnableTask,
    op: "browser.open" | "browser.act" | "browser.inspect",
    targetUrl: string,
    args: Record<string, unknown>,
    timeoutMs = task.input.timeoutMs,
  ): Promise<T> {
    const { scope, policy } = await prepareDispatch(task, targetUrl, task.input.action);
    try {
      const res = await hub.call<T>(
        task.profile.runnerId,
        op,
        {
          ...args,
          policy,
          profileId: task.profile.profileKey,
          ...(task.headed ? { headed: true } : {}),
          leaseOwner: task.lease.id,
        },
        {
          agent: null,
          sector: scope,
          signal: task.input.ctx.signal,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
      );
      task.markRunnerUsed?.();
      if (op === "browser.act") task.markActDispatched?.();
      return res;
    } catch (err) {
      if (!(err instanceof RunnerCallError && !err.reached)) {
        task.markRunnerUsed?.();
        if (op === "browser.act") task.markActDispatched?.();
      }
      throw err;
    }
  }

  async function openPage(task: RunnableTask): Promise<PageResult> {
    const { workspaceId, sectorId } = task.input.ctx;
    const { runnerId, profileKey } = task.profile;
    try {
      const res = await callRunner<PageResult>(task, "browser.open", task.url, { url: task.url });
      clearProfilePendingCloses(deps.db, { workspaceId, sectorId, runnerId, profileKey });
      return res;
    } catch (err) {
      if (!(err instanceof RunnerCallError) || err.code !== "no_slot" || !(await holdsLease(task))) throw err;
      const recovered = await recoverStrandedRunnerLeases(interventionDeps, {
        workspaceId,
        sectorId,
        runnerId,
        profileId: task.profile.id,
        profileKey,
        currentLeaseId: task.lease.id,
        currentGeneration: task.lease.generation,
      });
      if (!recovered) throw err;
      const res = await callRunner<PageResult>(task, "browser.open", task.url, { url: task.url });
      clearProfilePendingCloses(deps.db, { workspaceId, sectorId, runnerId, profileKey });
      return res;
    }
  }

  function actOnPage(task: RunnableTask, targetUrl: string, expect?: string): Promise<PageResult> {
    const { action, selector, text, key, timeoutMs } = task.input;
    const ms =
      action === "wait" && timeoutMs !== undefined ? Math.min(timeoutMs, MAX_WAIT_ACTION_MS) : undefined;
    return callRunner<PageResult>(
      task,
      "browser.act",
      targetUrl,
      {
        action,
        ...(selector ? { selector } : {}),
        ...(text ? { text } : {}),
        ...(key ? { key } : {}),
        ...(ms !== undefined ? { ms } : {}),
        ...(expect ? { expect } : {}),
      },
      ms !== undefined ? ms + WAIT_CALL_ALLOWANCE_MS : timeoutMs,
    );
  }

  const inspectTarget = (task: RunnableTask, targetUrl: string) =>
    callRunner<BrowserInspectResult>(task, "browser.inspect", targetUrl, {
      action: inspectActionOf(task.input.action),
      ...(task.input.selector ? { selector: task.input.selector } : {}),
    });

  async function inspectPage(task: RunnableTask, fallbackUrl: string): Promise<PageState> {
    try {
      const res = await inspectTarget(task, fallbackUrl);
      if (!httpUrl(res?.url)) return { url: fallbackUrl, fingerprint: null };
      return { url: res.url, fingerprint: validFingerprint(res.fingerprint) };
    } catch (err) {
      if (err instanceof DispatchRefusedError) throw err;
      log.info("process_browser.inspect_unavailable", {
        err,
        runId: task.input.ctx.runId,
        stepId: task.input.ctx.stepId,
      });
      return { url: fallbackUrl, fingerprint: null };
    }
  }

  async function record(
    task: LeasedTask,
    step: {
      url: string;
      outcome: "ok" | "error" | "blocked";
      message: string | null;
      res?: PageResult;
      signals?: InjectionSignal[];
    },
  ): Promise<void> {
    const { input, profile } = task;
    await recordStep(
      { db: deps.db, now: getNow, ...(deps.blobs ? { blobs: deps.blobs } : {}) },
      {
        workspaceId: input.ctx.workspaceId,
        agentId: null,
        sectorId: input.ctx.sectorId,
        runnerId: profile.runnerId,
        runId: null,
        channelId: null,
        processRunId: input.ctx.runId,
        stepId: input.ctx.stepId,
        profileId: profile.id,
        tool: `browser.${input.action}`,
        action: {
          ...actionDetails(input, task.url),
          ...(task.wasActDispatched?.() ? { dispatched: true } : {}),
        },
        url: step.url,
        outcome: step.outcome,
        message: step.message,
        blocked: step.res?.blocked ?? [],
        signals: step.signals ?? [],
        ...(step.res?.shot ? { shot: step.res.shot } : {}),
      },
    );
  }

  async function pause(task: LeasedTask, pauseInput: PauseInput): Promise<BrowserTaskOutcome> {
    const { input, lease, profile } = task;
    if (input.ctx.signal.aborted) return refused("runner_error", "Browser task was canceled");
    const opened = await openProcessBrowserIntervention(interventionDeps, {
      workspaceId: input.ctx.workspaceId,
      sectorId: input.ctx.sectorId,
      runnerId: profile.runnerId,
      profileId: profile.id,
      leaseId: lease.id,
      expectedGeneration: lease.generation,
      processRunId: input.ctx.runId,
      stepId: input.ctx.stepId,
      kind: pauseInput.kind,
      effectClass: pauseInput.effectClass,
      instructions: (input.instructions?.trim() || pauseInput.instructions).slice(0, INSTRUCTIONS_MAX),
      actionLabel: input.action,
      ...(input.selector ? { selector: input.selector } : {}),
      url: pauseInput.page.url,
      pageFingerprint: pauseInput.page.fingerprint,
      ...(pauseInput.summary ? { summary: pauseInput.summary.slice(0, SUMMARY_MAX) } : {}),
      ...(deps.humanWaitMs !== undefined ? { humanWaitMs: deps.humanWaitMs } : {}),
      now: getNow(),
    });
    if (!opened.ok) return refused("runner_error", opened.message);
    return {
      kind: "intervention_required",
      payload: opened.payload,
      effectClass: pauseInput.effectClass,
      ...(task.wasActDispatched?.() ? { dispatched: true } : {}),
    };
  }

  async function pauseForSensitive(
    task: RunnableTask,
    res: PageResult,
    category: string,
  ): Promise<BrowserTaskOutcome> {
    const message = `Sensitive site (${category}) requires human intervention`;
    await record(task, {
      url: res.url || task.url,
      outcome: "blocked",
      message,
      res,
      signals: signalsOf(res),
    });
    return pause(task, {
      kind: "login",
      effectClass: "K3",
      instructions: message,
      page: { url: task.url, fingerprint: null },
    });
  }

  async function handleRunnerFailure(
    task: RunnableTask,
    err: unknown,
    lastUrl: string,
    allowPause = true,
  ): Promise<BrowserTaskOutcome> {
    if (err instanceof DispatchRefusedError) throw err;
    const code = err instanceof RunnerCallError ? err.code : null;
    const message = messageOf(err);
    const needsPerson = allowPause && (code === "person_driving" || code === "not_logged_in");
    await record(task, {
      url: lastUrl,
      outcome: needsPerson || code === "not_allowed" ? "blocked" : "error",
      message,
    });
    if (!needsPerson) return refused(mapRunnerError(err), message, task.wasActDispatched?.());
    return pause(task, {
      kind: code === "not_logged_in" ? "login" : "intervention",
      effectClass: "K3",
      instructions: message || "A person must finish this browser step",
      page: await inspectPage(task, lastUrl),
    });
  }

  async function settleRefusedDispatch(task: RunnableTask, err: unknown): Promise<BrowserTaskOutcome> {
    if (!(err instanceof DispatchRefusedError)) throw err;
    const { url, reason } = err;
    if ("sensitive" in reason) {
      return pauseForSensitive(task, { ok: false, url, title: "" }, reason.sensitive);
    }
    const { refusal, blocked } = reason;
    await record(task, { url, outcome: blocked ? "blocked" : "error", message: refusal.message });
    return refusal;
  }

  async function complete(
    task: RunnableTask,
    res: PageResult,
    visited: readonly string[],
  ): Promise<BrowserTaskOutcome> {
    const url = res.url || task.url;
    const isBlocked = res.ok === false;
    await record(task, {
      url,
      outcome: isBlocked ? "blocked" : "ok",
      message: isBlocked ? (res.text ?? null) : null,
      res,
      signals: signalsOf(res),
    });
    if (isBlocked) return refused("site_not_allowed", res.text ?? "Browser action was blocked");
    return {
      kind: "completed",
      result: {
        output: {
          url,
          title: res.title,
          ...(res.text !== undefined ? { text: res.text } : {}),
          ...(res.screenshot !== undefined ? { screenshot: res.screenshot } : {}),
          ...(res.tabs !== undefined ? { tabs: res.tabs } : {}),
          ...(res.dialogs !== undefined ? { dialogs: res.dialogs } : {}),
        },
        risk: { readExternal: true, sources: [...new Set([...visited, url])] },
      },
      url,
      pageFingerprint: fingerprintOf(res),
    };
  }

  async function checkAction(task: RunnableTask, page: PageResult, lastUrl: string): Promise<ActionCheck> {
    const { input } = task;
    const { action } = input;
    const guardsFill = action === "fill" && hub.has(task.profile.runnerId, BROWSER_FILL_EXPECT_FEATURE);
    if (!isAimed(action) && !guardsFill) return { ok: true, url: lastUrl };
    let inspected: BrowserInspectResult;
    try {
      inspected = await inspectTarget(task, lastUrl);
    } catch (err) {
      return { ok: false, outcome: await handleRunnerFailure(task, err, lastUrl) };
    }
    const targetUrl = [inspected.url, lastUrl].find((url) => httpUrl(url)) ?? task.url;
    const inspectedPage = { ...page, url: targetUrl };
    const category = sensitiveHit(inspectedPage);
    if (category) return { ok: false, outcome: await pauseForSensitive(task, inspectedPage, category) };
    const block = async (message: string): Promise<ActionCheck> => {
      await record(task, { url: targetUrl, outcome: "blocked", message });
      return { ok: false, outcome: refused("site_not_allowed", message) };
    };
    if (!inspected.allowed) return block("Browser action is not allowed on the current page");
    const fingerprint = validFingerprint(inspected.fingerprint);
    if (!fingerprint) {
      const message = "Browser inspection did not return a page fingerprint";
      await record(task, { url: targetUrl, outcome: "error", message });
      return { ok: false, outcome: refused("runner_error", message) };
    }
    const proceed = (): ActionCheck => ({ ok: true, url: targetUrl, expect: fingerprint });
    if (!isAimed(action)) return proceed();
    const consequence = consequenceOf(inspected.element, action, consequenceDetailOf(input));
    if (consequence === null) return proceed();
    const effectClass = classifyBrowserTaskEffect({
      action,
      url: targetUrl,
      submits: true,
      irreversible: true,
    });
    const call = gateCallOf(input, targetUrl, effectClass);
    const decision = evaluateEffect(riskOf(input.ctx), call);
    if (decision.kind === "deny") return block(`Browser action was denied (${decision.reason})`);
    if (decision.kind === "allow") return proceed();
    const instructions = `Approve before continuing: ${call.preview.title} (${consequence})`;
    const label = inspected.element?.label;
    const outcome = await pause(task, {
      kind: "confirm",
      effectClass,
      instructions,
      page: { url: targetUrl, fingerprint },
      summary: [
        `${input.instructions?.trim() || instructions}\n`,
        call.preview.body ?? "",
        `consequence: ${consequence}`,
        ...(label ? [`element: ${label}`] : []),
      ].join("\n"),
    });
    return { ok: false, outcome };
  }

  async function runOnRunner(task: RunnableTask): Promise<BrowserTaskOutcome> {
    const visited = [task.url];
    let res: PageResult;
    try {
      res = await openPage(task);
    } catch (err) {
      return handleRunnerFailure(task, err, task.url);
    }
    const openedCategory = sensitiveHit(res);
    if (openedCategory) return pauseForSensitive(task, res, openedCategory);
    if (task.input.action === "navigate" || res.ok === false) return complete(task, res, visited);
    if (res.url) visited.push(res.url);
    const check = await checkAction(task, res, visited.at(-1) ?? task.url);
    if (!check.ok) return check.outcome;
    try {
      res = await actOnPage(task, check.url, check.expect);
    } catch (err) {
      return handleRunnerFailure(task, err, check.url);
    }
    const actedCategory = sensitiveHit(res);
    if (actedCategory) return pauseForSensitive(task, res, actedCategory);
    return complete(task, res, visited);
  }

  async function runGated(
    task: RunnableTask,
    call: GateCall,
    decision: GateDecision,
  ): Promise<BrowserTaskOutcome> {
    if (decision.kind === "deny") {
      return refused("site_not_allowed", `Browser action was denied (${decision.reason})`);
    }
    if (decision.kind === "allow") return runOnRunner(task);
    const instructions = `Approve before continuing: ${call.preview.title}`;
    return pause(task, {
      kind: "confirm",
      effectClass: call.effect,
      instructions,
      page: await inspectPage(task, task.url),
      summary: `${task.input.instructions?.trim() || instructions}\n\n${call.preview.body ?? ""}`,
    });
  }

  async function withLease(
    input: BrowserTaskInput,
    profile: BrowserProfile,
    run: (lease: BrowserSessionLease, markRunnerUsed: () => void) => Promise<BrowserTaskOutcome>,
  ): Promise<BrowserTaskOutcome> {
    const { workspaceId, sectorId, runId } = input.ctx;
    const acquired = await acquireBrowserSessionLease(deps.db, {
      workspaceId,
      sectorId,
      profileId: profile.id,
      holderRunId: runId,
      headed: input.headed === true || profile.headed,
      ...(deps.maxConcurrentBrowsers !== undefined
        ? { maxConcurrentBrowsers: deps.maxConcurrentBrowsers }
        : {}),
      ...(deps.leaseTtlMs !== undefined ? { ttlMs: deps.leaseTtlMs } : {}),
      now: getNow(),
    });
    if (!acquired.ok) return acquireRefusal(acquired);
    const { lease } = acquired;
    let handoffToHuman = false;
    let runnerUsed = false;
    try {
      const outcome = await run(lease, () => {
        runnerUsed = true;
      });
      handoffToHuman = outcome.kind === "intervention_required";
      return outcome;
    } finally {
      if (!handoffToHuman)
        await finalizeTaskBrowserLease(interventionDeps, {
          workspaceId,
          sectorId,
          profile,
          lease,
          runnerUsed,
          now: getNow(),
        });
    }
  }

  async function executeTask(input: BrowserTaskInput): Promise<BrowserTaskOutcome> {
    const { ctx } = input;
    const { workspaceId, sectorId } = ctx;
    const profile = await getBrowserProfile(deps.db, { workspaceId, profileId: input.profileId });
    const sectorPolicy = await sectorPolicyOf(deps.db, workspaceId, sectorId);
    const runner = profile
      ? {
          id: profile.runnerId,
          connected: hub.isOnline(profile.runnerId),
          features: [SECTOR_BROWSER_FEATURE, BROWSER_HEADED_FEATURE].filter((feature) =>
            hub.has(profile.runnerId, feature),
          ),
        }
      : null;
    const precond = validateBrowserTaskPreconditions({
      sectorId,
      sectorPolicy,
      profile,
      runner,
      action: input.action,
      url: input.url,
      headed: input.headed,
    });
    if (!precond.ok && precond.outcome === "refused") return refused(precond.code, precond.message);
    if (!profile) return refused("profile_missing", "Browser profile was not found");

    const auth = await authorizeRunner(ctx, profile.runnerId);
    if (!auth.ok) return auth.refusal;
    const url = precond.normalizedUrl;
    const base = { input, profile, url };

    if (!precond.ok) {
      return withLease(input, profile, (lease) =>
        pause(
          { ...base, lease },
          {
            kind: "login",
            effectClass: precond.effectClass,
            instructions: precond.message,
            page: { url, fingerprint: null },
          },
        ),
      );
    }

    const effectClass = classifyBrowserTaskEffect({
      action: input.action,
      url,
      submits: input.submits,
      irreversible: input.irreversible,
    });
    const call = gateCallOf(input, url, effectClass);
    const decision = evaluateEffect(riskOf(ctx), call);
    return withLease(input, profile, (lease, markRunnerUsed) => {
      let actDispatched = false;
      const task: RunnableTask = {
        ...base,
        lease,
        headed: precond.headed,
        markRunnerUsed,
        markActDispatched: () => {
          actDispatched = true;
        },
        wasActDispatched: () => actDispatched,
      };
      return runGated(task, call, decision).catch((err) => settleRefusedDispatch(task, err));
    });
  }

  async function executeApprovedTask(input: ApprovedBrowserTaskInput): Promise<BrowserTaskOutcome> {
    const parsed = httpUrl(input.url);
    if (!parsed) return refused("invalid_url", "URL is not valid");
    const url = parsed.toString();
    const { lease, profile, expectedFingerprint } = input;
    const headed = input.headed === true || profile.headed;
    let actDispatched = false;
    const task: RunnableTask = {
      input,
      profile,
      lease,
      url,
      headed,
      allowSensitive: input.allowSensitive === true,
      markActDispatched: () => {
        actDispatched = true;
      },
      wasActDispatched: () => actDispatched,
    };
    const visited = [url];
    try {
      if (expectedFingerprint !== null) {
        if (input.action === "navigate") return complete(task, await openPage(task), visited);
        return complete(task, await actOnPage(task, url, expectedFingerprint), visited);
      }
      const opened = await openPage(task);
      if (input.action === "navigate" || opened.ok === false) return complete(task, opened, visited);
      if (opened.url) visited.push(opened.url);
      const lastUrl = visited.at(-1) ?? url;
      let targetUrl = lastUrl;
      let expect: string | undefined;
      const guardsFill = input.action === "fill" && hub.has(profile.runnerId, BROWSER_FILL_EXPECT_FEATURE);
      if (isAimed(input.action) || guardsFill) {
        const inspected = await inspectTarget(task, lastUrl);
        targetUrl = [inspected.url, lastUrl].find((u) => httpUrl(u)) ?? url;
        if (!inspected.allowed) {
          const msg = "Browser action is not allowed on the current page";
          await record(task, { url: targetUrl, outcome: "blocked", message: msg });
          return refused("site_not_allowed", msg);
        }
        const fp = validFingerprint(inspected.fingerprint);
        if (!fp) {
          const msg = "Browser inspection did not return a page fingerprint";
          await record(task, { url: targetUrl, outcome: "error", message: msg });
          return refused("runner_error", msg);
        }
        expect = fp;
      }
      return complete(task, await actOnPage(task, targetUrl, expect), visited);
    } catch (err) {
      if (err instanceof DispatchRefusedError) {
        const r =
          "sensitive" in err.reason
            ? refused("site_not_allowed", `Sensitive site (${err.reason.sensitive}) blocked dispatch`)
            : err.reason.refusal;
        await record(task, { url: err.url, outcome: "blocked", message: r.message });
        return r;
      }
      return handleRunnerFailure(task, err, visited.at(-1) ?? url, false);
    }
  }

  async function settleInterventionDecision(
    input: ResumeProcessBrowserInterventionInput,
  ): Promise<ResumeProcessBrowserInterventionResult> {
    const resumed = await resumeProcessBrowserIntervention(interventionDeps, input);
    if (!resumed.ok) return resumed;
    try {
      await deps.onInterventionResumed?.(resumed);
    } finally {
      await finalizeTaskBrowserLease(interventionDeps, {
        workspaceId: input.workspaceId,
        sectorId: input.sectorId,
        profile: resumed.profile,
        lease: resumed.lease,
        runnerUsed: true,
        now: getNow(),
      });
    }
    return resumed;
  }

  return {
    executeTask,
    executeApprovedTask,
    verifyResume: async (input) => verifyBrowserResumeState(input),
    resumeIntervention: (input) => resumeProcessBrowserIntervention(interventionDeps, input),
    settleInterventionDecision,
    expireInterventions: async (input) => {
      const expired = await expireProcessBrowserInterventions(interventionDeps, input);
      await reconcileStrandedRunnerLeases(interventionDeps, {
        workspaceId: input?.workspaceId,
        sectorId: input?.sectorId,
        runnerId: input?.runnerId,
        now: input?.now ?? getNow(),
        closeTimeoutMs: input?.closeTimeoutMs,
      });
      return expired;
    },
  };
}
