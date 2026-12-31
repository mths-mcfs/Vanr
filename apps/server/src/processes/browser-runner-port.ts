import type {
  BrowserInterventionKind,
  BrowserProfile,
  BrowserSessionLease,
  EffectClass,
  InjectionSignal,
} from "@vanr/contract";
import {
  type AimedAction,
  type BrowserPolicy,
  consequenceOf,
  sensitiveCategory,
} from "@vanr/core/browser-policy";
import { type GateCall, type GateDecision, gate, RiskTracker, type RunRisk } from "@vanr/core/effects";
import { pageSignals } from "@vanr/core/injection";
import {
  BROWSER_FILL_EXPECT_FEATURE,
  BROWSER_HEADED_FEATURE,
  type BrowserActResult,
  type BrowserInspectResult,
  SECTOR_BROWSER_FEATURE,
} from "@vanr/core/runner-protocol";
import type { Db } from "@vanr/engine/db";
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
  type AcquireBrowserSessionLeaseResult,
  acquireBrowserSessionLease,
  getBrowserProfile,
  releaseBrowserSessionLease,
} from "../runners/browser-profiles";
import { RunnerCallError, type RunnerHub } from "../runners/hub";
import {
  type AuthorizedSectorScope,
  authorizeSectorPrincipal,
  type SectorScopeRefusal,
  sectorPolicyOf,
} from "../runners/sector-scope";
import {
  type BrowserTaskAction,
  type BrowserTaskInput,
  type BrowserTaskOutcome,
  type BrowserTaskRefusalCode,
  classifyBrowserTaskEffect,
  type SectorBrowserPort,
  validateBrowserTaskPreconditions,
  verifyBrowserResumeState,
} from "./browser-step";

type RunnerHubLike = Pick<RunnerHub, "isOnline" | "has" | "call">;
type InspectAction = AimedAction | "fill";
type PageResult = BrowserActResult & { fingerprint?: unknown; pageFingerprint?: unknown };
type PageState = { url: string; fingerprint: string | null };
type Refused = Extract<BrowserTaskOutcome, { kind: "refused" }>;
type ActionCheck = { ok: true; expect?: string } | { ok: false; outcome: BrowserTaskOutcome };

const MAX_WAIT_ACTION_MS = 30_000;
const WAIT_CALL_ALLOWANCE_MS = 10_000;
const INSTRUCTIONS_MAX = 4_000;
const SUMMARY_MAX = 4_000;

const AUTH_MESSAGES: Record<SectorScopeRefusal, string> = {
  not_found: "Sector was not found",
  archived: "Sector is archived",
  paused: "Sector is paused",
  no_runner_grant: "Runner is not granted to this sector",
  runner_gone: "Assigned runner is no longer available",
  no_folder_grant: "Runner folder is not granted to this sector",
  too_many_grants: "Sector has too many runner grants",
};

export interface SectorBrowserPortDeps {
  db: Db;
  runners: BrowserRunnerHub | RunnerHubLike;
  now?: () => Date;
  blobs?: AppDeps["blobs"];
  maxConcurrentBrowsers?: number;
  leaseTtlMs?: number;
  humanWaitMs?: number;
  evaluateEffect?: (run: RunRisk, call: GateCall) => GateDecision;
}

export interface SectorBrowserRuntimePort extends SectorBrowserPort {
  resumeIntervention(
    input: ResumeProcessBrowserInterventionInput,
  ): Promise<ResumeProcessBrowserInterventionResult>;
  expireInterventions(input?: ExpireProcessBrowserInterventionsInput): Promise<ExpiredBrowserIntervention[]>;
}

interface LeasedTask {
  input: BrowserTaskInput;
  profile: BrowserProfile;
  lease: BrowserSessionLease;
  scope: AuthorizedSectorScope;
  url: string;
}

interface RunnableTask extends LeasedTask {
  policy: BrowserPolicy;
  headed: boolean;
}

interface PauseInput {
  kind: BrowserInterventionKind;
  effectClass: EffectClass;
  instructions: string;
  page: PageState;
  summary?: string;
}

const refused = (code: BrowserTaskRefusalCode, message: string): Refused => ({
  kind: "refused",
  code,
  message,
});

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function acquireRefusal(result: Extract<AcquireBrowserSessionLeaseResult, { ok: false }>): Refused {
  switch (result.reason) {
    case "no_slot":
      return refused(
        "no_slot",
        `Browser concurrency limit reached (${result.activeCount}/${result.maxConcurrentBrowsers})`,
      );
    case "profile_busy":
      return refused("profile_busy", "Browser profile is in use by another session");
    case "profile_not_found":
      return refused("profile_missing", "Browser profile was not found");
    case "profile_inactive":
      return refused("profile_inactive", `Browser profile is not active (${result.status})`);
    case "runner_unavailable":
      return refused("runner_offline", "Assigned runner is unavailable");
    case "sector_unavailable":
      return refused("runner_error", "Sector is unavailable");
    case "no_runner_grant":
      return refused("runner_error", AUTH_MESSAGES.no_runner_grant);
  }
}

function mapRunnerError(err: unknown): BrowserTaskRefusalCode {
  if (!(err instanceof RunnerCallError)) return "runner_error";
  switch (err.code) {
    case "offline":
      return "runner_offline";
    case "no_slot":
      return "no_slot";
    case "not_allowed":
      return "site_not_allowed";
    case "unsupported":
      return "missing_browser_feature";
    default:
      return "runner_error";
  }
}

function isAimed(action: BrowserTaskAction): action is AimedAction {
  switch (action) {
    case "click":
    case "press":
    case "upload":
    case "check":
    case "select":
      return true;
    default:
      return false;
  }
}

const inspectActionOf = (action: BrowserTaskAction): InspectAction =>
  isAimed(action) || action === "fill" ? action : "click";

function consequenceDetailOf(input: BrowserTaskInput): string | undefined {
  if (input.action === "press") return input.key;
  return input.action === "select" ? input.text : undefined;
}

function httpUrl(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function readableUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

function sensitiveHit(res: PageResult): string | null {
  const landed = httpUrl(res.url);
  const category = landed ? sensitiveCategory(landed.hostname) : null;
  if (category) return category;
  const hit = res.blocked?.find((load) => load.reason === "sensitive" && !load.before);
  return hit ? (hit.detail ?? "sensitive") : null;
}

function fingerprintOf(res: PageResult): string | null {
  for (const value of [res.fingerprint, res.pageFingerprint]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

const signalsOf = (res: PageResult): InjectionSignal[] =>
  pageSignals(
    readableUrl(res.url),
    res.title,
    res.text,
    ...(res.dialogs ?? []).map((dialog) => dialog.message),
    ...(res.tabs ?? []).flatMap((tab) => [tab.title, readableUrl(tab.url)]),
  );

function actionDetails(input: BrowserTaskInput, url: string): Record<string, unknown> {
  return {
    action: input.action,
    url,
    ...(input.selector ? { selector: input.selector } : {}),
    ...(input.text ? { text: input.text } : {}),
    ...(input.key ? { key: input.key } : {}),
  };
}

const describeAction = (input: BrowserTaskInput, url: string) =>
  Object.entries(actionDetails(input, url))
    .map(([name, value]) => `${name}: ${String(value)}`)
    .join("\n");

function riskOf(ctx: BrowserTaskInput["ctx"]): RiskTracker {
  const tracker = new RiskTracker(ctx.risk.reasons);
  for (const flag of ctx.risk.flags) {
    if (!tracker.flags.has(flag)) tracker.raise({ flag, source: "process.risk" });
  }
  if (ctx.untrusted) tracker.raise({ flag: "A", source: "process.untrusted" });
  return tracker;
}

function gateCallOf(input: BrowserTaskInput, url: string, effect: EffectClass): GateCall {
  const target = new URL(url).origin;
  return {
    tool: `browser.${input.action}`,
    effect,
    destination: { kind: "external", allowed: true, target },
    input: {
      ...actionDetails(input, url),
      profileId: input.profileId,
      ...(input.submits ? { submits: true } : {}),
      ...(input.irreversible ? { irreversible: true } : {}),
    },
    preview: { title: `Browser ${input.action} on ${target}`, body: describeAction(input, url) },
  };
}

export function createSectorBrowserPort(deps: SectorBrowserPortDeps): SectorBrowserRuntimePort {
  const getNow = deps.now ?? (() => new Date());
  const hub = adaptBrowserRunnerHub(deps.runners as RunnerHubLike);
  const evaluateEffect = deps.evaluateEffect ?? gate;
  const interventionDeps: ProcessBrowserInterventionDeps = {
    db: deps.db,
    now: getNow,
    runners: deps.runners,
  };

  const callRunner = <T>(
    task: RunnableTask,
    op: "browser.open" | "browser.act" | "browser.inspect",
    args: Record<string, unknown>,
    timeoutMs = task.input.timeoutMs,
  ) =>
    hub.call<T>(
      task.profile.runnerId,
      op,
      {
        ...args,
        policy: task.policy,
        profileId: task.profile.profileKey,
        ...(task.headed ? { headed: true } : {}),
        leaseOwner: task.lease.id,
      },
      {
        agent: null,
        sector: task.scope,
        signal: task.input.ctx.signal,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    );

  const openPage = (task: RunnableTask) => callRunner<PageResult>(task, "browser.open", { url: task.url });

  function actOnPage(task: RunnableTask, expect?: string): Promise<PageResult> {
    const { action, selector, text, key, timeoutMs } = task.input;
    const ms =
      action === "wait" && timeoutMs !== undefined ? Math.min(timeoutMs, MAX_WAIT_ACTION_MS) : undefined;
    return callRunner<PageResult>(
      task,
      "browser.act",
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

  const inspectTarget = (task: RunnableTask) =>
    callRunner<BrowserInspectResult>(task, "browser.inspect", {
      action: inspectActionOf(task.input.action),
      ...(task.input.selector ? { selector: task.input.selector } : {}),
    });

  async function inspectPage(task: RunnableTask, fallbackUrl: string): Promise<PageState> {
    try {
      const res = await inspectTarget(task);
      if (!httpUrl(res?.url)) return { url: fallbackUrl, fingerprint: null };
      return { url: res.url, fingerprint: res.fingerprint || null };
    } catch (err) {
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
        action: actionDetails(input, task.url),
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
  ): Promise<BrowserTaskOutcome> {
    const code = err instanceof RunnerCallError ? err.code : null;
    const message = messageOf(err);
    const needsPerson = code === "person_driving" || code === "not_logged_in";
    await record(task, {
      url: lastUrl,
      outcome: needsPerson || code === "not_allowed" ? "blocked" : "error",
      message,
    });
    if (!needsPerson) return refused(mapRunnerError(err), message);
    return pause(task, {
      kind: code === "not_logged_in" ? "login" : "intervention",
      effectClass: "K3",
      instructions: message || "A person must finish this browser step",
      page: await inspectPage(task, lastUrl),
    });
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
    if (!isAimed(action) && !guardsFill) return { ok: true };
    let inspected: BrowserInspectResult;
    try {
      inspected = await inspectTarget(task);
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
    const allowed: ActionCheck = {
      ok: true,
      ...(inspected.fingerprint ? { expect: inspected.fingerprint } : {}),
    };
    if (!isAimed(action)) return allowed;
    const consequence = consequenceOf(inspected.element, action, consequenceDetailOf(input));
    if (consequence === null) return allowed;
    const effectClass = classifyBrowserTaskEffect({
      action,
      url: targetUrl,
      submits: true,
      irreversible: true,
    });
    const call = gateCallOf(input, targetUrl, effectClass);
    const decision = evaluateEffect(riskOf(input.ctx), call);
    if (decision.kind === "deny") return block(`Browser action was denied (${decision.reason})`);
    if (decision.kind === "allow") return allowed;
    const instructions = `Approve before continuing: ${call.preview.title} (${consequence})`;
    const label = inspected.element?.label;
    const outcome = await pause(task, {
      kind: "confirm",
      effectClass,
      instructions,
      page: { url: targetUrl, fingerprint: inspected.fingerprint || null },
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
      res = await actOnPage(task, check.expect);
    } catch (err) {
      return handleRunnerFailure(task, err, visited.at(-1) ?? task.url);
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
    run: (lease: BrowserSessionLease) => Promise<BrowserTaskOutcome>,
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
    try {
      const outcome = await run(lease);
      handoffToHuman = outcome.kind === "intervention_required";
      return outcome;
    } finally {
      if (!handoffToHuman) {
        await releaseBrowserSessionLease(deps.db, {
          workspaceId,
          sectorId,
          leaseId: lease.id,
          expectedGeneration: lease.generation,
          now: getNow(),
        }).catch((err) => log.warn("process_browser.lease_release_failed", { err, leaseId: lease.id }));
      }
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

    const auth = await authorizeSectorPrincipal(deps.db, {
      workspaceId,
      sectorId,
      runnerId: profile.runnerId,
    });
    if (!auth.ok) {
      return refused(
        auth.reason === "runner_gone" ? "runner_offline" : "runner_error",
        AUTH_MESSAGES[auth.reason],
      );
    }
    const url = precond.normalizedUrl;
    const base = { input, profile, scope: auth.scope, url };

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
    return withLease(input, profile, (lease) =>
      runGated({ ...base, lease, policy: precond.policy, headed: precond.headed }, call, decision),
    );
  }

  return {
    executeTask,
    verifyResume: async (input) => verifyBrowserResumeState(input),
    resumeIntervention: (input) => resumeProcessBrowserIntervention(interventionDeps, input),
    expireInterventions: (input) => expireProcessBrowserInterventions(interventionDeps, input),
  };
}
