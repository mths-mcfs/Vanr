// The desk-runtime settings of a bridge as the dialog edits them, and the patch they save. The limits mirror the
// server's `deskConfigBody` and `deskPersonaBody` (apps/server/src/integrations/desk-compiler.ts): the server
// still checks every one of them.
import type * as T from "@vanr/contract";

/** The tools a desk model may reach (`DESK_TOOL_NAMES` of @vanr/desk-runtime): customer service only. */
export const DESK_TOOLS = [
  "catalog_search",
  "calendar_check",
  "save_lead_field",
  "handoff_human",
  "trigger_sector_process",
] as const;
export type DeskTool = (typeof DESK_TOOLS)[number];
/** The runtime always offers a handoff to a person, whatever the list says. */
export const ALWAYS_ON_TOOL: DeskTool = "handoff_human";

export const DEFAULT_DEBOUNCE_MS = 1_500;
export const MAX_DEBOUNCE_MS = 60_000;
export const DEBOUNCE_PRESETS = [0, 1_500, 3_000, 5_000, 10_000, 30_000] as const;

export const MAX_BASES = 10;
export const MAX_VIEWS = 10;
export const MAX_COLUMNS = 50;
export const MAX_CALENDARS = 10;
export const PERSONA_NAME_MAX = 80;
export const PERSONA_SIGNATURE_MAX = 500;
export const PERSONA_TONE_MAX = 200;

/** A column the runtime may never be granted: it reads other Bases. */
export const isDerivedColumn = (d: Pick<T.BasePropDef, "type">) =>
  d.type === "relation" || d.type === "formula" || d.type === "rollup";
/** A column `catalog_search` can match a query against. */
export const isSearchableColumn = (d: Pick<T.BasePropDef, "type">) => d.type === "text" || d.type === "url";

export interface DeskRuntimeForm {
  sectorId: string | null;
  intakeProcessId: string | null;
  persona: { name: string; signature: string; tone: string };
  bases: T.DeskBaseGrant[];
  calendarIds: string[];
  /** null: the server's default. */
  debounceMs: number | null;
  tools: DeskTool[];
}

const isTool = (v: string): v is DeskTool => (DESK_TOOLS as readonly string[]).includes(v);

export function formOf(b: T.DeskBridge): DeskRuntimeForm {
  const cfg = b.deskConfig ?? {};
  return {
    sectorId: b.sectorId ?? null,
    intakeProcessId: b.intakeProcessId ?? null,
    persona: {
      name: b.outboundPersona?.name ?? "",
      signature: b.outboundPersona?.signature ?? "",
      tone: b.outboundPersona?.tone ?? "",
    },
    bases: (cfg.bases ?? []).map((g) => ({
      databaseId: g.databaseId,
      viewIds: [...g.viewIds],
      columns: [...g.columns],
    })),
    calendarIds: [...(cfg.calendarAvailability?.calendarIds ?? [])],
    debounceMs: cfg.debounceMs ?? null,
    tools: (cfg.tools ?? []).filter(isTool),
  };
}

export function personaOf(f: DeskRuntimeForm): T.DeskOutboundPersona | null {
  const name = f.persona.name.trim();
  if (!name) return null;
  return { name, signature: f.persona.signature.trim() || null, tone: f.persona.tone.trim() || null };
}

export function configOf(f: DeskRuntimeForm): T.DeskConfig {
  return {
    bases: f.bases,
    calendarAvailability: f.calendarIds.length ? { calendarIds: f.calendarIds } : null,
    ...(f.debounceMs !== null && { debounceMs: f.debounceMs }),
    tools: DESK_TOOLS.filter((tool) => f.tools.includes(tool)),
  };
}

/** What the form must fix before it saves, as message keys. */
export type FormProblem =
  | "deskRuntime.persona.nameRequired"
  | "deskRuntime.grants.baseIncomplete"
  | "deskRuntime.debounce.outOfRange";

export function problemsOf(f: DeskRuntimeForm): FormProblem[] {
  const out: FormProblem[] = [];
  const p = f.persona;
  if (!p.name.trim() && (p.signature.trim() || p.tone.trim())) out.push("deskRuntime.persona.nameRequired");
  if (f.bases.some((g) => !g.databaseId || g.viewIds.length === 0 || g.columns.length === 0))
    out.push("deskRuntime.grants.baseIncomplete");
  if (
    f.debounceMs !== null &&
    (!Number.isInteger(f.debounceMs) || f.debounceMs < 0 || f.debounceMs > MAX_DEBOUNCE_MS)
  )
    out.push("deskRuntime.debounce.outOfRange");
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Only the binding fields that changed: the server re-checks every grant of a `deskConfig` it receives. */
export function patchOf(b: T.DeskBridge, f: DeskRuntimeForm): T.UpdateDeskBridgeInput {
  const before = formOf(b);
  const body: T.UpdateDeskBridgeInput = {};
  if (f.sectorId !== before.sectorId) body.sectorId = f.sectorId;
  if (f.intakeProcessId !== before.intakeProcessId || f.sectorId !== before.sectorId)
    body.intakeProcessId = f.sectorId ? f.intakeProcessId : null;
  if (!same(personaOf(f), personaOf(before))) body.outboundPersona = personaOf(f);
  if (!same(configOf(f), configOf(before))) body.deskConfig = configOf(f);
  return body;
}

export interface FaqEntry {
  title: string;
  snippet: string;
}

const SNIPPET_LEN = 140;

/** The pages of a compiled FAQ: the compiler writes each as `## <title>` and its body. */
export function faqEntries(text: string): FaqEntry[] {
  return text
    .split(/^## /m)
    .slice(1)
    .map((chunk) => {
      const [head = "", ...rest] = chunk.split("\n");
      const body = rest.join(" ").replace(/\s+/g, " ").trim();
      return {
        title: head.trim(),
        snippet: body.length > SNIPPET_LEN ? `${body.slice(0, SNIPPET_LEN).trimEnd()}…` : body,
      };
    })
    .filter((e) => e.title);
}
