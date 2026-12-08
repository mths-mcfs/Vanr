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

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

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

/**
 * The form moved onto a newer read of the bridge (another admin saved meanwhile): what this admin changed since
 * `opened` stays, everything else takes the newer value, so an untouched grant someone removed stays removed.
 */
export function rebaseForm(opened: T.DeskBridge, live: T.DeskBridge, f: DeskRuntimeForm): DeskRuntimeForm {
  const was = formOf(opened);
  const now = formOf(live);
  const pick = <K extends keyof DeskRuntimeForm>(k: K): DeskRuntimeForm[K] =>
    same(f[k], was[k]) ? now[k] : f[k];
  // The intake process goes with its sector: a sector this admin chose keeps the process they chose with it, and
  // a process they chose stays only while the sector it belongs to is still the bridge's.
  const mineSector = !same(f.sectorId, was.sectorId);
  const mineIntake = !same(f.intakeProcessId, was.intakeProcessId) && now.sectorId === was.sectorId;
  return {
    sectorId: mineSector ? f.sectorId : now.sectorId,
    intakeProcessId: mineSector || mineIntake ? f.intakeProcessId : now.intakeProcessId,
    persona: pick("persona"),
    bases: pick("bases"),
    calendarIds: pick("calendarIds"),
    debounceMs: pick("debounceMs"),
    tools: pick("tools"),
  };
}

/**
 * Where a Base grant stands against the Base as it is now. The server refuses a `deskConfig` whose grant names a
 * view or column the Base no longer has (or one now derived), or has no searchable column.
 */
export type BaseGrantStatus = "loading" | "failed" | "incomplete" | "stale" | "needs_text" | "ok";

/** The granted ids the Base no longer offers: views gone, and columns gone or now derived. */
export function staleOf(grant: T.DeskBaseGrant, base: T.Base | undefined) {
  if (!base) return { viewIds: [], columns: [] };
  const table = base.tables.find((tb) => tb.id === base.tableId);
  const views = new Set(base.views.filter((v) => v.tableId === table?.id).map((v) => v.id));
  const usable = new Set((table?.defs ?? []).filter((d) => !isDerivedColumn(d)).map((d) => d.id));
  return {
    viewIds: grant.viewIds.filter((id) => !views.has(id)),
    columns: grant.columns.filter((id) => !usable.has(id)),
  };
}

export function baseGrantStatus(
  grant: T.DeskBaseGrant,
  q: { base: T.Base | undefined; pending: boolean; failed: boolean },
): BaseGrantStatus {
  if (q.failed) return "failed";
  if (q.pending || !q.base) return "loading";
  const stale = staleOf(grant, q.base);
  if (stale.viewIds.length || stale.columns.length) return "stale";
  if (grant.viewIds.length === 0 || grant.columns.length === 0) return "incomplete";
  const table = q.base.tables.find((tb) => tb.id === q.base?.tableId);
  const searchable = (table?.defs ?? []).some((d) => isSearchableColumn(d) && grant.columns.includes(d.id));
  return searchable ? "ok" : "needs_text";
}

export interface FaqEntry {
  title: string;
  snippet: string;
}

const SNIPPET_LEN = 140;

const snippet = (body: string) => {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > SNIPPET_LEN ? `${flat.slice(0, SNIPPET_LEN).trimEnd()}…` : flat;
};

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The titles of the pages a sector's FAQ compiles, in the compiler's order (`compileExternalFaqPackage`): the
 * official, unrestricted `faq_external` pages of the workspace, then the sector's, each by slug.
 */
export function faqTitles(pages: readonly T.WikiPageSummary[], sectorId: string): string[] {
  return pages
    .filter(
      (p) =>
        p.docKind === "faq_external" &&
        p.docStatus === "official" &&
        !p.restricted &&
        (!p.sectorId || p.sectorId === sectorId),
    )
    .sort((a, b) => Number(!!a.sectorId) - Number(!!b.sectorId) || cmp(a.slug, b.slug))
    .map((p) => p.title);
}

/**
 * The pages of a compiled FAQ, given their titles in order: the compiler writes each as `## <title>`, a blank
 * line and its body, joined by blank lines. A page's own `##` subheadings stay in its body. Null when the text
 * doesn't hold those pages in that order (then the preview shows the whole text).
 */
export function faqEntries(text: string, titles: readonly string[]): FaqEntry[] | null {
  const heads = titles.map((title, i) => `${i === 0 ? "" : "\n\n"}## ${title}\n\n`);
  const starts: number[] = [];
  let at = 0;
  for (const [i, head] of heads.entries()) {
    const found = i === 0 ? (text.startsWith(head) ? 0 : -1) : text.indexOf(head, at);
    if (found < 0) return null;
    starts.push(found);
    at = found + head.length;
  }
  return titles.map((title, i) => {
    const from = (starts[i] ?? 0) + (heads[i]?.length ?? 0);
    const to = starts[i + 1] ?? text.length;
    // The last page's body runs to the end; an empty body leaves its trailing blank line before the next head.
    return { title, snippet: snippet(text.slice(Math.min(from, to), to)) };
  });
}
