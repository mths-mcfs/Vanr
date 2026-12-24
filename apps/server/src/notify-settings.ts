// A person's notification preferences in the workspace: push, email, per kind and channel, quiet hours and tab rules.
// Stored as JSON and validated here, at the boundary; what comes from the database goes through the same parse (an
// old or corrupted row falls back to the default instead of breaking notify).
import type { NotificationKind, NotificationSettings } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { DEFAULT_SETTINGS, MAX_RULES } from "@vanr/engine/notify-rules";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { checkVersion } from "./integrations/versions";

const { notificationSettings, members, workspaces } = schema;

export const NOTIFICATION_KINDS = [
  "mention",
  "thread_followup",
  "dm",
  "question_for_you",
  "issue_ownership",
  "issue_discussion",
  "issue_progress",
  "debate_turn",
  "debate_synthesis",
  "approval",
  "assignment_finished",
  "assignment_stopped",
  "routine_report",
  "routine_alert",
  "runner_connected",
  "browser_intervention",
  "reaction",
  "calendar_proposal",
  "calendar_change",
] as const satisfies readonly NotificationKind[];

const id = z.string().min(1).max(64);
const clock = z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/);
const toggle = z.object({ push: z.boolean().optional(), email: z.boolean().optional() }).strict();

export const settingsSchema = z
  .object({
    push: z.boolean(),
    email: z.boolean(),
    emailDelayMinutes: z
      .number()
      .int()
      .min(0)
      .max(24 * 60),
    kinds: z.partialRecord(z.enum(NOTIFICATION_KINDS), toggle),
    channels: z.record(id, toggle).refine((r) => Object.keys(r).length <= 500, "too many channels"),
    quietHours: z.object({ enabled: z.boolean(), start: clock, end: clock }).strict(),
    dndUntil: z.iso.datetime({ offset: true }).nullable(),
    rules: z
      .array(
        z
          .object({
            id,
            kind: z.enum(NOTIFICATION_KINDS).optional(),
            channelId: id.optional(),
            agentId: id.optional(),
            tab: z.enum(["action_needed", "fyi"]),
          })
          .strict(),
      )
      .max(MAX_RULES),
    locale: z.enum(["pt-BR", "en"]),
  })
  .strict();

export function parseSettings(raw: unknown): NotificationSettings {
  const merged = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
  const parsed = settingsSchema.safeParse(merged);
  return parsed.success ? (parsed.data as NotificationSettings) : DEFAULT_SETTINGS;
}

export async function settingsFor(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<NotificationSettings> {
  const [row] = await db
    .select({ settings: notificationSettings.settings })
    .from(notificationSettings)
    .where(and(eq(notificationSettings.workspaceId, workspaceId), eq(notificationSettings.userId, userId)));
  return parseSettings(row?.settings);
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function saveSettings(
  db: Db,
  workspaceId: string,
  userId: string,
  patch: Partial<NotificationSettings>,
  at: Date,
  opts?: {
    expectedVersion?: string;
    validate?: (next: NotificationSettings, tx: Db | Tx) => Promise<void> | void;
  },
): Promise<NotificationSettings> {
  return db.transaction(async (tx) => {
    await tx
      .insert(notificationSettings)
      .values({ workspaceId, userId, settings: {}, updatedAt: at })
      .onConflictDoNothing({ target: [notificationSettings.workspaceId, notificationSettings.userId] });
    const [row] = await tx
      .select({ settings: notificationSettings.settings })
      .from(notificationSettings)
      .where(and(eq(notificationSettings.workspaceId, workspaceId), eq(notificationSettings.userId, userId)))
      .for("update");
    const current = parseSettings(row?.settings);
    if (opts?.expectedVersion !== undefined) checkVersion(opts.expectedVersion, current);
    const next: NotificationSettings = { ...current, ...patch };
    if (opts?.validate) await opts.validate(next, tx);
    await tx
      .update(notificationSettings)
      .set({ settings: { ...next }, updatedAt: at })
      .where(and(eq(notificationSettings.workspaceId, workspaceId), eq(notificationSettings.userId, userId)));
    return next;
  });
}

/** The person's timezone in the workspace (the one on the member profile) or the workspace's. */
export async function timezoneFor(db: Db, workspaceId: string, userId: string): Promise<string> {
  const [row] = await db
    .select({ mine: members.timezone, workspace: workspaces.timezone })
    .from(members)
    .innerJoin(workspaces, eq(workspaces.id, members.workspaceId))
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)));
  return row?.mine ?? row?.workspace ?? "UTC";
}
