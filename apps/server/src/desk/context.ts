import type * as T from "@vanr/contract";
import { DESK_WEEKDAYS } from "@vanr/contract";
import { isTimezone, localParts, WEEKDAYS, zonedTime } from "@vanr/core/recurrence";
import {
  type CalendarSlot,
  compilePrefix,
  DESK_TOOL_NAMES,
  type DeskTurnContext,
  type DeskTurnOutcome,
  MAX_PREFIX_TOKENS,
  PrefixTooLargeError,
  prefixTokenLimitForModel,
} from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import { contextWindowOf, findModel } from "@vanr/engine/models/catalog";
import type { ModelProvider } from "@vanr/engine/models/types";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import { deskOpenPolicyBody } from "../integrations/desk-audience";
import { log } from "../logger";
import {
  hasActiveOfficialSql,
  officialColumns,
  officialDocKindIs,
  officialRev,
  officialRevisionJoinOn,
  type WikiRow,
} from "../wiki/wiki";

const { knowledgePages } = schema;

export const MAX_DESK_DEBOUNCE_MS = 60_000;
const MAX_BASES = 10;
const MAX_VIEWS = 10;
const MAX_COLUMNS = 50;
const MAX_CALENDARS = 10;
export const MAX_DESK_CALENDAR_SLOTS = 50;

export const DEFAULT_DESK_PROCESS_REPLY = "Registrei seu pedido e nossa equipe vai dar retorno por aqui.";
export const FAQ_BUDGET_WARN_RATIO = 0.85;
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
  .refine(isTimezone, { message: "is not a valid IANA timezone" });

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

const deskProcessReplyTemplateSchema = z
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
    tools: z
      .array(z.enum(DESK_TOOL_NAMES))
      .max(DESK_TOOL_NAMES.length)
      .refine((xs) => new Set(xs).size === xs.length, { message: "must not repeat" })
      .optional(),
    openPolicy: deskOpenPolicyBody.optional(),
    timezone: deskTimezoneSchema.optional(),
    businessHours: deskBusinessHoursSchema.nullable().optional(),
    processReplyTemplate: deskProcessReplyTemplateSchema,
    prefixTokenLimit: deskPrefixTokenLimitSchema,
  })
  .strict();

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
  const startHH = Math.floor(hours.startMinutes / 60);
  const startMM = hours.startMinutes % 60;
  const endHH = Math.floor(hours.endMinutes / 60);
  const endMM = hours.endMinutes % 60;
  const windows: { start: Date; end: Date }[] = [];
  for (let day = fromDay; day <= toDay; day++) {
    const dt = new Date(day * DAY_MS);
    const d = { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
    if (!hours.days.includes(weekdayOfDate(d.y, d.m, d.d))) continue;
    const open = zonedTime(d, startHH, startMM, hours.timezone);
    const close = zonedTime(d, endHH, endMM, hours.timezone);
    const clampedStart = new Date(Math.max(open.getTime(), now.getTime()));
    if (close > clampedStart) windows.push({ start: clampedStart, end: close });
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
      if (b.start - cursor >= minMs) {
        out.push({
          start: formatLocalIso(new Date(cursor), timezone),
          end: formatLocalIso(new Date(b.start), timezone),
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
  config: Pick<T.DeskConfig, "processReplyTemplate">,
): string | null {
  if (outcome.kind === "triggered_process")
    return config.processReplyTemplate?.trim() || DEFAULT_DESK_PROCESS_REPLY;
  if (outcome.kind === "configuration_error") return null;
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
    summary: `The sector's external FAQ (${err.tokens} tokens) exceeds the desk prefix limit (${err.limit} tokens). Shorten the FAQ before resuming auto-reply.`,
    tokens: err.tokens,
    limit: err.limit,
    text: null,
  };
}

export interface ExternalFaqBudgetPage {
  id: string;
  slug: string;
  title: string;
  body: string;
  sectorId: string | null;
}

export interface ExternalFaqBudgetStatus {
  tokens: number;
  limit: number;
  warning: boolean;
  overBudget: boolean;
  overflowSectorIds: string[];
}

function measureCompiledFaqTokens(pages: readonly ExternalFaqBudgetPage[], limit: number): number {
  const faq = pages.map((p) => ({ question: p.title, answer: p.body.trim() }));
  try {
    return compilePrefix({ business: "workspace (sector)", persona: "", faq, policies: [] }, limit).tokens;
  } catch (err) {
    if (err instanceof PrefixTooLargeError) return err.tokens;
    throw err;
  }
}

export function evaluateExternalFaqBudget(input: {
  pages: readonly ExternalFaqBudgetPage[];
  candidate: ExternalFaqBudgetPage;
  limit?: number;
}): ExternalFaqBudgetStatus {
  const limit = input.limit ?? MAX_PREFIX_TOKENS;
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const merged = [...input.pages.filter((p) => p.id !== input.candidate.id), input.candidate].sort(
    (a, b) => Number(!!a.sectorId) - Number(!!b.sectorId) || cmp(a.slug, b.slug) || cmp(a.id, b.id),
  );
  const globalPages = merged.filter((p) => p.sectorId === null);
  const scopes: { sectorId: string | null; pages: ExternalFaqBudgetPage[] }[] = [];
  if (input.candidate.sectorId !== null) {
    const sid = input.candidate.sectorId;
    scopes.push({ sectorId: sid, pages: [...globalPages, ...merged.filter((p) => p.sectorId === sid)] });
  } else {
    scopes.push({ sectorId: null, pages: globalPages });
    const sectorIds = [
      ...new Set(merged.map((p) => p.sectorId).filter((s): s is string => s !== null)),
    ].sort();
    for (const sid of sectorIds) {
      scopes.push({ sectorId: sid, pages: [...globalPages, ...merged.filter((p) => p.sectorId === sid)] });
    }
  }
  let maxTokens = 0;
  const overflowSectorIds: string[] = [];
  for (const scope of scopes) {
    const tokens = measureCompiledFaqTokens(scope.pages, limit);
    if (tokens > maxTokens) maxTokens = tokens;
    if (tokens > limit && scope.sectorId !== null) overflowSectorIds.push(scope.sectorId);
  }
  return {
    tokens: maxTokens,
    limit,
    warning: maxTokens >= Math.floor(limit * FAQ_BUDGET_WARN_RATIO),
    overBudget: maxTokens > limit,
    overflowSectorIds,
  };
}

export async function checkExternalFaqBudgetForPage(
  db: Pick<AppDeps["db"], "select">,
  page: Pick<WikiRow, "id" | "workspaceId" | "slug" | "title" | "body" | "sectorId" | "docKind"> & {
    access?: WikiRow["access"];
  },
  limit?: number,
): Promise<ExternalFaqBudgetStatus | null> {
  if (page.docKind !== "faq_external" || (page.access !== undefined && page.access !== null)) return null;
  const rows = await db
    .select({
      id: knowledgePages.id,
      slug: knowledgePages.slug,
      title: officialColumns.title,
      body: officialColumns.body,
      sectorId: officialColumns.sectorId,
    })
    .from(knowledgePages)
    .leftJoin(officialRev, officialRevisionJoinOn())
    .where(
      and(
        eq(knowledgePages.workspaceId, page.workspaceId),
        isNull(knowledgePages.deletedAt),
        isNull(knowledgePages.access),
        hasActiveOfficialSql(),
        officialDocKindIs("faq_external"),
      ),
    );
  return evaluateExternalFaqBudget({ pages: rows, candidate: page, limit });
}

export function warnExternalFaqBudget(
  page: Pick<WikiRow, "id" | "workspaceId" | "sectorId">,
  budget: ExternalFaqBudgetStatus | null,
): void {
  if (!budget?.warning) return;
  log.warn(budget.overBudget ? "wiki.faq_external_over_budget" : "wiki.faq_external_near_budget", {
    workspaceId: page.workspaceId,
    sectorId: page.sectorId,
    pageId: page.id,
    estimatedSize: budget.tokens,
    limit: budget.limit,
    overflowSectorIds: budget.overflowSectorIds,
  });
}

export async function enforceExternalFaqBudget(
  db: Pick<AppDeps["db"], "select">,
  page: Pick<WikiRow, "id" | "workspaceId" | "slug" | "title" | "body" | "sectorId" | "docKind"> & {
    access?: WikiRow["access"];
  },
  limit?: number,
): Promise<ExternalFaqBudgetStatus | null> {
  const budget = await checkExternalFaqBudgetForPage(db, page, limit);
  if (budget?.overBudget) {
    throw new HttpError(
      400,
      "wiki.faq_external.over_budget",
      `The external FAQ package (${budget.tokens} tokens) exceeds the desk prefix limit (${budget.limit} tokens)`,
      { tokens: budget.tokens, limit: budget.limit, overflowSectorIds: budget.overflowSectorIds },
    );
  }
  warnExternalFaqBudget(page, budget);
  return budget;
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
        "faq_external_official" | "base_external_projection" | "calendar_availability"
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

export function deskSourceRiskReasons(provenance: T.DeskSourceProvenance): T.RiskReason[] {
  if (provenance.classification === "published" && !provenance.raisesFlagB) return [];
  const label = provenance.resourceId ? `${provenance.kind}:${provenance.resourceId}` : provenance.kind;
  return [{ flag: "B", source: label }];
}
