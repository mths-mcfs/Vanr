// Claude Code and Codex use the plan (Claude Pro/Max, ChatGPT) of whoever paired the runner. The login stays
// in that runner's CLI; the server never sees a token. The subscription is personal (Anthropic's and
// OpenAI's terms treat the plan that way), and this is a lock, not an option: the agent that thinks with the
// plan only talks to whoever paired it (`planOwnerUserId` in the rule of `runtime/route.ts`), and only that
// person's messages, routines and assignments run on the plan. Not even the API fallback serves another person.
import {
  type AgentHarness,
  type CredentialProvider,
  HARNESS_EXECUTORS,
  type HarnessExecutor,
  type HarnessOption,
  type HarnessUnavailableReason,
  type RunnerAccess,
  type RunnerCli,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { DEFAULT_MODEL, findModel, MODELS, utilityModel } from "@vanr/engine/models/catalog";
import { ACP_HARNESS_FEATURE } from "@vanr/engine/runner-protocol";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { AgentRow } from "../agents";
import type { AppDeps } from "../context";
import { forbidden, HttpError } from "../http";
import { answeringTarget } from "../models";
import { talkBlock } from "../runtime/route";
import type { RunnerRow } from "./runners";

const { runners } = schema;

export type Executor = HarnessExecutor;

export interface ExecutorSpec {
  readonly label: string;
  readonly tool: keyof RunnerAccess["tools"];
  readonly requiresFeature: string | null;
  readonly acceptedLogins: readonly RunnerCli["login"][];
  readonly models: { value: string; label: string; recommended?: boolean }[];
}

const DEFAULT_MODEL_OPTION = { value: "", label: "Default", recommended: true } as const;

const modelsFromProviders = (
  ...providers: readonly CredentialProvider[]
): { value: string; label: string; recommended?: boolean }[] => [
  DEFAULT_MODEL_OPTION,
  ...MODELS.filter((m) => providers.includes(m.provider)).map((m) => ({ value: m.id, label: m.label })),
];

const ACP_MODELS = modelsFromProviders("anthropic", "openai", "google");

/**
 * Safe CLI/ACP model identifier: non-empty IDs must start with an alphanumeric character (blocking flag
 * injection such as `-m` or `--evil`) and contain no whitespace, control characters, or shell metacharacters.
 */
export const HARNESS_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/;

export const EXECUTOR_SPECS: Record<Executor, ExecutorSpec> = {
  claude_code: {
    label: "Claude Code",
    tool: "claude",
    requiresFeature: null,
    acceptedLogins: ["subscription"],
    models: [
      DEFAULT_MODEL_OPTION,
      { value: "opus", label: "Opus" },
      { value: "sonnet", label: "Sonnet" },
      { value: "haiku", label: "Haiku" },
    ],
  },
  codex: {
    label: "Codex",
    tool: "codex",
    requiresFeature: null,
    acceptedLogins: ["subscription"],
    models: modelsFromProviders("openai"),
  },
  antigravity: {
    label: "Antigravity",
    tool: "antigravity",
    requiresFeature: ACP_HARNESS_FEATURE,
    acceptedLogins: ["subscription"],
    models: modelsFromProviders("google"),
  },
  acp: {
    label: "ACP Agent",
    tool: "acp",
    requiresFeature: ACP_HARNESS_FEATURE,
    acceptedLogins: ["configured"],
    models: ACP_MODELS,
  },
  opencode: {
    label: "OpenCode",
    tool: "opencode",
    requiresFeature: ACP_HARNESS_FEATURE,
    acceptedLogins: ["subscription"],
    models: ACP_MODELS,
  },
  cursor: {
    label: "Cursor",
    tool: "cursor",
    requiresFeature: ACP_HARNESS_FEATURE,
    acceptedLogins: ["subscription"],
    models: ACP_MODELS,
  },
  cline: {
    label: "Cline",
    tool: "cline",
    requiresFeature: ACP_HARNESS_FEATURE,
    acceptedLogins: ["subscription"],
    models: ACP_MODELS,
  },
  copilot: {
    label: "GitHub Copilot",
    tool: "copilot",
    requiresFeature: ACP_HARNESS_FEATURE,
    acceptedLogins: ["subscription"],
    models: ACP_MODELS,
  },
  hermes: {
    label: "Hermes",
    tool: "hermes",
    requiresFeature: ACP_HARNESS_FEATURE,
    acceptedLogins: ["configured"],
    models: ACP_MODELS,
  },
};

export const EXECUTOR_NAME: Record<Executor, string> = Object.fromEntries(
  HARNESS_EXECUTORS.map((executor) => [executor, EXECUTOR_SPECS[executor].label]),
) as Record<Executor, string>;

/** Models of each CLI (empty = the CLI's default, which follows the plan). */
export const EXECUTOR_MODELS: Record<Executor, { value: string; label: string; recommended?: boolean }[]> =
  Object.fromEntries(
    HARNESS_EXECUTORS.map((executor) => [executor, EXECUTOR_SPECS[executor].models]),
  ) as Record<Executor, { value: string; label: string; recommended?: boolean }[]>;

export const executorModelOk = (executor: Executor, model: string) =>
  EXECUTOR_MODELS[executor].some((m) => m.value === model) ||
  (executor !== "claude_code" && HARNESS_MODEL_ID_RE.test(model));

/** Why this runner doesn't do for the executor (null: it does, it only has to be online). */
export function executorProblem(
  runner: RunnerRow | null,
  executor: Executor,
  hasFeature?: (feature: string) => boolean,
): HarnessUnavailableReason | null {
  if (!runner) return "no_environment";
  const spec = EXECUTOR_SPECS[executor];
  if (spec.requiresFeature && !hasFeature?.(spec.requiresFeature)) return "runner_old";
  if (!runner.executors.includes(executor)) return "not_installed";
  if (!runner.access.tools[spec.tool]) return "tool_off";
  const login = runner.cli[executor]?.login;
  if (!login || !spec.acceptedLogins.includes(login)) return "not_logged_in";
  return null;
}

/** Using the plan of whoever paired it: only that person. */
export const canUsePlan = (userId: string | null, runner: Pick<RunnerRow, "pairedByUserId">) =>
  userId !== null && runner.pairedByUserId === userId;

/** The agent with whoever paired its runner, if it thinks with the plan (the rule of who talks to it). */
export type Talker = AgentRow & { planOwnerUserId: string | null };

/**
 * Loads who paired the runner of each agent that thinks with the plan. Without a runner (or with it
 * removed) the agent uses no plan at all, and its audience applies.
 */
export async function withPlanOwners(db: Db, rows: AgentRow[]): Promise<Talker[]> {
  const ids = [
    ...new Set(rows.flatMap((r) => (r.harnessKind !== "model" && r.environmentId ? [r.environmentId] : []))),
  ];
  const owners = ids.length
    ? await db
        .select({ id: runners.id, pairedByUserId: runners.pairedByUserId })
        .from(runners)
        .where(and(inArray(runners.id, ids), isNull(runners.removedAt)))
    : [];
  const byId = new Map(owners.map((o) => [o.id, o.pairedByUserId]));
  return rows.map((r) => ({
    ...r,
    planOwnerUserId:
      r.harnessKind !== "model" && r.environmentId ? (byId.get(r.environmentId) ?? null) : null,
  }));
}

export async function withPlanOwner(db: Db, row: AgentRow): Promise<Talker> {
  const [talker] = await withPlanOwners(db, [row]);
  return talker ?? { ...row, planOwnerUserId: null };
}

export const PERSONAL_PLAN_TEXT =
  "thinks with the personal plan of who paired its environment and only talks to that person";

export const personalPlanError = () =>
  new HttpError(403, "agent.personal_plan", `This agent ${PERSONAL_PLAN_TEXT}`);

/** A personal-plan agent only takes part in what was asked by whoever paired its runner (a debate's table). */
export async function requirePlanOwners(db: Db, rows: AgentRow[], askedBy: string | null): Promise<void> {
  for (const a of await withPlanOwners(db, rows))
    if (a.planOwnerUserId !== null && a.planOwnerUserId !== askedBy) throw personalPlanError();
}

/** Blocks whoever doesn't talk to the agent: outside the audience, or another person on a personal-plan agent. */
export async function requireCanTalk(db: Db, agent: AgentRow, userId: string): Promise<void> {
  const block = talkBlock(await withPlanOwner(db, agent), userId);
  if (block === "personal_plan") throw personalPlanError();
  if (block) throw forbidden("This agent only talks to its audience");
}

async function liveRunner(db: Db, id: string | null): Promise<RunnerRow | null> {
  if (!id) return null;
  const [row] = await db
    .select()
    .from(runners)
    .where(and(eq(runners.id, id), isNull(runners.removedAt)));
  return row ?? null;
}

function executorOption(
  executor: Executor,
  runner: RunnerRow | null,
  viewerId: string,
  hasFeature?: (feature: string) => boolean,
): HarnessOption {
  const problem =
    executorProblem(runner, executor, hasFeature) ??
    (runner && !canUsePlan(viewerId, runner) ? "personal_plan" : null);
  return {
    kind: executor,
    available: problem === null,
    reason: problem,
    defaultModel: "",
    models: EXECUTOR_MODELS[executor],
  };
}

const LEGACY_EXECUTORS: readonly Executor[] = ["claude_code", "codex"];

const isAcpExecutor = (kind: string): boolean =>
  kind !== "model" && kind !== "claude_code" && kind !== "codex";

function visibleExecutorsFor(
  runner: RunnerRow | null,
  hasFeature: ((feature: string) => boolean) | undefined,
  savedHarness?: AgentRow["harnessKind"],
): readonly Executor[] {
  const hasAcp =
    (runner !== null &&
      (hasFeature?.(ACP_HARNESS_FEATURE) === true || runner.executors.some(isAcpExecutor))) ||
    (savedHarness !== undefined && isAcpExecutor(savedHarness));
  return hasAcp ? HARNESS_EXECUTORS : LEGACY_EXECUTORS;
}

export async function executorOptionFor(
  deps: AppDeps,
  agent: Pick<AgentRow, "environmentId">,
  executor: Executor,
  viewerId: string,
): Promise<HarnessOption> {
  const environment = await liveRunner(deps.db, agent.environmentId);
  const hasFeature = environment ? (feature: string) => deps.runners.has(environment.id, feature) : undefined;
  return executorOption(executor, environment, viewerId, hasFeature);
}

/** The agent's harness as seen by whoever opens the screen (the options depend on who may use the plan). */
export async function harnessView(deps: AppDeps, agent: AgentRow, viewerId: string): Promise<AgentHarness> {
  const environment = await liveRunner(deps.db, agent.environmentId);
  const mine = await deps.db
    .select()
    .from(runners)
    .where(
      and(
        eq(runners.workspaceId, agent.workspaceId),
        isNull(runners.removedAt),
        eq(runners.pairedByUserId, viewerId),
      ),
    );
  // The test model runs any model: the saved one's provider fills the list. With no key at all, nothing runs.
  const target = await answeringTarget(deps, agent);
  let defaultModel = "";
  let modelOptions: HarnessOption["models"] = [];
  if (target.kind === "custom") {
    defaultModel = target.models[0]?.id ?? "";
    modelOptions = target.models.map((m, idx) => ({
      value: m.id,
      label: m.label?.trim() || m.id,
      ...(idx === 0 ? { recommended: true } : {}),
    }));
  } else if (target.kind === "native") {
    defaultModel = utilityModel(target.provider, DEFAULT_MODEL);
    modelOptions = MODELS.filter((m) => m.provider === target.provider).map((m) => ({
      value: m.id,
      label: m.label,
      ...(m.recommended ? { recommended: true } : {}),
    }));
  } else if (target.kind === "any") {
    const provider = findModel(agent.model)?.provider ?? "anthropic";
    defaultModel = utilityModel(provider, DEFAULT_MODEL);
    modelOptions = MODELS.filter((m) => m.provider === provider).map((m) => ({
      value: m.id,
      label: m.label,
      ...(m.recommended ? { recommended: true } : {}),
    }));
  }
  const model: HarnessOption = {
    kind: "model",
    available: true,
    reason: null,
    defaultModel,
    models: modelOptions,
  };
  const environmentHas = environment
    ? (feature: string) => deps.runners.has(environment.id, feature)
    : undefined;
  const environmentExecutors = visibleExecutorsFor(environment, environmentHas, agent.harnessKind);
  return {
    harness: agent.harnessKind,
    resolvedModel: agent.harnessKind === "model" ? agent.model : (agent.harnessModel ?? ""),
    fallback: agent.harnessFallback,
    options: [
      model,
      ...environmentExecutors.map((executor) =>
        executorOption(executor, environment, viewerId, environmentHas),
      ),
    ],
    runners: mine.map((m) => {
      const hasFeature = (feature: string) => deps.runners.has(m.id, feature);
      const runnerExecutors = visibleExecutorsFor(m, hasFeature);
      return {
        runnerId: m.id,
        name: m.name,
        online: deps.runners.isOnline(m.id),
        options: runnerExecutors.map((executor) => executorOption(executor, m, viewerId, hasFeature)),
      };
    }),
    environment: agent.environmentId,
  };
}

export type UnavailableCode =
  | HarnessUnavailableReason
  | "offline"
  | "paused"
  | "plan_limit"
  | "harness_failed";

export type RunHarness =
  | { kind: "model" }
  | { kind: "remote"; executor: Executor; runner: RunnerRow; model: string | null }
  | { kind: "unavailable"; executor: Executor; code: UnavailableCode; runner: RunnerRow | null };

/**
 * Who thinks in this run. `userId` is the person who asked (their message or routine). A request from
 * another person gives `personal_plan`, which doesn't fall to the API fallback: the plan's agent serves
 * no one but whoever paired it.
 */
export async function runHarnessFor(
  deps: AppDeps,
  agent: AgentRow,
  userId: string | null,
): Promise<RunHarness> {
  // The Principal Agent is the workspace's: it never thinks on someone's personal plan, whatever its row says.
  if (agent.harnessKind === "model" || agent.isPrimary) return { kind: "model" };
  const executor = agent.harnessKind;
  const runner = await liveRunner(deps.db, agent.environmentId);
  const out = (code: UnavailableCode): RunHarness => ({ kind: "unavailable", executor, code, runner });
  if (!runner) return out("no_environment");
  // Who asks comes before the runner's state: `offline` and the like fall to the fallback, `personal_plan` doesn't.
  if (!canUsePlan(userId, runner)) return out("personal_plan");
  if (!deps.runners.isOnline(runner.id)) return out("offline");
  if (runner.paused) return out("paused");
  const problem = executorProblem(runner, executor, (feature) => deps.runners.has(runner.id, feature));
  if (problem) return out(problem);
  return { kind: "remote", executor, runner, model: agent.harnessModel || null };
}
