import type {
  ProcessRoutineTarget,
  RecurrenceRule,
  RoutineContent,
  RoutineDraft,
  RoutinePolicy,
  RoutineTarget,
  RoutineTrigger,
} from "@vanr/contract";
import { validateRule } from "@vanr/core/recurrence";
import { type Db, schema } from "@vanr/engine/db";
import { z } from "zod";
import { HttpError } from "../http";
import { addressOrDomain } from "../integrations/mail-rules";

const { routines, routineExecutions } = schema;
export type RoutineRow = typeof routines.$inferSelect;
export type ExecutionRow = typeof routineExecutions.$inferSelect;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const SERIES_ENDED = "ended";

export const ROUTINE_EVENTS = ["issue.created", "debate.concluded"] as const;
export const EVENT_TYPE = /^[a-z][a-z0-9_]{0,39}(\.[a-z][a-z0-9_]{0,39}){1,3}$/;
export const RECENT = 14;

export const DEFAULT_POLICY: RoutinePolicy = {
  missed: "once",
  missedWindowMin: 60,
  overlap: "skip",
  maxCostUsd: 2,
  maxSteps: 12,
  maxMinutes: 30,
  retries: 2,
  pauseAfterFailures: 3,
  alert: "dm",
  review: false,
};

export const policySchema = z
  .object({
    missed: z.enum(["once", "skip"]),
    missedWindowMin: z
      .number()
      .int()
      .min(1)
      .max(7 * 24 * 60),
    overlap: z.enum(["skip", "queue"]),
    maxCostUsd: z.number().min(0.01).max(100),
    maxSteps: z.number().int().min(1).max(50),
    maxMinutes: z.number().int().min(1).max(240),
    retries: z.number().int().min(0).max(5),
    pauseAfterFailures: z.number().int().min(0).max(20),
    alert: z.enum(["dm", "channel", "off"]),
    review: z.boolean(),
  })
  .strict()
  .partial();

export function policyOf(row: Pick<RoutineRow, "policy">): RoutinePolicy {
  const parsed = policySchema.safeParse(row.policy ?? {});
  return { ...DEFAULT_POLICY, ...(parsed.success ? parsed.data : {}) };
}

export const ruleSchema = z
  .object({
    freq: z.enum(["minutely", "hourly", "daily", "weekly", "monthly", "yearly"]),
    interval: z.number().int().min(1).max(1000).optional(),
    weekdays: z
      .array(z.enum(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]))
      .max(7)
      .optional(),
    byMonthDay: z.array(z.number().int().min(-31).max(31)).max(31).optional(),
    bySetPos: z.array(z.number().int().min(-5).max(5)).max(5).optional(),
    byMonth: z.array(z.number().int().min(1).max(12)).max(12).optional(),
    times: z.array(z.string().max(5)).max(24).optional(),
    timezone: z.string().min(1).max(64),
    start: z.string().max(40).optional(),
    until: z.string().max(40).optional(),
    count: z.number().int().min(1).max(10_000).optional(),
  })
  .strict() satisfies z.ZodType<RecurrenceRule>;

export function checkRule(rule: RecurrenceRule): RecurrenceRule {
  const code = validateRule(rule);
  if (code) throw new HttpError(400, code, "Invalid recurrence rule", { code });
  return rule;
}

export const triggerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("schedule"), rule: ruleSchema }),
  z.object({
    kind: z.literal("once"),
    at: z.iso.datetime({ offset: true }),
    timezone: z.string().min(1).max(64),
  }),
  z
    .object({
      kind: z.literal("event"),
      event: z.string().max(120).regex(EVENT_TYPE),
      filter: z
        .object({
          authors: z
            .array(z.string().regex(/^(person|agent):[\w-]{1,80}$/))
            .max(50)
            .optional(),
          labels: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
          match: z.string().max(200).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z.object({
    kind: z.literal("email"),
    accountId: z.string().min(1),
    folder: z.string().min(1).max(200),
    filter: z
      .object({
        from: z.array(addressOrDomain).max(50).optional(),
        subject: z.string().trim().max(200).optional(),
        text: z.string().trim().max(200).optional(),
      })
      .strict()
      .optional(),
  }),
  z.object({ kind: z.literal("webhook") }),
]) satisfies z.ZodType<RoutineTrigger>;

const baseTargetSchemas = [
  z.object({ kind: z.literal("channel"), channelId: z.string().min(1) }),
  z.object({ kind: z.literal("dm") }),
  z.object({ kind: z.literal("file") }),
  z
    .object({
      kind: z.literal("debate"),
      agentIds: z.array(z.string().min(1)).max(8).default([]),
      sectorIds: z.array(z.string().min(1)).min(1).max(8).optional(),
      roundLimit: z.number().int().min(1).max(10),
    })
    .refine((t) => t.agentIds.length > 0 !== (t.sectorIds !== undefined), {
      message: "A debate seats either sectors or (made before sectors) agents",
    }),
  z.object({ kind: z.literal("conversation") }),
] as const;

export const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
export const INPUT_FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const PATH_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
export const MAPPING_MAX_FIELDS = 50;
export const MAPPING_MAX_DEPTH = 12;

const safeName = (s: string) => !FORBIDDEN_SEGMENTS.has(s);
export const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const mappingPath = z
  .string()
  .max(400)
  .refine((path) => {
    const parts = path.split(".");
    return parts.length <= MAPPING_MAX_DEPTH && parts.every((p) => PATH_SEGMENT.test(p) && safeName(p));
  }, "Invalid input path");

export const processTargetSchema = z
  .object({
    kind: z.literal("process"),
    processId: z.string().min(1).max(80),
    inputMapping: z
      .custom<Record<string, unknown>>(
        (raw) =>
          isPlainObject(raw) &&
          Object.keys(raw).length <= MAPPING_MAX_FIELDS &&
          Object.keys(raw).every(safeName),
        "Invalid input mapping",
      )
      .pipe(z.record(z.string().regex(INPUT_FIELD), mappingPath)),
  })
  .strict() satisfies z.ZodType<ProcessRoutineTarget>;

export const targetSchema = z.discriminatedUnion("kind", [
  ...baseTargetSchemas,
  processTargetSchema,
]) satisfies z.ZodType<RoutineTarget>;

export type StoredTarget = RoutineTarget;
export type StoredContent = RoutineContent;
export type StoredDraft = RoutineDraft;

export const storedTargetSchema = targetSchema;

export const contractView = <T extends { target: StoredTarget }>(v: T): T => v;

export const isTimed = (t: RoutineTrigger): t is Extract<RoutineTrigger, { kind: "schedule" | "once" }> =>
  t.kind === "schedule" || t.kind === "once";

export const triggersSchema = z
  .array(triggerSchema)
  .min(1)
  .max(8)
  .superRefine((list, ctx) => {
    const many = (pred: (t: RoutineTrigger) => boolean) => list.filter(pred).length > 1;
    if (many(isTimed)) ctx.addIssue({ code: "custom", message: "Only one schedule per routine" });
    if (many((t) => t.kind === "email"))
      ctx.addIssue({ code: "custom", message: "Only one inbox per routine" });
    if (many((t) => t.kind === "webhook"))
      ctx.addIssue({ code: "custom", message: "Only one webhook per routine" });
  });

export function triggerOf(row: Pick<RoutineRow, "id" | "trigger">): RoutineTrigger {
  const parsed = triggerSchema.safeParse(row.trigger);
  if (!parsed.success) throw new Error(`routine ${row.id} has an invalid trigger`);
  return parsed.data;
}

export function triggersOf(row: Pick<RoutineRow, "id" | "trigger" | "extraTriggers">): RoutineTrigger[] {
  const parsed = z.array(triggerSchema).safeParse(row.extraTriggers ?? []);
  if (!parsed.success) throw new Error(`routine ${row.id} has an invalid trigger`);
  return [triggerOf(row), ...parsed.data];
}

export function splitTriggers(list: RoutineTrigger[]): {
  trigger: Record<string, unknown>;
  extraTriggers: Record<string, unknown>[];
} {
  const [first, ...rest] = list;
  if (!first) throw new HttpError(400, "routine.no_trigger", "Give the routine a trigger");
  return { trigger: json(first), extraTriggers: rest.map(json) };
}

export function json(value: object): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

export const timedTrigger = (list: RoutineTrigger[]) => list.find(isTimed) ?? null;
export const emailTrigger = (list: RoutineTrigger[]) =>
  list.find((t): t is Extract<RoutineTrigger, { kind: "email" }> => t.kind === "email") ?? null;
export const hasWebhook = (list: RoutineTrigger[]) => list.some((t) => t.kind === "webhook");

export function targetOf(row: Pick<RoutineRow, "id" | "target">): RoutineTarget {
  const parsed = targetSchema.safeParse(row.target);
  if (!parsed.success) throw new Error(`routine ${row.id} has an invalid target`);
  return parsed.data;
}

export function storedTargetOf(row: Pick<RoutineRow, "id" | "target">): StoredTarget {
  return targetOf(row);
}

export const contentOf = (row: RoutineRow): StoredContent => ({
  name: row.name,
  prompt: row.prompt,
  agentId: row.agentId,
  target: storedTargetOf(row),
  triggers: triggersOf(row),
  policy: policyOf(row),
});

export function draftOf(row: Pick<RoutineRow, "draft">): StoredDraft | null {
  const d = row.draft as Partial<StoredDraft> | null;
  if (!d) return null;
  const triggers = triggersSchema.safeParse(d.triggers);
  const target = storedTargetSchema.safeParse(d.target);
  if (!triggers.success || !target.success || typeof d.prompt !== "string") return null;
  return {
    name: String(d.name ?? ""),
    prompt: d.prompt,
    agentId: typeof d.agentId === "string" && d.agentId !== "" ? d.agentId : null,
    target: target.data,
    triggers: triggers.data,
    policy: policyOf({ policy: (d.policy ?? {}) as Record<string, unknown> }),
    baseVersion: Number(d.baseVersion ?? 0),
    revision: String(d.revision ?? ""),
    updatedBy: String(d.updatedBy ?? ""),
    updatedAt: String(d.updatedAt ?? ""),
  };
}
export const USER_SKIP = "user";
export function withContent(row: RoutineRow, snapshot: string): RoutineRow {
  const d = draftOf({ draft: JSON.parse(snapshot) });
  if (!d) return row;
  return {
    ...row,
    name: d.name,
    prompt: d.prompt,
    agentId: d.agentId,
    target: json(d.target),
    ...splitTriggers(d.triggers),
    policy: json(d.policy),
  };
}
