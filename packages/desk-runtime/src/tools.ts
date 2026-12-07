// The only tools a desk model can reach. Which ones a channel gets comes from its trusted configuration;
// a call to anything else, or with input that fails its schema, never runs. Lookups are read-only ports
// the caller scopes to the bridge's grants; saving a field, handing off and starting a process are
// returned to the caller, which persists them only after the batch's fence passes.
import type { ToolSpec } from "@vanr/engine/models/types";
import { z } from "zod";
import { HANDOFF_REASONS, type HandoffReason } from "./types";

export const DESK_TOOL_NAMES = [
  "catalog_search",
  "calendar_check",
  "save_lead_field",
  "handoff_human",
  "trigger_sector_process",
] as const;
export type DeskToolName = (typeof DESK_TOOL_NAMES)[number];

export type DeskRow = Readonly<Record<string, string | number | boolean | null>>;
export interface CalendarSlot {
  start: string;
  end: string;
}

const CatalogQuery = z.strictObject({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(10).default(5),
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

/** Read-only lookups, already limited by the caller to what the bridge was granted. */
export interface DeskPorts {
  catalogSearch?(query: CatalogQuery, signal: AbortSignal): Promise<readonly DeskRow[]>;
  calendarCheck?(query: CalendarQuery, signal: AbortSignal): Promise<readonly CalendarSlot[]>;
}

export interface DeskToolConfig {
  ports: DeskPorts;
  /** Field names the business collects from leads. */
  leadFields: readonly string[];
  /** Sector processes this channel may start, bound in the bridge's configuration. */
  processes: readonly { key: string; description: string }[];
}

export type DeskCall =
  | { tool: "catalog_search"; query: CatalogQuery }
  | { tool: "calendar_check"; query: CalendarQuery }
  | { tool: "save_lead_field"; field: string; value: string }
  | { tool: "handoff_human"; reason: HandoffReason; summary: string; question: string | null }
  | { tool: "trigger_sector_process"; process: string; summary: string; fields: Record<string, string> }
  | { tool: null; error: string };

const MAX_PROCESS_FIELDS = 20;
const Summary = z.string().trim().min(1).max(500);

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
          "Searches the business's catalog (products, services, prices). Read-only.",
          CatalogQuery,
          (query) => ({ tool: "catalog_search", query }),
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

  /** Runs a lookup. A failing port is an error result for the model, never a failed turn. */
  async lookup(
    call: Extract<DeskCall, { tool: "catalog_search" | "calendar_check" }>,
    signal: AbortSignal,
  ): Promise<{ content: string; isError: boolean }> {
    try {
      const rows =
        call.tool === "catalog_search"
          ? await this.config.ports.catalogSearch?.(call.query, signal)
          : await this.config.ports.calendarCheck?.(call.query, signal);
      return { content: JSON.stringify(rows ?? []), isError: false };
    } catch {
      // The port's own error stays out of the prompt: it may carry internal details.
      signal.throwIfAborted();
      return { content: "The lookup failed. Try again later or hand off.", isError: true };
    }
  }
}
