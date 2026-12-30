import type * as T from "@vanr/contract";

export const DESK_TOOLS = [
  "catalog_search",
  "calendar_check",
  "save_lead_field",
  "handoff_human",
  "trigger_sector_process",
] as const;
export type DeskTool = (typeof DESK_TOOLS)[number];
export const ALWAYS_ON_TOOL: DeskTool = "handoff_human";

export const DEFAULT_DEBOUNCE_MS = 1_500;
export const MAX_DEBOUNCE_MS = 60_000;
export const DEBOUNCE_PRESETS = [0, 1_500, 3_000, 5_000, 10_000, 30_000] as const;

export const DEFAULT_OPEN_MSGS_PER_MIN = 10;
export const MAX_OPEN_MSGS_PER_MIN = 120;
export const DEFAULT_OPEN_NEW_CONTACTS_PER_DAY = 100;
export const MAX_OPEN_NEW_CONTACTS_PER_DAY = 10_000;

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
export const isSearchableColumn = (d: Pick<T.BasePropDef, "type">) => d.type === "text" || d.type === "url";

export const inRange = (value: number | null, min: number, max: number) =>
  value === null || (Number.isInteger(value) && value >= min && value <= max);

export interface DeskOpenPolicyForm {
  maxMessagesPerContactPerMin: number | null;
  maxNewContactsPerDay: number | null;
  pauseOnHumanReply: boolean | null;
}

export interface DeskRuntimeForm {
  sectorId: string | null;
  intakeProcessId: string | null;
  persona: { name: string; signature: string; tone: string };
  bases: T.DeskBaseGrant[];
  calendarIds: string[];
  debounceMs: number | null;
  tools: DeskTool[];
  model: string | null;
  fallbackModels: T.DeskModelFallback[] | null;
  autoReplyDeadlineMinutes: number | null;
  openPolicy: DeskOpenPolicyForm;
  timezone: string | null;
  businessHours: T.DeskBusinessHours | null;
  processReplyTemplate: string | null;
  handoffFallbackText: string | null;
  gapFallbackText: string | null;
  prefixTokenLimit: number | null;
  humanReplyPauseTtlMinutes: number | null;
  pauseSlaMinutes: number | null;
  autoGreetingPatterns: string[] | null;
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
    model: cfg.model ?? null,
    fallbackModels: cfg.fallbackModels ? cfg.fallbackModels.map((fb) => ({ ...fb })) : null,
    autoReplyDeadlineMinutes: cfg.autoReplyDeadlineMinutes ?? null,
    openPolicy: {
      maxMessagesPerContactPerMin: cfg.openPolicy?.maxMessagesPerContactPerMin ?? null,
      maxNewContactsPerDay: cfg.openPolicy?.maxNewContactsPerDay ?? null,
      pauseOnHumanReply: cfg.openPolicy?.pauseOnHumanReply ?? null,
    },
    timezone: cfg.timezone ?? null,
    businessHours: cfg.businessHours
      ? {
          ...(cfg.businessHours.timezone !== undefined ? { timezone: cfg.businessHours.timezone } : {}),
          ...(cfg.businessHours.days !== undefined ? { days: [...cfg.businessHours.days] } : {}),
          start: cfg.businessHours.start,
          end: cfg.businessHours.end,
        }
      : null,
    processReplyTemplate: cfg.processReplyTemplate ?? null,
    handoffFallbackText: cfg.handoffFallbackText ?? null,
    gapFallbackText: cfg.gapFallbackText ?? null,
    prefixTokenLimit: cfg.prefixTokenLimit ?? null,
    humanReplyPauseTtlMinutes: cfg.humanReplyPauseTtlMinutes ?? null,
    pauseSlaMinutes: cfg.pauseSlaMinutes ?? null,
    autoGreetingPatterns: cfg.autoGreetingPatterns ? [...cfg.autoGreetingPatterns] : null,
  };
}

export function personaOf(f: DeskRuntimeForm): T.DeskOutboundPersona | null {
  const name = f.persona.name.trim();
  if (!name) return null;
  return { name, signature: f.persona.signature.trim() || null, tone: f.persona.tone.trim() || null };
}

export function openPolicyOf(
  f: DeskRuntimeForm,
  audienceMode: T.DeskAudienceMode = "allowlist",
): T.DeskOpenPolicy | undefined {
  const p = f.openPolicy;
  const out: T.DeskOpenPolicy = {};
  if (
    p.maxMessagesPerContactPerMin !== null &&
    (audienceMode === "open" || inRange(p.maxMessagesPerContactPerMin, 1, MAX_OPEN_MSGS_PER_MIN))
  )
    out.maxMessagesPerContactPerMin = p.maxMessagesPerContactPerMin;
  if (
    p.maxNewContactsPerDay !== null &&
    (audienceMode === "open" || inRange(p.maxNewContactsPerDay, 1, MAX_OPEN_NEW_CONTACTS_PER_DAY))
  )
    out.maxNewContactsPerDay = p.maxNewContactsPerDay;
  if (p.pauseOnHumanReply !== null) out.pauseOnHumanReply = p.pauseOnHumanReply;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function configOf(f: DeskRuntimeForm, audienceMode: T.DeskAudienceMode = "allowlist"): T.DeskConfig {
  const openPolicy = openPolicyOf(f, audienceMode);
  return {
    bases: f.bases,
    calendarAvailability: f.calendarIds.length ? { calendarIds: f.calendarIds } : null,
    ...(f.debounceMs !== null && { debounceMs: f.debounceMs }),
    tools: DESK_TOOLS.filter((tool) => f.tools.includes(tool)),
    ...(f.model !== null && { model: f.model }),
    ...(f.fallbackModels !== null && { fallbackModels: f.fallbackModels }),
    ...(f.autoReplyDeadlineMinutes !== null && { autoReplyDeadlineMinutes: f.autoReplyDeadlineMinutes }),
    ...(openPolicy ? { openPolicy } : {}),
    ...(f.timezone !== null && { timezone: f.timezone }),
    ...(f.businessHours !== null && { businessHours: f.businessHours }),
    ...(f.processReplyTemplate !== null && { processReplyTemplate: f.processReplyTemplate }),
    ...(f.handoffFallbackText !== null && { handoffFallbackText: f.handoffFallbackText }),
    ...(f.gapFallbackText !== null && { gapFallbackText: f.gapFallbackText }),
    ...(f.prefixTokenLimit !== null && { prefixTokenLimit: f.prefixTokenLimit }),
    ...(f.humanReplyPauseTtlMinutes !== null && {
      humanReplyPauseTtlMinutes: f.humanReplyPauseTtlMinutes,
    }),
    ...(f.pauseSlaMinutes !== null && { pauseSlaMinutes: f.pauseSlaMinutes }),
    ...(f.autoGreetingPatterns !== null && { autoGreetingPatterns: f.autoGreetingPatterns }),
  };
}

export type FormProblem =
  | "deskRuntime.persona.nameRequired"
  | "deskRuntime.grants.baseIncomplete"
  | "deskRuntime.grants.tooManyBases"
  | "deskRuntime.grants.tooManyViews"
  | "deskRuntime.grants.tooManyColumns"
  | "deskRuntime.grants.tooManyCalendars"
  | "deskRuntime.debounce.outOfRange"
  | "deskRuntime.openPolicy.perMinOutOfRange"
  | "deskRuntime.openPolicy.dailyCapOutOfRange";

export function problemsOf(f: DeskRuntimeForm, audienceMode: T.DeskAudienceMode = "open"): FormProblem[] {
  const out: FormProblem[] = [];
  const p = f.persona;
  if (!p.name.trim() && (p.signature.trim() || p.tone.trim())) out.push("deskRuntime.persona.nameRequired");
  if (f.bases.some((g) => !g.databaseId || g.viewIds.length === 0 || g.columns.length === 0))
    out.push("deskRuntime.grants.baseIncomplete");
  if (f.bases.length > MAX_BASES) out.push("deskRuntime.grants.tooManyBases");
  if (f.bases.some((g) => g.viewIds.length > MAX_VIEWS)) out.push("deskRuntime.grants.tooManyViews");
  if (f.bases.some((g) => g.columns.length > MAX_COLUMNS)) out.push("deskRuntime.grants.tooManyColumns");
  if (f.calendarIds.length > MAX_CALENDARS) out.push("deskRuntime.grants.tooManyCalendars");
  if (!inRange(f.debounceMs, 0, MAX_DEBOUNCE_MS)) out.push("deskRuntime.debounce.outOfRange");
  if (audienceMode === "open" && !inRange(f.openPolicy.maxMessagesPerContactPerMin, 1, MAX_OPEN_MSGS_PER_MIN))
    out.push("deskRuntime.openPolicy.perMinOutOfRange");
  if (
    audienceMode === "open" &&
    !inRange(f.openPolicy.maxNewContactsPerDay, 1, MAX_OPEN_NEW_CONTACTS_PER_DAY)
  )
    out.push("deskRuntime.openPolicy.dailyCapOutOfRange");
  return out;
}

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function patchOf(b: T.DeskBridge, f: DeskRuntimeForm): T.UpdateDeskBridgeInput {
  const before = formOf(b);
  const body: T.UpdateDeskBridgeInput = {};
  if (f.sectorId !== before.sectorId) body.sectorId = f.sectorId;
  if (f.intakeProcessId !== before.intakeProcessId || f.sectorId !== before.sectorId)
    body.intakeProcessId = f.sectorId ? f.intakeProcessId : null;
  if (!same(personaOf(f), personaOf(before))) body.outboundPersona = personaOf(f);
  if (!same(configOf(f, b.audienceMode), configOf(before, b.audienceMode)))
    body.deskConfig = configOf(f, b.audienceMode);
  return body;
}

export function rebaseSet<X>(base: readonly X[], mine: readonly X[], live: readonly X[]): X[] {
  const removed = base.filter((x) => !mine.includes(x));
  const added = mine.filter((x) => !base.includes(x) && !live.includes(x));
  return [...live.filter((x) => !removed.includes(x)), ...added];
}

/**
 * `rebaseSet` over Base grants by Base, and over the views and columns of each Base both sides still grant.
 * Because the runtime applies every granted column across every granted view, a concurrent edit that would
 * introduce a `(view, column)` pair approved by neither admin keeps the newer `live` grant and flags the Base
 * for explicit review instead of silently broadening access.
 */
function rebaseBases(
  base: readonly T.DeskBaseGrant[],
  mine: readonly T.DeskBaseGrant[],
  live: readonly T.DeskBaseGrant[],
): { bases: T.DeskBaseGrant[]; conflicts: string[] } {
  const find = (gs: readonly T.DeskBaseGrant[], id: string) => gs.find((g) => g.databaseId === id);
  const conflicts: string[] = [];
  const kept = live.flatMap((l) => {
    const was = find(base, l.databaseId);
    const now = find(mine, l.databaseId);
    if (!now) return was ? [] : [l];
    const viewIds = rebaseSet(was?.viewIds ?? [], now.viewIds, l.viewIds);
    const columns = rebaseSet(was?.columns ?? [], now.columns, l.columns);
    const broadens = viewIds.some((v) =>
      columns.some(
        (c) =>
          !(l.viewIds.includes(v) && l.columns.includes(c)) &&
          !(now.viewIds.includes(v) && now.columns.includes(c)),
      ),
    );
    if (broadens) {
      conflicts.push(l.databaseId);
      return [{ databaseId: l.databaseId, viewIds: [...l.viewIds], columns: [...l.columns] }];
    }
    return [{ databaseId: l.databaseId, viewIds, columns }];
  });
  // A Base this admin granted that neither the opened nor the newer read has (a new row may not have one yet).
  const added = mine.filter(
    (g) => g.databaseId === "" || (!find(base, g.databaseId) && !find(live, g.databaseId)),
  );
  return { bases: [...kept, ...added], conflicts };
}

export interface RebaseResult {
  form: DeskRuntimeForm;
  /** Database IDs whose concurrent view/column edits would have created an unapproved view/column pair. */
  baseConflicts: string[];
}

/**
 * The form moved onto a newer read of the bridge (another admin saved meanwhile), together with any Bases
 * whose concurrent view/column edits need explicit resolution instead of auto-merging.
 */
export function rebaseFormWithConflicts(
  opened: T.DeskBridge,
  live: T.DeskBridge,
  f: DeskRuntimeForm,
): RebaseResult {
  const was = formOf(opened);
  const now = formOf(live);
  const pick = <K extends keyof DeskRuntimeForm>(k: K): DeskRuntimeForm[K] =>
    same(f[k], was[k]) ? now[k] : f[k];
  const pickPolicy = <K extends keyof DeskOpenPolicyForm>(k: K): DeskOpenPolicyForm[K] =>
    same(f.openPolicy[k], was.openPolicy[k]) ? now.openPolicy[k] : f.openPolicy[k];
  const rawPerMin = pickPolicy("maxMessagesPerContactPerMin");
  const rawDaily = pickPolicy("maxNewContactsPerDay");
  const allowlist = live.audienceMode !== "open";
  const openPolicy: DeskOpenPolicyForm = {
    maxMessagesPerContactPerMin:
      allowlist && !inRange(rawPerMin, 1, MAX_OPEN_MSGS_PER_MIN)
        ? now.openPolicy.maxMessagesPerContactPerMin
        : rawPerMin,
    maxNewContactsPerDay:
      allowlist && !inRange(rawDaily, 1, MAX_OPEN_NEW_CONTACTS_PER_DAY)
        ? now.openPolicy.maxNewContactsPerDay
        : rawDaily,
    pauseOnHumanReply: pickPolicy("pauseOnHumanReply"),
  };
  const mineSector = !same(f.sectorId, was.sectorId);
  const mineIntake = !same(f.intakeProcessId, was.intakeProcessId) && now.sectorId === was.sectorId;
  const bases = rebaseBases(was.bases, f.bases, now.bases);
  return {
    form: {
      sectorId: mineSector ? f.sectorId : now.sectorId,
      intakeProcessId: mineSector || mineIntake ? f.intakeProcessId : now.intakeProcessId,
      persona: pick("persona"),
      bases: bases.bases,
      calendarIds: rebaseSet(was.calendarIds, f.calendarIds, now.calendarIds),
      debounceMs: pick("debounceMs"),
      tools: rebaseSet(was.tools, f.tools, now.tools),
      model: pick("model"),
      fallbackModels: pick("fallbackModels"),
      autoReplyDeadlineMinutes: pick("autoReplyDeadlineMinutes"),
      openPolicy,
      timezone: pick("timezone"),
      businessHours: pick("businessHours"),
      processReplyTemplate: pick("processReplyTemplate"),
      handoffFallbackText: pick("handoffFallbackText"),
      gapFallbackText: pick("gapFallbackText"),
      prefixTokenLimit: pick("prefixTokenLimit"),
      humanReplyPauseTtlMinutes: pick("humanReplyPauseTtlMinutes"),
      pauseSlaMinutes: pick("pauseSlaMinutes"),
      autoGreetingPatterns: pick("autoGreetingPatterns"),
    },
    baseConflicts: bases.conflicts,
  };
}

export function rebaseForm(opened: T.DeskBridge, live: T.DeskBridge, f: DeskRuntimeForm): DeskRuntimeForm {
  return rebaseFormWithConflicts(opened, live, f).form;
}

export type BaseGrantStatus = "loading" | "failed" | "incomplete" | "stale" | "needs_text" | "ok";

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
  id: string;
  title: string;
  snippet: string;
}

const SNIPPET_LEN = 140;

const snippet = (body: string) => {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > SNIPPET_LEN ? `${flat.slice(0, SNIPPET_LEN).trimEnd()}…` : flat;
};

export const faqEntries = (pages: readonly T.DeskFaqPage[]): FaqEntry[] =>
  pages.map((p) => ({ id: p.id, title: p.title, snippet: snippet(p.body) }));
