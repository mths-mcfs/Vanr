import type {
  AppNotification,
  NotificationCounts,
  NotificationFilter,
  NotificationKind,
  NotificationPriority,
  NotificationReason,
  NotificationSettings,
} from "@vanr/contract";
import { classify, notificationWorkState } from "@vanr/core/notify-rules";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import {
  and,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { AppDeps } from "../context";
import { canAccessDeskConversationById, visibleDeskConversationsSql } from "../desk/access";
import { seesIssue, visibleIssuesSql } from "../work-access";
import { drainDeliveries, scheduleDeliveries } from "./delivery";
import { requestEnded, requestStates, waitingKeyOf } from "./requests";
import { parseSettings, settingsFor } from "./settings";

const { notifications, issues, externalConversations } = schema;
type Row = typeof notifications.$inferSelect;
type Actor = { type: "person" | "agent"; id: string };

const MENTION_KINDS: readonly NotificationKind[] = ["mention", "dm"];
const MAX_ACTORS = 5;
const MAX_COUNTED = 50;
const RECLASSIFY_CHUNK = 1_000;
const countedOf = (source: Record<string, unknown>): string[] =>
  Array.isArray(source.counted) ? source.counted.filter((id): id is string => typeof id === "string") : [];

export function toNotification(row: Row): AppNotification {
  const { counted: _counted, ...source } = row.source;
  return {
    id: row.id,
    kind: row.kind as NotificationKind,
    waiting: row.waiting,
    readAt: row.readAt?.toISOString() ?? null,
    doneAt: row.doneAt?.toISOString() ?? null,
    mutedUntil: row.mutedUntil?.toISOString() ?? null,
    savedAt: row.savedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    count: row.count,
    tab: row.tab,
    critical: row.critical,
    reason: (row.reason || "mentioned") as NotificationReason,
    ruleId: row.ruleId,
    remindAt: row.remindAt?.toISOString() ?? null,
    workState: notificationWorkState({ kind: row.kind as NotificationKind, waiting: row.waiting }),
    actors: row.actors,
    source: source as AppNotification["source"],
    latest: row.latest as AppNotification["latest"],
  };
}

const visible = (now: Date): SQL =>
  sql`${notifications.doneAt} is null and (${notifications.mutedUntil} is null or ${notifications.mutedUntil} <= ${now.toISOString()}::timestamptz)`;

export function accessibleSourceSql(workspaceId: string, userId: string): SQL {
  const issueId = sql`case when jsonb_typeof(${notifications.source} -> 'issueId') = 'string' then ${notifications.source} ->> 'issueId' else null end`;
  const conversationId = sql`case when jsonb_typeof(${notifications.source} -> 'conversationId') = 'string' then ${notifications.source} ->> 'conversationId' else null end`;
  return sql`(${issueId} is null or exists (
    select 1 from ${issues}
    where ${issues.id} = ${issueId}
      and ${visibleIssuesSql({ workspaceId, userId })}
  )) and (${conversationId} is null or exists (
    select 1 from ${externalConversations}
    where ${externalConversations.id} = ${conversationId}
      and ${visibleDeskConversationsSql({ workspaceId, userId })}
  ))`;
}

export async function seesNotificationIssue(db: Db, row: Row): Promise<boolean> {
  const issueId = typeof row.source.issueId === "string" ? row.source.issueId : null;
  if (issueId) {
    const [issue] = await db
      .select({ workspaceId: issues.workspaceId, projectId: issues.projectId, channelId: issues.channelId })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.workspaceId, row.workspaceId)));
    if (!issue || !(await seesIssue(db, issue, { workspaceId: row.workspaceId, userId: row.userId }))) {
      return false;
    }
  }
  const conversationId = typeof row.source.conversationId === "string" ? row.source.conversationId : null;
  if (conversationId) return canAccessDeskConversationById(db, row.workspaceId, row.userId, conversationId);
  return true;
}

export function filterSql(filter: NotificationFilter): SQL | undefined {
  switch (filter) {
    case "all":
      return undefined;
    case "mentions":
      return inArray(notifications.kind, [...MENTION_KINDS]);
    case "waiting":
      return eq(notifications.waiting, true);
    case "unread":
      return isNull(notifications.readAt);
    case "reactions":
      return eq(notifications.kind, "reaction");
    case "action_needed":
      return eq(notifications.tab, "action_needed");
    case "fyi":
      return eq(notifications.tab, "fyi");
  }
}

const countedElsewhere = sql`(starts_with(${notifications.groupKey}, 'approval:') or starts_with(${notifications.groupKey}, 'assignment:'))`;

const needsAction = sql`(${notifications.tab} = 'action_needed' and (${notifications.waiting} or ${notifications.readAt} is null))`;

export async function countsFor(
  db: Db,
  workspaceId: string,
  userId: string,
  now: Date,
): Promise<NotificationCounts> {
  const [row] = await db
    .select({
      all: sql<number>`count(*)::int`,
      mentions: sql<number>`(count(*) filter (where ${filterSql("mentions")}))::int`,
      waiting: sql<number>`(count(*) filter (where ${notifications.waiting}))::int`,
      unread: sql<number>`(count(*) filter (where ${notifications.readAt} is null))::int`,
      reactions: sql<number>`(count(*) filter (where ${notifications.kind} = 'reaction'))::int`,
      badge: sql<number>`(count(*) filter (where ${needsAction} and not ${countedElsewhere}))::int`,
      actionNeeded: sql<number>`(count(*) filter (where ${needsAction}))::int`,
      fyi: sql<number>`(count(*) filter (where ${notifications.tab} = 'fyi' and ${notifications.readAt} is null))::int`,
    })
    .from(notifications)
    .where(
      and(
        eq(notifications.workspaceId, workspaceId),
        eq(notifications.userId, userId),
        visible(now),
        accessibleSourceSql(workspaceId, userId),
      ),
    );
  return {
    all: row?.all ?? 0,
    mentions: row?.mentions ?? 0,
    waiting: row?.waiting ?? 0,
    unread: row?.unread ?? 0,
    reactions: row?.reactions ?? 0,
    badge: row?.badge ?? 0,
    actionNeeded: row?.actionNeeded ?? 0,
    fyi: row?.fyi ?? 0,
  };
}

async function publishCounts(deps: AppDeps, workspaceId: string, userId: string) {
  const counts = await countsFor(deps.db, workspaceId, userId, deps.now());
  deps.hub.toUser(workspaceId, userId, { type: "notification.counts_updated", counts, ...counts });
}

export async function publishNotifications(deps: AppDeps, rows: Row[]) {
  const now = deps.now();
  const people = new Map<string, { workspaceId: string; userId: string }>();
  for (const row of rows) {
    const hidden =
      !!row.doneAt ||
      (!!row.mutedUntil && row.mutedUntil > now) ||
      !(await seesNotificationIssue(deps.db, row));
    deps.hub.toUser(
      row.workspaceId,
      row.userId,
      hidden
        ? { type: "notification.hidden", id: row.id }
        : { type: "notification.shown", notification: toNotification(row) },
    );
    people.set(`${row.workspaceId}|${row.userId}`, { workspaceId: row.workspaceId, userId: row.userId });
  }
  for (const { workspaceId, userId } of people.values()) await publishCounts(deps, workspaceId, userId);
}

export const publishNotification = (deps: AppDeps, row: Row) => publishNotifications(deps, [row]);

function mergeLatest(
  old: Record<string, unknown>,
  next: AppNotification["latest"],
): AppNotification["latest"] {
  const before = Array.isArray(old.emojis)
    ? old.emojis.filter((e): e is string => typeof e === "string")
    : [];
  if (!next.emojis || before.length === 0) return next;
  return { ...next, emojis: [...new Set([...before, ...next.emojis])] };
}

export interface NotifyInput {
  workspaceId: string;
  userId: string;
  kind: NotificationKind;
  reason?: NotificationReason;
  priority?: NotificationPriority;
  groupKey: string;
  actor?: Actor;
  waiting?: boolean;
  source: AppNotification["source"];
  latest: AppNotification["latest"];
  once?: boolean;
  dedupeToken?: string;
  remindAt?: Date | null;
}

function classifyFor(input: NotifyInput, waiting: boolean, settings: NotificationSettings) {
  return classify(
    {
      kind: input.kind,
      reason: input.reason,
      priority: input.priority,
      waiting,
      channelId: input.source.channelId ?? null,
      agentId: input.actor?.type === "agent" ? input.actor.id : null,
    },
    settings.rules,
  );
}

const nextReminder = (old: Date | null, next: Date | null | undefined, at: Date, reopened: boolean) =>
  next === undefined
    ? reopened
      ? null
      : old
    : next && !reopened && old && old > at && old < next
      ? old
      : next;

const cancelsSnooze = (kind: NotificationKind) => kind !== "reaction";

export async function notify(deps: AppDeps, input: NotifyInput): Promise<void> {
  const { db } = deps;
  const at = deps.now();
  if (input.waiting) {
    const key = { userId: input.userId, groupKey: input.groupKey };
    const state = (await requestStates(db, [key])).get(waitingKeyOf(key));
    if (state === "closed") return;
  }
  const settings = await settingsFor(db, input.workspaceId, input.userId);
  const key = and(
    eq(notifications.workspaceId, input.workspaceId),
    eq(notifications.userId, input.userId),
    eq(notifications.groupKey, input.groupKey),
  );
  const chatMessageId = input.once && input.source.messageId ? input.source.messageId : null;
  const dedupeToken = input.dedupeToken?.trim() || null;
  const dedupeId = dedupeToken ?? chatMessageId;
  const row = await db.transaction(async (tx) => {
    if (chatMessageId) {
      const [live] = await tx
        .select({ deletedAt: schema.messages.deletedAt })
        .from(schema.messages)
        .where(eq(schema.messages.id, chatMessageId))
        .for("share");
      if (!live || live.deletedAt) return null;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const [old] = await tx.select().from(notifications).where(key).for("update");
      if (
        old &&
        dedupeId &&
        ((chatMessageId && old.source.messageId === chatMessageId) ||
          countedOf(old.source).includes(dedupeId))
      )
        return dedupeToken || old.doneAt ? null : old;
      if (old) {
        const reopened = !!old.doneAt;
        const actors = input.actor
          ? [
              input.actor,
              ...(reopened
                ? []
                : old.actors.filter((a) => !(a.type === input.actor?.type && a.id === input.actor?.id))),
            ]
          : reopened
            ? []
            : old.actors;
        const waiting = input.waiting ?? (reopened ? false : old.waiting);
        const c = classifyFor(input, waiting, settings);
        const snoozed = old.mutedUntil && old.mutedUntil > at ? old.mutedUntil : null;
        const [updated] = await tx
          .update(notifications)
          .set({
            kind: input.kind,
            count: reopened ? 1 : sql`${notifications.count} + 1`,
            actors: actors.slice(0, MAX_ACTORS),
            waiting,
            tab: c.tab,
            critical: c.critical,
            reason: c.reason,
            ruleId: c.ruleId,
            priority: input.priority ?? null,
            source: {
              ...old.source,
              ...input.source,
              ...(dedupeId ? { counted: [...countedOf(old.source), dedupeId].slice(-MAX_COUNTED) } : {}),
            },
            latest: mergeLatest(reopened ? {} : old.latest, input.latest),
            readAt: null,
            doneAt: null,
            mutedUntil: reopened || cancelsSnooze(input.kind) ? null : snoozed,
            remindAt: nextReminder(old.remindAt, input.remindAt, at, reopened),
            updatedAt: at,
            ...(reopened ? { createdAt: at } : {}),
          })
          .where(eq(notifications.id, old.id))
          .returning();
        return updated ?? null;
      }
      const waiting = input.waiting ?? false;
      const c = classifyFor(input, waiting, settings);
      const inserted = await tx
        .insert(notifications)
        .values({
          id: newId("ntf"),
          workspaceId: input.workspaceId,
          userId: input.userId,
          kind: input.kind,
          groupKey: input.groupKey,
          waiting,
          tab: c.tab,
          critical: c.critical,
          reason: c.reason,
          ruleId: c.ruleId,
          priority: input.priority ?? null,
          remindAt: input.remindAt ?? null,
          actors: input.actor ? [input.actor] : [],
          source: dedupeId ? { ...input.source, counted: [dedupeId] } : input.source,
          latest: input.latest,
          createdAt: at,
          updatedAt: at,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted[0]) return inserted[0];
    }
    return null;
  });
  if (row) {
    await publishNotification(deps, row);
    await scheduleDeliveries(deps, row, { settings });
  }
}

export async function closeNotifications(
  deps: AppDeps,
  workspaceId: string,
  groupKey: string,
  userId?: string,
) {
  const at = deps.now();
  const rows = await deps.db
    .update(notifications)
    .set({
      doneAt: sql`coalesce(${notifications.doneAt}, ${at.toISOString()}::timestamptz)`,
      waiting: false,
      critical: false,
      remindAt: null,
      updatedAt: at,
    })
    .where(
      and(
        eq(notifications.workspaceId, workspaceId),
        eq(notifications.groupKey, groupKey),
        or(isNull(notifications.doneAt), eq(notifications.waiting, true)),
        userId ? eq(notifications.userId, userId) : undefined,
      ),
    )
    .returning();
  await publishNotifications(deps, rows);
}

export async function closeNotificationGroups(deps: AppDeps, workspaceId: string, prefix: string) {
  const at = deps.now();
  const rows = await deps.db
    .update(notifications)
    .set({ doneAt: at, waiting: false, critical: false, remindAt: null, updatedAt: at })
    .where(
      and(
        eq(notifications.workspaceId, workspaceId),
        sql`starts_with(${notifications.groupKey}, ${prefix})`,
        isNull(notifications.doneAt),
      ),
    )
    .returning();
  await publishNotifications(deps, rows);
}

export async function shrinkGroup(
  deps: AppDeps,
  workspaceId: string,
  groupKey: string,
  remaining: { count: number; actors: Actor[]; emojis: string[] },
) {
  const at = deps.now();
  const rows = await deps.db
    .update(notifications)
    .set({
      latest: sql`jsonb_set(${notifications.latest}, '{emojis}', ${JSON.stringify(remaining.emojis)}::jsonb)`,
      ...(remaining.count === 0
        ? { actors: [], count: 0, doneAt: at, waiting: false, updatedAt: at }
        : { actors: remaining.actors.slice(0, MAX_ACTORS), count: remaining.count, updatedAt: at }),
    })
    .where(
      and(
        eq(notifications.workspaceId, workspaceId),
        eq(notifications.groupKey, groupKey),
        isNull(notifications.doneAt),
      ),
    )
    .returning();
  await publishNotifications(deps, rows);
}

async function wakeSnoozed(deps: AppDeps) {
  const at = deps.now();
  const rows = await deps.db
    .update(notifications)
    .set({ mutedUntil: null, readAt: null, updatedAt: at })
    .where(
      and(
        isNotNull(notifications.mutedUntil),
        lte(notifications.mutedUntil, at),
        isNull(notifications.doneAt),
      ),
    )
    .returning();
  await publishNotifications(deps, rows);
}

async function wakeReminders(deps: AppDeps) {
  const at = deps.now();
  const rows = await deps.db
    .update(notifications)
    .set({ remindAt: null, readAt: null, mutedUntil: null, updatedAt: at })
    .where(
      and(isNotNull(notifications.remindAt), lte(notifications.remindAt, at), isNull(notifications.doneAt)),
    )
    .returning();
  await publishNotifications(deps, rows);
  for (const row of rows) {
    if (await seesNotificationIssue(deps.db, row)) await scheduleDeliveries(deps, row, { reminder: true });
  }
}

const RECONCILE_PAGE = 500;

async function reconcileWaiting(deps: AppDeps): Promise<number> {
  const at = deps.now();
  let after = "";
  let closed = 0;
  for (;;) {
    const rows = await deps.db
      .select({
        id: notifications.id,
        workspaceId: notifications.workspaceId,
        userId: notifications.userId,
        groupKey: notifications.groupKey,
        updatedAt: notifications.updatedAt,
      })
      .from(notifications)
      .where(and(eq(notifications.waiting, true), gt(notifications.id, after)))
      .orderBy(notifications.id)
      .limit(RECONCILE_PAGE);
    if (rows.length === 0) break;
    const states = await requestStates(deps.db, rows);
    for (const r of rows) {
      if (!requestEnded(states.get(waitingKeyOf(r)), r.updatedAt, at)) continue;
      await closeNotifications(deps, r.workspaceId, r.groupKey, r.userId);
      closed++;
    }
    if (rows.length < RECONCILE_PAGE) break;
    after = rows[rows.length - 1]?.id ?? after;
  }
  return closed;
}

export async function notificationTick(deps: AppDeps) {
  await reconcileWaiting(deps);
  await wakeSnoozed(deps);
  await wakeReminders(deps);
  await purgeOldNotifications(deps);
  await drainDeliveries(deps);
}

const reclassifyColumns = {
  id: notifications.id,
  kind: notifications.kind,
  reason: notifications.reason,
  priority: notifications.priority,
  waiting: notifications.waiting,
  tab: notifications.tab,
  ruleId: notifications.ruleId,
  source: notifications.source,
  actors: notifications.actors,
};

interface ReclassifyPatch {
  v_id: string;
  v_tab: Row["tab"];
  v_rule_id: string | null;
  v_kind: string;
  v_reason: string;
  v_priority: Row["priority"];
  v_waiting: boolean;
  v_channel_id: string | null;
  v_actors: Actor[];
}

function buildReclassifyPatches(
  rows: {
    id: string;
    kind: string;
    reason: string;
    priority: Row["priority"];
    waiting: boolean;
    tab: Row["tab"];
    ruleId: string | null;
    source: Record<string, unknown>;
    actors: Actor[];
  }[],
  rules: NotificationSettings["rules"],
): ReclassifyPatch[] {
  const patches: ReclassifyPatch[] = [];
  for (const row of rows) {
    const channelId = typeof row.source.channelId === "string" ? row.source.channelId : null;
    const c = classify(
      {
        kind: row.kind as NotificationKind,
        reason: (row.reason || undefined) as NotificationReason | undefined,
        priority: (row.priority ?? undefined) as NotificationPriority | undefined,
        waiting: row.waiting,
        channelId,
        agentId: row.actors.find((a) => a.type === "agent")?.id ?? null,
      },
      rules,
    );
    if (c.tab === row.tab && c.ruleId === row.ruleId) continue;
    patches.push({
      v_id: row.id,
      v_tab: c.tab,
      v_rule_id: c.ruleId,
      v_kind: row.kind,
      v_reason: row.reason,
      v_priority: row.priority,
      v_waiting: row.waiting,
      v_channel_id: channelId,
      v_actors: row.actors,
    });
  }
  return patches;
}

async function applyReclassifyPatches(
  deps: AppDeps,
  workspaceId: string,
  userId: string,
  rules: NotificationSettings["rules"],
  patches: ReclassifyPatch[],
): Promise<{ count: number; missedIds: string[] }> {
  if (patches.length === 0) return { count: 0, missedIds: [] };
  const rulesJson = JSON.stringify(rules);
  let count = 0;
  const missedIds: string[] = [];
  for (let i = 0; i < patches.length; i += RECLASSIFY_CHUNK) {
    const slice = patches.slice(i, i + RECLASSIFY_CHUNK);
    const rows = await deps.db.transaction(async (tx) => {
      const [ns] = await tx
        .select({
          stale: sql<boolean>`coalesce(${schema.notificationSettings.settings} -> 'rules', '[]'::jsonb) is distinct from ${rulesJson}::jsonb`,
        })
        .from(schema.notificationSettings)
        .where(
          and(
            eq(schema.notificationSettings.workspaceId, workspaceId),
            eq(schema.notificationSettings.userId, userId),
          ),
        )
        .for("share");
      if (ns?.stale) return null;
      return tx
        .update(notifications)
        .set({
          tab: sql`v.v_tab`,
          ruleId: sql`v.v_rule_id`,
        })
        .from(
          sql`jsonb_to_recordset(${JSON.stringify(slice)}::jsonb) as v(
            v_id text,
            v_tab text,
            v_rule_id text,
            v_kind text,
            v_reason text,
            v_priority text,
            v_waiting boolean,
            v_channel_id text,
            v_actors jsonb
          )`,
        )
        .where(
          and(
            sql`${notifications.id} = v.v_id`,
            isNull(notifications.doneAt),
            sql`${notifications.kind} = v.v_kind`,
            sql`${notifications.reason} = v.v_reason`,
            sql`${notifications.priority} is not distinct from v.v_priority`,
            sql`${notifications.waiting} = v.v_waiting`,
            sql`(case when jsonb_typeof(${notifications.source} -> 'channelId') = 'string' then ${notifications.source} ->> 'channelId' else null end) is not distinct from v.v_channel_id`,
            sql`${notifications.actors} = v.v_actors`,
            sql`(${notifications.tab} <> v.v_tab or ${notifications.ruleId} is distinct from v.v_rule_id)`,
          ),
        )
        .returning(getTableColumns(notifications));
    });
    if (rows === null) {
      for (let j = i; j < patches.length; j++) {
        const patch = patches[j];
        if (patch) missedIds.push(patch.v_id);
      }
      break;
    }
    if (rows.length > 0) {
      await publishNotifications(deps, rows);
      count += rows.length;
    }
    if (rows.length < slice.length) {
      const hit = new Set(rows.map((r) => r.id));
      for (const p of slice) {
        if (!hit.has(p.v_id)) missedIds.push(p.v_id);
      }
    }
  }
  return { count, missedIds };
}

async function latestSettings(
  db: Db,
  workspaceId: string,
  userId: string,
  fallback: NotificationSettings,
): Promise<NotificationSettings> {
  const [row] = await db
    .select({ settings: schema.notificationSettings.settings })
    .from(schema.notificationSettings)
    .where(
      and(
        eq(schema.notificationSettings.workspaceId, workspaceId),
        eq(schema.notificationSettings.userId, userId),
      ),
    );
  return row ? parseSettings(row.settings) : fallback;
}

export async function reclassify(
  deps: AppDeps,
  workspaceId: string,
  userId: string,
  settings: NotificationSettings,
) {
  const rows = await deps.db
    .select(reclassifyColumns)
    .from(notifications)
    .where(
      and(
        eq(notifications.workspaceId, workspaceId),
        eq(notifications.userId, userId),
        isNull(notifications.doneAt),
      ),
    )
    .limit(5000);
  const patches = buildReclassifyPatches(rows, settings.rules);
  const first = await applyReclassifyPatches(deps, workspaceId, userId, settings.rules, patches);
  let changed = first.count;
  if (first.missedIds.length > 0) {
    const freshRows: typeof rows = [];
    for (let i = 0; i < first.missedIds.length; i += RECLASSIFY_CHUNK) {
      const batch = await deps.db
        .select(reclassifyColumns)
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, workspaceId),
            eq(notifications.userId, userId),
            inArray(notifications.id, first.missedIds.slice(i, i + RECLASSIFY_CHUNK)),
            isNull(notifications.doneAt),
          ),
        );
      freshRows.push(...batch);
    }
    if (freshRows.length > 0) {
      const currentSettings = await latestSettings(deps.db, workspaceId, userId, settings);
      const retryPatches = buildReclassifyPatches(freshRows, currentSettings.rules);
      if (retryPatches.length > 0) {
        const retried = await applyReclassifyPatches(
          deps,
          workspaceId,
          userId,
          currentSettings.rules,
          retryPatches,
        );
        changed += retried.count;
      }
    }
  }
  return changed;
}

const RETENTION_DAYS = 90;

async function purgeOldNotifications(deps: AppDeps): Promise<number> {
  const cutoff = new Date(deps.now().getTime() - RETENTION_DAYS * 86_400_000);
  const old = deps.db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        isNull(notifications.savedAt),
        eq(notifications.waiting, false),
        lte(notifications.updatedAt, cutoff),
      ),
    )
    .limit(500);
  const gone = await deps.db.delete(notifications).where(inArray(notifications.id, old)).returning({
    id: notifications.id,
    workspaceId: notifications.workspaceId,
    userId: notifications.userId,
    doneAt: notifications.doneAt,
  });
  const people = new Map<string, { workspaceId: string; userId: string }>();
  for (const row of gone) {
    if (!row.doneAt)
      deps.hub.toUser(row.workspaceId, row.userId, { type: "notification.hidden", id: row.id });
    people.set(`${row.workspaceId}|${row.userId}`, { workspaceId: row.workspaceId, userId: row.userId });
  }
  for (const { workspaceId, userId } of people.values()) await publishCounts(deps, workspaceId, userId);
  return gone.length;
}

export async function listNotifications(
  db: Db,
  input: {
    workspaceId: string;
    userId: string;
    filter: NotificationFilter;
    cursor?: string;
    limit: number;
    now: Date;
  },
) {
  let after: SQL | undefined;
  if (input.cursor) {
    const [w, ts, id] = input.cursor.split("|");
    const waiting = w === "1";
    const at = new Date(ts ?? "");
    if (id && !Number.isNaN(at.getTime())) {
      const older = sql`(${notifications.updatedAt}, ${notifications.id}) < (${at.toISOString()}::timestamptz, ${id})`;
      after = waiting
        ? or(eq(notifications.waiting, false), and(eq(notifications.waiting, true), older))
        : and(eq(notifications.waiting, false), older);
    }
  }
  const rows = await db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.workspaceId, input.workspaceId),
        eq(notifications.userId, input.userId),
        visible(input.now),
        accessibleSourceSql(input.workspaceId, input.userId),
        filterSql(input.filter),
        after,
      ),
    )
    .orderBy(desc(notifications.waiting), desc(notifications.updatedAt), desc(notifications.id))
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > input.limit && last
      ? `${last.waiting ? "1" : "0"}|${last.updatedAt.toISOString()}|${last.id}`
      : null;
  return { items: page.map(toNotification), nextCursor };
}
