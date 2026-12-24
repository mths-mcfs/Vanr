// Routines: list, create, edit and publish (a new version), the draft, test, replay, the versions, pause, run now,
// history, duplicate, delete, understand schedule phrases ("every Monday at 9am"), the webhook's secret and the
// public (signed) webhook that fires the routine from outside.
import type {
  ActorRef,
  DescribeRuleBody,
  ParseRuleBody,
  ParseScheduleBody,
  RecurrenceRule,
  Routine,
  RoutineDraftBody,
  RoutineDuplicateBody,
  RoutineEstimate,
  RoutineFields,
  RoutineInput,
  RoutinePatch,
  RoutinePolicy,
  RoutineRun,
  RoutineRunBody,
  RoutineStarted,
  RoutineTestBody,
  RoutineTrigger,
  RoutineVersion,
  RoutineVersions,
  RoutineWebhookResult,
  RoutineWebhookSecret,
  RuleInfo,
  ScheduleParse,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { isTimezone, nextRuns, validateRule } from "@vanr/engine/recurrence";
import { describeRule, parseRulePhrase, parseSchedulePhrase, upcoming } from "@vanr/engine/recurrence-text";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import { and, desc, eq, isNotNull, lte, ne, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { type AgentRow, agentInWorkspace, principalOf, seesSpend } from "../agents";
import { writableChannel } from "../channels";
import type { AppDeps, AppEnv, Ctx, WorkspaceMember } from "../context";
import { estimateRoutine, recentRoutineCosts } from "../estimates";
import { errorBody, forbidden, HttpError, notFound, param, readJson } from "../http";
import { resolveVerifiedClientAddress } from "../integrations/desk-bridges";
import { mailAccountById, mailboxesOf } from "../integrations/mail";
import { createSlidingWindowLimiter } from "../rate-limit";
import {
  canSeeRoutine,
  canSeeRoutineWithAccess,
  checkRule,
  contentOf,
  DEFAULT_POLICY,
  draftOf,
  editsRoutine,
  FIRE_DATA_CHARS,
  fireData,
  hasWebhook,
  insertRoutine,
  launchAuthority,
  listedVersionOf,
  loadRoutineAccess,
  patternProblem,
  policySchema,
  type RoutineEdit,
  type RoutineRow,
  readsContent,
  readsContentWithAccess,
  readsSector,
  rebased,
  registerFire,
  requireRoutineProcess,
  requireRoutineSector,
  routineById,
  ruleSchema,
  runsAt,
  type StoredContent,
  type StoredTarget,
  sameTriggers,
  saveDraft,
  saveRoutine,
  sectorStop,
  skipRun,
  startRoutineRun,
  stopsRoutine,
  storedTargetOf,
  targetSchema,
  toRoutine,
  toRoutines,
  toRun,
  triggerSchema,
  triggersOf,
  triggersSchema,
  unskipRuns,
  versionOf,
  versionsOf,
  visibleRunsSql,
  webhookUrl,
} from "../routines";
import { requireCanTalk, requirePlanOwners } from "../runners/plans";
import { newWebhookSecret, verifyWebhook } from "../webhook-signature";
import { requireMember, WORKSPACE } from "../workspace-scope";

const { routines, routineExecutions, agents, channelMemberships, reversibleActions, sectors } = schema;

/**
 * The most the webhook reads of a body (the origin's limit). The signature covers the body, so it is read whole
 * (up to this) before it is checked; past it the read stops and nothing is written.
 */
export const MAX_WEBHOOK_BODY = 10_000;
export const HOOK_ID_RE = /^hook_[a-zA-Z0-9_-]{1,64}$/;
/** Per-hook, per-(IP, hook) 401, unknown-hook miss, and pre-auth IP ceilings (sliding 1-minute window). */
export const WEBHOOK_HOOK_LIMIT = { max: 60, windowMs: 60_000 };
export const WEBHOOK_AUTH_FAIL_LIMIT = { max: 15, windowMs: 60_000 };
export const WEBHOOK_UNKNOWN_HOOK_LIMIT = { max: 15, windowMs: 60_000 };
export const WEBHOOK_PRE_AUTH_IP_LIMIT = { max: 600, windowMs: 60_000 };
const webhookHookLimiter = createSlidingWindowLimiter(WEBHOOK_HOOK_LIMIT);
const webhookAuthFailLimiter = createSlidingWindowLimiter(WEBHOOK_AUTH_FAIL_LIMIT);
const webhookUnknownLimiter = createSlidingWindowLimiter(WEBHOOK_UNKNOWN_HOOK_LIMIT);
const webhookPreAuthIpLimiter = createSlidingWindowLimiter(WEBHOOK_PRE_AUTH_IP_LIMIT);

function webhookRateLimited(c: Ctx, retryAfterSeconds: number) {
  c.header("retry-after", String(retryAfterSeconds));
  return c.json(errorBody("rate_limited", "Too many webhook requests", { retryAfterSeconds }), 429);
}

const routineFields = {
  name: z.string().trim().max(120).optional(),
  /** Null (or left out at creation): none for a sector's process routine, the Principal Agent for any other. */
  agentId: z.string().min(1).nullable(),
  prompt: z.string().trim().min(1).max(10_000),
  target: targetSchema,
  /** One trigger: the same as `triggers: [trigger]`. */
  trigger: triggerSchema.optional(),
  triggers: triggersSchema.optional(),
  policy: policySchema.optional(),
};
/** The sector the routine runs for: a setting of the routine (like `active`), outside its versions and drafts. */
const sectorField = z.string().min(1).max(80).nullable().optional();
const routineInput = z
  .object({
    ...routineFields,
    agentId: routineFields.agentId.default(null),
    active: z.boolean().optional(),
    sectorId: sectorField,
  })
  .strict() satisfies z.ZodType<RoutineInput>;
const routinePatch = z
  .object({
    ...routineFields,
    active: z.boolean().optional(),
    sectorId: sectorField,
    version: z.number().int().min(1).optional(),
    draftRevision: z.string().optional(),
  })
  .partial()
  .strict() satisfies z.ZodType<RoutinePatch>;
const draftBody = z
  .object({ ...routineFields, version: z.number().int().min(1), draftRevision: z.string().nullable() })
  .partial()
  .strict() satisfies z.ZodType<RoutineDraftBody>;
const testBody = z
  .object({
    key: z.string().trim().min(1).max(200).optional(),
    sample: z.string().max(10_000).optional(),
    draft: z.boolean().optional(),
  })
  .strict() satisfies z.ZodType<RoutineTestBody>;
const replayBody = z.object({ key: z.string().trim().min(1).max(200).optional() }).strict();

const triggersFrom = (input: { trigger?: RoutineTrigger; triggers?: RoutineTrigger[] }) =>
  input.triggers ?? (input.trigger ? [input.trigger] : null);

const personOf = (me: WorkspaceMember): ActorRef => ({ type: "person", id: me.userId });

/**
 * A body's structured payload for the fire (`RoutineContext.data`): the JSON it holds, or the text itself when it
 * isn't JSON, shaped by `wrap`. Without `wrap`, only a JSON object counts (a test's sample stands for the whole
 * payload). Past FIRE_DATA_CHARS it is left out.
 */
function dataOf(
  raw: string,
  wrap?: (body: unknown) => Record<string, unknown>,
): { data?: Record<string, unknown> } {
  if (raw.length > FIRE_DATA_CHARS) return {};
  let body: unknown = raw;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    if (!wrap) return {};
  }
  const data = fireData(wrap ? wrap(body) : body);
  return data ? { data } : {};
}
const runBody = z
  .object({ key: z.string().trim().min(1).max(200).optional() })
  .strict() satisfies z.ZodType<RoutineRunBody>;
const duplicateBody = z
  .object({ name: z.string().trim().min(1).max(120).optional() })
  .strict() satisfies z.ZodType<RoutineDuplicateBody>;
const parseScheduleBody = z
  .object({ phrase: z.string().max(300), timezone: z.string().max(64) })
  .strict() satisfies z.ZodType<ParseScheduleBody>;
const parseRuleBody = z
  .object({ phrase: z.string().max(300), timezone: z.string().max(64).optional() })
  .strict() satisfies z.ZodType<ParseRuleBody>;
const describeRuleBody = z.object({ rule: ruleSchema }).strict() satisfies z.ZodType<DescribeRuleBody>;

/**
 * The body as text, reading at most `max` bytes; past that it cancels the read and returns null. Local to the
 * webhook: the base's `readJson` doesn't cap the body yet (the server base's cap arrives at the next merge).
 */
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

/** Cipher of the webhook's secret: its own key (the HKDF `info` keeps it apart from the credentials' one). */
const sealers = new Map<string, Sealer>();
function webhookSealer(deps: AppDeps): Sealer {
  const key = deps.config.authSecret;
  let sealer = sealers.get(key);
  if (!sealer) {
    sealer = createSealer(key, "routine-webhook");
    sealers.set(key, sealer);
  }
  return sealer;
}

/**
 * Checks what only the server knows: the agent, the channel, the process, the rule, the time, the inbox and each
 * trigger's filter. `askedBy` is whom the routine runs for (its creator): a debate it opens is asked by that
 * person. With the routine as it was (`current`), a trigger already published isn't checked again: a "once" that
 * already ran stays editable. `sectorId` is the sector the routine will run for (a process must be of it).
 */
async function checkInput(
  deps: AppDeps,
  me: WorkspaceMember,
  input: {
    agentId: string | null;
    target: StoredTarget;
    triggers: RoutineTrigger[];
    policy?: Partial<RoutinePolicy>;
  },
  askedBy: string,
  current?: RoutineRow,
  sectorId: string | null = current?.sectorId ?? null,
) {
  // Review mode holds the writes the agent makes through a tool. A file, a debate and a process don't go through
  // the agent's tools (the routine saves the result, or the process gates its own steps): the mode would have
  // nothing to hold, so it isn't accepted.
  const kind = input.target.kind;
  if (input.policy?.review && (kind === "file" || kind === "debate" || kind === "process"))
    throw new HttpError(
      400,
      "routine.review_target",
      "Review mode only works for routines that answer in a conversation",
    );
  if (input.target.kind === "process")
    await requireRoutineProcess(deps.db, me.workspaceId, me.userId, input.target, sectorId);
  // Only a sector's process routine runs with no agent (`withAgent` gives any other the Principal Agent).
  const agent = input.agentId ? await agentInWorkspace(deps.db, me.workspaceId, input.agentId) : null;
  if (!agent && input.target.kind !== "process") throw notFound("Agent not found");
  if (agent?.archivedAt) throw notFound("Agent not found");
  if (agent) await requireCanTalk(deps.db, agent, me.userId);
  const { target } = input;
  if (target.kind === "channel" && agent) {
    await writableChannel(deps.db, {
      workspaceId: me.workspaceId,
      userId: me.userId,
      channelId: target.channelId,
    });
    const [inChannel] = await deps.db
      .select({ id: channelMemberships.memberId })
      .from(channelMemberships)
      .where(
        and(
          eq(channelMemberships.channelId, target.channelId),
          eq(channelMemberships.memberType, "agent"),
          eq(channelMemberships.memberId, agent.id),
        ),
      );
    if (!inChannel)
      throw new HttpError(400, "routine.agent_not_in_channel", `${agent.name} is not in this channel`, {
        agentId: agent.id,
      });
  }
  if (target.kind === "debate") {
    // Each seated sector is one the editor reads (404 for any other, as for one that doesn't exist), and one its
    // creator reads too: the debate spends from its month in the creator's name.
    const sectorIds = target.sectorIds ?? [];
    for (const sectorId of sectorIds) {
      const [sector] = await deps.db
        .select({ archivedAt: sectors.archivedAt })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, me.workspaceId), eq(sectors.id, sectorId)));
      if (!sector || sector.archivedAt || !(await readsSector(deps.db, me.workspaceId, me.userId, sectorId)))
        throw notFound("Sector not found");
    }
    if (new Set(sectorIds).size !== sectorIds.length)
      throw new HttpError(400, "routine.sector_repeated", "Seat each sector once", { field: "target" });
    for (const sectorId of sectorIds)
      if (askedBy !== me.userId && !(await readsSector(deps.db, me.workspaceId, askedBy, sectorId)))
        throw new HttpError(
          400,
          "routine.debate_sector_creator",
          "Who created this routine must read every sector at its debate",
          { sectorId },
        );
    const table: AgentRow[] = [];
    for (const id of target.agentIds) {
      const a = await agentInWorkspace(deps.db, me.workspaceId, id);
      if (a.archivedAt) throw notFound("Agent not found");
      table.push(a);
    }
    await requirePlanOwners(deps.db, table, askedBy);
  }
  const kept = current ? triggersOf(current) : [];
  // A kept inbox is checked again for a new agent: it reads the mailbox as the agent.
  const newAgent = current !== undefined && current.agentId !== input.agentId;
  for (const trigger of input.triggers)
    if (!kept.some((k) => sameTriggers([k], [trigger])) || (newAgent && trigger.kind === "email"))
      await checkTrigger(deps, me, agent, trigger);
}

async function checkTrigger(
  deps: AppDeps,
  me: WorkspaceMember,
  agent: AgentRow | null,
  trigger: RoutineTrigger,
) {
  if (trigger.kind === "event" && trigger.filter?.match) {
    const problem = await patternProblem(deps.db, trigger.filter.match);
    if (problem)
      throw new HttpError(400, problem, "The filter expression can't be used", {
        pattern: trigger.filter.match,
      });
  }
  if (trigger.kind === "schedule") checkRule(trigger.rule);
  if (trigger.kind === "once") {
    if (!isTimezone(trigger.timezone)) throw new HttpError(400, "rule.timezone", "Unknown time zone");
    if (new Date(trigger.at) <= deps.now()) throw new HttpError(400, "rule.past", "That time has passed");
  }
  if (trigger.kind === "email") {
    // The routine reads the inbox as the agent: it needs one, with access to the inbox and to the folder.
    if (!agent)
      throw new HttpError(400, "routine.email_no_agent", "A routine with no agent can't read an inbox");
    const account = await mailAccountById(deps.db, me.workspaceId, trigger.accountId);
    if (account.via !== "imap" && account.via !== "composio")
      throw new HttpError(400, "routine.email_unsupported", "Use an inbox connected by IMAP or Composio", {
        accountId: account.id,
      });
    const box = (await mailboxesOf(deps.db, agent.id)).find((b) => b.accountId === account.id);
    if (!box || box.level === "none")
      throw new HttpError(400, "routine.email_no_access", `${agent.name} has no access to this inbox`, {
        accountId: account.id,
      });
    if (box.policy.folders.length > 0 && !box.policy.folders.includes(trigger.folder))
      throw new HttpError(400, "routine.email_folder", `${agent.name} can't read this folder`, {
        folder: trigger.folder,
      });
  }
}

/**
 * The content with the agent it answers through: a sector's process routine may have none; any other routine with
 * none answers through the workspace's Principal Agent.
 */
async function withAgent<T extends { agentId: string | null; target: StoredTarget }>(
  deps: AppDeps,
  workspaceId: string,
  content: T,
): Promise<T> {
  if (content.agentId || content.target.kind === "process") return content;
  const principal = await principalOf(deps.db, workspaceId);
  if (!principal) throw notFound("The workspace has no Principal Agent");
  return { ...content, agentId: principal.id };
}

/**
 * Moving a routine between sectors (or in or out of one) needs whoever manages each side: a person can't take a
 * routine out of a sector's kill switch, or charge another sector with it, on their own.
 */
async function checkSectorMove(
  deps: AppDeps,
  me: WorkspaceMember,
  from: string | null,
  to: string | null | undefined,
  createdBy: string,
) {
  if (to === undefined || to === from) return;
  // An archived sector can still be left (its routines would otherwise be stuck there), never joined.
  if (from) await requireRoutineSector(deps.db, me, from, { allowArchived: true });
  if (to) {
    await requireRoutineSector(deps.db, me, to);
    // A sector's routine runs as its creator, so moving one whose creator doesn't hold the sector would only break it.
    if (await launchAuthority(deps.db, { workspaceId: me.workspaceId, sectorId: to }, createdBy))
      throw new HttpError(
        400,
        "routine.sector_creator",
        "Who created this routine must lead the target sector",
        {
          field: "sectorId",
        },
      );
  }
}

/** Only an admin, or whoever created the routine (still leading its sector, for a routine in one), changes it. */
async function requireEditor(db: Db, me: WorkspaceMember, row: RoutineRow) {
  if (await editsRoutine(db, me, row)) return;
  throw forbidden(
    row.sectorId
      ? "Only who created the routine, while leading its sector, or an admin can change it"
      : "Only who created the routine or an admin can change it",
  );
}

/** Turning it off and deleting it: also its creator always, and any lead of its sector (`stopsRoutine`). */
async function requireStopper(db: Db, me: WorkspaceMember, row: RoutineRow) {
  if (await stopsRoutine(db, me, row)) return;
  throw forbidden("Only who created the routine, its sector's lead or an admin can stop it");
}

type Authorize = (db: Db, me: WorkspaceMember, row: RoutineRow) => Promise<void>;

/** The routine, if the person may see it (otherwise 404, the same as one that doesn't exist). */
async function routineOf(c: Ctx, me: WorkspaceMember, opts: { edit?: boolean; authorize?: Authorize } = {}) {
  const deps = c.get("deps");
  const row = await routineById(deps.db, me.workspaceId, param(c, "routineId"));
  if (!(await canSeeRoutine(deps, me, row))) throw notFound("Routine not found");
  const authorize = opts.authorize ?? (opts.edit ? requireEditor : null);
  if (authorize) await authorize(deps.db, me, row);
  return row;
}

const defaultName = (prompt: string) => {
  const line = prompt.split("\n")[0]?.trim() ?? "";
  return line.length > 60 ? `${line.slice(0, 59)}…` : line || "Routine";
};

const merged = (base: StoredContent, patch: Partial<RoutineFields>): StoredContent => ({
  name: patch.name !== undefined ? patch.name || defaultName(patch.prompt ?? base.prompt) : base.name,
  prompt: patch.prompt ?? base.prompt,
  agentId: patch.agentId !== undefined ? patch.agentId : base.agentId,
  target: patch.target ?? base.target,
  triggers: triggersFrom(patch) ?? base.triggers,
  policy: patch.policy ? { ...base.policy, ...patch.policy } : base.policy,
});

function draftContent(row: RoutineRow): StoredContent | null {
  const d = draftOf(row);
  if (!d) return null;
  const { updatedBy: _by, updatedAt: _at, baseVersion: _base, revision: _rev, ...content } = d;
  return content;
}

const changed = () =>
  new HttpError(409, "routine.changed", "Someone changed this routine; reload and try again");

/** A5: an editor who can't read the draft (where it answers) can't test, save over, publish or discard it. */
async function draftHidden(deps: AppDeps, me: WorkspaceMember, row: RoutineRow): Promise<boolean> {
  const d = draftOf(row);
  return !!d && !(await readsContent(deps, me, row, d.target));
}

async function requireReadableDraft(deps: AppDeps, me: WorkspaceMember, row: RoutineRow) {
  if (await draftHidden(deps, me, row))
    throw new HttpError(409, "routine.draft_hidden", "Someone else is editing a draft of this routine");
}

/**
 * The one way to change a routine's draft (save it, publish with it, discard it) and to publish or restore: in one
 * transaction under the routine's row lock (a fire claiming it and another edit wait), it reads the routine and
 * its draft, checks that the caller still sees the routine, reads the draft it touches (A5) and is on the version
 * and draft revision it opened, and only then writes. `kept` carries a draft kept over a newer version (E13).
 */
async function lockedEdit(
  c: Ctx,
  /** What the screen opened (the version, the draft revision or null); `draft`: this edit writes or clears it. */
  opened: { version?: number | undefined; draftRevision?: string | null | undefined; draft: boolean },
  write: (
    scoped: AppDeps,
    row: RoutineRow,
    me: WorkspaceMember,
    kept: (content: StoredContent) => StoredContent,
  ) => Promise<RoutineRow>,
  /** Who may make this edit: whoever changes the routine, unless it only turns it off (`requireStopper`). */
  authorize: Authorize = requireEditor,
  /** Expire any chat `routine_scheduled` receipt when attaching to a sector, matching `applyUndo`'s lock order. */
  expireReceipt = false,
) {
  const me = requireMember(c);
  const deps = c.get("deps");
  const routineId = param(c, "routineId");
  await routineOf(c, me, { authorize });
  const updated = await deps.db.transaction(async (tx) => {
    const scoped = { ...deps, db: tx };
    // Lock `reversible_actions` before `routines` to match `control.ts#applyUndo`, avoiding deadlocks while ensuring
    // a routine moved into a sector can no longer be paused or resumed through an earlier chat undo/redo receipt.
    if (expireReceipt) {
      await tx
        .update(reversibleActions)
        .set({ revertibleUntil: null })
        .where(
          and(
            eq(reversibleActions.workspaceId, me.workspaceId),
            eq(reversibleActions.kind, "routine_scheduled"),
            sql`${reversibleActions.target}->>'id' = ${routineId}`,
            isNotNull(reversibleActions.revertibleUntil),
          ),
        );
    }
    const [row] = await tx
      .select()
      .from(routines)
      .where(and(eq(routines.id, routineId), eq(routines.workspaceId, me.workspaceId)))
      .for("no key update");
    if (!row || !(await canSeeRoutine(scoped, me, row))) throw notFound("Routine not found");
    await authorize(tx, me, row);
    if (opened.draft) await requireReadableDraft(scoped, me, row);
    if (opened.version !== undefined && opened.version !== row.version) throw changed();
    if (opened.draftRevision !== undefined && (draftOf(row)?.revision ?? null) !== opened.draftRevision)
      throw changed();
    // The screen keeps a draft over the version it now knows of: only what the draft changed from its base goes.
    const d = draftOf(row);
    const base =
      opened.draft && d && d.baseVersion !== row.version && opened.version === row.version
        ? await versionOf(tx, row, d.baseVersion)
        : null;
    return write(scoped, row, me, (content) => (base ? rebased(base, content, contentOf(row)) : content));
  });
  return c.json<Routine>(await toRoutine(deps, me, updated));
}

/**
 * Publishes a draft (with what a PATCH changed over it) or restores a version: the whole content is checked, and
 * only triggers different from the published ones start the series again.
 */
async function publish(
  scoped: AppDeps,
  row: RoutineRow,
  me: WorkspaceMember,
  edit: Omit<RoutineEdit, "restart">,
) {
  await checkInput(
    scoped,
    me,
    edit.content,
    row.createdBy,
    row,
    edit.sectorId === undefined ? row.sectorId : edit.sectorId,
  );
  const restart = !sameTriggers(edit.content.triggers, triggersOf(row));
  return saveRoutine(scoped, row, { ...edit, restart }, personOf(me));
}

function ruleInfo(rule: RecurrenceRule | null, now: Date): RuleInfo {
  if (!rule)
    return {
      ok: false,
      rule: null,
      code: "rule.empty",
      error: "No rule",
      description: null,
      upcomingFireTimes: [],
    };
  const code = validateRule(rule);
  if (code) return { ok: false, rule, code, error: code, description: null, upcomingFireTimes: [] };
  return {
    ok: true,
    rule,
    code: null,
    error: null,
    description: describeRule(rule, "en"),
    upcomingFireTimes: upcoming(rule, now, 4),
  };
}

const noSchedule = (error: string): ScheduleParse => ({
  ok: false,
  trigger: null,
  description: null,
  upcomingFireTimes: [],
  error,
});

export function registerRoutines(app: Hono<AppEnv>) {
  app.get(`${WORKSPACE}/routines`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const rows = await deps.db
      .select()
      .from(routines)
      .where(eq(routines.workspaceId, me.workspaceId))
      .orderBy(desc(routines.createdAt))
      .limit(500);
    if (rows.length === 0) return c.json<{ routines: Routine[] }>({ routines: [] });
    const parsed = rows.map((row) => {
      const target = storedTargetOf(row);
      const draft = draftOf(row);
      return { row, target, targets: draft ? [target, draft.target] : [target] };
    });
    const access = await loadRoutineAccess(deps.db, me, parsed);
    const visible: RoutineRow[] = [];
    for (const item of parsed) {
      if (canSeeRoutineWithAccess(me, item.row, item.target, access)) visible.push(item.row);
    }
    return c.json<{ routines: Routine[] }>({ routines: await toRoutines(deps, me, visible, access) });
  });

  app.post(`${WORKSPACE}/routines`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readJson(c, routineInput);
    const triggers = triggersFrom(input);
    if (!triggers) throw new HttpError(400, "routine.no_trigger", "Give the routine a trigger");
    const sectorId = input.sectorId ?? null;
    if (sectorId) await requireRoutineSector(deps.db, me, sectorId);
    const { agentId } = await withAgent(deps, me.workspaceId, input);
    await checkInput(deps, me, { ...input, agentId, triggers }, me.userId, undefined, sectorId);
    // It starts paused: turning it on is an explicit action (`active: true` here, or the switch later).
    const row = await insertRoutine(deps, {
      workspaceId: me.workspaceId,
      content: {
        name: input.name || defaultName(input.prompt),
        prompt: input.prompt,
        agentId,
        target: input.target,
        triggers,
        policy: { ...DEFAULT_POLICY, ...input.policy },
      },
      active: input.active === true,
      createdBy: me.userId,
      author: personOf(me),
      sectorId,
    });
    return c.json<Routine>(await toRoutine(deps, me, row), 201);
  });

  // One PATCH pauses/resumes and edits (only the fields that came). New content publishes a new version; the
  // draft stays, unless the screen publishes from the draft it opened (`draftRevision`): then it goes in the same
  // locked write, not in a second request a save could slip into.
  app.patch(`${WORKSPACE}/routines/:routineId`, async (c) => {
    const patch = await readJson(c, routinePatch);
    const { version, draftRevision, active, sectorId, ...fields } = patch;
    const draft = draftRevision !== undefined;
    // Publishing the draft it opened needs the version it opened (none: 0, which never matches), and starts from it.
    const opened = { version: draft ? (version ?? 0) : version, draftRevision, draft };
    // Only turning it off, and nothing else: whoever may stop it (A8), not only whoever changes it.
    const pauseOnly = active === false && Object.keys(patch).every((k) => k === "active");
    return lockedEdit(
      c,
      opened,
      async (scoped, row, me, kept) => {
        await checkSectorMove(scoped, me, row.sectorId, sectorId, row.createdBy);
        const content = await withAgent(
          scoped,
          me.workspaceId,
          kept(merged((draft ? draftContent(row) : null) ?? contentOf(row), fields)),
        );
        const edit = { content, active: active ?? row.active, paused: active === false, sectorId };
        if (draft) return publish(scoped, row, me, { ...edit, clearDraft: true });
        // The screen sends the triggers on every publication: only different triggers start the series again (the
        // `count` and a "once" that already ran stay as they were).
        const sent = triggersFrom(fields);
        const restart = !!sent && !sameTriggers(content.triggers, triggersOf(row));
        if (fields.agentId !== undefined || fields.target || sent || fields.policy || sectorId !== undefined)
          await checkInput(
            scoped,
            me,
            content,
            row.createdBy,
            row,
            sectorId === undefined ? row.sectorId : sectorId,
          );
        return saveRoutine(scoped, row, { ...edit, restart }, personOf(me));
      },
      pauseOnly ? requireStopper : requireEditor,
      typeof sectorId === "string",
    );
  });

  // Two partial saves at once both stay. A screen that keeps a draft published over sends the current version,
  // which becomes the draft's base.
  app.put(`${WORKSPACE}/routines/:routineId/draft`, async (c) => {
    const { version, draftRevision, ...patch } = await readJson(c, draftBody);
    return lockedEdit(c, { version, draftRevision, draft: true }, async (scoped, row, me, kept) => {
      const content = await withAgent(
        scoped,
        me.workspaceId,
        kept(merged(draftContent(row) ?? contentOf(row), patch)),
      );
      await checkInput(scoped, me, content, row.createdBy, row);
      return saveDraft(scoped, row, content, me.userId, version);
    });
  });

  // Discards the draft the screen opened (`?revision=`; none: it opened no draft): one saved since stays.
  app.delete(`${WORKSPACE}/routines/:routineId/draft`, (c) =>
    lockedEdit(c, { draftRevision: c.req.query("revision") ?? null, draft: true }, async (scoped, row) => {
      const [cleared] = await scoped.db
        .update(routines)
        .set({ draft: null })
        .where(eq(routines.id, row.id))
        .returning();
      if (!cleared) throw notFound("Routine not found");
      return cleared;
    }),
  );

  // Publishing the draft the caller opened (`?revision=`) follows a PATCH's rules for turning on.
  app.post(`${WORKSPACE}/routines/:routineId/publish`, (c) =>
    lockedEdit(
      c,
      { draftRevision: c.req.query("revision") ?? null, draft: true },
      async (scoped, row, me) => {
        const draft = draftContent(row);
        if (!draft) throw new HttpError(400, "routine.no_draft", "There is no draft to publish");
        if (draftOf(row)?.baseVersion !== row.version) throw changed();
        return publish(scoped, row, me, { content: draft, active: row.active, clearDraft: true });
      },
    ),
  );

  app.get(`${WORKSPACE}/routines/:routineId/versions`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me);
    const versions = await versionsOf(deps.db, row);
    const targets = versions.flatMap((v) => (v.content ? [v.content.target] : []));
    const access = await loadRoutineAccess(deps.db, me, [{ row, targets }]);
    for (const v of versions)
      if (v.content && !readsContentWithAccess(me, row, v.content.target, access)) v.content = null;
    return c.json<RoutineVersions>({ versions });
  });

  app.get(`${WORKSPACE}/routines/:routineId/versions/:n`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me);
    const n = Number(param(c, "n"));
    if (!Number.isInteger(n) || n < 1) throw notFound("Version not found");
    const version = await listedVersionOf(deps.db, row, n);
    if (version.content && !(await readsContent(deps, me, row, version.content.target)))
      version.content = null;
    return c.json<RoutineVersion>(version);
  });

  // Restoring publishes a new version with the old one's content (the history isn't rewritten).
  app.post(`${WORKSPACE}/routines/:routineId/versions/:n/restore`, async (c) => {
    const n = Number(param(c, "n"));
    if (!Number.isInteger(n) || n < 1) throw notFound("Version not found");
    // Over the version the confirmation showed (`?version=`).
    const version = Number(c.req.query("version"));
    return lockedEdit(c, { version, draft: false }, async (scoped, row, me) => {
      const content = await versionOf(scoped.db, row, n);
      if (!(await readsContent(scoped, me, row, content.target))) throw notFound("Version not found");
      return publish(scoped, row, me, { content, active: row.active, restoredFrom: n });
    });
  });

  // Runs the draft (or the published version) on an example payload; writes only become "would do".
  app.post(`${WORKSPACE}/routines/:routineId/test`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me, { edit: true });
    const input = await readJson(c, testBody);
    const hidden = await draftHidden(deps, me, row);
    const useDraft = input.draft ?? (!!row.draft && !hidden);
    if (useDraft && !draftOf(row)) throw new HttpError(400, "routine.no_draft", "There is no draft to test");
    if (useDraft) await requireReadableDraft(deps, me, row);
    const content = useDraft ? draftContent(row) : contentOf(row);
    const reg = await registerFire(deps, row.id, {
      trigger: "test",
      key: input.key ? `test:${input.key}` : null,
      // The example goes in as the outside content would: marked, so the gate decides as in a real run. A JSON
      // object sample is also what a process target maps its input from (`{"event": {"payload": ...}}`).
      ...(input.sample
        ? {
            context: {
              text: `Sample payload:\n${input.sample}`,
              untrusted: `test sample ${row.name}`,
              ...dataOf(input.sample),
            },
          }
        : {}),
      // What was chosen runs as it is now, even if it changes while the test waits; its sample goes to the tester.
      params: { by: me.userId, content: JSON.stringify(content), version: row.version },
    });
    if (!reg.duplicate) deps.runtime.track(startRoutineRun(deps, reg.run), "routine.test");
    return c.json<RoutineStarted>({
      ...(await toRoutine(deps, me, row)),
      running: true,
      runId: reg.run?.id ?? null,
    });
  });

  // Replays a run's payload on the published version.
  app.post(`${WORKSPACE}/routines/:routineId/runs/:runId/replay`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me, { edit: true });
    const { key } = await readJson(c, replayBody);
    // Only a run the person sees: a run of a channel they don't read doesn't lend its payload.
    const [source] = await deps.db
      .select()
      .from(routineExecutions)
      .where(
        and(
          eq(routineExecutions.id, param(c, "runId")),
          eq(routineExecutions.routineId, row.id),
          visibleRunsSql(deps.db, me),
        ),
      );
    if (!source) throw notFound("Run not found");
    if (source.trigger === "test")
      throw new HttpError(400, "routine.replay_test", "A test run can't be replayed");
    const reg = await registerFire(deps, row.id, {
      trigger: "replay",
      key: `replay:${source.id}:${key ?? newId("k")}`,
      ...(source.payload ? { context: source.payload } : {}),
      replayOf: source.id,
    });
    if (!reg.duplicate) deps.runtime.track(startRoutineRun(deps, reg.run), "routine.replay");
    return c.json<RoutineStarted>({
      ...(await toRoutine(deps, me, row)),
      running: true,
      runId: reg.run?.id ?? null,
    });
  });

  app.delete(`${WORKSPACE}/routines/:routineId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me, { authorize: requireStopper });
    await deps.db.delete(routines).where(eq(routines.id, row.id));
    return c.body(null, 204);
  });

  // It runs in the background; the answer already says `running` and the history shows the result. With the
  // client's key, the same request repeated (a double click, a resend) runs once.
  app.post(`${WORKSPACE}/routines/:routineId/run`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me, { edit: true });
    const { key } = await readJson(c, runBody);
    const reg = await registerFire(deps, row.id, { trigger: "manual", key: key ? `manual:${key}` : null });
    if (!reg.duplicate) deps.runtime.track(startRoutineRun(deps, reg.run), "routine.manual");
    return c.json<Routine>({ ...(await toRoutine(deps, me, row)), running: true });
  });

  // The webhook's secret (Standard Webhooks): makes a new one and shows it only here; the old one stops working.
  app.post(`${WORKSPACE}/routines/:routineId/webhook-secret`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me, { edit: true });
    const url = webhookUrl(deps, row);
    if (!url || !row.hookId)
      throw new HttpError(400, "routine.not_webhook", "This routine has no webhook trigger");
    const secret = newWebhookSecret();
    // Only while the routine still has this webhook: an edit that took the trigger away doesn't get a secret back.
    const [saved] = await deps.db
      .update(routines)
      .set({ webhookSecret: webhookSealer(deps).seal(secret) })
      .where(and(eq(routines.id, row.id), eq(routines.hookId, row.hookId)))
      .returning({ id: routines.id });
    if (!saved) throw new HttpError(400, "routine.not_webhook", "This routine has no webhook trigger");
    c.header("cache-control", "no-store");
    return c.json<RoutineWebhookSecret>({ url, secret });
  });

  // The cost before running: the cap when there is one and what the latest executions measured.
  app.get(`${WORKSPACE}/routines/:routineId/estimate`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me);
    // What the latest runs cost is spend: only with view_usage, and only the runs the person sees.
    const recent = seesSpend(me) ? ((await recentRoutineCosts(deps.db, [row.id], me)).get(row.id) ?? []) : [];
    return c.json<RoutineEstimate>(await estimateRoutine(deps.db, me.workspaceId, row, recent, deps.now()));
  });

  // "Skip this one": only a future time the routine runs at; undoing works only before that time.
  app.post(`${WORKSPACE}/routines/:routineId/skips`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me, { edit: true });
    const input = await readJson(
      c,
      z.object({ at: z.iso.datetime({ offset: true }), skip: z.boolean() }).strict(),
    );
    const at = new Date(input.at);
    if (at <= deps.now()) throw new HttpError(400, "routine.skip_past", "That time has already passed");
    // Checked and written under the lock an edit of the routine takes: a new schedule saved meanwhile either
    // comes first (and this time is checked against it) or waits for the skip and then clears it.
    await deps.db.transaction(async (tx) => {
      const scoped = { ...deps, db: tx };
      const [locked] = await tx.select().from(routines).where(eq(routines.id, row.id)).for("no key update");
      if (!locked || !(await canSeeRoutine(scoped, me, locked))) throw notFound("Routine not found");
      await requireEditor(tx, me, locked);
      if (!runsAt(locked, at))
        throw new HttpError(400, "routine.skip_not_run", "The routine does not run at that time");
      if (input.skip) await skipRun(scoped, locked, at, c.get("user")?.name ?? me.handle);
      else if ((await unskipRuns(scoped, locked.id, at)) === 0 && at <= deps.now())
        // The time came while the request ran: the skip is history now.
        throw new HttpError(400, "routine.skip_past", "That time has already passed");
    });
    return c.json({ at: at.toISOString(), skipped: input.skip });
  });

  app.get(`${WORKSPACE}/routines/:routineId/runs`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me);
    // A test run runs the draft, with the tester's example: only whoever may change the routine sees it.
    const edits = await editsRoutine(deps.db, me, row);
    const rows = await deps.db
      .select()
      .from(routineExecutions)
      .where(
        and(
          eq(routineExecutions.routineId, row.id),
          // A "skip this one" marked for later joins the history when its time comes.
          lte(routineExecutions.at, deps.now()),
          visibleRunsSql(deps.db, me),
          edits ? undefined : ne(routineExecutions.trigger, "test"),
        ),
      )
      .orderBy(desc(routineExecutions.at), desc(routineExecutions.id))
      .limit(30);
    return c.json<{ runs: RoutineRun[] }>({ runs: rows.map(toRun) });
  });

  app.post(`${WORKSPACE}/routines/:routineId/duplicate`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await routineOf(c, me);
    const { name } = await readJson(c, duplicateBody);
    const content = contentOf(row);
    // The copy stays in the sector: whoever duplicates it must manage that sector, and change the routine (A7).
    if (row.sectorId) {
      await requireRoutineSector(deps.db, me, row.sectorId);
      await requireEditor(deps.db, me, row);
    }
    // A "once" already past doesn't count in the check: the copy starts paused and needs a new time to turn on.
    await checkInput(
      deps,
      me,
      {
        ...content,
        triggers: content.triggers.filter((t) => !(t.kind === "once" && new Date(t.at) <= deps.now())),
      },
      me.userId,
      undefined,
      row.sectorId,
    );
    // The copy starts paused: whoever duplicated it reviews it before turning it on.
    const copy = await insertRoutine(deps, {
      workspaceId: me.workspaceId,
      content: { ...content, name: name ?? `${row.name} (copy)` },
      active: false,
      createdBy: me.userId,
      author: personOf(me),
      sectorId: row.sectorId,
    });
    return c.json<Routine>(await toRoutine(deps, me, copy), 201);
  });

  app.post(`${WORKSPACE}/routines/parse-schedule`, async (c) => {
    requireMember(c);
    const deps = c.get("deps");
    const { phrase, timezone } = await readJson(c, parseScheduleBody);
    const now = deps.now();
    if (!isTimezone(timezone)) return c.json<ScheduleParse>(noSchedule("rule.timezone"));
    const parsed = parseSchedulePhrase(phrase, timezone, now);
    if (!parsed.ok) return c.json<ScheduleParse>(noSchedule(parsed.code));
    if (parsed.kind === "once") {
      const at = parsed.at.toISOString();
      return c.json<ScheduleParse>({
        ok: true,
        trigger: { kind: "once", at, timezone },
        description: `Once, ${at}`,
        upcomingFireTimes: [at],
        error: null,
      });
    }
    return c.json<ScheduleParse>({
      ok: true,
      trigger: { kind: "schedule", rule: parsed.rule },
      description: describeRule(parsed.rule, "en"),
      upcomingFireTimes: nextRuns(parsed.rule, now, 4).map((d) => d.toISOString()),
      error: null,
    });
  });

  app.post(`${WORKSPACE}/routines/parse-rule`, async (c) => {
    requireMember(c);
    const deps = c.get("deps");
    const { phrase, timezone } = await readJson(c, parseRuleBody);
    const tz = timezone ?? "UTC";
    const rejected = (code: string): RuleInfo => ({
      ok: false,
      rule: null,
      code,
      error: code,
      description: null,
      upcomingFireTimes: [],
    });
    if (!isTimezone(tz)) return c.json<RuleInfo>(rejected("rule.timezone"));
    const parsed = parseRulePhrase(phrase, tz);
    if (!parsed.ok) return c.json<RuleInfo>(rejected(parsed.code));
    return c.json<RuleInfo>(ruleInfo(parsed.rule, deps.now()));
  });

  app.post(`${WORKSPACE}/routines/describe-rule`, async (c) => {
    requireMember(c);
    const deps = c.get("deps");
    const { rule } = await readJson(c, describeRuleBody);
    return c.json<RuleInfo>(ruleInfo(rule, deps.now()));
  });

  // The public webhook, Standard Webhooks: the path only says which routine (it carries the public hook id, never
  // the secret); the signature proves the sender (`webhook-id`, `webhook-timestamp`, `webhook-signature`). The
  // `webhook-id` is the dedupe key: the same message repeated doesn't run again and comes back 200 with
  // `duplicate`, so the sender stops resending. The body goes into the request marked as outside data.
  app.post("/api/v1/hooks/routines/:routineId", async (c) => {
    const deps = c.get("deps");
    const hookId = param(c, "routineId");
    const clientIp = resolveVerifiedClientAddress(
      c.env?.remoteAddress,
      { xForwardedFor: c.req.header("x-forwarded-for"), xRealIp: c.req.header("x-real-ip") },
      deps.config.trustedProxies,
    );
    // Reject malformed hook IDs before hitting DB or valid-hook rate-limit buckets.
    if (!HOOK_ID_RE.test(hookId)) {
      const miss = webhookUnknownLimiter.take(clientIp, deps.now().getTime());
      if (!miss.ok) return webhookRateLimited(c, miss.retryAfterSeconds);
      return c.json(errorBody("not_found", "Unknown webhook"), 404);
    }
    const ipCap = webhookPreAuthIpLimiter.take(clientIp, deps.now().getTime());
    if (!ipCap.ok) return webhookRateLimited(c, ipCap.retryAfterSeconds);
    // Scope strict 401 throttling to (IP, hookId) so failures on hook A do not block signed hook B deliveries.
    const authKey = `${clientIp}:${hookId}`;
    const blocked = webhookAuthFailLimiter.check(authKey, deps.now().getTime());
    if (!blocked.ok) return webhookRateLimited(c, blocked.retryAfterSeconds);
    const [row] = await deps.db.select().from(routines).where(eq(routines.hookId, hookId));
    if (!row || !hasWebhook(triggersOf(row))) {
      const miss = webhookUnknownLimiter.take(clientIp, deps.now().getTime());
      if (!miss.ok) return webhookRateLimited(c, miss.retryAfterSeconds);
      return c.json(errorBody("not_found", "Unknown webhook"), 404);
    }
    const hookHit = webhookHookLimiter.take(hookId, deps.now().getTime());
    if (!hookHit.ok) return webhookRateLimited(c, hookHit.retryAfterSeconds);
    if (!row.webhookSecret) {
      const failed = webhookAuthFailLimiter.take(authKey, deps.now().getTime());
      if (!failed.ok) return webhookRateLimited(c, failed.retryAfterSeconds);
      return c.json(errorBody("webhook.no_secret", "Generate the webhook secret first"), 401);
    }
    const length = Number(c.req.header("content-length") ?? "0");
    if (length > MAX_WEBHOOK_BODY) return c.json(errorBody("payload_too_large", "Body is too large"), 413);
    // Without content-length (a chunked body), it reads only up to the limit and stops.
    const raw = await readCapped(c.req.raw.body, MAX_WEBHOOK_BODY);
    if (raw === null) return c.json(errorBody("payload_too_large", "Body is too large"), 413);
    const check = verifyWebhook(
      webhookSealer(deps).open(row.webhookSecret),
      {
        id: c.req.header("webhook-id"),
        timestamp: c.req.header("webhook-timestamp"),
        signature: c.req.header("webhook-signature"),
      },
      raw,
      deps.now(),
    );
    if (!check.ok) {
      const failed = webhookAuthFailLimiter.take(authKey, deps.now().getTime());
      if (!failed.ok) return webhookRateLimited(c, failed.retryAfterSeconds);
      return c.json(errorBody(check.code, "Invalid webhook signature"), 401);
    }
    if (!row.active) return c.json(errorBody("routine.inactive", "This routine is paused"), 409);
    // The sender keeps the message and delivers it again once the sector resumes.
    if (await sectorStop(deps.db, row.workspaceId, row.sectorId))
      return c.json(errorBody("routine.sector_paused", "This routine's sector is paused"), 409);
    // A sector's process routine has no agent; any other routine needs its own to still exist.
    if (row.agentId !== null) {
      const [agent] = await deps.db.select({ id: agents.id }).from(agents).where(eq(agents.id, row.agentId));
      if (!agent) return c.json(errorBody("not_found", "Unknown webhook"), 404);
    } else if (storedTargetOf(row).kind !== "process")
      return c.json(errorBody("not_found", "Unknown webhook"), 404);
    const reg = await registerFire(deps, row.id, {
      trigger: "webhook",
      key: `webhook:${check.id}`,
      ...(raw
        ? {
            context: {
              text: `Webhook payload:\n${raw}`,
              untrusted: `webhook ${row.name}`,
              ...dataOf(raw, (body) => ({ webhook: { id: check.id, body } })),
            },
          }
        : {}),
    });
    if (reg.duplicate) return c.json<RoutineWebhookResult>({ ok: true, duplicate: true }, 200);
    deps.runtime.track(startRoutineRun(deps, reg.run), "routine.webhook");
    return c.json<RoutineWebhookResult>({ ok: true, runId: reg.run.id }, 202);
  });
}
