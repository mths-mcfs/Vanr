import type {
  NotificationKind,
  NotificationPriority,
  NotificationReason,
  NotificationSettings,
} from "@vanr/contract";
import { classify } from "@vanr/core/notify-rules";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { parseSettings } from "./settings";

const { notifications } = schema;
type Row = typeof notifications.$inferSelect;
type Actor = { type: "person" | "agent"; id: string };

const RECLASSIFY_CHUNK = 1_000;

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
  onUpdated: (deps: AppDeps, rows: Row[]) => Promise<void>,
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
      await onUpdated(deps, rows);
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

export async function reclassifyNotifications(
  deps: AppDeps,
  workspaceId: string,
  userId: string,
  settings: NotificationSettings,
  onUpdated: (deps: AppDeps, rows: Row[]) => Promise<void>,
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
  const first = await applyReclassifyPatches(deps, workspaceId, userId, settings.rules, patches, onUpdated);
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
          onUpdated,
        );
        changed += retried.count;
      }
    }
  }
  return changed;
}
