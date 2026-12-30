import type * as T from "@vanr/contract";
import { DESK_PUBLISHED_SOURCE_KINDS, DESK_WEEKDAYS } from "@vanr/contract";
import { isTimezone, localParts, WEEKDAYS, zonedTime } from "@vanr/core/recurrence";
import {
  type CalendarSlot,
  DESK_TOOL_NAMES,
  type DeskHistoryEntry,
  type DeskReplyToContext,
  type DeskTurnContext,
  type DeskTurnOutcome,
  MAX_PREFIX_TOKENS,
  type PrefixTooLargeError,
  prefixTokenLimitForModel,
} from "@vanr/desk-runtime";
import { type Db, schema } from "@vanr/engine/db";
import { contextWindowOf, findModel } from "@vanr/engine/models/catalog";
import type { ModelProvider } from "@vanr/engine/models/types";
import { and, eq, inArray, isNull, notInArray, or } from "drizzle-orm";
import { z } from "zod";
import { deskOpenPolicyBody } from "../integrations/desk-audience";
import { attachmentSummary } from "../integrations/desk-media";
import { log } from "../logger";
import {
  MAX_HUMAN_REPLY_PAUSE_TTL_MINUTES,
  MAX_PAUSE_SLA_MINUTES,
  MIN_HUMAN_REPLY_PAUSE_TTL_MINUTES,
  MIN_PAUSE_SLA_MINUTES,
} from "./escalation";
import { formatDeskFactsContext } from "./facts";
import {
  checkExternalFaqBudgetForPage,
  type ExternalFaqBudgetBridge,
  type ExternalFaqBudgetPage,
  type ExternalFaqBudgetSector,
  type ExternalFaqBudgetStatus,
  enforceEffectiveOfficialFaqBudget,
  enforceExternalFaqBudget,
  evaluateExternalFaqBudget,
  FAQ_BUDGET_WARN_RATIO,
  lockWorkspaceWikiPromotions,
  warnExternalFaqBudget,
} from "./faq-budget";
import { type DeskIntentSummary, formatDeskIntentsSummary } from "./intents";

export {
  checkExternalFaqBudgetForPage,
  type ExternalFaqBudgetBridge,
  type ExternalFaqBudgetPage,
  type ExternalFaqBudgetSector,
  type ExternalFaqBudgetStatus,
  enforceEffectiveOfficialFaqBudget,
  enforceExternalFaqBudget,
  evaluateExternalFaqBudget,
  FAQ_BUDGET_WARN_RATIO,
  formatDeskFactsContext,
  lockWorkspaceWikiPromotions,
  warnExternalFaqBudget,
};

export const MAX_DESK_DEBOUNCE_MS = 60_000;
export const DEFAULT_DESK_AUTO_REPLY_DEADLINE_MINUTES = 30;
export const MIN_DESK_AUTO_REPLY_DEADLINE_MINUTES = 1;
export const MAX_DESK_AUTO_REPLY_DEADLINE_MINUTES = 1_440;
export const MAX_DESK_FALLBACK_MODELS = 5;
const MAX_BASES = 10;
const MAX_VIEWS = 10;
const MAX_COLUMNS = 50;
const MAX_CALENDARS = 10;
export const MAX_DESK_CALENDAR_SLOTS = 50;

export const DEFAULT_DESK_PROCESS_REPLY = "Registrei seu pedido e nossa equipe vai dar retorno por aqui.";
export const DEFAULT_DESK_HANDOFF_REPLY =
  "Encaminhei seu atendimento para nossa equipe. Em breve uma pessoa continuará por aqui.";
export const DEFAULT_DESK_GAP_REPLY =
  "Vou confirmar essa informação com nossa equipe e retornamos por aqui em breve.";
export const MIN_DESK_PREFIX_TOKENS = 500;
export const DEFAULT_DESK_BUSINESS_HOURS: Readonly<{
  days: readonly T.DeskWeekday[];
  start: string;
  end: string;
}> = {
  days: ["MO", "TU", "WE", "TH", "FR"],
  start: "08:00",
  end: "18:00",
};

const WEEKDAY_NAMES: Readonly<Record<T.DeskWeekday, string>> = {
  MO: "Monday",
  TU: "Tuesday",
  WE: "Wednesday",
  TH: "Thursday",
  FR: "Friday",
  SA: "Saturday",
  SU: "Sunday",
};

const DAY_MS = 86_400_000;
const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function parseClockMinutes(value: string): number | null {
  const m = CLOCK_RE.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

const noNul = (v: string) => !v.includes("\0");

const deskTimezoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine(noNul, { message: "must not contain NUL bytes" })
  .refine(isTimezone, { message: "is not a valid timezone" });

const deskBusinessHoursSchema = z
  .object({
    timezone: deskTimezoneSchema.optional(),
    days: z
      .array(z.enum(DESK_WEEKDAYS))
      .min(1)
      .max(DESK_WEEKDAYS.length)
      .refine((xs) => new Set(xs).size === xs.length, { message: "must not repeat" })
      .optional(),
    start: z
      .string()
      .trim()
      .refine((v) => parseClockMinutes(v) !== null, { message: "must be HH:MM (00:00-23:59)" }),
    end: z
      .string()
      .trim()
      .refine((v) => parseClockMinutes(v) !== null, { message: "must be HH:MM (00:00-23:59)" }),
  })
  .strict()
  .refine(
    (v) => {
      const s = parseClockMinutes(v.start);
      const e = parseClockMinutes(v.end);
      return s !== null && e !== null && s < e;
    },
    { message: "start must be earlier than end", path: ["end"] },
  );

const deskOptionalReplyTemplateSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(noNul, { message: "must not contain NUL bytes" })
  .nullable()
  .optional();

const deskPrefixTokenLimitSchema = z
  .number()
  .int()
  .min(MIN_DESK_PREFIX_TOKENS)
  .max(MAX_PREFIX_TOKENS)
  .optional();

const textField = (max: number, min = 1) =>
  z.string().trim().min(min).max(max).refine(noNul, { message: "must not contain NUL bytes" });
const idList = (max: number, min = 0) =>
  z
    .array(textField(80))
    .min(min)
    .max(max)
    .refine((xs) => new Set(xs).size === xs.length, { message: "must not repeat" });

export const deskPersonaBody = z
  .object({
    name: textField(80),
    signature: textField(500, 0).nullable().optional(),
    tone: textField(200, 0).nullable().optional(),
  })
  .strict();

export const deskConfigBody = z
  .object({
    bases: z
      .array(
        z
          .object({
            databaseId: textField(80),
            viewIds: idList(MAX_VIEWS, 1),
            columns: idList(MAX_COLUMNS, 1),
            reapproveViewFilters: z.boolean().optional(),
          })
          .strict(),
      )
      .max(MAX_BASES)
      .refine((bs) => new Set(bs.map((b) => b.databaseId)).size === bs.length, {
        message: "each database at most once",
      })
      .optional(),
    calendarAvailability: z
      .object({ calendarIds: idList(MAX_CALENDARS, 1) })
      .strict()
      .nullable()
      .optional(),
    debounceMs: z.number().int().min(0).max(MAX_DESK_DEBOUNCE_MS).optional(),
    model: textField(120)
      .refine((m) => findModel(m) !== null, { message: "is not a known model" })
      .optional(),
    fallbackModels: z
      .array(
        z
          .object({
            credentialId: textField(80).nullable().optional(),
            model: textField(120),
          })
          .strict()
          .refine((entry) => Boolean(entry.credentialId) || findModel(entry.model) !== null, {
            message: "is not a known model",
            path: ["model"],
          }),
      )
      .max(MAX_DESK_FALLBACK_MODELS)
      .refine(
        (entries) =>
          new Set(entries.map((entry) => `${entry.credentialId ?? ""}:${entry.model}`)).size ===
          entries.length,
        { message: "must not repeat credential/model fallback entries" },
      )
      .optional(),
    autoReplyDeadlineMinutes: z
      .number()
      .int()
      .min(MIN_DESK_AUTO_REPLY_DEADLINE_MINUTES)
      .max(MAX_DESK_AUTO_REPLY_DEADLINE_MINUTES)
      .optional(),
    tools: z
      .array(z.enum(DESK_TOOL_NAMES))
      .max(DESK_TOOL_NAMES.length)
      .refine((xs) => new Set(xs).size === xs.length, { message: "must not repeat" })
      .optional(),
    openPolicy: deskOpenPolicyBody.optional(),
    timezone: deskTimezoneSchema.optional(),
    businessHours: deskBusinessHoursSchema.nullable().optional(),
    processReplyTemplate: deskOptionalReplyTemplateSchema,
    handoffFallbackText: deskOptionalReplyTemplateSchema,
    gapFallbackText: deskOptionalReplyTemplateSchema,
    prefixTokenLimit: deskPrefixTokenLimitSchema,
    humanReplyPauseTtlMinutes: z
      .number()
      .int()
      .min(MIN_HUMAN_REPLY_PAUSE_TTL_MINUTES)
      .max(MAX_HUMAN_REPLY_PAUSE_TTL_MINUTES)
      .nullable()
      .optional(),
    pauseSlaMinutes: z
      .number()
      .int()
      .min(MIN_PAUSE_SLA_MINUTES)
      .max(MAX_PAUSE_SLA_MINUTES)
      .nullable()
      .optional(),
    autoGreetingPatterns: z.array(textField(200)).max(20).optional(),
  })
  .strict();

export function resolveDeskAutoReplyDeadlineMs(
  bridge: { platform?: T.DeskPlatform; deskConfig?: Pick<T.DeskConfig, "autoReplyDeadlineMinutes"> | null },
  fallbackDefaultMs: number,
): number {
  const maxMs = MAX_DESK_AUTO_REPLY_DEADLINE_MINUTES * 60_000;
  const configuredMinutes = bridge.deskConfig?.autoReplyDeadlineMinutes;
  const rawMs =
    typeof configuredMinutes === "number" && Number.isFinite(configuredMinutes) && configuredMinutes > 0
      ? Math.min(
          Math.max(Math.trunc(configuredMinutes), MIN_DESK_AUTO_REPLY_DEADLINE_MINUTES),
          MAX_DESK_AUTO_REPLY_DEADLINE_MINUTES,
        ) * 60_000
      : fallbackDefaultMs;
  return Math.min(rawMs, maxMs);
}

export interface ResolvedDeskBusinessHours {
  timezone: string;
  days: readonly T.DeskWeekday[];
  start: string;
  end: string;
  startMinutes: number;
  endMinutes: number;
}

export function resolveDeskTimezone(
  config: Pick<T.DeskConfig, "timezone" | "businessHours">,
  workspaceTimezone?: string | null,
): string {
  for (const candidate of [config.businessHours?.timezone, config.timezone, workspaceTimezone]) {
    const trimmed = candidate?.trim();
    if (trimmed && isTimezone(trimmed)) return trimmed;
  }
  return "UTC";
}

export function resolveDeskBusinessHours(
  config: Pick<T.DeskConfig, "timezone" | "businessHours">,
  workspaceTimezone?: string | null,
): ResolvedDeskBusinessHours {
  const timezone = resolveDeskTimezone(config, workspaceTimezone);
  const raw = config.businessHours;
  const start = raw?.start ?? DEFAULT_DESK_BUSINESS_HOURS.start;
  const end = raw?.end ?? DEFAULT_DESK_BUSINESS_HOURS.end;
  const startMinutes = parseClockMinutes(start) ?? 8 * 60;
  const endMinutes = parseClockMinutes(end) ?? 18 * 60;
  const days = raw?.days?.length ? raw.days : DEFAULT_DESK_BUSINESS_HOURS.days;
  return { timezone, days, start, end, startMinutes, endMinutes };
}

const pad2 = (n: number) => String(n).padStart(2, "0");

function weekdayOfDate(y: number, m: number, d: number): T.DeskWeekday {
  const dayIndex = Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
  return WEEKDAYS[(((dayIndex + 3) % 7) + 7) % 7] as T.DeskWeekday;
}

export function formatLocalIso(at: Date, timezone: string): string {
  if (timezone === "UTC") return at.toISOString();
  const p = localParts(at, timezone);
  const sec = Math.floor((((at.getTime() % 60_000) + 60_000) % 60_000) / 1_000);
  const wallUtcMs = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, sec);
  const actualSecMs = Math.floor(at.getTime() / 1_000) * 1_000;
  const offsetMin = Math.round((wallUtcMs - actualSecMs) / 60_000);
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const oh = pad2(Math.floor(abs / 60));
  const om = pad2(abs % 60);
  return `${String(p.y).padStart(4, "0")}-${pad2(p.m)}-${pad2(p.d)}T${pad2(p.hh)}:${pad2(p.mm)}:${pad2(sec)}${sign}${oh}:${om}`;
}

export function buildDeskTurnContext(
  now: Date,
  config: Pick<T.DeskConfig, "timezone" | "businessHours">,
  workspaceTimezone?: string | null,
): DeskTurnContext {
  const hours = resolveDeskBusinessHours(config, workspaceTimezone);
  const p = localParts(now, hours.timezone);
  const weekdayCode = weekdayOfDate(p.y, p.m, p.d);
  const minutes = p.hh * 60 + p.mm;
  const isWithinBusinessHours =
    hours.days.includes(weekdayCode) && minutes >= hours.startMinutes && minutes < hours.endMinutes;
  return {
    nowIso: formatLocalIso(now, hours.timezone),
    localDateTime: `${String(p.y).padStart(4, "0")}-${pad2(p.m)}-${pad2(p.d)} ${pad2(p.hh)}:${pad2(p.mm)}`,
    weekday: WEEKDAY_NAMES[weekdayCode],
    timezone: hours.timezone,
    businessHours: { days: [...hours.days], start: hours.start, end: hours.end },
    isWithinBusinessHours,
  };
}

function parseIsoDateParts(iso: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function utcOffsetMs(atMs: number, tz: string): number {
  if (tz === "UTC") return 0;
  const p = localParts(new Date(atMs), tz);
  const sec = Math.floor((((atMs % 60_000) + 60_000) % 60_000) / 1_000);
  const wallUtcMs = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, sec);
  return wallUtcMs - Math.floor(atMs / 1_000) * 1_000;
}

function dayBusinessSegments(
  d: { y: number; m: number; d: number },
  nextD: { y: number; m: number; d: number },
  startMinutes: number,
  endMinutes: number,
  tz: string,
): { start: number; end: number }[] {
  const dayStart = zonedTime(d, 0, 0, tz).getTime();
  const dayEnd = zonedTime(nextD, 0, 0, tz).getTime();
  if (dayEnd <= dayStart) return [];
  const wallStart = Date.UTC(d.y, d.m - 1, d.d, 0, startMinutes);
  const wallEnd = Date.UTC(d.y, d.m - 1, d.d, 0, endMinutes);
  const clampSeg = (s: number, e: number, min: number, max: number) => {
    const start = Math.max(s, min);
    const end = Math.min(e, max);
    return end > start ? { start, end } : null;
  };
  const off1 = utcOffsetMs(dayStart, tz);
  const off2 = utcOffsetMs(dayEnd - 60_000, tz);
  if (off1 === off2) {
    const seg = clampSeg(wallStart - off1, wallEnd - off1, dayStart, dayEnd);
    return seg ? [seg] : [];
  }
  let lo = dayStart;
  let hi = dayEnd - 60_000;
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
    if (utcOffsetMs(mid, tz) === off1) lo = mid;
    else hi = mid;
  }
  const transition = hi;
  const raw = [
    clampSeg(wallStart - off1, wallEnd - off1, dayStart, transition),
    clampSeg(wallStart - off2, wallEnd - off2, transition, dayEnd),
  ].filter((s): s is { start: number; end: number } => s !== null);
  const merged: { start: number; end: number }[] = [];
  for (const seg of raw) {
    const prev = merged.at(-1);
    if (prev && prev.end === seg.start) prev.end = seg.end;
    else merged.push(seg);
  }
  return merged;
}

export function localBusinessWindows(
  fromIso: string,
  toIso: string,
  now: Date,
  config: Pick<T.DeskConfig, "timezone" | "businessHours">,
  workspaceTimezone?: string | null,
): { timezone: string; windows: { start: Date; end: Date }[] } {
  const hours = resolveDeskBusinessHours(config, workspaceTimezone);
  const startParts = parseIsoDateParts(fromIso);
  const endParts = parseIsoDateParts(toIso);
  if (!startParts || !endParts) return { timezone: hours.timezone, windows: [] };
  const fromDay = Math.floor(Date.UTC(startParts.y, startParts.m - 1, startParts.d) / DAY_MS);
  const toDay = Math.floor(Date.UTC(endParts.y, endParts.m - 1, endParts.d) / DAY_MS);
  if (toDay < fromDay) return { timezone: hours.timezone, windows: [] };
  const nowMs = now.getTime();
  const windows: { start: Date; end: Date }[] = [];
  for (let day = fromDay; day <= toDay; day++) {
    const dt = new Date(day * DAY_MS);
    const d = { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
    if (!hours.days.includes(weekdayOfDate(d.y, d.m, d.d))) continue;
    const nextDt = new Date((day + 1) * DAY_MS);
    const nextD = { y: nextDt.getUTCFullYear(), m: nextDt.getUTCMonth() + 1, d: nextDt.getUTCDate() };
    for (const seg of dayBusinessSegments(d, nextD, hours.startMinutes, hours.endMinutes, hours.timezone)) {
      const startMs = Math.max(seg.start, nowMs);
      if (seg.end > startMs) windows.push({ start: new Date(startMs), end: new Date(seg.end) });
    }
  }
  return { timezone: hours.timezone, windows };
}

export function freeSlots(
  busy: readonly { start: Date; end: Date }[],
  from: Date,
  to: Date,
  minMs: number,
): CalendarSlot[] {
  return freeSlotsInWindows(busy, [{ start: from, end: to }], minMs, MAX_DESK_CALENDAR_SLOTS, "UTC");
}

export function freeSlotsInWindows(
  busy: readonly { start: Date; end: Date }[],
  windows: readonly { start: Date; end: Date }[],
  minMs: number,
  maxSlots: number,
  timezone: string,
): CalendarSlot[] {
  const out: CalendarSlot[] = [];
  for (const w of windows) {
    if (out.length >= maxSlots) break;
    const sorted = busy
      .map((b) => ({
        start: Math.max(b.start.getTime(), w.start.getTime()),
        end: Math.min(b.end.getTime(), w.end.getTime()),
      }))
      .filter((b) => b.end > b.start)
      .sort((a, b) => a.start - b.start);
    let cursor = w.start.getTime();
    for (const b of [...sorted, { start: w.end.getTime(), end: w.end.getTime() }]) {
      const slotStart =
        timezone !== "UTC" && cursor % 1_000 !== 0 ? Math.ceil(cursor / 1_000) * 1_000 : cursor;
      const slotEnd =
        timezone !== "UTC" && b.start % 1_000 !== 0 ? Math.floor(b.start / 1_000) * 1_000 : b.start;
      if (slotEnd - slotStart >= minMs && slotStart < slotEnd) {
        out.push({
          start: formatLocalIso(new Date(slotStart), timezone),
          end: formatLocalIso(new Date(slotEnd), timezone),
        });
        if (out.length >= maxSlots) break;
      }
      cursor = Math.max(cursor, b.end);
    }
  }
  return out;
}

export function extractUntrustedPromptMeta(meta: T.DeskUntrustedMeta | null | undefined): {
  untrustedNotice?: string;
  injectionSignals?: string[];
} {
  const notice = meta?.notice?.trim();
  const signals = [...new Set((meta?.injectionSignals ?? []).map((s) => s.kind).filter(Boolean))];
  return {
    ...(notice ? { untrustedNotice: notice } : {}),
    ...(signals.length ? { injectionSignals: signals } : {}),
  };
}

export function deskOutcomeReply(
  outcome: DeskTurnOutcome,
  config: Pick<T.DeskConfig, "processReplyTemplate" | "handoffFallbackText" | "gapFallbackText">,
): string | null {
  if (outcome.kind === "triggered_process")
    return config.processReplyTemplate?.trim() || DEFAULT_DESK_PROCESS_REPLY;
  if (outcome.kind === "configuration_error" || outcome.kind === "no_reply") return null;
  if (outcome.kind === "handoff") {
    if (outcome.reason === "budget") return outcome.text?.trim() || null;
    return outcome.text?.trim() || config.handoffFallbackText?.trim() || DEFAULT_DESK_HANDOFF_REPLY;
  }
  if (outcome.kind === "gap") {
    return outcome.text?.trim() || config.gapFallbackText?.trim() || DEFAULT_DESK_GAP_REPLY;
  }
  return outcome.text?.trim() || null;
}

export function resolveDeskPrefixLimit(
  model: { model: string; provider: Pick<ModelProvider, "contextWindowOf"> },
  config: Pick<T.DeskConfig, "prefixTokenLimit">,
): number {
  const window = model.provider.contextWindowOf?.(model.model) ?? contextWindowOf(model.model);
  return prefixTokenLimitForModel(window, config.prefixTokenLimit);
}

export function prefixTooLargeOutcome(
  err: PrefixTooLargeError,
  meta?: { bridgeId: string; sectorId: string; conversationId: string; model: string },
): DeskTurnOutcome {
  if (meta) {
    log.warn("desk.configuration_error", {
      code: "prefix_too_large",
      state: "waiting_config",
      ...meta,
      estimatedSize: err.tokens,
      limit: err.limit,
    });
  }
  return {
    kind: "configuration_error",
    state: "waiting_config",
    code: "prefix_too_large",
    summary: `The sector's external FAQ and publishable policies (${err.tokens} tokens) exceed the desk prefix limit (${err.limit} tokens). Shorten them before resuming auto-reply.`,
    tokens: err.tokens,
    limit: err.limit,
    text: null,
  };
}

export type DeskSourceInput =
  | {
      kind: "faq_external_official";
      official?: boolean;
      docKind?: T.WikiDocKind | string;
      restrictedAccess?: boolean;
      resourceId?: string;
    }
  | {
      kind: "policy_official_publishable";
      official?: boolean;
      docKind?: T.WikiDocKind | string;
      publishable?: boolean;
      restrictedAccess?: boolean;
      resourceId?: string;
    }
  | {
      kind: "base_external_projection";
      approvedViewGrant?: boolean;
      derivedColumnsExcluded?: boolean;
      resourceId?: string;
    }
  | {
      kind: "calendar_availability";
      freeBusyOnly?: boolean;
      resourceId?: string;
    }
  | {
      kind: Exclude<
        T.DeskDataSourceKind,
        | "faq_external_official"
        | "policy_official_publishable"
        | "base_external_projection"
        | "calendar_availability"
      >;
      resourceId?: string;
    };

export function classifyDeskSource(source: DeskSourceInput | null | undefined): T.DeskSourceProvenance {
  if (!source) return { kind: "unknown", classification: "private", raisesFlagB: true };
  const resource = source.resourceId ? { resourceId: source.resourceId } : {};
  if (
    source.kind === "faq_external_official" &&
    source.official === true &&
    source.docKind === "faq_external" &&
    source.restrictedAccess === false
  ) {
    return { kind: source.kind, classification: "published", raisesFlagB: false, ...resource };
  }
  if (
    source.kind === "policy_official_publishable" &&
    source.official === true &&
    source.docKind === "policy" &&
    source.publishable === true &&
    source.restrictedAccess === false
  ) {
    return { kind: source.kind, classification: "published", raisesFlagB: false, ...resource };
  }
  if (
    source.kind === "base_external_projection" &&
    source.approvedViewGrant === true &&
    source.derivedColumnsExcluded === true
  ) {
    return { kind: source.kind, classification: "published", raisesFlagB: false, ...resource };
  }
  if (source.kind === "calendar_availability" && source.freeBusyOnly === true) {
    return { kind: source.kind, classification: "published", raisesFlagB: false, ...resource };
  }
  return { kind: source.kind, classification: "private", raisesFlagB: true, ...resource };
}

const MAX_REPLY_TO_EXCERPT = 240;

export function summarizeReplyToMessage(msg: {
  direction: T.DeskMessageDirection;
  body: string;
  attachmentsJson: readonly T.DeskAttachment[];
}): DeskReplyToContext | null {
  const raw = (msg.body.trim() || attachmentSummary(msg.attachmentsJson)).replace(/\s+/g, " ").trim();
  if (!raw) return null;
  const excerpt =
    raw.length > MAX_REPLY_TO_EXCERPT ? `${raw.slice(0, MAX_REPLY_TO_EXCERPT - 1).trimEnd()}…` : raw;
  return {
    from: msg.direction === "inbound" ? "customer" : "support",
    excerpt,
  };
}

export const DESK_HISTORY_EXCLUDED_DELIVERY_STATUSES = ["failed", "revoked", "ambiguous"] as const;

export const deskHistoryOutboundVisibleSql = () =>
  and(
    eq(schema.externalMessages.direction, "outbound"),
    notInArray(schema.externalMessages.deliveryStatus, [...DESK_HISTORY_EXCLUDED_DELIVERY_STATUSES]),
  );

export async function loadDeskReplyToMap(
  db: Db,
  workspaceId: string,
  conversationId: string,
  messages: readonly { id: string; replyToMessageId?: string | null }[],
): Promise<Map<string, DeskReplyToContext>> {
  const out = new Map<string, DeskReplyToContext>();
  const targetIds = [
    ...new Set(
      messages
        .map((m) => m.replyToMessageId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  if (targetIds.length === 0) return out;

  const quotedRows = await db
    .select({
      id: schema.externalMessages.id,
      direction: schema.externalMessages.direction,
      body: schema.externalMessages.body,
      attachmentsJson: schema.externalMessages.attachmentsJson,
    })
    .from(schema.externalMessages)
    .where(
      and(
        eq(schema.externalMessages.workspaceId, workspaceId),
        eq(schema.externalMessages.conversationId, conversationId),
        inArray(schema.externalMessages.id, targetIds),
        or(
          and(
            eq(schema.externalMessages.direction, "inbound"),
            or(
              isNull(schema.externalMessages.admissionStatus),
              eq(schema.externalMessages.admissionStatus, "eligible"),
            ),
          ),
          deskHistoryOutboundVisibleSql(),
        ),
      ),
    );

  const byQuotedId = new Map<string, DeskReplyToContext>();
  for (const row of quotedRows) {
    const summary = summarizeReplyToMessage(row);
    if (summary) byQuotedId.set(row.id, summary);
  }
  for (const msg of messages) {
    if (!msg.replyToMessageId) continue;
    const summary = byQuotedId.get(msg.replyToMessageId);
    if (summary) out.set(msg.id, summary);
  }
  return out;
}

export function buildDeskHistoryEntries(
  earlier: readonly {
    id: string;
    direction: T.DeskMessageDirection;
    body: string;
    attachmentsJson: T.DeskAttachment[];
    untrustedMetaJson: T.DeskUntrustedMeta | null;
    deliveryStatus?: T.DeskDeliveryStatus | null;
  }[],
  replyToByMessage: ReadonlyMap<string, DeskReplyToContext>,
  formatHistoryText: (body: string, attachments: readonly T.DeskAttachment[]) => string,
): DeskHistoryEntry[] {
  const excluded = new Set<string>(DESK_HISTORY_EXCLUDED_DELIVERY_STATUSES);
  return earlier
    .filter(
      (m) =>
        m.direction !== "internal_note" &&
        !(m.direction === "outbound" && m.deliveryStatus && excluded.has(m.deliveryStatus)),
    )
    .map((m) => {
      const inbound = m.direction === "inbound";
      const replyTo = replyToByMessage.get(m.id);
      return {
        from: inbound ? "customer" : "support",
        text: formatHistoryText(m.body, m.attachmentsJson),
        ...(replyTo ? { replyTo } : {}),
        ...(inbound ? extractUntrustedPromptMeta(m.untrustedMetaJson) : {}),
      };
    });
}

export function withDeskIntentsInKnown(
  known: Record<string, string>,
  intents: readonly DeskIntentSummary[],
): Record<string, string> {
  const summary = formatDeskIntentsSummary(intents);
  return summary ? { ...known, process_intents: summary } : known;
}

export function formatDeskTurnContextSummary(ctx: DeskTurnContext): string {
  const lines = [
    `Current local date/time: ${ctx.localDateTime} (${ctx.weekday}, ${ctx.nowIso})`,
    `Timezone: ${ctx.timezone}`,
  ];
  if (ctx.businessHours) {
    const availability = ctx.isWithinBusinessHours ? "within business hours" : "outside business hours";
    lines.push(
      `Business hours: ${ctx.businessHours.days.join(",")} ${ctx.businessHours.start}-${ctx.businessHours.end} (${availability})`,
    );
  }
  return lines.join("\n");
}

export function deskSourceRiskReasons(provenance: T.DeskSourceProvenance): T.RiskReason[] {
  if (
    (DESK_PUBLISHED_SOURCE_KINDS as readonly string[]).includes(provenance.kind) &&
    provenance.classification === "published" &&
    provenance.raisesFlagB === false
  ) {
    return [];
  }
  const label = provenance.resourceId ? `${provenance.kind}:${provenance.resourceId}` : provenance.kind;
  return [{ flag: "B", source: label }];
}
