// Agents: registry, channels, harness, credentials, runs, usage, the agent's inbox, the team and skills.

import {
  AGENT_BODIES,
  AGENT_EXTRAS,
  AGENT_INKS,
  AGENT_MOUTHS,
  type AgentAppearance,
  type AgentInbox,
  CREDENTIAL_PROVIDERS,
  type Credential,
  type CustomModelSpec,
  can,
  HARNESS_EXECUTORS,
  type InstructionVersion,
  type Model,
  type Run,
  type RunActivity,
  type RunPlanStep,
  type RunStep,
  type Team,
  type WorkingRun,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import {
  ADVISOR_MAX_USES,
  ADVISOR_PAIRS,
  advisorPairOk,
  DEFAULT_MODEL,
  findModel,
  MODELS,
  utilityModel,
} from "@vanr/engine/models/catalog";
import { PRICES } from "@vanr/engine/models/prices";
import { ANSWER_MODES } from "@vanr/engine/reply-rule";
import { keyPreview } from "@vanr/engine/seal";
import { HANDLE_RE } from "@vanr/engine/text";
import { activitiesFromSteps, planFromSteps, type StoredStep } from "@vanr/engine/work-state";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { type InstructionVersionRow, initialInstructions, writeInstructions } from "../agent-memory";
import {
  AGENT_ROLES,
  type AgentRow,
  agentChannels,
  agentInWorkspace,
  channelViewer,
  lockPrincipal,
  monthStart,
  outsideAnonymousDebate,
  principalOf,
  requireActiveAgent,
  requireAgentEditor,
  requireCredential,
  seesSpend,
  toAgent,
  toAgentDetail,
} from "../agents";
import { readableChannel } from "../channels";
import { type AppDeps, type AppEnv, requireUser, type WorkspaceMember } from "../context";
import { archiveAgent, waitingForMe } from "../control";
import { isUniqueViolation, pgConstraint } from "../db-errors";
import { importInstructions, parseGithubUrl } from "../github";
import { badRequest, conflict, forbidden, HttpError, notFound, param, readJson, readQuery } from "../http";
import { BUILTIN_SCOPES } from "../integrations/catalog";
import { followOwner } from "../integrations/connector-tasks";
import { repoReadToken } from "../integrations/github-app";
import { takenHandles } from "../members";
import {
  type AnsweringTarget,
  answeringTarget,
  credentialOf,
  credentialProvidersOf,
  defaultModelOf,
  holdWorkspaceKeys,
  platformKeyAvailable,
  type TestModelCheck,
  validateCustomBaseUrl,
} from "../models";
import { mayStopRun, readableRun, readableRuns } from "../run-access";
import { recheckLiveViews } from "../runners/browser-live";
import {
  type Executor,
  executorModelOk,
  executorOptionFor,
  harnessView,
  withPlanOwner,
  withPlanOwners,
} from "../runners/plans";
import { requireMember, requirePermission, WORKSPACE } from "../workspace-scope";
import { toSkill } from "./skills";

const { agents, credentials, channels, channelMemberships, members, users, runs, runEvents, workspaces } =
  schema;
const { skills, skillGrants, messages, agentGrants, instructionVersions } = schema;

function toInstructionVersion(v: InstructionVersionRow): InstructionVersion {
  return {
    id: v.id,
    agentId: v.agentId,
    seq: v.seq,
    text: v.text,
    author: { type: v.authorKind, id: v.authorId },
    reason: v.reason,
    source: v.source,
    proposalId: v.proposalId,
    restoredFromSeq: v.restoredFromSeq,
    createdAt: v.createdAt.toISOString(),
  };
}

const part = z.string().trim().min(1).max(32);
/** The free parts stay free text; the body, the ink, the mouth and the extra take only the contract's lists. */
const appearance = z
  .object({
    color: part,
    eyes: part,
    adornment: part,
    body: z.enum(AGENT_BODIES).optional(),
    ink: z.enum(AGENT_INKS).optional(),
    mouth: z.enum(AGENT_MOUTHS).optional(),
    extra: z.enum(AGENT_EXTRAS).optional(),
  })
  .strict() satisfies z.ZodType<AgentAppearance>;
const DEFAULT_APPEARANCE: AgentAppearance = { color: "teal", eyes: "dots", adornment: "none" };
const audience = z
  .object({
    mode: z.enum(["everyone", "people", "owner"]),
    userIds: z.array(z.string().min(1).max(64)).max(200),
  })
  .strict();
const catalogModelId = z.string().refine((m) => findModel(m) !== null, "Unknown model");
const agentModelId = z.string().trim().min(1).max(120);
const budget = z.number().min(0).max(100_000).nullable();
const advisor = z
  .object({ model: catalogModelId, maxUses: z.number().int().min(1).max(ADVISOR_MAX_USES) })
  .strict()
  .nullable();

/**
 * The advisor columns for the agent's final model. A request with an invalid pair is rejected; changing the
 * model without touching the advisor turns off one that no longer holds (Opus has no advisor).
 */
function advisorColumns(
  model: string,
  asked: z.infer<typeof advisor> | undefined,
  current: { advisorModel: string | null } | null,
  supportsAdvisor = true,
): { advisorModel?: string | null; advisorMaxUses?: number } {
  if (asked === undefined) {
    if (current?.advisorModel && (!supportsAdvisor || !advisorPairOk(model, current.advisorModel))) {
      return { advisorModel: null };
    }
    return {};
  }
  if (asked === null) return { advisorModel: null };
  if (!supportsAdvisor || !advisorPairOk(model, asked.model))
    throw new HttpError(400, "agent.advisor_pair", "This model can't use that advisor", {
      field: "advisor",
      model,
      advisor: asked.model,
    });
  return { advisorModel: asked.model, advisorMaxUses: asked.maxUses };
}

async function supportsAdvisorFor(
  tx: Db,
  payer: Pick<AgentRow, "workspaceId" | "credentialId">,
  target: AnsweringTarget,
) {
  if (target.kind === "native") return target.provider === "anthropic";
  if (target.kind !== "any") return false;
  const cred = await credentialOf(tx, payer);
  return !(cred && !cred.revokedAt && cred.provider === "custom");
}

type KeysHeld = { tx: Db; testModel: TestModelCheck };

/**
 * The transaction that writes an agent's key or model, with the workspace's keys held (`holdWorkspaceKeys`) before
 * `work` checks them: a revocation that landed first is seen by the checks, and one that comes later waits for the
 * write, then takes the agent off the key. The test model's check reads outside the transaction, so it comes first.
 */
async function withKeysHeld<T>(
  deps: AppDeps,
  workspaceId: string,
  work: (held: KeysHeld) => Promise<T>,
): Promise<T> {
  const testModel = await deps.testModelFor(workspaceId);
  return deps.db.transaction(async (tx) => {
    await holdWorkspaceKeys(tx, workspaceId, "share");
    return work({ tx, testModel });
  });
}

/**
 * Whose models the agent may take, read with the keys held: the resolved target, or Anthropic's native catalog
 * when no key answers so a key that just went away doesn't let its provider's models in.
 */
async function allowedTarget(
  deps: AppDeps,
  payer: Pick<AgentRow, "workspaceId" | "credentialId">,
  held: KeysHeld,
): Promise<AnsweringTarget> {
  const target = await answeringTarget(deps, payer, held);
  return target.kind === "none" ? { kind: "native", provider: "anthropic" } : target;
}

function defaultModelForTarget(target: AnsweringTarget): string {
  if (target.kind === "custom") return target.models[0]?.id ?? DEFAULT_MODEL;
  if (target.kind === "native") return utilityModel(target.provider, DEFAULT_MODEL);
  return DEFAULT_MODEL;
}

function modelRunsOnTarget(target: AnsweringTarget, model: string): boolean {
  if (target.kind === "any") return findModel(model) !== null;
  if (target.kind === "custom") return target.models.some((m) => m.id === model);
  if (target.kind === "native") return findModel(model)?.provider === target.provider;
  return false;
}

/** A credential only runs its own provider's models: the pair is refused here, before a run fails on it. */
async function requireModelRuns(
  deps: AppDeps,
  payer: Pick<AgentRow, "workspaceId" | "credentialId">,
  model: string,
  held: KeysHeld,
) {
  const target = await allowedTarget(deps, payer, held);
  if (target.kind === "any") {
    if (findModel(model) !== null) return;
    const cred = await credentialOf(held.tx, payer);
    if (
      cred &&
      !cred.revokedAt &&
      cred.provider === "custom" &&
      (cred.extra.customModels ?? []).some((m) => m.id === model)
    ) {
      return;
    }
    throw badRequest("Unknown model", { field: "model" });
  }
  if (target.kind === "native") {
    const listed = findModel(model);
    if (!listed) throw badRequest("Unknown model", { field: "model" });
    if (listed.provider !== target.provider) {
      throw badRequest("The agent's credential does not run this model", {
        field: "model",
        provider: target.provider,
      });
    }
    return;
  }
  if (target.kind === "custom") {
    if (!target.models.some((m) => m.id === model)) {
      throw badRequest("The agent's credential does not run this model", {
        field: "model",
        provider: "custom",
      });
    }
    return;
  }
  throw badRequest("The agent's credential does not run this model", { field: "model" });
}

/** The agent, if its model, credential and advisor are still the ones that were checked: another edit may have landed. */
const samePair = (row: AgentRow) =>
  and(
    eq(agents.id, row.id),
    eq(agents.model, row.model),
    sql`${agents.credentialId} is not distinct from ${row.credentialId}`,
    sql`${agents.advisorModel} is not distinct from ${row.advisorModel}`,
  );
const pairChanged = () => conflict("agent.changed", "Someone else just changed this agent. Try again.");
/** A workspace has exactly one active agent, its Principal Agent: another one is never created. */
const singleton = () =>
  conflict("agent.singleton", "This workspace already has its Principal Agent; it has no other agents");

const agentFields = {
  name: z.string().trim().min(1).max(60),
  role: z.enum(AGENT_ROLES),
  instructions: z.string().max(20_000),
  model: agentModelId,
  ownerUserId: z.string().min(1).max(64),
  audience,
  credentialId: z.string().min(1).max(64).nullable(),
  budgetPerMonthUsd: budget,
  appearance,
  advisor,
};

const createInput = z
  .object({
    ...agentFields,
    handle: z.string().trim().toLowerCase().regex(HANDLE_RE, "Use 2-32 letters, numbers, - or _"),
    instructions: agentFields.instructions.optional(),
    model: agentModelId.optional(),
    ownerUserId: agentFields.ownerUserId.optional(),
    audience: audience.optional(),
    credentialId: agentFields.credentialId.optional(),
    budgetPerMonthUsd: budget.optional(),
    appearance: appearance.optional(),
    channelIds: z.array(z.string().min(1).max(64)).max(100).optional(),
    advisor: advisor.optional(),
  })
  .strict();

const updateInput = z
  .object({
    name: agentFields.name,
    role: agentFields.role,
    instructions: agentFields.instructions,
    model: agentFields.model,
    ownerUserId: agentFields.ownerUserId,
    audience: agentFields.audience,
    credentialId: agentFields.credentialId,
    budgetPerMonthUsd: agentFields.budgetPerMonthUsd,
    appearance: agentFields.appearance,
    advisor: agentFields.advisor,
    instructionsReason: z.string().trim().max(500),
  })
  .partial()
  .strict();

async function requireMemberIds(db: Db, workspaceId: string, ids: string[]) {
  if (ids.length === 0) return;
  const rows = await db
    .select({ id: members.userId })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, ids)));
  if (rows.length !== new Set(ids).size) throw badRequest("Unknown member", { field: "userIds" });
}

async function workspaceChannelIds(db: Db, workspaceId: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(eq(channels.workspaceId, workspaceId), eq(channels.kind, "channel"), inArray(channels.id, ids)),
    );
  if (rows.length !== new Set(ids).size) throw badRequest("Unknown channel", { field: "channelIds" });
  return rows.map((r) => r.id);
}

/** Of these channels, the private ones the person is not a member of. */
function privateChannelsOutside(db: Db, userId: string, ids: string[]) {
  return db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(
        inArray(channels.id, ids),
        eq(channels.visibility, "private"),
        notInArray(
          channels.id,
          db
            .select({ id: channelMemberships.channelId })
            .from(channelMemberships)
            .where(and(eq(channelMemberships.memberType, "person"), eq(channelMemberships.memberId, userId))),
        ),
      ),
    );
}

/**
 * The live runs the person may see, each with its `what`: the detail's rule (`readableRun`), so a live run of a
 * channel they don't read, of a delegation from such a channel or of a debate that hasn't revealed who spoke
 * neither shows nor says it exists. A live run without its row yet doesn't show either.
 */
async function revealedRuns(
  db: Db,
  me: WorkspaceMember,
  active: readonly { runId: string }[],
): Promise<Map<string, string>> {
  if (active.length === 0) return new Map();
  const rows = await db
    .select({ id: runs.id, what: runs.what })
    .from(runs)
    .where(
      and(
        readableRuns(db, me),
        inArray(
          runs.id,
          active.map((a) => a.runId),
        ),
      ),
    );
  return new Map(rows.map((r) => [r.id, r.what]));
}

/** The agents busy for this person: busy only on a live run they may see, so it doesn't tell a hidden one exists. */
async function busyFor(deps: AppDeps, me: WorkspaceMember): Promise<Set<string>> {
  const active = deps.runtime.activeRuns({ workspaceId: me.workspaceId });
  const shown = await revealedRuns(deps.db, me, active);
  return new Set(active.filter((a) => shown.has(a.runId)).map((a) => a.agentId));
}

/**
 * What a live run already did, by the activity contract over its events: whoever opens the conversation mid-run
 * sees the steps and the plan instead of an empty screen. Only for a run the caller already found readable.
 */
async function timelineOf(
  db: Db,
  runId: string,
): Promise<{ activities: RunActivity[]; plan: RunPlanStep[] | null }> {
  const steps: StoredStep[] = (
    await db.select().from(runEvents).where(eq(runEvents.runId, runId)).orderBy(asc(runEvents.seq))
  ).map((s) => ({
    seq: s.seq,
    kind: s.kind,
    at: s.createdAt.toISOString(),
    data: s.data as StoredStep["data"],
  }));
  return { activities: activitiesFromSteps(runId, steps), plan: planFromSteps(steps) };
}

/** A run as the person reads it: its spend (cost and tokens) only with view_usage (`seesSpend`). */
export function toRun(row: typeof runs.$inferSelect, sees: boolean): Run {
  return {
    id: row.id,
    agentId: row.agentId,
    channelId: row.channelId,
    threadId: row.threadId,
    status: row.status,
    what: row.what,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    repo: null,
    blockedRepo: null,
    error: row.error,
    errorCode: row.errorCode,
    errorVars: row.errorVars ?? null,
    inputTokens: sees ? row.inputTokens : null,
    cachedTokens: sees ? row.cachedTokens : null,
    outputTokens: sees ? row.outputTokens : null,
    costUsd: sees ? row.costUsd : null,
    sourceMessageId: row.sourceMessageId,
  };
}

function toCredential(row: typeof credentials.$inferSelect): Credential {
  return {
    id: row.id,
    label: row.label,
    provider: row.provider,
    keyPreview: row.keyPreview,
    ...(row.provider === "custom"
      ? {
          baseUrl: row.extra.baseUrl ?? null,
          customModels: row.extra.customModels ?? [],
        }
      : {}),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toCustomModelItem(spec: CustomModelSpec): Model {
  return {
    id: spec.id,
    label: spec.label?.trim() || spec.id,
    provider: "custom",
    inputPricePerMillion: spec.inputPricePerMillion ?? 0,
    outputPricePerMillion: spec.outputPricePerMillion ?? 0,
    advisors: [],
    available: true,
  };
}

function nativeModelsFor(providers: ReadonlySet<string>, at: Date): Model[] {
  return MODELS.flatMap((m) => {
    const price = PRICES.at(m.id, at);
    if (!price || !providers.has(m.provider)) return [];
    return {
      id: m.id,
      label: m.label,
      provider: m.provider,
      inputPricePerMillion: price.input,
      outputPricePerMillion: price.output,
      advisors: [...(ADVISOR_PAIRS[m.id] ?? [])],
      available: true,
    };
  });
}

const firstSentence = (text: string) => {
  const line = text.trim().split(/\n+/)[0] ?? "";
  const sentence = /^(.{1,160}?[.!?])(\s|$)/.exec(line)?.[1] ?? line.slice(0, 160);
  return sentence.trim();
};

export function registerAgents(app: Hono<AppEnv>) {
  app.get("/api/v1/models", async (c) => {
    const user = requireUser(c);
    const { db, now } = c.get("deps");
    const q = readQuery(
      c,
      z.object({
        workspaceId: z.string().trim().min(1).max(64).optional(),
        credentialId: z.string().trim().min(1).max(64).optional(),
      }),
    );
    if (q.credentialId && !q.workspaceId) {
      throw badRequest("workspaceId is required when filtering by credentialId", { field: "workspaceId" });
    }
    const at = now();
    if (!q.workspaceId) {
      // Another provider's models only show to whoever sets agents up in a workspace with its key.
      const providers = (await credentialProvidersOf(db, user.id)).add("anthropic");
      const models = nativeModelsFor(providers, at);
      const rawDefault = await defaultModelOf(db, user.id);
      return c.json({
        models,
        defaultModel: models.some((m) => m.id === rawDefault) ? rawDefault : "",
      });
    }
    const [membership] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.workspaceId, q.workspaceId), eq(members.userId, user.id)));
    if (!membership) throw forbidden();
    const canManage = can(membership.role, "manage_agents") || can(membership.role, "manage_credentials");
    if (!canManage) {
      if (q.credentialId) throw forbidden();
      return c.json({
        models: nativeModelsFor(new Set(["anthropic"]), at),
        defaultModel: DEFAULT_MODEL,
      });
    }
    if (q.credentialId) {
      const [cred] = await db
        .select()
        .from(credentials)
        .where(
          and(
            eq(credentials.id, q.credentialId),
            eq(credentials.workspaceId, q.workspaceId),
            isNull(credentials.revokedAt),
          ),
        );
      if (!cred) throw notFound("Credential not found");
      if (cred.provider === "custom") {
        const list = cred.extra.customModels ?? [];
        return c.json({
          models: list.map(toCustomModelItem),
          defaultModel: list[0]?.id ?? "",
        });
      }
      return c.json({
        models: nativeModelsFor(new Set([cred.provider]), at),
        defaultModel: utilityModel(cred.provider, DEFAULT_MODEL),
      });
    }
    const active = await db
      .select()
      .from(credentials)
      .where(and(eq(credentials.workspaceId, q.workspaceId), isNull(credentials.revokedAt)))
      .orderBy(asc(credentials.createdAt));
    const [ws] = await db
      .select({ primaryCredentialId: workspaces.primaryCredentialId })
      .from(workspaces)
      .where(eq(workspaces.id, q.workspaceId));
    const primary = ws?.primaryCredentialId
      ? active.find((cred) => cred.id === ws.primaryCredentialId)
      : undefined;
    const providers = new Set<string>(["anthropic"]);
    for (const cred of active) {
      if (cred.provider !== "custom") providers.add(cred.provider);
    }
    const models: Model[] = [];
    const seen = new Set<string>();
    const addCustom = (cred: typeof credentials.$inferSelect) => {
      for (const spec of cred.extra.customModels ?? []) {
        if (seen.has(spec.id)) continue;
        seen.add(spec.id);
        models.push(toCustomModelItem(spec));
      }
    };
    if (primary?.provider === "custom") addCustom(primary);
    for (const item of nativeModelsFor(providers, at)) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      models.push(item);
    }
    for (const cred of active) {
      if (cred.provider === "custom" && cred.id !== primary?.id) addCustom(cred);
    }
    const defaultModel = !primary
      ? DEFAULT_MODEL
      : primary.provider === "custom"
        ? (primary.extra.customModels?.[0]?.id ?? "")
        : utilityModel(primary.provider, DEFAULT_MODEL);
    return c.json({ models, defaultModel });
  });

  app.get(`${WORKSPACE}/agents`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db } = deps;
    const rows = await db
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, me.workspaceId), isNull(agents.archivedAt)))
      .orderBy(asc(agents.name));
    const busy = await busyFor(deps, me);
    const talkers = await withPlanOwners(db, rows);
    const testModel = await deps.testModelFor(me.workspaceId);
    return c.json({ agents: talkers.map((r) => toAgent(r, me.userId, busy.has(r.id), testModel(r))) });
  });

  app.post(`${WORKSPACE}/agents`, async (c) => {
    const me = requirePermission(c, "manage_agents");
    const { db, now } = c.get("deps");
    const input = await readJson(c, createInput);
    if (input.model !== undefined && findModel(input.model) === null) {
      const cred = await credentialOf(db, {
        workspaceId: me.workspaceId,
        credentialId: input.credentialId ?? null,
      });
      const knownCustom =
        cred !== undefined &&
        cred.revokedAt === null &&
        cred.provider === "custom" &&
        (cred.extra.customModels ?? []).some((m) => m.id === input.model);
      if (!knownCustom) throw badRequest("Unknown model", { field: "model" });
    }
    // A workspace has one agent, its Principal Agent: a second one is refused before anything else is checked.
    if (await principalOf(db, me.workspaceId)) throw singleton();
    if ((await takenHandles(db, me.workspaceId)).has(input.handle)) {
      throw conflict("agent.handle_taken", "That @ is already in use", { handle: input.handle });
    }
    const ownerUserId = input.ownerUserId ?? me.userId;
    await requireMemberIds(db, me.workspaceId, [ownerUserId, ...(input.audience?.userIds ?? [])]);
    const channelIds = await workspaceChannelIds(db, me.workspaceId, [...new Set(input.channelIds ?? [])]);
    const payer = { workspaceId: me.workspaceId, credentialId: input.credentialId ?? null };
    const id = newId("agt");
    let row: AgentRow | undefined;
    try {
      row = await withKeysHeld(c.get("deps"), me.workspaceId, async (held) => {
        const { tx } = held;
        await lockPrincipal(tx, me.workspaceId);
        if (await principalOf(tx, me.workspaceId)) throw singleton();
        await requireCredential(tx, me.workspaceId, input.credentialId);
        const target = await allowedTarget(c.get("deps"), payer, held);
        const model = input.model ?? defaultModelForTarget(target);
        await requireModelRuns(c.get("deps"), payer, model, held);
        const advised = advisorColumns(
          model,
          input.advisor,
          null,
          await supportsAdvisorFor(tx, payer, target),
        );
        const [created] = await tx
          .insert(agents)
          .values({
            id,
            workspaceId: me.workspaceId,
            name: input.name,
            handle: input.handle,
            role: input.role,
            instructions: input.instructions ?? "",
            model,
            ownerUserId,
            visibilityMode: input.audience?.mode ?? "everyone",
            audienceUserIds: input.audience?.userIds ?? [],
            appearance: input.appearance ?? DEFAULT_APPEARANCE,
            credentialId: input.credentialId ?? null,
            budgetPerMonthUsd: input.budgetPerMonthUsd ?? null,
            ...advised,
            isPrimary: true,
            createdBy: me.userId,
          })
          .returning();
        if (channelIds.length) {
          await tx
            .insert(channelMemberships)
            .values(
              channelIds.map((channelId) => ({ channelId, memberType: "agent" as const, memberId: id })),
            );
        }
        await initialInstructions(
          tx,
          now(),
          { id, workspaceId: me.workspaceId, instructions: input.instructions ?? "" },
          { type: "person", id: me.userId },
        );
        // The Principal Agent's grants: every built-in area, no connector and no `*` (as `ensurePrincipal`).
        await tx.insert(agentGrants).values(
          BUILTIN_SCOPES.map((scope) => ({
            agentId: id,
            workspaceId: me.workspaceId,
            connectionId: "",
            scope: scope.id,
          })),
        );
        const autoGranted = await tx
          .select({ id: skills.id })
          .from(skills)
          .where(and(eq(skills.workspaceId, me.workspaceId), eq(skills.autoGrantNewAgents, true)));
        if (autoGranted.length) {
          await tx
            .insert(skillGrants)
            .values(autoGranted.map((s) => ({ agentId: id, skillId: s.id, enabled: true })));
        }
        return created;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        // A Principal created past the lock (a write that doesn't take it): the singleton index still decides.
        if (pgConstraint(err) === "agents_workspace_singleton_uq") throw singleton();
        // Two creations with the same @ at once: the unique index decides.
        throw conflict("agent.handle_taken", "That @ is already in use", { handle: input.handle });
      }
      throw err;
    }
    if (!row) throw new Error("agent insert returned nothing");
    const testModel = await c.get("deps").testModelFor(me.workspaceId);
    return c.json(toAgent(await withPlanOwner(db, row), me.userId, false, testModel(row)), 201);
  });

  // Before `/agents/:agentId`: `principal` is not an agent id.
  app.get(`${WORKSPACE}/agents/principal`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db, now } = deps;
    const row = await principalOf(db, me.workspaceId);
    if (!row) throw notFound("The workspace has no Principal Agent");
    return c.json(
      await toAgentDetail(db, row, {
        viewer: channelViewer(me),
        seesUsage: seesSpend(me),
        busy: (await busyFor(deps, me)).has(row.id),
        testModel: (await deps.testModelFor(me.workspaceId))(row),
        now: now(),
      }),
    );
  });

  app.get(`${WORKSPACE}/agents/:agentId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db, now } = deps;
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    return c.json(
      await toAgentDetail(db, row, {
        viewer: channelViewer(me),
        seesUsage: seesSpend(me),
        busy: (await busyFor(deps, me)).has(row.id),
        testModel: (await deps.testModelFor(me.workspaceId))(row),
        now: now(),
      }),
    );
  });

  app.patch(`${WORKSPACE}/agents/:agentId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db, now } = deps;
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    requireAgentEditor(me, row);
    requireActiveAgent(row);
    const input = await readJson(c, updateInput);
    // Whoever manages agents changes everything. The owner without that role only touches the appearance and
    // who may talk to the agent: name, instructions, model, key and budget stay with the workspace. Who may talk to
    // the Principal Agent is the workspace's too: it acts across every sector.
    if (!can(me.role, "manage_agents")) {
      const restricted = Object.entries(input).filter(
        ([key, value]) =>
          value !== undefined && key !== "appearance" && (key !== "audience" || row.isPrimary),
      );
      if (restricted.length > 0) throw forbidden();
    }
    await requireMemberIds(db, me.workspaceId, [
      ...(input.ownerUserId ? [input.ownerUserId] : []),
      ...(input.audience?.userIds ?? []),
    ]);
    const model = input.model ?? row.model;
    const credentialId = input.credentialId === undefined ? row.credentialId : input.credentialId;
    const binds =
      input.model !== undefined || input.credentialId !== undefined || input.advisor !== undefined;
    // All or nothing: no run starts on the new model with the old budget, and a refused edit leaves nothing behind.
    const updated = await withKeysHeld(deps, me.workspaceId, async (held) => {
      const { tx } = held;
      await requireCredential(tx, me.workspaceId, input.credentialId);
      const payer = { workspaceId: me.workspaceId, credentialId };
      let advised: ReturnType<typeof advisorColumns> = {};
      if (binds) {
        const target = await allowedTarget(deps, payer, held);
        if (model !== row.model || credentialId !== row.credentialId)
          await requireModelRuns(deps, payer, model, held);
        advised = advisorColumns(model, input.advisor, row, await supportsAdvisorFor(tx, payer, target));
      }
      // Instructions only change through the versioned writer (author, reason, undo).
      if (input.instructions !== undefined)
        await writeInstructions(tx, now(), {
          agentId: row.id,
          text: input.instructions,
          author: { type: "person", id: me.userId },
          reason: input.instructionsReason ?? "",
          source: "edit",
        });
      const [saved] = await tx
        .update(agents)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(binds ? { model, credentialId, ...advised } : {}),
          ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : {}),
          ...(input.audience !== undefined
            ? { visibilityMode: input.audience.mode, audienceUserIds: input.audience.userIds }
            : {}),
          ...(input.budgetPerMonthUsd !== undefined
            ? { budgetPerMonthUsd: input.budgetPerMonthUsd, budgetNotice: null }
            : {}),
          ...(input.appearance !== undefined ? { appearance: input.appearance } : {}),
          updatedAt: now(),
        })
        .where(binds ? samePair(row) : eq(agents.id, row.id))
        .returning();
      if (!saved) throw binds ? pairChanged() : notFound("Agent not found");
      return saved;
    });
    // Who may talk to the agent changed: whoever no longer may stops watching its browser now.
    if (input.audience !== undefined || input.ownerUserId !== undefined) await recheckLiveViews(deps);
    if (input.ownerUserId !== undefined && input.ownerUserId !== row.ownerUserId)
      await followOwner(deps, row.id);
    const testModel = await deps.testModelFor(me.workspaceId);
    return c.json(
      toAgent(
        await withPlanOwner(db, updated),
        me.userId,
        (await busyFor(deps, me)).has(updated.id),
        testModel(updated),
      ),
    );
  });

  // Archive: the agent leaves the lists, its runs stop and what they wait on closes; its @ stays reserved. The
  // Principal Agent, the workspace's only agent, always answers 409 `agent.principal` (`archiveAgent`).
  app.delete(`${WORKSPACE}/agents/:agentId`, async (c) => {
    const me = requirePermission(c, "manage_agents");
    await archiveAgent(c.get("deps"), me.workspaceId, param(c, "agentId"), me.userId);
    return c.body(null, 204);
  });

  app.get(`${WORKSPACE}/agents/:agentId/channels`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    return c.json({ channels: await agentChannels(db, row.id, channelViewer(me)) });
  });

  // Replaces the whole channel list (DMs stay out) and the reply mode of each one.
  app.put(`${WORKSPACE}/agents/:agentId/channels`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    requireAgentEditor(me, row);
    requireActiveAgent(row);
    // Where the Principal Agent answers is the workspace's to decide, not its owner's.
    if (row.isPrimary && !can(me.role, "manage_agents")) throw forbidden();
    const input = await readJson(
      c,
      z.object({
        channels: z
          .array(
            z
              .object({
                channelId: z.string().min(1).max(64),
                replyMode: z.enum(ANSWER_MODES),
                draftFirst: z.boolean().optional(),
              })
              .strict(),
          )
          .max(200),
      }),
    );
    const wanted = new Map(
      input.channels.map((ch) => [
        ch.channelId,
        { replyMode: ch.replyMode, draftFirst: ch.draftFirst ?? false },
      ]),
    );
    await workspaceChannelIds(db, me.workspaceId, [...wanted.keys()]);
    const viewer = channelViewer(me);
    await db.transaction(async (tx) => {
      // The links are read under the agent's lock, in the same transaction as the writes: what counts as added is
      // decided on the list the writes act on. A private channel the person doesn't read stays as it is.
      const [locked] = await tx.select().from(agents).where(eq(agents.id, row.id)).for("update");
      if (!locked) throw notFound("Agent not found");
      // An archive that landed after the first read wins: nothing is written.
      requireActiveAgent(locked);
      const visible = new Set((await agentChannels(tx, row.id, viewer)).map((ch) => ch.id));
      const added = [...wanted.keys()].filter((id) => !visible.has(id));
      // Stricter than the source: an owner without manage_agents only adds a private channel they belong to, so
      // they can't put their agent where they can't read. Removing one, and changing its reply mode, stay open.
      if (!viewer.seesAll && added.length && (await privateChannelsOutside(tx, me.userId, added)).length)
        throw forbidden();
      const drop = [...visible].filter((id) => !wanted.has(id));
      if (drop.length) {
        await tx
          .delete(channelMemberships)
          .where(
            and(
              eq(channelMemberships.memberType, "agent"),
              eq(channelMemberships.memberId, row.id),
              inArray(channelMemberships.channelId, drop),
            ),
          );
      }
      for (const [channelId, mode] of wanted) {
        // A link that was there only changes its mode: one removed in the meantime is not brought back.
        if (visible.has(channelId)) {
          await tx
            .update(channelMemberships)
            .set(mode)
            .where(
              and(
                eq(channelMemberships.channelId, channelId),
                eq(channelMemberships.memberType, "agent"),
                eq(channelMemberships.memberId, row.id),
              ),
            );
          continue;
        }
        await tx
          .insert(channelMemberships)
          .values({ channelId, memberType: "agent", memberId: row.id, ...mode })
          .onConflictDoUpdate({
            target: [
              channelMemberships.channelId,
              channelMemberships.memberType,
              channelMemberships.memberId,
            ],
            set: mode,
          });
      }
    });
    return c.json({ channels: await agentChannels(db, row.id, viewer) });
  });

  app.get(`${WORKSPACE}/agents/:agentId/runtime`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await agentInWorkspace(deps.db, me.workspaceId, param(c, "agentId"));
    return c.json(await harnessView(deps, row, me.userId));
  });

  app.put(`${WORKSPACE}/agents/:agentId/runtime`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db, now } = deps;
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    requireAgentEditor(me, row);
    requireActiveAgent(row);
    const input = await readJson(
      c,
      z
        .object({
          harness: z.enum(["model", ...HARNESS_EXECUTORS]),
          model: z.string().max(120).optional(),
          fallback: z.boolean().optional(),
          agreeToPlanTerms: z.boolean().optional(),
        })
        .strict(),
    );
    const remote = input.harness !== "model";
    // As in PATCH: the owner without manage_agents doesn't change the harness or the model (the fallback stays
    // theirs), or /runtime would be a way around the edit's rule.
    if (!can(me.role, "manage_agents")) {
      const modelChanged =
        input.model !== undefined &&
        (remote ? (input.model || null) !== row.harnessModel : input.model !== row.model);
      if (input.harness !== row.harnessKind || modelChanged) throw forbidden();
    }
    const view = await harnessView(deps, row, me.userId);
    const option =
      view.options.find((o) => o.kind === input.harness) ??
      (input.harness !== "model" ? await executorOptionFor(deps, row, input.harness, me.userId) : undefined);
    // Choosing again the harness already saved asks for nothing (e.g. only changing the model).
    if (remote && input.harness !== row.harnessKind && !option?.available) {
      throw conflict("harness.unavailable", "This harness is not available on the agent's environment", {
        reason: option?.reason ?? "",
      });
    }
    // The plan is personal: switching to Claude Code or Codex asks to accept the notice.
    if (remote && input.harness !== row.harnessKind && input.agreeToPlanTerms !== true)
      throw conflict("harness.terms_required", "Accept the plan terms to use this harness");
    if (input.model !== undefined) {
      if (remote) {
        if (!executorModelOk(input.harness as Executor, input.model))
          throw badRequest("Unknown model", { field: "model" });
      } else if (!input.model.trim()) {
        throw badRequest("Unknown model", { field: "model" });
      }
    }
    // The model the API will run, when it changes: a new one, or the saved one coming back with the harness.
    const toApi =
      !remote &&
      (input.harness !== row.harnessKind || (input.model !== undefined && input.model !== row.model));
    const fallback = input.fallback !== undefined ? { harnessFallback: input.fallback } : {};
    const write = async (tx: Db, apiModel?: string, supportsAdvisor = true) => {
      const [saved] = await tx
        .update(agents)
        .set(
          // The owner without the role writes only the fallback: the harness, the model and the advisor were checked
          // against an earlier read, and writing them back would undo an admin's change made in between.
          can(me.role, "manage_agents")
            ? {
                harnessKind: input.harness,
                ...(remote && input.model !== undefined
                  ? { harnessModel: input.model || null }
                  : // Another harness without a model: the previous executor's model doesn't carry over.
                    input.model === undefined && input.harness !== row.harnessKind
                    ? { harnessModel: null }
                    : {}),
                ...(apiModel !== undefined ? { model: apiModel } : {}),
                ...fallback,
                // As in PATCH: a new model or non-Anthropic credential turns off an advisor that no longer holds.
                ...(remote ? {} : advisorColumns(apiModel ?? row.model, undefined, row, supportsAdvisor)),
                updatedAt: now(),
              }
            : { ...fallback, updatedAt: now() },
        )
        .where(apiModel === undefined ? eq(agents.id, row.id) : samePair(row))
        .returning();
      if (!saved) throw pairChanged();
      return saved;
    };
    // The API's model is checked against the agent's key with the keys held; nothing else here depends on them. Back
    // from a runner without a model, a saved one the key no longer runs gives way to its provider's default, as on a
    // new agent: refusing would leave no way back, the model's list only shows on this harness.
    const updated = !toApi
      ? await write(db)
      : await withKeysHeld(deps, me.workspaceId, async (held) => {
          const target = await allowedTarget(deps, row, held);
          const supportsAdvisor = await supportsAdvisorFor(held.tx, row, target);
          if (input.model !== undefined) {
            await requireModelRuns(deps, row, input.model, held);
            return write(held.tx, input.model, supportsAdvisor);
          }
          const kept = modelRunsOnTarget(target, row.model) ? row.model : defaultModelForTarget(target);
          return write(held.tx, kept, supportsAdvisor);
        });
    return c.json(await harnessView(deps, updated, me.userId));
  });

  // ---- credentials ----

  app.get(`${WORKSPACE}/credentials`, async (c) => {
    const me = requirePermission(c, "manage_credentials");
    const rows = await c
      .get("deps")
      .db.select()
      .from(credentials)
      .where(eq(credentials.workspaceId, me.workspaceId))
      .orderBy(asc(credentials.createdAt));
    return c.json({ credentials: rows.map(toCredential) });
  });

  app.get(`${WORKSPACE}/credentials/platform`, (c) => {
    requireMember(c);
    return c.json({ available: platformKeyAvailable(c.get("deps")) });
  });

  const nativeApiKey = z.string().trim().min(10).max(400);
  const customModelInput = z
    .object({
      id: z.string().trim().min(1).max(120),
      label: z.string().trim().max(120).optional(),
      contextWindow: z.number().int().min(1024).max(2_000_000).optional(),
      inputPricePerMillion: z.number().finite().min(0).optional(),
      outputPricePerMillion: z.number().finite().min(0).optional(),
      vision: z.boolean().optional(),
      reasoning: z.boolean().optional(),
      utility: z.boolean().optional(),
    })
    .strict();

  function parseCustomModels(raw: z.infer<typeof customModelInput>[] | undefined): CustomModelSpec[] {
    if (!raw || raw.length === 0) {
      throw badRequest("At least one custom model is required", { field: "customModels" });
    }
    const seen = new Set<string>();
    const out: CustomModelSpec[] = [];
    for (const item of raw) {
      if (seen.has(item.id)) {
        throw badRequest(`Duplicate custom model id: ${item.id}`, { field: "customModels" });
      }
      seen.add(item.id);
      const label = item.label?.trim();
      out.push({
        id: item.id,
        ...(label ? { label } : {}),
        ...(item.contextWindow !== undefined ? { contextWindow: item.contextWindow } : {}),
        ...(item.inputPricePerMillion !== undefined
          ? { inputPricePerMillion: item.inputPricePerMillion }
          : {}),
        ...(item.outputPricePerMillion !== undefined
          ? { outputPricePerMillion: item.outputPricePerMillion }
          : {}),
        ...(item.vision !== undefined ? { vision: item.vision } : {}),
        ...(item.reasoning !== undefined ? { reasoning: item.reasoning } : {}),
        ...(item.utility !== undefined ? { utility: item.utility } : {}),
      });
    }
    return out;
  }

  function sealNativeKey(raw: string | undefined, sealer: AppDeps["sealer"]) {
    const parsed = nativeApiKey.safeParse(raw);
    if (!parsed.success)
      throw badRequest("API key must be between 10 and 400 characters", { field: "apiKey" });
    return { secret: sealer.seal(parsed.data), preview: keyPreview(parsed.data) };
  }

  function sealCustomKey(raw: string | undefined, sealer: AppDeps["sealer"]) {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) return { secret: sealer.seal(""), preview: "none" };
    return { secret: sealer.seal(trimmed), preview: keyPreview(trimmed) };
  }

  app.post(`${WORKSPACE}/credentials`, async (c) => {
    const me = requirePermission(c, "manage_credentials");
    const { config, db, sealer } = c.get("deps");
    const input = await readJson(
      c,
      z
        .object({
          label: z.string().trim().min(1).max(60),
          provider: z.enum(CREDENTIAL_PROVIDERS),
          apiKey: z.string().max(400).optional(),
          baseUrl: z.string().trim().min(1).max(500).optional(),
          customModels: z.array(customModelInput).max(50).optional(),
          providerAccount: z.string().max(100).optional(),
          providerProject: z.string().max(100).optional(),
        })
        .strict(),
    );
    const extra: schema.CredentialExtra = {};
    for (const k of ["providerAccount", "providerProject"] as const) {
      const v = input[k];
      if (v) extra[k] = v;
    }
    let sealed: { secret: string; preview: string };
    if (input.provider === "custom") {
      if (!input.baseUrl) {
        throw badRequest("Base URL is required for custom providers", { field: "baseUrl" });
      }
      extra.baseUrl = await validateCustomBaseUrl(input.baseUrl, config.integrations);
      extra.customModels = parseCustomModels(input.customModels);
      sealed = sealCustomKey(input.apiKey, sealer);
    } else {
      if (input.baseUrl !== undefined) {
        throw badRequest("Base URL is only allowed for custom providers", { field: "baseUrl" });
      }
      if (input.customModels !== undefined) {
        throw badRequest("Custom models are only allowed for custom providers", { field: "customModels" });
      }
      sealed = sealNativeKey(input.apiKey, sealer);
    }
    const [row] = await db
      .insert(credentials)
      .values({
        id: newId("cred"),
        workspaceId: me.workspaceId,
        label: input.label,
        provider: input.provider,
        secret: sealed.secret,
        keyPreview: sealed.preview,
        extra,
        createdBy: me.userId,
      })
      .returning();
    if (!row) throw new Error("credential insert returned nothing");
    return c.json(toCredential(row), 201);
  });

  app.post(`${WORKSPACE}/credentials/:credentialId/rotate`, async (c) => {
    const me = requirePermission(c, "manage_credentials");
    const { config, db, evictCredential, sealer } = c.get("deps");
    const input = await readJson(
      c,
      z
        .object({
          apiKey: z.string().max(400).optional(),
          baseUrl: z.string().trim().min(1).max(500).optional(),
          customModels: z.array(customModelInput).max(50).optional(),
        })
        .strict(),
    );
    const id = param(c, "credentialId");
    const [existing] = await db
      .select()
      .from(credentials)
      .where(and(eq(credentials.id, id), eq(credentials.workspaceId, me.workspaceId)));
    if (!existing) throw notFound("Credential not found");
    if (existing.provider !== "custom") {
      if (input.baseUrl !== undefined) {
        throw badRequest("Base URL is only allowed for custom providers", { field: "baseUrl" });
      }
      if (input.customModels !== undefined) {
        throw badRequest("Custom models are only allowed for custom providers", { field: "customModels" });
      }
      const sealed = sealNativeKey(input.apiKey, sealer);
      const [row] = await db
        .update(credentials)
        .set({ secret: sealed.secret, keyPreview: sealed.preview, revokedAt: null })
        .where(and(eq(credentials.id, id), eq(credentials.workspaceId, me.workspaceId)))
        .returning();
      if (!row) throw notFound("Credential not found");
      evictCredential?.(id);
      return c.json(toCredential(row));
    }
    const nextExtra: schema.CredentialExtra = { ...existing.extra };
    if (input.baseUrl !== undefined) {
      nextExtra.baseUrl = await validateCustomBaseUrl(input.baseUrl, config.integrations);
    }
    if (input.customModels !== undefined) {
      nextExtra.customModels = parseCustomModels(input.customModels);
    }
    const sealed = input.apiKey !== undefined ? sealCustomKey(input.apiKey, sealer) : null;
    const [row] = await db
      .update(credentials)
      .set({
        ...(sealed ? { secret: sealed.secret, keyPreview: sealed.preview } : {}),
        extra: nextExtra,
        revokedAt: null,
      })
      .where(and(eq(credentials.id, id), eq(credentials.workspaceId, me.workspaceId)))
      .returning();
    if (!row) throw notFound("Credential not found");
    evictCredential?.(id);
    return c.json(toCredential(row));
  });

  // Without purge the key is revoked (out of use, still in the list); with purge, it leaves the database.
  app.delete(`${WORKSPACE}/credentials/:credentialId`, async (c) => {
    const me = requirePermission(c, "manage_credentials");
    const { db, evictCredential, now } = c.get("deps");
    const { purge } = readQuery(c, z.object({ purge: z.enum(["true", "false"]).optional() }));
    const id = param(c, "credentialId");
    const [row] = await db
      .select({ id: credentials.id })
      .from(credentials)
      .where(and(eq(credentials.id, id), eq(credentials.workspaceId, me.workspaceId)));
    if (!row) throw notFound("Credential not found");
    await db.transaction(async (tx) => {
      // After an agent save that holds the keys, before any that comes later (`withKeysHeld`).
      await holdWorkspaceKeys(tx, me.workspaceId, "no key update");
      await tx
        .update(agents)
        .set({ credentialId: null })
        .where(and(eq(agents.workspaceId, me.workspaceId), eq(agents.credentialId, id)));
      await tx
        .update(workspaces)
        .set({ primaryCredentialId: null })
        .where(and(eq(workspaces.id, me.workspaceId), eq(workspaces.primaryCredentialId, id)));
      if (purge === "true") await tx.delete(credentials).where(eq(credentials.id, id));
      else await tx.update(credentials).set({ revokedAt: now() }).where(eq(credentials.id, id));
    });
    evictCredential?.(id);
    return c.body(null, 204);
  });

  app.post(`${WORKSPACE}/agent-imports/github`, async (c) => {
    const me = requirePermission(c, "manage_agents");
    const deps = c.get("deps");
    const input = await readJson(c, z.object({ url: z.string().min(1).max(500) }).strict());
    // A private repository is read with the workspace's own GitHub App installation, as the skill import does.
    const ref = parseGithubUrl(input.url);
    const token = await repoReadToken(deps, me.workspaceId, ref.owner);
    return c.json({ files: await importInstructions(deps.fetchExternal, ref, token) });
  });

  // ---- runs ----

  app.get(`${WORKSPACE}/runs`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const q = readQuery(
      c,
      z.object({
        agentId: z.string().min(1).max(64).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
    );
    const rows = await db
      .select()
      .from(runs)
      .where(and(readableRuns(db, me), q.agentId ? eq(runs.agentId, q.agentId) : undefined))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(q.limit);
    const sees = seesSpend(me);
    return c.json({ runs: rows.map((r) => toRun(r, sees)) });
  });

  app.get(`${WORKSPACE}/runs/:runId`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const row = await readableRun(me.workspaceId, me.userId, param(c, "runId"), db);
    const steps = await db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, row.id))
      .orderBy(asc(runEvents.seq));
    return c.json({
      run: toRun(row, seesSpend(me)),
      steps: steps.map(
        (s): RunStep => ({ seq: s.seq, kind: s.kind, createdAt: s.createdAt.toISOString(), data: s.data }),
      ),
    });
  });

  // Stops the run: whoever started it, the agent's owner or whoever manages agents.
  // A run that already ended answers 409 run.already_ended (the client drops the row and reloads).
  app.post(`${WORKSPACE}/runs/:runId/cancel`, async (c) => {
    const me = requireMember(c);
    const { db, runtime } = c.get("deps");
    const row = await readableRun(me.workspaceId, me.userId, param(c, "runId"), db);
    const info = runtime.liveInfo(row.id);
    if (!info) throw conflict("run.already_ended", "This run already finished");
    if (!mayStopRun(me, info)) throw forbidden();
    runtime.cancel(row.id, me.userId);
    return c.body(null, 204);
  });

  // Someone else's private draft runs of this agent, for whoever may stop them (the agent's owner, whoever manages
  // agents): only how many, never whose, which run or what they hold. The person who asked sees their own run.
  const othersDrafts = async (c: Context<AppEnv>) => {
    const me = requireMember(c);
    const { db, runtime } = c.get("deps");
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    if (!mayStopRun(me, { ownerUserId: row.ownerUserId, initiatedBy: null })) throw forbidden();
    return {
      me,
      runtime,
      runs: runtime.draftRuns(me.workspaceId, row.id).filter((r) => r.draftFor !== me.userId),
    };
  };

  app.get(`${WORKSPACE}/agents/:agentId/private-drafts`, async (c) => {
    const { runs } = await othersDrafts(c);
    return c.json({ running: runs.length });
  });

  app.post(`${WORKSPACE}/agents/:agentId/private-drafts/stop`, async (c) => {
    const { me, runtime, runs } = await othersDrafts(c);
    const stopped = runs.filter((r) => runtime.cancel(r.runId, me.userId)).length;
    return c.json({ stopped });
  });

  app.get(`${WORKSPACE}/channels/:channelId/active-runs`, async (c) => {
    const me = requireMember(c);
    const { db, runtime } = c.get("deps");
    const { channel } = await readableChannel(db, {
      workspaceId: me.workspaceId,
      userId: me.userId,
      channelId: param(c, "channelId"),
    });
    const active = runtime.activeRuns({ workspaceId: me.workspaceId, channelId: channel.id });
    const shown = await revealedRuns(db, me, active);
    const runsShown = active.filter((a) => shown.has(a.runId));
    return c.json({
      runs: await Promise.all(runsShown.map(async (r) => ({ ...r, ...(await timelineOf(db, r.runId)) }))),
    });
  });

  // "Working now": the live runs in the conversations the person can read.
  app.get(`${WORKSPACE}/active-runs`, async (c) => {
    const me = requireMember(c);
    const { db, runtime } = c.get("deps");
    const active = runtime.activeRuns({ workspaceId: me.workspaceId });
    const shown = await revealedRuns(db, me, active);
    const out: WorkingRun[] = active.flatMap((a) => {
      const what = shown.get(a.runId);
      if (what === undefined) return [];
      return [
        {
          runId: a.runId,
          agentId: a.agentId,
          channelId: a.channelId,
          threadId: a.threadId,
          status: a.status,
          startedAt: a.startedAt,
          what,
        },
      ];
    });
    return c.json({ runs: out });
  });

  app.get(`${WORKSPACE}/usage`, async (c) => {
    const me = requirePermission(c, "view_usage");
    const { db, now } = c.get("deps");
    const rows = await db
      .select({ agentId: runs.agentId, cost: sql<number>`coalesce(sum(${runs.costUsd}), 0)` })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, me.workspaceId),
          // Per agent: a sector's own run (no agent) is not an agent's spend.
          isNotNull(runs.agentId),
          gte(runs.createdAt, monthStart(now())),
          outsideAnonymousDebate(),
        ),
      )
      .groupBy(runs.agentId);
    return c.json({
      usage: rows.flatMap((r) =>
        r.agentId === null ? [] : [{ agentId: r.agentId, costUsd: Number(r.cost) }],
      ),
    });
  });

  // The instructions' timeline: each version with author, reason and source (edit, proposal, restore).
  app.get(`${WORKSPACE}/agents/:agentId/instruction-versions`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    const rows = await db
      .select()
      .from(instructionVersions)
      .where(eq(instructionVersions.agentId, row.id))
      .orderBy(desc(instructionVersions.seq))
      .limit(500);
    return c.json({ versions: rows.map(toInstructionVersion) });
  });

  // Going back to a version = writing a new one with its text. Who changes instructions: whoever manages agents.
  app.post(`${WORKSPACE}/agents/:agentId/instruction-versions/:instructionVersionId/restore`, async (c) => {
    const me = requirePermission(c, "manage_agents");
    const { db, now } = c.get("deps");
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    requireActiveAgent(row);
    const input = await readJson(c, z.object({ reason: z.string().trim().max(500).optional() }).strict());
    const [v] = await db
      .select()
      .from(instructionVersions)
      .where(
        and(
          eq(instructionVersions.id, param(c, "instructionVersionId")),
          eq(instructionVersions.agentId, row.id),
        ),
      );
    if (!v) throw notFound("Version not found");
    const done = await writeInstructions(db, now(), {
      agentId: row.id,
      text: v.text,
      author: { type: "person", id: me.userId },
      reason: input.reason ?? "",
      source: "restore",
      restoredFromSeq: v.seq,
    });
    if (!done?.changed || !done.version)
      throw conflict("instructions.same", "The instructions already have this text");
    return c.json(toInstructionVersion(done.version));
  });

  app.get(`${WORKSPACE}/agents/:agentId/inbox`, async (c) => {
    const me = requireMember(c);
    const { db, now } = c.get("deps");
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    const { limit } = readQuery(c, z.object({ limit: z.coerce.number().int().min(1).max(50).default(10) }));
    // Stricter than the source: the person's own runs, under the same rule as GET /runs, so one of a private
    // channel they left doesn't show its question or its place.
    const mine = await db
      .select({ run: runs })
      .from(runs)
      .innerJoin(messages, eq(messages.id, runs.sourceMessageId))
      .where(
        and(
          readableRuns(db, me),
          eq(runs.agentId, row.id),
          eq(messages.authorKind, "person"),
          eq(messages.authorId, me.userId),
        ),
      )
      .orderBy(desc(runs.createdAt))
      .limit(limit);
    const out: AgentInbox = {
      waiting: await waitingForMe(db, me, row.id, now()),
      recent: mine.map(({ run }) => ({
        runId: run.id,
        what: run.what,
        status: run.status,
        at: run.createdAt.toISOString(),
        channelId: run.channelId,
        threadId: run.threadId,
      })),
    };
    return c.json(out);
  });

  // ---- team ----

  app.get(`${WORKSPACE}/team`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db } = deps;
    const agentRows = await db
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, me.workspaceId), isNull(agents.archivedAt)))
      .orderBy(asc(agents.name));
    const people = await db
      .select({ userId: members.userId, name: users.name, handle: members.handle, image: users.image })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(eq(members.workspaceId, me.workspaceId))
      .orderBy(asc(users.name));
    const busy = await busyFor(deps, me);
    const testModel = await deps.testModelFor(me.workspaceId);
    const team: Team = {
      agents: (await withPlanOwners(db, agentRows)).map((a) => {
        const agent = toAgent(a, me.userId, busy.has(a.id), testModel(a));
        return {
          id: agent.id,
          name: agent.name,
          handle: agent.handle,
          role: agent.role,
          ownerUserId: agent.ownerUserId,
          busy: agent.busy,
          useWhen: firstSentence(a.instructions),
          capabilities: [],
          reachable: agent.reachable,
          appearance: agent.appearance,
        };
      }),
      people,
    };
    return c.json(team);
  });

  // ---- skills per agent ----

  app.get(`${WORKSPACE}/agents/:agentId/skills`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    return c.json({ skills: await skillsForAgent(db, me.workspaceId, row.id) });
  });

  app.put(`${WORKSPACE}/agents/:agentId/skills`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const row = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    requireAgentEditor(me, row);
    requireActiveAgent(row);
    const input = await readJson(
      c,
      z.object({
        skills: z.array(z.object({ id: z.string().min(1).max(64), enabled: z.boolean() }).strict()).max(200),
      }),
    );
    const ids = [...new Set(input.skills.map((s) => s.id))];
    if (ids.length) {
      const found = await db
        .select({ id: skills.id })
        .from(skills)
        .where(and(eq(skills.workspaceId, me.workspaceId), inArray(skills.id, ids)));
      if (found.length !== ids.length) throw badRequest("Unknown skill", { field: "skills" });
    }
    for (const s of input.skills) {
      await db
        .insert(skillGrants)
        .values({ agentId: row.id, skillId: s.id, enabled: s.enabled })
        .onConflictDoUpdate({
          target: [skillGrants.agentId, skillGrants.skillId],
          set: { enabled: s.enabled },
        });
    }
    return c.json({ skills: await skillsForAgent(db, me.workspaceId, row.id) });
  });
}

async function skillsForAgent(db: Db, workspaceId: string, agentId: string) {
  const rows = await db
    .select({ skill: skills, enabled: skillGrants.enabled })
    .from(skills)
    .leftJoin(skillGrants, and(eq(skillGrants.skillId, skills.id), eq(skillGrants.agentId, agentId)))
    .where(eq(skills.workspaceId, workspaceId))
    .orderBy(asc(skills.name));
  return rows.map((r) => ({ ...toSkill(r.skill), enabled: r.enabled ?? false }));
}
