import type { ToolSpec } from "@vanr/engine/models/types";
import { z } from "zod";
import { HANDOFF_REASONS, type HandoffReason, NO_REPLY_REASONS, type NoReplyReason } from "./types";

export const DESK_TOOL_NAMES = [
  "catalog_search",
  "faq_search",
  "calendar_check",
  "save_lead_field",
  "consult_team",
  "handoff_human",
  "no_reply",
  "trigger_sector_process",
] as const;
export type DeskToolName = (typeof DESK_TOOL_NAMES)[number];

export type DeskRow = Readonly<Record<string, string | number | boolean | null>>;
export interface CalendarSlot {
  start: string;
  end: string;
}

export const CATALOG_LOOKUP_STATUSES = [
  "exact",
  "matches",
  "not_found",
  "ambiguous",
  "unavailable",
  "truncated",
] as const;
export type CatalogLookupStatus = (typeof CATALOG_LOOKUP_STATUSES)[number];

export interface CatalogLookupResult {
  status: CatalogLookupStatus;
  items: readonly DeskRow[];
  totalMatches?: number;
  normalizedQuery?: string;
  reason?: string;
}

export const FAQ_SEARCH_STATUSES = ["exact", "matches", "not_found", "unavailable", "truncated"] as const;
export type FaqSearchStatus = (typeof FAQ_SEARCH_STATUSES)[number];

export interface FaqSnippet {
  id: string;
  title: string;
  snippet: string;
  docKind: "faq_external" | "policy";
  sectorId: string | null;
}

export interface FaqSearchResult {
  status: FaqSearchStatus;
  items: readonly FaqSnippet[];
  totalMatches?: number;
  reason?: string;
}

export const CALENDAR_LOOKUP_STATUSES = ["ok", "not_found", "unavailable", "truncated"] as const;
export type CalendarLookupStatus = (typeof CALENDAR_LOOKUP_STATUSES)[number];

export interface CalendarLookupResult {
  status: CalendarLookupStatus;
  slots: readonly CalendarSlot[];
  timezone?: string;
  reason?: string;
}

export interface DeskLookupResult {
  content: string;
  isError: boolean;
  status: CatalogLookupStatus | FaqSearchStatus | CalendarLookupStatus;
  errorCode?: string;
}

const CatalogFilters = z
  .strictObject({
    type: z.string().trim().min(1).max(80).optional(),
    location: z.string().trim().min(1).max(120).optional(),
    minPrice: z.number().finite().min(0).optional(),
    maxPrice: z.number().finite().min(0).optional(),
    minRooms: z.number().int().min(0).max(100).optional(),
    maxRooms: z.number().int().min(0).max(100).optional(),
    minArea: z.number().finite().min(0).optional(),
    maxArea: z.number().finite().min(0).optional(),
  })
  .refine((f) => f.minPrice === undefined || f.maxPrice === undefined || f.minPrice <= f.maxPrice, {
    message: "minPrice must not exceed maxPrice",
  })
  .refine((f) => f.minRooms === undefined || f.maxRooms === undefined || f.minRooms <= f.maxRooms, {
    message: "minRooms must not exceed maxRooms",
  })
  .refine((f) => f.minArea === undefined || f.maxArea === undefined || f.minArea <= f.maxArea, {
    message: "minArea must not exceed maxArea",
  });
export type CatalogFilters = z.output<typeof CatalogFilters>;

const CatalogQuery = z.strictObject({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(10).default(5),
  filters: CatalogFilters.optional(),
});
export type CatalogQuery = z.output<typeof CatalogQuery>;

const MAX_CALENDAR_DAYS = 31;
const CalendarQuery = z
  .strictObject({
    from: z.iso.date(),
    to: z.iso.date(),
    durationMinutes: z.number().int().min(5).max(480).optional(),
  })
  .refine((q) => q.from <= q.to, { message: "from must not be after to" })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= MAX_CALENDAR_DAYS * 86_400_000, {
    message: `the range must span at most ${MAX_CALENDAR_DAYS} days`,
  });
export type CalendarQuery = z.output<typeof CalendarQuery>;

const FaqSearchQuery = z.strictObject({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(10).default(5),
});
export type FaqSearchQuery = z.output<typeof FaqSearchQuery>;

export interface DeskPorts {
  catalogSearch?(query: CatalogQuery, signal: AbortSignal): Promise<CatalogLookupResult | readonly DeskRow[]>;
  faqSearch?(query: FaqSearchQuery, signal: AbortSignal): Promise<FaqSearchResult>;
  calendarCheck?(
    query: CalendarQuery,
    signal: AbortSignal,
  ): Promise<CalendarLookupResult | readonly CalendarSlot[]>;
}

export interface DeskToolConfig {
  ports: DeskPorts;
  leadFields: readonly string[];
  processes: readonly { key: string; description: string }[];
}

export type DeskCall =
  | { tool: "catalog_search"; query: CatalogQuery }
  | { tool: "faq_search"; query: FaqSearchQuery }
  | { tool: "calendar_check"; query: CalendarQuery }
  | { tool: "save_lead_field"; field: string; value: string }
  | { tool: "consult_team"; question: string; summary: string }
  | { tool: "handoff_human"; reason: HandoffReason; summary: string; question: string | null }
  | { tool: "no_reply"; reason: NoReplyReason; summary: string }
  | { tool: "trigger_sector_process"; process: string; summary: string; fields: Record<string, string> }
  | { tool: null; error: string };

const MAX_PROCESS_FIELDS = 20;
const Summary = z.string().trim().min(1).max(500);
const SAFE_REASON_RE = /^[a-z0-9_:-]{1,64}$/;
const CATALOG_UNAVAILABLE_MESSAGE =
  "Catalog lookup is currently unavailable. Do not claim the item does not exist; offer to check again later or hand off to a person.";
const FAQ_UNAVAILABLE_MESSAGE =
  "FAQ lookup is currently unavailable. Do not invent policy or FAQ answers; offer to check with the team or hand off to a person.";
const CALENDAR_UNAVAILABLE_MESSAGE =
  "Calendar availability lookup is currently unavailable. Do not claim there are no open times; offer to check again later or hand off to a person.";

const safeReason = (value: unknown): string | undefined =>
  typeof value === "string" && SAFE_REASON_RE.test(value) ? value : undefined;

const CATALOG_STATUS_SET = new Set<string>(CATALOG_LOOKUP_STATUSES);
const FAQ_STATUS_SET = new Set<string>(FAQ_SEARCH_STATUSES);
const CALENDAR_STATUS_SET = new Set<string>(CALENDAR_LOOKUP_STATUSES);

function normalizeCatalogResult(raw: unknown): CatalogLookupResult {
  if (Array.isArray(raw)) {
    return { status: raw.length > 0 ? "matches" : "not_found", items: raw as readonly DeskRow[] };
  }
  if (typeof raw === "object" && raw !== null && "status" in raw && "items" in raw) {
    const entry = raw as Record<string, unknown>;
    if (
      typeof entry.status === "string" &&
      CATALOG_STATUS_SET.has(entry.status) &&
      Array.isArray(entry.items)
    ) {
      const reason = safeReason(entry.reason);
      return {
        status: entry.status as CatalogLookupStatus,
        items: entry.items as readonly DeskRow[],
        ...(typeof entry.totalMatches === "number" && Number.isFinite(entry.totalMatches)
          ? { totalMatches: Math.max(0, Math.trunc(entry.totalMatches)) }
          : {}),
        ...(typeof entry.normalizedQuery === "string" ? { normalizedQuery: entry.normalizedQuery } : {}),
        ...(reason ? { reason } : {}),
      };
    }
  }
  return { status: "unavailable", items: [], reason: "invalid_result" };
}

function normalizeCalendarResult(raw: unknown): CalendarLookupResult {
  if (Array.isArray(raw)) {
    return { status: raw.length > 0 ? "ok" : "not_found", slots: raw as readonly CalendarSlot[] };
  }
  if (typeof raw === "object" && raw !== null && "status" in raw && "slots" in raw) {
    const entry = raw as Record<string, unknown>;
    if (
      typeof entry.status === "string" &&
      CALENDAR_STATUS_SET.has(entry.status) &&
      Array.isArray(entry.slots)
    ) {
      const reason = safeReason(entry.reason);
      return {
        status: entry.status as CalendarLookupStatus,
        slots: entry.slots as readonly CalendarSlot[],
        ...(typeof entry.timezone === "string" && entry.timezone.trim().length > 0
          ? { timezone: entry.timezone }
          : {}),
        ...(reason ? { reason } : {}),
      };
    }
  }
  return { status: "unavailable", slots: [], reason: "invalid_result" };
}

function normalizeFaqResult(raw: unknown): FaqSearchResult {
  if (typeof raw === "object" && raw !== null && "status" in raw && "items" in raw) {
    const entry = raw as Record<string, unknown>;
    if (typeof entry.status === "string" && FAQ_STATUS_SET.has(entry.status) && Array.isArray(entry.items)) {
      const items: FaqSnippet[] = [];
      for (const item of entry.items) {
        if (typeof item !== "object" || item === null) {
          return { status: "unavailable", items: [], reason: "invalid_result" };
        }
        const rec = item as Record<string, unknown>;
        if (
          typeof rec.id !== "string" ||
          typeof rec.title !== "string" ||
          typeof rec.snippet !== "string" ||
          (rec.docKind !== "faq_external" && rec.docKind !== "policy") ||
          (rec.sectorId !== null && typeof rec.sectorId !== "string")
        ) {
          return { status: "unavailable", items: [], reason: "invalid_result" };
        }
        items.push({
          id: rec.id,
          title: rec.title,
          snippet: rec.snippet,
          docKind: rec.docKind,
          sectorId: rec.sectorId,
        });
      }
      const reason = safeReason(entry.reason);
      return {
        status: entry.status as FaqSearchStatus,
        items,
        ...(typeof entry.totalMatches === "number" && Number.isFinite(entry.totalMatches)
          ? { totalMatches: Math.max(0, Math.trunc(entry.totalMatches)) }
          : {}),
        ...(reason ? { reason } : {}),
      };
    }
  }
  return { status: "unavailable", items: [], reason: "invalid_result" };
}

function formatFaqLookup(result: FaqSearchResult): DeskLookupResult {
  if (result.status === "unavailable") {
    const reason = safeReason(result.reason);
    return {
      status: "unavailable",
      isError: true,
      errorCode: "faq_unavailable",
      content: JSON.stringify({
        status: "unavailable",
        items: [],
        ...(reason ? { reason } : {}),
        message: FAQ_UNAVAILABLE_MESSAGE,
      }),
    };
  }
  return {
    status: result.status,
    isError: false,
    content: JSON.stringify({
      status: result.status,
      items: result.items,
      ...(result.totalMatches !== undefined ? { totalMatches: result.totalMatches } : {}),
      ...(result.status === "truncated" ? { truncated: true } : {}),
      ...(result.reason ? { reason: safeReason(result.reason) } : {}),
    }),
  };
}

function formatCatalogLookup(result: CatalogLookupResult): DeskLookupResult {
  if (result.status === "unavailable") {
    const reason = safeReason(result.reason);
    return {
      status: "unavailable",
      isError: true,
      errorCode: "catalog_unavailable",
      content: JSON.stringify({
        status: "unavailable",
        items: [],
        ...(reason ? { reason } : {}),
        message: CATALOG_UNAVAILABLE_MESSAGE,
      }),
    };
  }
  return {
    status: result.status,
    isError: false,
    content: JSON.stringify({
      status: result.status,
      items: result.items,
      ...(result.totalMatches !== undefined ? { totalMatches: result.totalMatches } : {}),
      ...(result.normalizedQuery !== undefined ? { normalizedQuery: result.normalizedQuery } : {}),
      ...(result.status === "truncated" ? { truncated: true } : {}),
      ...(result.reason ? { reason: safeReason(result.reason) } : {}),
    }),
  };
}

function formatCalendarLookup(result: CalendarLookupResult): DeskLookupResult {
  if (result.status === "unavailable") {
    const reason = safeReason(result.reason);
    return {
      status: "unavailable",
      isError: true,
      errorCode: "calendar_unavailable",
      content: JSON.stringify({
        status: "unavailable",
        slots: [],
        ...(result.timezone ? { timezone: result.timezone } : {}),
        ...(reason ? { reason } : {}),
        message: CALENDAR_UNAVAILABLE_MESSAGE,
      }),
    };
  }
  return {
    status: result.status,
    isError: false,
    content: JSON.stringify({
      status: result.status,
      slots: result.slots,
      ...(result.timezone ? { timezone: result.timezone } : {}),
      ...(result.status === "truncated" ? { truncated: true } : {}),
    }),
  };
}

function inputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _, ...json } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return json;
}

const enumOf = (values: readonly string[]) => z.enum(values as [string, ...string[]]);

interface DeskTool {
  name: DeskToolName;
  description: string;
  schema: z.ZodType;
  parse(input: unknown): DeskCall;
}

function tool<S extends z.ZodType>(
  name: DeskToolName,
  description: string,
  schema: S,
  toCall: (input: z.output<S>) => DeskCall,
): DeskTool {
  return {
    name,
    description,
    schema,
    parse(input) {
      const parsed = schema.safeParse(input);
      if (parsed.success) return toCall(parsed.data);
      const issue = parsed.error.issues[0];
      return { tool: null, error: `Invalid input: ${issue?.path.join(".") || "input"} ${issue?.message}` };
    },
  };
}

export class DeskToolset {
  readonly specs: ToolSpec[];
  private readonly tools = new Map<string, DeskTool>();

  constructor(private readonly config: DeskToolConfig) {
    const leadFields = [...new Set(config.leadFields)].sort();
    const processes = [...new Map(config.processes.map((p) => [p.key, p])).values()].sort((a, b) =>
      a.key.localeCompare(b.key),
    );
    const enabled: DeskTool[] = [];
    if (config.ports.catalogSearch)
      enabled.push(
        tool(
          "catalog_search",
          "Searches the business's catalog (products, services, prices). Read-only. Optional filters (type, location, minPrice, maxPrice, minRooms, maxRooms, minArea, maxArea) work only when matching columns are granted.",
          CatalogQuery,
          (query) => ({ tool: "catalog_search", query }),
        ),
      );
    if (config.ports.faqSearch)
      enabled.push(
        tool(
          "faq_search",
          "Searches the sector's official external FAQ and publishable policies. Read-only.",
          FaqSearchQuery,
          (query) => ({ tool: "faq_search", query }),
        ),
      );
    if (config.ports.calendarCheck)
      enabled.push(
        tool(
          "calendar_check",
          "Lists free slots between two dates (YYYY-MM-DD). Read-only.",
          CalendarQuery,
          (query) => ({ tool: "calendar_check", query }),
        ),
      );
    if (leadFields.length)
      enabled.push(
        tool(
          "save_lead_field",
          "Saves one thing the customer told you about themselves.",
          z.strictObject({ field: enumOf(leadFields), value: z.string().trim().min(1).max(500) }),
          ({ field, value }) => ({ tool: "save_lead_field", field, value }),
        ),
      );
    enabled.push(
      tool(
        "consult_team",
        "Consults the team asynchronously about one open question without pausing automation or ending the turn. Use at most once per turn; continue replying to the customer about anything you already know.",
        z.strictObject({
          question: z.string().trim().min(1).max(500),
          summary: Summary,
        }),
        ({ question, summary }) => ({
          tool: "consult_team",
          question,
          summary,
        }),
      ),
    );
    enabled.push(
      tool(
        "handoff_human",
        "Hands the conversation to a person. Use knowledge_gap when you lack the answer, out_of_scope when the request is not about this business.",
        z.strictObject({
          reason: z.enum(HANDOFF_REASONS),
          summary: Summary,
          question: z.string().trim().min(1).max(500).optional(),
        }),
        ({ reason, summary, question }) => ({
          tool: "handoff_human",
          reason,
          summary,
          question: question ?? null,
        }),
      ),
    );
    enabled.push(
      tool(
        "no_reply",
        "Explicitly ends the turn without sending any message to the customer. Only use for acknowledgment_only, conversation_closed, duplicate_followup, waiting_customer_info, or spam_or_noise.",
        z.strictObject({
          reason: z.enum(NO_REPLY_REASONS),
          summary: Summary,
        }),
        ({ reason, summary }) => ({
          tool: "no_reply",
          reason,
          summary,
        }),
      ),
    );
    if (processes.length)
      enabled.push(
        tool(
          "trigger_sector_process",
          `Starts one of the business's processes for this customer:\n${processes.map((p) => `- ${p.key}: ${p.description}`).join("\n")}`,
          z.strictObject({
            process: enumOf(processes.map((p) => p.key)),
            summary: Summary,
            fields: z
              .record(z.string().min(1).max(64), z.string().max(500))
              .refine((f) => Object.keys(f).length <= MAX_PROCESS_FIELDS, {
                message: `at most ${MAX_PROCESS_FIELDS} fields`,
              })
              .optional(),
          }),
          ({ process, summary, fields }) => ({
            tool: "trigger_sector_process",
            process,
            summary,
            fields: fields ?? {},
          }),
        ),
      );
    this.specs = enabled.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: inputSchema(t.schema),
    }));
    for (const t of enabled) this.tools.set(t.name, t);
  }

  get names(): DeskToolName[] {
    return [...this.tools.values()].map((t) => t.name);
  }

  parse(name: string, input: unknown): DeskCall {
    return this.tools.get(name)?.parse(input) ?? { tool: null, error: `The tool ${name} is not available.` };
  }

  async lookup(
    call: Extract<DeskCall, { tool: "catalog_search" | "faq_search" | "calendar_check" }>,
    signal: AbortSignal,
  ): Promise<DeskLookupResult> {
    try {
      if (call.tool === "catalog_search") {
        if (!this.config.ports.catalogSearch) {
          return formatCatalogLookup({ status: "unavailable", items: [], reason: "port_missing" });
        }
        const raw = await this.config.ports.catalogSearch(call.query, signal);
        return formatCatalogLookup(normalizeCatalogResult(raw));
      }
      if (call.tool === "faq_search") {
        if (!this.config.ports.faqSearch) {
          return formatFaqLookup({ status: "unavailable", items: [], reason: "port_missing" });
        }
        const raw = await this.config.ports.faqSearch(call.query, signal);
        return formatFaqLookup(normalizeFaqResult(raw));
      }
      if (!this.config.ports.calendarCheck) {
        return formatCalendarLookup({ status: "unavailable", slots: [], reason: "port_missing" });
      }
      const raw = await this.config.ports.calendarCheck(call.query, signal);
      return formatCalendarLookup(normalizeCalendarResult(raw));
    } catch {
      signal.throwIfAborted();
      return call.tool === "catalog_search"
        ? formatCatalogLookup({ status: "unavailable", items: [], reason: "lookup_failed" })
        : call.tool === "faq_search"
          ? formatFaqLookup({ status: "unavailable", items: [], reason: "lookup_failed" })
          : formatCalendarLookup({ status: "unavailable", slots: [], reason: "lookup_failed" });
    }
  }
}
