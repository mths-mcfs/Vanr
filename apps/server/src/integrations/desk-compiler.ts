// The customer-service runtime of a desk bridge (`@vanr/desk-runtime`), wired to the workspace. A bridge answers
// for one sector: with no sector it is unbound and never replies on its own (P4), and a paused or archived sector
// stops it (the kill switch). Inbound messages of a conversation coalesce in a debounce lane; a turn sees only the
// bridge's trusted configuration: the sector's external FAQ, its persona, the Bases views and columns and the
// calendars it was granted, and the intake process it was bound to, never the workspace's agent tools. Nothing a
// turn produced is kept until it passes two fences: the lane's generation (no newer message arrived meanwhile) and,
// in the transaction that saves it, the bridge, sector and conversation as they are now.
import { createHash } from "node:crypto";
import type * as T from "@vanr/contract";
import type { ActorRef, FaqCompilerPort, SectorBudgetPort } from "@vanr/contract";
import {
  batchIdempotencyKey,
  type CalendarQuery,
  type CalendarSlot,
  type CatalogQuery,
  type CompiledPrefix,
  compilePrefix,
  DESK_TOOL_NAMES,
  type DebounceBatch,
  type DebounceClock,
  DebounceQueue,
  type DeskHistoryEntry,
  type DeskPorts,
  type DeskRow,
  DeskToolset,
  type DeskTurnResult,
  type FunnelStage,
  PrefixTooLargeError,
  type ReserveStep,
  runDeskTurn,
} from "@vanr/desk-runtime";
import { effectiveFilter, filterKind } from "@vanr/engine/bases/view";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { DEFAULT_MODEL, findModel, utilityModelFor } from "@vanr/engine/models/catalog";
import { PRICES } from "@vanr/engine/models/prices";
import type { ModelProvider, ModelRequest } from "@vanr/engine/models/types";
import type { PropDef } from "@vanr/engine/props";
import { estimateUsd, type PriceBook, utf8Bytes } from "@vanr/engine/usage";
import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { workspaceBudgetScope } from "../agents";
import { cellText, namesOf } from "../bases/core";
import { queryRows } from "../bases/query";
import { BUSY_LIMIT, busyOf, expand } from "../calendar";
import { googleBusyOf } from "../calendar-google";
import { unreadOutside } from "../calendar-ics";
import type { AppDeps } from "../context";
import { badRequest } from "../http";
import { log } from "../logger";
import { sectorBudget, sectorStopped } from "../sectors";
import { faqCompiler } from "../wiki-official";
import { attachmentSummary } from "./desk-media";

const {
  calendarEntries,
  dbDatabases,
  dbTables,
  dbViews,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
  domainEvents,
  members,
  outsideCalendars,
  processes,
  sectorGrants,
  sectorMembers,
  sectors,
  workspaces,
} = schema;
type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;
type SectorRow = typeof sectors.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// ---- Trusted configuration ----

export const DEFAULT_DESK_DEBOUNCE_MS = 1_500;
export const MAX_DESK_DEBOUNCE_MS = 60_000;
const MAX_BASES = 10;
const MAX_VIEWS = 10;
const MAX_COLUMNS = 50;
const MAX_CALENDARS = 10;
/** What a lead may tell the desk about themselves (`save_lead_field`). */
export const DESK_LEAD_FIELDS = ["name", "email", "phone", "company", "interest", "preferred_time"] as const;
/** The bound intake process as the model sees it: never its id. */
const INTAKE_KEY = "intake";

const noNul = (v: string) => !v.includes("\0");
const text = (max: number, min = 1) =>
  z.string().trim().min(min).max(max).refine(noNul, { message: "must not contain NUL bytes" });
const ids = (max: number, min = 0) =>
  z
    .array(text(80))
    .min(min)
    .max(max)
    .refine((xs) => new Set(xs).size === xs.length, { message: "must not repeat" });

export const deskPersonaBody = z
  .object({
    name: text(80),
    signature: text(500, 0).nullable().optional(),
    tone: text(200, 0).nullable().optional(),
  })
  .strict();
export const deskConfigBody = z
  .object({
    bases: z
      .array(
        z.object({ databaseId: text(80), viewIds: ids(MAX_VIEWS, 1), columns: ids(MAX_COLUMNS, 1) }).strict(),
      )
      .max(MAX_BASES)
      .refine((bs) => new Set(bs.map((b) => b.databaseId)).size === bs.length, {
        message: "each database at most once",
      })
      .optional(),
    calendarAvailability: z
      .object({ calendarIds: ids(MAX_CALENDARS, 1) })
      .strict()
      .nullable()
      .optional(),
    debounceMs: z.number().int().min(0).max(MAX_DESK_DEBOUNCE_MS).optional(),
    model: text(120)
      .refine((m) => findModel(m) !== null, { message: "is not a known model" })
      .optional(),
    tools: z
      .array(z.enum(DESK_TOOL_NAMES))
      .max(DESK_TOOL_NAMES.length)
      .refine((xs) => new Set(xs).size === xs.length, { message: "must not repeat" })
      .optional(),
  })
  .strict();

/** The binding fields of a bridge, as a create or an update sends them. */
export interface DeskBindingInput {
  sectorId?: string | null;
  intakeProcessId?: string | null;
  outboundPersona?: T.DeskOutboundPersona | null;
  deskConfig?: T.DeskConfig;
}
export type DeskBindingPatch = Partial<
  Pick<BridgeRow, "sectorId" | "intakeProcessId" | "outboundPersona" | "deskConfig">
>;

function parsed<S extends z.ZodType>(schema: S, value: unknown, field: string): z.output<S> {
  const out = schema.safeParse(value);
  if (out.success) return out.data;
  const issue = out.error.issues[0];
  throw badRequest(`Invalid ${field}: ${issue?.path.join(".") || field} ${issue?.message ?? ""}`.trim(), {
    field,
  });
}

function normPersona(p: z.output<typeof deskPersonaBody> | null): T.DeskOutboundPersona | null {
  if (!p) return null;
  return { name: p.name, signature: p.signature || null, tone: p.tone || null };
}

/** Reads other Bases, which the sector may not: never granted, never projected. */
const derived = (d: PropDef) => d.type === "relation" || d.type === "formula" || d.type === "rollup";
/** A column `catalog_search` matches the query against. */
const searchable = (d: PropDef) => !derived(d) && filterKind(d) === "text";

/** The grants as saved: every database, view, column and calendar must exist in the workspace. */
async function checkDeskConfig(db: Db, workspaceId: string, raw: T.DeskConfig): Promise<T.DeskConfig> {
  const cfg = parsed(deskConfigBody, raw, "deskConfig");
  for (const grant of cfg.bases ?? []) {
    const [base] = await db
      .select({ id: dbDatabases.id, kind: dbDatabases.kind })
      .from(dbDatabases)
      .where(and(eq(dbDatabases.workspaceId, workspaceId), eq(dbDatabases.id, grant.databaseId)));
    if (base?.kind !== "database")
      throw badRequest("A granted Base does not exist in this workspace", { field: "deskConfig" });
    const [table] = await db
      .select({ id: dbTables.id, defs: dbTables.defs })
      .from(dbTables)
      .where(and(eq(dbTables.workspaceId, workspaceId), eq(dbTables.databaseId, base.id)));
    if (!table) throw badRequest("A granted Base has no data source", { field: "deskConfig" });
    const views = await db
      .select({ id: dbViews.id })
      .from(dbViews)
      .where(
        and(
          eq(dbViews.workspaceId, workspaceId),
          eq(dbViews.databaseId, base.id),
          eq(dbViews.tableId, table.id),
          inArray(dbViews.id, grant.viewIds),
        ),
      );
    if (views.length !== grant.viewIds.length)
      throw badRequest("A granted view is not one of the Base's own views", { field: "deskConfig" });
    const granted = grant.columns.map((c) => table.defs.find((d) => d.id === c));
    if (granted.some((d) => !d))
      throw badRequest("A granted column is not a property of the Base", { field: "deskConfig" });
    if (granted.some((d) => d && derived(d)))
      throw badRequest("A relation, formula or rollup column reads other Bases and can't be granted", {
        field: "deskConfig",
      });
    if (!granted.some((d) => d && searchable(d)))
      throw badRequest("Grant at least one text column to search the Base by", { field: "deskConfig" });
  }
  const calendarIds = cfg.calendarAvailability?.calendarIds ?? [];
  if (calendarIds.length) {
    const found = await db
      .select({ id: outsideCalendars.id })
      .from(outsideCalendars)
      .where(and(eq(outsideCalendars.workspaceId, workspaceId), inArray(outsideCalendars.id, calendarIds)));
    if (found.length !== calendarIds.length)
      throw badRequest("A granted calendar does not exist in this workspace", { field: "deskConfig" });
  }
  return cfg;
}

/**
 * Validates the binding fields a create (`current` null) or an update sends, and returns what to save. The intake
 * process must be one of the bridge's sector's (the `external_bridges_intake_process_fk` shape), so it needs a
 * sector: an unbound bridge starts nothing.
 */
export async function resolveDeskBinding(
  db: Db,
  workspaceId: string,
  current: Pick<BridgeRow, "sectorId" | "intakeProcessId"> | null,
  input: DeskBindingInput,
): Promise<DeskBindingPatch> {
  const patch: DeskBindingPatch = {};
  const sectorId =
    input.sectorId !== undefined
      ? input.sectorId === null
        ? null
        : parsed(text(80), input.sectorId, "sectorId")
      : (current?.sectorId ?? null);
  if (input.sectorId !== undefined) {
    if (sectorId) {
      const [sector] = await db
        .select({ id: sectors.id, archivedAt: sectors.archivedAt })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, sectorId)));
      if (!sector || sector.archivedAt) throw badRequest("Sector not found", { field: "sectorId" });
    }
    patch.sectorId = sectorId;
  }
  const intakeProcessId =
    input.intakeProcessId !== undefined
      ? input.intakeProcessId === null
        ? null
        : parsed(text(80), input.intakeProcessId, "intakeProcessId")
      : // Unbinding the bridge lets go of its intake process too.
        sectorId === null
        ? null
        : (current?.intakeProcessId ?? null);
  if (input.sectorId !== undefined || input.intakeProcessId !== undefined) {
    if (intakeProcessId) {
      if (!sectorId)
        throw badRequest("Bind the bridge to a sector before choosing its intake process", {
          field: "intakeProcessId",
        });
      const [process] = await db
        .select({ id: processes.id, status: processes.status })
        .from(processes)
        .where(
          and(
            eq(processes.workspaceId, workspaceId),
            eq(processes.sectorId, sectorId),
            eq(processes.id, intakeProcessId),
          ),
        );
      if (!process || process.status === "archived")
        throw badRequest("The intake process must be one of the bridge's sector's", {
          field: "intakeProcessId",
        });
    }
    if (input.intakeProcessId !== undefined || intakeProcessId !== (current?.intakeProcessId ?? null))
      patch.intakeProcessId = intakeProcessId;
  }
  if (input.outboundPersona !== undefined)
    patch.outboundPersona = normPersona(
      input.outboundPersona === null
        ? null
        : parsed(deskPersonaBody, input.outboundPersona, "outboundPersona"),
    );
  if (input.deskConfig !== undefined)
    patch.deskConfig = await checkDeskConfig(db, workspaceId, input.deskConfig);
  return patch;
}

export const deskDebounceMs = (b: Pick<BridgeRow, "deskConfig">) =>
  Math.min(
    Math.max(Math.trunc(b.deskConfig.debounceMs ?? DEFAULT_DESK_DEBOUNCE_MS), 0),
    MAX_DESK_DEBOUNCE_MS,
  );

export const autoReplyOn = (b: Pick<BridgeRow, "autoReplyEnabled">, c: Pick<ConvRow, "autoReplyOverride">) =>
  c.autoReplyOverride === "on" || (c.autoReplyOverride === "inherit" && b.autoReplyEnabled);

/** Whether the bridge may answer on its own at all: bound to a sector (P4) and switched on. */
export const deskAutoReplies = (b: Pick<BridgeRow, "sectorId" | "enabled">) =>
  b.enabled && b.sectorId !== null;

/**
 * The model a bridge answers on when one is named: its own, then its sector's fast model, then the sector's model.
 * Null: none is, and the provider's own fast model answers.
 */
export const deskModelOf = (
  b: Pick<BridgeRow, "deskConfig">,
  sector: Pick<SectorRow, "executionProfile">,
): string | null =>
  b.deskConfig.model ?? sector.executionProfile.fastModel ?? sector.executionProfile.model ?? null;

// ---- Ports ----

/** Who answers a desk turn and on which model. `test`: the test model, which costs nothing and skips the ledger. */
export interface DeskModel {
  provider: ModelProvider;
  model: string;
  test: boolean;
}

export interface DeskModelPort {
  /** `model`: the bridge's model (`deskModelOf`), or null when none is named. */
  resolve(input: {
    workspaceId: string;
    sectorId: string;
    model: string | null;
  }): Promise<DeskModel | { error: string }>;
}

export interface DeskRuntimePorts {
  faq: FaqCompilerPort;
  sectorBudget: SectorBudgetPort;
  model: DeskModelPort;
  /** The debounce lanes' clock (tests). */
  clock?: DebounceClock;
}

const bound = new WeakMap<object, Partial<DeskRuntimePorts>>();

/**
 * Binds the desk runtime's ports for these deps. The binding follows `deps.config`, which every copy of the deps
 * keeps. Unbound ports use the workspace's own: the wiki's FAQ compiler, the sectors' budget and the sector's
 * provider on the bridge's model (`sectorModel`). Rebinding the clock takes effect after `resetDeskRuntimeForTest`.
 */
export function bindDeskRuntime(
  deps: Pick<AppDeps, "config">,
  ports: Partial<DeskRuntimePorts> | null,
): void {
  if (ports) bound.set(deps.config, ports);
  else bound.delete(deps.config);
}

/**
 * The sector's provider (its granted credential, else the workspace's; none once the grant is revoked) on the named
 * model as is, which the provider must run, or on its own fast model when none is named.
 */
const sectorModel = (deps: AppDeps): DeskModelPort => ({
  async resolve({ workspaceId, sectorId, model }) {
    const provider = await deps.runtime.providerForSector(workspaceId, sectorId, model);
    if ("error" in provider) return { error: provider.error };
    return {
      provider,
      model: model ?? utilityModelFor(provider, DEFAULT_MODEL),
      test: provider.kind === "fake",
    };
  },
});

function portsOf(deps: AppDeps): DeskRuntimePorts {
  const b = bound.get(deps.config) ?? {};
  return {
    faq: b.faq ?? faqCompiler(deps),
    sectorBudget: b.sectorBudget ?? sectorBudget(deps.db),
    model: b.model ?? sectorModel(deps),
    clock: b.clock,
  };
}

// ---- The cached prefix ----

const PREFIX_CACHE_MAX = 256;
const prefixes = new Map<string, CompiledPrefix>();
const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

/** The compiled FAQ as question/answer pairs: one per `## title` section. */
function faqEntries(text: string): { question: string; answer: string }[] {
  const out: { question: string; answer: string }[] = [];
  for (const part of text.split(/^## /m)) {
    const nl = part.indexOf("\n");
    const question = (nl < 0 ? part : part.slice(0, nl)).trim();
    const answer = nl < 0 ? "" : part.slice(nl + 1).trim();
    if (question && answer) out.push({ question, answer });
  }
  return out;
}

function personaText(p: T.DeskOutboundPersona | null): string {
  if (!p) return "";
  return [`Reply as ${p.name}.`, p.tone ? `Tone: ${p.tone}.` : ""].filter(Boolean).join(" ");
}

/**
 * The bridge's system prefix: the sector's `faq_external` package, the persona and the sector, compiled once per
 * `(workspace, sector, FAQ hash, persona and sector hash)`, so the same inputs reuse the same bytes and the provider's
 * cache keeps hitting.
 */
export async function compileDeskPrefix(
  deps: AppDeps,
  input: {
    workspaceId: string;
    sector: Pick<SectorRow, "id" | "name" | "description">;
    persona: T.DeskOutboundPersona | null;
  },
): Promise<CompiledPrefix> {
  const ports = portsOf(deps);
  const faq = await ports.faq.compileExternalFaqPackage({
    workspaceId: input.workspaceId,
    sectorId: input.sector.id,
  });
  const [ws] = await deps.db
    .select({ name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.id, input.workspaceId));
  const business = `${ws?.name ?? "the business"} (${input.sector.name})`;
  const persona = personaText(input.persona);
  // The sector's description is internal: only its external FAQ speaks to customers.
  const policies: string[] = [];
  const key = [
    input.workspaceId,
    input.sector.id,
    faq.hash,
    sha256(JSON.stringify([business, persona, policies])),
  ].join(":");
  const hit = prefixes.get(key);
  if (hit) return hit;
  const compiled = compilePrefix({ business, persona, faq: faqEntries(faq.text), policies });
  if (prefixes.size >= PREFIX_CACHE_MAX) {
    const oldest = prefixes.keys().next().value;
    if (oldest !== undefined) prefixes.delete(oldest);
  }
  prefixes.set(key, compiled);
  return compiled;
}

// ---- Budget ----

/**
 * A desk call's worst case. `estimateUsd` prices every prompt token as a 5 min cache write, but desk-runtime asks for
 * the 1 h cache (`cacheTtl: "1h"`), whose writes cost twice that: the prompt is counted twice, so the reservation
 * never falls short of the bill.
 */
export const DESK_CACHE_WRITE_FACTOR = 2;

export function deskStepEstimateUsd(
  req: {
    model: string;
    promptBytes: number;
    maxTokens: number;
    at: Date;
  },
  book: PriceBook = PRICES,
): number {
  return estimateUsd(book, { ...req, promptBytes: req.promptBytes * DESK_CACHE_WRITE_FACTOR });
}

export const requestBytes = (req: Pick<ModelRequest, "system" | "messages" | "tools">) =>
  utf8Bytes(req.system) + utf8Bytes(JSON.stringify(req.messages)) + utf8Bytes(JSON.stringify(req.tools));

/**
 * Every model call checks the sector (pause and cap) and reserves on the sector's and the workspace's caps. No agent
 * answers a desk turn: the ledger line carries the sector and no agent.
 */
function reserveStep(deps: AppDeps, snap: Snapshot, model: DeskModel): ReserveStep {
  const ports = portsOf(deps);
  return async (req) => {
    const at = deps.now();
    const estimate = model.test
      ? 0
      : deskStepEstimateUsd(
          {
            model: model.model,
            promptBytes: requestBytes(req),
            maxTokens: req.maxTokens,
            at,
          },
          model.provider.priceBook,
        );
    const check = await ports.sectorBudget.check({
      workspaceId: snap.workspaceId,
      sectorId: snap.sectorId,
      estimateUsd: estimate,
      at,
    });
    if (!check.ok) return null;
    if (model.test) return { settle: async () => {}, release: async () => {} };
    // The ledger swaps the sector scope's cap for the one saved now, and refuses a paused or archived sector.
    const held = await deps.ledger.reserve({
      workspaceId: snap.workspaceId,
      scopes: [
        { kind: "sector", id: snap.sectorId, limitUsd: 0, period: "month" },
        await workspaceBudgetScope(deps.db, snap.workspaceId),
      ],
      estimateUsd: estimate,
      at,
      sectorId: snap.sectorId,
    });
    if (!held.ok) return null;
    return {
      settle: async (usage) => {
        await deps.ledger.settle(held.reservation, {
          workspaceId: snap.workspaceId,
          agentId: null,
          userId: null,
          runId: null,
          sectorId: snap.sectorId,
          source: "chat",
          model: model.model,
          usage,
          keySource: model.provider.keySource,
          priceBook: model.provider.priceBook,
          at: deps.now(),
        });
      },
      release: () => deps.ledger.release(held.reservation),
    };
  };
}

// ---- Scoped read-only projections ----

/** What a turn was started with; every lookup and the save check it against the rows as they are now. */
export interface Snapshot {
  workspaceId: string;
  bridgeId: string;
  version: number;
  epoch: number;
  sectorId: string;
  conversationId: string;
}

class GrantRevoked extends Error {
  constructor() {
    super("The bridge's grant changed");
    this.name = "GrantRevoked";
  }
}

/** The bridge as saved now, only while it still is the snapshot's and its sector runs. */
async function liveBridge(db: Db, snap: Snapshot): Promise<BridgeRow> {
  const [b] = await db
    .select()
    .from(bridges)
    .where(and(eq(bridges.workspaceId, snap.workspaceId), eq(bridges.id, snap.bridgeId)));
  if (
    !b?.enabled ||
    b.version !== snap.version ||
    b.destinationEpoch !== snap.epoch ||
    b.sectorId !== snap.sectorId
  )
    throw new GrantRevoked();
  const [sector] = await db
    .select({ status: sectors.status, archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, snap.workspaceId), eq(sectors.id, snap.sectorId)));
  if (!sector || sectorStopped(sector)) throw new GrantRevoked();
  return b;
}

/** A Base the sector owns, or one granted to it now (`sector_grants`, not revoked). */
async function baseReachable(
  db: Db,
  workspaceId: string,
  sectorId: string,
  base: { id: string; sectorId: string | null },
) {
  if (base.sectorId === sectorId) return true;
  const [grant] = await db
    .select({ id: sectorGrants.id })
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, workspaceId),
        eq(sectorGrants.sectorId, sectorId),
        eq(sectorGrants.resourceKind, "database"),
        eq(sectorGrants.resourceId, base.id),
        isNull(sectorGrants.revokedAt),
      ),
    );
  return Boolean(grant);
}

const CELL_MAX = 500;

/**
 * Searches the granted Bases on their granted text columns only, each through its granted views (their filters always
 * apply) and projected onto the granted columns only, as primitives. A relation, formula or rollup column is never
 * read: it would bring values from Bases the sector can't read.
 */
export async function deskCatalogSearch(
  deps: AppDeps,
  snap: Snapshot,
  query: CatalogQuery,
  signal: AbortSignal,
): Promise<DeskRow[]> {
  const bridge = await liveBridge(deps.db, snap);
  const now = deps.now().getTime();
  // No one reads as themselves here: the granted views' filters and columns are the whole scope, so a "me" filter
  // matches no row.
  const me: ActorRef = { type: "person", id: "" };
  const out: DeskRow[] = [];
  const seen = new Set<string>();
  for (const grant of bridge.deskConfig.bases ?? []) {
    signal.throwIfAborted();
    const [base] = await deps.db
      .select({ id: dbDatabases.id, kind: dbDatabases.kind, sectorId: dbDatabases.sectorId })
      .from(dbDatabases)
      .where(and(eq(dbDatabases.workspaceId, snap.workspaceId), eq(dbDatabases.id, grant.databaseId)));
    if (base?.kind !== "database") continue;
    if (!(await baseReachable(deps.db, snap.workspaceId, snap.sectorId, base))) continue;
    const [table] = await deps.db
      .select()
      .from(dbTables)
      .where(and(eq(dbTables.workspaceId, snap.workspaceId), eq(dbTables.databaseId, base.id)));
    if (!table || !grant.viewIds.length) continue;
    const views = await deps.db
      .select()
      .from(dbViews)
      .where(
        and(
          eq(dbViews.workspaceId, snap.workspaceId),
          eq(dbViews.databaseId, base.id),
          eq(dbViews.tableId, table.id),
          inArray(dbViews.id, grant.viewIds),
        ),
      )
      .orderBy(asc(dbViews.id));
    const cols = grant.columns.flatMap((id) => table.defs.filter((d) => d.id === id && !derived(d)));
    const match = cols.filter(searchable);
    if (!match.length || !views.length) continue;
    const names = await namesOf(deps.db, snap.workspaceId);
    for (const view of views) {
      signal.throwIfAborted();
      const page = await queryRows(
        deps.db,
        table,
        {
          filter: effectiveFilter(view.config, table.defs),
          within: { or: match.map((d) => ({ prop: d.id, op: "contains", value: query.query })) },
          sorts: view.config.sorts,
          limit: query.limit,
        },
        { now, me },
      );
      for (const r of page.rows) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        const row: Record<string, string | number | boolean | null> = {};
        for (const def of cols) {
          const raw = r.props[def.id];
          if (def.type === "number")
            row[def.name] = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
          else if (def.type === "checkbox") row[def.name] = typeof raw === "boolean" ? raw : null;
          else row[def.name] = cellText(def, r, names).slice(0, CELL_MAX) || null;
        }
        out.push(row);
        if (out.length >= query.limit) return out;
      }
    }
  }
  return out;
}

const DAY_MS = 86_400_000;
const MAX_SLOTS = 50;
const DEFAULT_SLOT_MINUTES = 30;

/** Free intervals of at least `minMs` in `[from, to)` once the busy ones are taken out. */
export function freeSlots(
  busy: readonly { start: Date; end: Date }[],
  from: Date,
  to: Date,
  minMs: number,
): CalendarSlot[] {
  const sorted = busy
    .map((b) => ({
      start: Math.max(b.start.getTime(), from.getTime()),
      end: Math.min(b.end.getTime(), to.getTime()),
    }))
    .filter((b) => b.end > b.start)
    .sort((a, b) => a.start - b.start);
  const out: CalendarSlot[] = [];
  let cursor = from.getTime();
  for (const b of [...sorted, { start: to.getTime(), end: to.getTime() }]) {
    if (b.start - cursor >= minMs) {
      out.push({ start: new Date(cursor).toISOString(), end: new Date(b.start).toISOString() });
      if (out.length >= MAX_SLOTS) break;
    }
    cursor = Math.max(cursor, b.end);
  }
  return out;
}

/**
 * Free slots of the granted calendars: outside calendars (`outside_calendars`) whose owner is still a member of the
 * workspace and of the bridge's sector, from now on. Busy times come from the calendar's own busy list, the owner's
 * Google Calendar, the owner's events here and the workspace-wide ones; only `{ start, end }` ever leaves, never a
 * title, place, description or participant. An owner's outside calendar not read in full shows no time at all, as
 * `find_available_time` does: its busy times aren't known.
 */
export async function deskCalendarCheck(
  deps: AppDeps,
  snap: Snapshot,
  query: CalendarQuery,
  signal: AbortSignal,
): Promise<CalendarSlot[]> {
  const bridge = await liveBridge(deps.db, snap);
  const ids = bridge.deskConfig.calendarAvailability?.calendarIds ?? [];
  if (!ids.length) return [];
  const cals = await deps.db
    .select({ id: outsideCalendars.id, userId: outsideCalendars.userId })
    .from(outsideCalendars)
    .innerJoin(
      members,
      and(eq(members.workspaceId, outsideCalendars.workspaceId), eq(members.userId, outsideCalendars.userId)),
    )
    .innerJoin(
      sectorMembers,
      and(
        eq(sectorMembers.workspaceId, outsideCalendars.workspaceId),
        eq(sectorMembers.userId, outsideCalendars.userId),
        eq(sectorMembers.sectorId, snap.sectorId),
      ),
    )
    .where(and(eq(outsideCalendars.workspaceId, snap.workspaceId), inArray(outsideCalendars.id, ids)));
  if (!cals.length) return [];
  signal.throwIfAborted();
  const from = new Date(Math.max(Date.parse(`${query.from}T00:00:00.000Z`), deps.now().getTime()));
  const to = new Date(Date.parse(`${query.to}T00:00:00.000Z`) + DAY_MS);
  if (!(to > from)) return [];
  const owners = [...new Set(cals.map((c) => c.userId))];
  if ((await unreadOutside(deps, snap.workspaceId, owners, to)).length) return [];
  const outsideBusy = await busyOf(deps.db, snap.workspaceId, owners, from, to, BUSY_LIMIT + 1);
  if (outsideBusy.length > BUSY_LIMIT) return [];
  const googleBusy = await googleBusyOf(deps.db, snap.workspaceId, owners, from, to, BUSY_LIMIT + 1);
  if (googleBusy.length > BUSY_LIMIT) return [];
  const busy: { start: Date; end: Date }[] = [...outsideBusy, ...googleBusy];
  for (const userId of owners) {
    signal.throwIfAborted();
    const person = JSON.stringify({ type: "person", id: userId });
    const rows = await deps.db
      .select()
      .from(calendarEntries)
      .where(
        and(
          eq(calendarEntries.workspaceId, snap.workspaceId),
          or(
            sql`${calendarEntries.createdBy} @> ${person}::jsonb`,
            sql`${calendarEntries.participants} @> ${`[${person}]`}::jsonb`,
            // An event with no one named is the whole workspace's.
            sql`not (${calendarEntries.participants} @> '[{"type":"person"}]'::jsonb)`,
          ),
          lt(calendarEntries.start, to),
          or(sql`${calendarEntries.rule} is not null`, gte(calendarEntries.end, from)),
        ),
      )
      .limit(501);
    if (rows.length > 500) return [];
    for (const row of rows)
      for (const ev of expand(row, from, to)) busy.push({ start: new Date(ev.start), end: new Date(ev.end) });
  }
  return freeSlots(busy, from, to, (query.durationMinutes ?? DEFAULT_SLOT_MINUTES) * 60_000);
}

/** The bound intake process, while it is still active and the sector's. */
async function intakeProcess(db: Db, snap: Snapshot, processId: string | null) {
  if (!processId) return null;
  const [p] = await db
    .select({ id: processes.id, name: processes.name, description: processes.description })
    .from(processes)
    .where(
      and(
        eq(processes.workspaceId, snap.workspaceId),
        eq(processes.sectorId, snap.sectorId),
        eq(processes.id, processId),
        eq(processes.status, "active"),
      ),
    );
  return p ?? null;
}

/**
 * The tools of a turn, only from the bridge's trusted configuration: a lookup needs both the tool in
 * `deskConfig.tools` and something granted to look in; a process only the bound intake process, active and the
 * sector's. `handoff_human` is always there; nothing of the workspace's agent tools ever is.
 */
export async function deskToolsetFor(
  deps: AppDeps,
  bridge: Pick<BridgeRow, "deskConfig" | "intakeProcessId">,
  snap: Snapshot,
): Promise<{ toolset: DeskToolset; processIds: ReadonlyMap<string, string> }> {
  const allowed = new Set(bridge.deskConfig.tools ?? []);
  const ports: DeskPorts = {};
  if (allowed.has("catalog_search") && (bridge.deskConfig.bases?.length ?? 0) > 0)
    ports.catalogSearch = (q, signal) => deskCatalogSearch(deps, snap, q, signal);
  if (allowed.has("calendar_check") && (bridge.deskConfig.calendarAvailability?.calendarIds.length ?? 0) > 0)
    ports.calendarCheck = (q, signal) => deskCalendarCheck(deps, snap, q, signal);
  const process = allowed.has("trigger_sector_process")
    ? await intakeProcess(deps.db, snap, bridge.intakeProcessId)
    : null;
  const toolset = new DeskToolset({
    ports,
    leadFields: allowed.has("save_lead_field") ? DESK_LEAD_FIELDS : [],
    processes: process
      ? [{ key: INTAKE_KEY, description: [process.name, process.description].filter(Boolean).join(": ") }]
      : [],
  });
  return { toolset, processIds: new Map(process ? [[INTAKE_KEY, process.id]] : []) };
}

// ---- Saving an outcome behind the fence ----

export type DeskFenceReason =
  | "bridge_deleted"
  | "bridge_paused"
  | "bridge_config_changed"
  | "sector_paused"
  | "conversation_deleted"
  | "auto_reply_disabled"
  | "superseded";

export type DeskSaved =
  | { kind: "saved"; messageId: string | null; eventIds: string[] }
  | { kind: "fenced"; reason: DeskFenceReason }
  | { kind: "duplicate" };

class DuplicateBatch extends Error {}

function withSignature(text: string, persona: T.DeskOutboundPersona | null): string {
  const sig = persona?.signature?.trim();
  return sig ? `${text}\n\n${sig}` : text;
}

/** Where an admitted turn's reply goes, and the name it goes out under without a persona (the sector's). */
export interface DeskOutboundTarget {
  sectorName: string;
  target: string;
  isGroup: boolean;
}

/**
 * Saves what a fenced turn produced in one transaction, after checking under locks that it may still be said: its
 * sector (`FOR SHARE`) running, the bridge (`FOR SHARE`) unchanged and on, the conversation (`FOR NO KEY UPDATE`, so
 * two flushes of the same batch and an inbound write take turns) still auto-replied, and no inbound message newer than
 * the batch. The locks go in the order every desk transaction takes them, the one a sector's delete takes too. The
 * batch key goes on the reply (`runId`) and, suffixed, on every event's `dedupeKey`: a retried or raced flush saves
 * nothing twice.
 */
export async function saveDeskOutcome(
  deps: AppDeps,
  input: {
    snap: Snapshot;
    out: DeskOutboundTarget;
    batch: readonly Pick<MsgRow, "id" | "createdAt" | "senderId">[];
    result: Pick<DeskTurnResult, "outcome" | "leadFields">;
    processIds: ReadonlyMap<string, string>;
  },
): Promise<DeskSaved> {
  const { snap, out, batch, result } = input;
  const last = batch.at(-1);
  if (!last) return { kind: "fenced", reason: "superseded" };
  const batchIds = batch.map((m) => m.id);
  const key = batchIdempotencyKey(snap.conversationId, batchIds);
  const fenced = (reason: DeskFenceReason): DeskSaved => ({ kind: "fenced", reason });
  try {
    return await deps.db.transaction(async (tx): Promise<DeskSaved> => {
      const [sector] = await tx
        .select({ status: sectors.status, archivedAt: sectors.archivedAt })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, snap.workspaceId), eq(sectors.id, snap.sectorId)))
        .for("share");
      const [b] = await tx
        .select()
        .from(bridges)
        .where(and(eq(bridges.workspaceId, snap.workspaceId), eq(bridges.id, snap.bridgeId)))
        .for("share");
      if (!b) return fenced("bridge_deleted");
      if (!b.enabled) return fenced("bridge_paused");
      if (b.version !== snap.version || b.destinationEpoch !== snap.epoch || b.sectorId !== snap.sectorId)
        return fenced("bridge_config_changed");
      if (!sector || sectorStopped(sector)) return fenced("sector_paused");
      const [c] = await tx
        .select()
        .from(convs)
        .where(and(eq(convs.workspaceId, snap.workspaceId), eq(convs.id, snap.conversationId)))
        .for("no key update");
      if (!c || c.bridgeId !== b.id || c.destinationEpoch !== snap.epoch)
        return fenced("conversation_deleted");
      // A flush of this batch already saved its reply (the conversation lock orders the two).
      const [already] = await tx
        .select({ id: msgs.id })
        .from(msgs)
        .where(and(eq(msgs.conversationId, c.id), eq(msgs.runId, key)))
        .limit(1);
      if (already) return { kind: "duplicate" };
      if (!autoReplyOn(b, c)) return fenced("auto_reply_disabled");
      const [newer] = await tx
        .select({ id: msgs.id })
        .from(msgs)
        .where(
          and(
            eq(msgs.conversationId, c.id),
            eq(msgs.direction, "inbound"),
            gte(msgs.createdAt, last.createdAt),
            notInArray(msgs.id, batchIds),
          ),
        )
        .limit(1);
      if (newer) return fenced("superseded");

      const eventIds = await insertOutcomeEvents(tx, {
        snap,
        key,
        batchIds,
        result,
        processIds: input.processIds,
      });
      const now = deps.now();
      const reply = result.outcome.text?.trim() || null;
      let messageId: string | null = null;
      if (reply) {
        const persona = b.outboundPersona ?? null;
        const [msg] = await tx
          .insert(msgs)
          .values({
            id: newId("ems"),
            workspaceId: c.workspaceId,
            conversationId: c.id,
            bridgeId: c.bridgeId,
            destinationEpoch: c.destinationEpoch,
            direction: "outbound",
            // Written by the desk's model for the sector: no agent of the workspace sent it.
            senderType: "agent",
            senderId: null,
            senderName: persona?.name ?? out.sectorName,
            body: withSignature(reply, persona),
            deliveryStatus: "pending",
            deliveryPayloadJson: {
              expectedVersion: b.version,
              target: out.target,
              isGroup: out.isGroup,
              isAutoReply: true,
              ...(last.senderId ? { senderId: last.senderId } : {}),
            },
            runId: key,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: msgs.id, body: msgs.body });
        messageId = msg?.id ?? null;
        if (msg)
          await tx
            .update(convs)
            .set({ lastMessageAt: now, lastMessagePreview: msg.body.slice(0, 160), updatedAt: now })
            .where(eq(convs.id, c.id));
      }
      // A person takes over a handoff or a gap: the conversation waits for them, and the desk stays quiet in it. Its
      // own closing reply still goes out (`closingReply` in desk-bridges). A sector out of budget only waits: the desk
      // answers again once the budget renews.
      const o = result.outcome;
      if (o.kind === "handoff" || o.kind === "gap")
        await tx
          .update(convs)
          .set({
            status: "pending",
            ...(o.kind === "handoff" && o.reason === "budget" ? {} : { autoReplyOverride: "off" as const }),
            updatedAt: now,
          })
          .where(eq(convs.id, c.id));
      return { kind: "saved", messageId, eventIds };
    });
  } catch (err) {
    if (err instanceof DuplicateBatch) return { kind: "duplicate" };
    throw err;
  }
}

/** The outcome's domain events, all untrusted (Flag A): their text came from a customer, through the model. */
async function insertOutcomeEvents(
  tx: Tx,
  input: {
    snap: Snapshot;
    key: string;
    batchIds: string[];
    result: Pick<DeskTurnResult, "outcome" | "leadFields">;
    processIds: ReadonlyMap<string, string>;
  },
): Promise<string[]> {
  const { snap, key, result } = input;
  const base = {
    workspaceId: snap.workspaceId,
    sectorId: snap.sectorId,
    subjectKind: "desk_conversation",
    subjectId: snap.conversationId,
    // No agent actor: routines skip what an agent did, and these events are for routines to pick up (B5 D1).
    actor: null,
    untrusted: true,
    source: `desk:${snap.bridgeId}`,
  };
  const meta = {
    bridgeId: snap.bridgeId,
    conversationId: snap.conversationId,
    messageIds: input.batchIds,
    batchKey: key,
  };
  const leadFields = result.leadFields;
  const events: T.DomainEventInput[] = [];
  const o = result.outcome;
  if (o.kind === "handoff")
    events.push({
      ...base,
      type: "desk.handoff_requested",
      dedupeKey: `${key}:handoff`,
      payload: { ...meta, reason: o.reason, summary: o.summary, leadFields },
    });
  else if (o.kind === "gap")
    events.push({
      ...base,
      type: "desk.knowledge_gap",
      dedupeKey: `${key}:gap`,
      payload: { ...meta, question: o.question, summary: o.summary, leadFields },
    });
  else if (o.kind === "triggered_process") {
    const processId = input.processIds.get(o.process);
    if (processId)
      events.push({
        ...base,
        type: "desk.process_requested",
        dedupeKey: `${key}:process`,
        payload: { ...meta, processId, summary: o.summary, fields: o.fields, leadFields },
      });
  }
  if (Object.keys(leadFields).length)
    events.push({
      ...base,
      type: "desk.lead_captured",
      dedupeKey: `${key}:lead`,
      payload: { ...meta, fields: leadFields },
    });
  const ids: string[] = [];
  for (const ev of events) {
    const id = await insertDomainEvent(tx, ev);
    // The first flush of this batch already saved it: roll back what this one wrote.
    if (id === null) throw new DuplicateBatch();
    ids.push(id);
  }
  return ids;
}

/** The lead fields saved in earlier turns of the conversation (`desk.lead_captured`), newest winning. */
async function knownLeadFields(db: Db, snap: Snapshot): Promise<Record<string, string>> {
  const rows = await db
    .select({ payload: domainEvents.payload })
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, snap.workspaceId),
        eq(domainEvents.type, "desk.lead_captured"),
        eq(domainEvents.subjectKind, "desk_conversation"),
        eq(domainEvents.subjectId, snap.conversationId),
      ),
    )
    .orderBy(asc(domainEvents.occurredAt), asc(domainEvents.id))
    .limit(50);
  const known: Record<string, string> = {};
  const fields = new Set<string>(DESK_LEAD_FIELDS);
  for (const r of rows) {
    const f = r.payload.fields;
    if (f && typeof f === "object")
      for (const [k, v] of Object.entries(f)) if (fields.has(k) && typeof v === "string") known[k] = v;
  }
  return known;
}

// ---- Debounced turns ----

/** What the bridge side checks before a turn and does after it: the allowlist, the creator's authority, the send. */
export interface DeskTurnHooks {
  admit(bridge: BridgeRow, conv: ConvRow): Promise<Omit<DeskOutboundTarget, "sectorName"> | null>;
  dispatch(messageId: string): Promise<void>;
}

interface Item {
  id: string;
  /** The bridge's version when the message was queued: a newer configuration cancels it. */
  version: number;
}

interface Lane {
  workspaceId: string;
  bridgeId: string;
  epoch: number;
  conversationId: string;
  hooks: DeskTurnHooks;
}

const TURN_TIMEOUT_MS = 120_000;
const HISTORY = 30;

const unrefClock: DebounceClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** The turns of one server: a debounce queue per quiet period, and a cancel switch per bridge. */
class DeskRuntime {
  private readonly queues = new Map<number, DebounceQueue<Item>>();
  private readonly lanes = new Map<string, Lane>();
  private readonly cancels = new Map<string, AbortController>();
  private readonly waiters = new Map<string, Set<{ id: string; done: () => void }>>();
  private closed = false;

  constructor(private readonly deps: AppDeps) {}

  push(bridge: BridgeRow, conv: ConvRow, messageId: string, hooks: DeskTurnHooks): boolean {
    if (this.closed) return false;
    const key = `${bridge.id}:e${bridge.destinationEpoch}:${conv.id}`;
    this.lanes.set(key, {
      workspaceId: bridge.workspaceId,
      bridgeId: bridge.id,
      epoch: bridge.destinationEpoch,
      conversationId: conv.id,
      hooks,
    });
    const queued = this.queueFor(deskDebounceMs(bridge)).push(key, {
      id: messageId,
      version: bridge.version,
    });
    if (queued) this.deps.runtime.track(this.answered(key, messageId), "desk.auto_reply");
    return queued;
  }

  /** Aborts the bridge's turn in flight; queued messages of the old configuration drop at their turn's start. */
  cancelBridge(bridgeId: string, reason: string): void {
    this.cancels.get(bridgeId)?.abort(reason);
    this.cancels.delete(bridgeId);
  }

  close(): void {
    this.closed = true;
    for (const q of this.queues.values()) q.close();
    for (const c of this.cancels.values()) c.abort("desk_runtime_stopped");
    this.cancels.clear();
    for (const set of this.waiters.values()) for (const w of set) w.done();
    this.waiters.clear();
  }

  async idle(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.idle()));
  }

  private queueFor(quietMs: number): DebounceQueue<Item> {
    let q = this.queues.get(quietMs);
    if (q) return q;
    const queue: DebounceQueue<Item> = new DebounceQueue<Item>({
      quietMs,
      maxWaitMs: Math.max(quietMs * 4, quietMs + 1_000),
      clock: portsOf(this.deps).clock ?? unrefClock,
      run: (batch) => this.run(queue, batch),
      onError: (err, batch) => {
        log.warn("desk.turn_failed", { key: batch.key, err });
        this.release(batch.key, true);
      },
    });
    q = queue;
    this.queues.set(quietMs, q);
    return q;
  }

  /** Resolves once the message is answered or dropped (or the turn failed), so `settle` waits for the debounce too. */
  private answered(key: string, id: string): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(key) ?? new Set();
      set.add({ id, done: resolve });
      this.waiters.set(key, set);
    });
  }

  private release(key: string, all: boolean): void {
    // After the queue's own bookkeeping for the finished turn, which runs in the promise callbacks before this.
    setTimeout(() => {
      const set = this.waiters.get(key);
      if (!set) return;
      const pending = new Set(
        all ? [] : [...this.queues.values()].flatMap((q) => q.pending(key).map((i) => i.id)),
      );
      for (const w of [...set])
        if (!pending.has(w.id)) {
          set.delete(w);
          w.done();
        }
      if (!set.size) this.waiters.delete(key);
    }, 0);
  }

  private cancelSignal(bridgeId: string): AbortSignal {
    let c = this.cancels.get(bridgeId);
    if (!c) {
      c = new AbortController();
      this.cancels.set(bridgeId, c);
    }
    return c.signal;
  }

  private async run(queue: DebounceQueue<Item>, batch: DebounceBatch<Item>): Promise<void> {
    const lane = this.lanes.get(batch.key);
    if (!lane) return;
    const cancel = this.cancelSignal(lane.bridgeId);
    const signal = AbortSignal.any([batch.signal, cancel, AbortSignal.timeout(TURN_TIMEOUT_MS)]);
    try {
      await runTurn(this.deps, lane, batch, signal, () => queue.fence(batch));
    } catch (err) {
      // Superseded by a newer message: the queue keeps these messages for the next batch.
      if (batch.signal.aborted) throw err;
      // The bridge changed under the turn: its messages belong to the old configuration and drop.
      if (cancel.aborted) return;
      throw err;
    } finally {
      this.release(batch.key, false);
    }
  }
}

const runtimes = new WeakMap<object, DeskRuntime>();

function runtimeOf(deps: AppDeps): DeskRuntime {
  let r = runtimes.get(deps.config);
  if (!r) {
    r = new DeskRuntime(deps);
    runtimes.set(deps.config, r);
  }
  return r;
}

/** Queues an inbound message for the conversation's next desk turn; false when it is already queued or stopped. */
export function queueDeskTurn(
  deps: AppDeps,
  hooks: DeskTurnHooks,
  bridge: BridgeRow,
  conv: ConvRow,
  messageId: string,
) {
  if (!deskAutoReplies(bridge)) return false;
  return runtimeOf(deps).push(bridge, conv, messageId, hooks);
}

/** The bridge's configuration changed or it was deleted: its turn in flight stops and its queued messages drop. */
export function cancelDeskBridgeTurns(deps: Pick<AppDeps, "config">, bridgeId: string, reason: string): void {
  runtimes.get(deps.config)?.cancelBridge(bridgeId, reason);
}

/** Waits until no desk turn runs (tests). */
export async function deskRuntimeIdle(deps: Pick<AppDeps, "config">): Promise<void> {
  await runtimes.get(deps.config)?.idle();
}

/**
 * Shutdown: stops every timer, aborts every turn not yet fenced and drops what was queued, then waits for the turns
 * already past the fence to save and send, before the bus, the motor and the database stop under them.
 */
export async function stopDeskRuntime(deps: Pick<AppDeps, "config">): Promise<void> {
  const rt = runtimes.get(deps.config);
  rt?.close();
  await rt?.idle();
  if (runtimes.get(deps.config) === rt) runtimes.delete(deps.config);
}

/** Tests: stops the runtime (a new one starts on the next message) and empties the prefix cache. */
export function resetDeskRuntimeForTest(deps: Pick<AppDeps, "config">): void {
  runtimes.get(deps.config)?.close();
  runtimes.delete(deps.config);
  prefixes.clear();
}

const isInbound = (m: Pick<MsgRow, "direction">) => m.direction === "inbound";

/** One turn: checks the bridge as it is now, runs desk-runtime, and saves only what passes both fences. */
async function runTurn(
  deps: AppDeps,
  lane: Lane,
  batch: DebounceBatch<Item>,
  signal: AbortSignal,
  fence: () => boolean,
): Promise<void> {
  const [bridge] = await deps.db
    .select()
    .from(bridges)
    .where(and(eq(bridges.workspaceId, lane.workspaceId), eq(bridges.id, lane.bridgeId)));
  const [conv] = await deps.db
    .select()
    .from(convs)
    .where(and(eq(convs.workspaceId, lane.workspaceId), eq(convs.id, lane.conversationId)));
  if (!bridge || !conv || conv.bridgeId !== bridge.id) return;
  const fresh = batch.items.filter((i) => i.version === bridge.version);
  if (!fresh.length) return;
  if (!deskAutoReplies(bridge) || !bridge.sectorId) return;
  if (bridge.destinationEpoch !== lane.epoch || conv.destinationEpoch !== lane.epoch) return;
  if (!autoReplyOn(bridge, conv)) return;
  const [sector] = await deps.db
    .select()
    .from(sectors)
    .where(and(eq(sectors.workspaceId, bridge.workspaceId), eq(sectors.id, bridge.sectorId)));
  if (!sector || sectorStopped(sector)) return;
  const admitted = await lane.hooks.admit(bridge, conv);
  if (!admitted) return;
  const out: DeskOutboundTarget = { ...admitted, sectorName: sector.name };
  signal.throwIfAborted();

  const inbound = await deps.db
    .select()
    .from(msgs)
    .where(
      and(
        eq(msgs.workspaceId, conv.workspaceId),
        eq(msgs.conversationId, conv.id),
        eq(msgs.direction, "inbound"),
        inArray(
          msgs.id,
          fresh.map((i) => i.id),
        ),
      ),
    )
    .orderBy(asc(msgs.createdAt), asc(msgs.id));
  const last = inbound.at(-1);
  if (!last) return;
  const earlier = (
    await deps.db
      .select()
      .from(msgs)
      .where(
        and(
          eq(msgs.conversationId, conv.id),
          ne(msgs.direction, "internal_note"),
          notInArray(
            msgs.id,
            inbound.map((m) => m.id),
          ),
          lt(msgs.createdAt, last.createdAt),
        ),
      )
      .orderBy(desc(msgs.createdAt), desc(msgs.id))
      .limit(HISTORY)
  ).reverse();
  const history: DeskHistoryEntry[] = earlier.map((m) => ({
    from: isInbound(m) ? "customer" : "support",
    text: m.body || attachmentSummary(m.attachmentsJson),
  }));
  const stage: FunnelStage = earlier.some((m) => !isInbound(m)) ? "discovery" : "greeting";

  const snap: Snapshot = {
    workspaceId: bridge.workspaceId,
    bridgeId: bridge.id,
    version: bridge.version,
    epoch: bridge.destinationEpoch,
    sectorId: sector.id,
    conversationId: conv.id,
  };
  const model = await portsOf(deps).model.resolve({
    workspaceId: snap.workspaceId,
    sectorId: snap.sectorId,
    model: deskModelOf(bridge, sector),
  });
  if ("error" in model) {
    log.warn("desk.model_unavailable", { bridgeId: bridge.id, error: model.error });
    return;
  }
  const prefix = await compileDeskPrefix(deps, {
    workspaceId: snap.workspaceId,
    sector,
    persona: bridge.outboundPersona ?? null,
  }).catch((err) => {
    if (err instanceof PrefixTooLargeError) return null;
    throw err;
  });
  const { toolset, processIds } = await deskToolsetFor(deps, bridge, snap);
  // An external FAQ past the desk's prompt budget can't be sent: a person answers instead of no one.
  if (!prefix) log.warn("desk.prefix_too_large", { bridgeId: bridge.id, sectorId: sector.id });
  const result: Pick<DeskTurnResult, "outcome" | "leadFields"> = prefix
    ? await runDeskTurn({
        provider: model.provider,
        model: model.model,
        prefix,
        tools: toolset,
        history,
        batch: inbound.map((m) => ({
          id: m.id,
          text: m.body || attachmentSummary(m.attachmentsJson),
          at: m.createdAt,
        })),
        stage,
        known: await knownLeadFields(deps.db, snap),
        reserve: reserveStep(deps, snap, model),
        signal,
      })
    : {
        outcome: {
          kind: "handoff",
          reason: "out_of_scope",
          summary: "The sector's external FAQ is over the desk's prompt budget: shorten it, and answer here.",
          text: null,
        },
        leadFields: {},
      };
  // A newer message arrived while the model worked: none of this turn is kept, the next batch answers it all.
  if (!fence()) return;
  const saved = await saveDeskOutcome(deps, { snap, out, batch: inbound, result, processIds });
  if (saved.kind !== "saved") {
    log.info("desk.turn_dropped", {
      bridgeId: bridge.id,
      conversationId: conv.id,
      outcome: saved.kind,
      ...(saved.kind === "fenced" ? { reason: saved.reason } : {}),
    });
    return;
  }
  const emit = (type: string, data: Record<string, string>) =>
    deps.hub.toWorkspace(snap.workspaceId, { type, ...data });
  if (saved.messageId)
    emit("desk.message_created", {
      conversationId: conv.id,
      messageId: saved.messageId,
      bridgeId: bridge.id,
    });
  emit("desk.conversation_updated", { conversationId: conv.id, bridgeId: bridge.id });
  if (saved.messageId) await lane.hooks.dispatch(saved.messageId);
}
