import { createHash } from "node:crypto";
import type * as T from "@vanr/contract";
import type { FaqCompilerPort, SectorBudgetPort } from "@vanr/contract";
import {
  batchIdempotencyKey,
  type CalendarLookupResult,
  type CalendarQuery,
  type CatalogLookupResult,
  type CatalogQuery,
  type CompiledPrefix,
  compilePrefix,
  type DebounceClock,
  type DeskPorts,
  DeskToolset,
  type DeskTurnResult,
  type ReserveStep,
} from "@vanr/desk-runtime";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { DEFAULT_MODEL, utilityModelFor } from "@vanr/engine/models/catalog";
import type { ModelProvider } from "@vanr/engine/models/types";
import { and, asc, eq, gt, gte, inArray, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { workspaceBudgetScope } from "../agents";
import type { AppDeps } from "../context";
import { checkDeskCalendarAvailability } from "../desk/calendar";
import { searchDeskCatalog } from "../desk/catalog";
import { captureDeskBaseGrants, DeskCatalogUnavailableError } from "../desk/catalog-projection";
import { deskConsultAndNoReplyEvents, deskTurnOutcomeKind } from "../desk/consult";
import {
  deskConfigBody,
  deskOutcomeReply,
  deskPersonaBody,
  freeSlots,
  MAX_DESK_DEBOUNCE_MS,
  resolveDeskAutoReplyDeadlineMs,
} from "../desk/context";
import { applyDeskOutcomePauseInTx } from "../desk/escalation";
import {
  loadDeskKnownLeadFields,
  recordLeadFieldsAsFactsInTx,
  recordOutboundAskedQuestionsInTx,
} from "../desk/facts";
import { formatPolicyEntry } from "../desk/faq-budget";
import { hasPendingFromMeReconciliationInTx } from "../desk/from-me";
import { createDeskIntentInTx } from "../desk/intents";
import {
  getDeskTurnLimits,
  getDeskWorkerLifecycle,
  type RecordDeskTurnAttemptInput,
  recordDeskTurnAttempt,
  spawnFollowUpTurnInTx,
} from "../desk/turns";
import { badRequest } from "../http";
import { log } from "../logger";
import { sectorBudget, sectorStopped } from "../sectors";
import { faqCompiler, publishablePolicyPages } from "../wiki/official";
import {
  DESK_CACHE_WRITE_FACTOR,
  type DeskFenceReason,
  type DeskOutboundTarget,
  type DeskSaved,
  deskStepEstimateUsd,
  faqEntries,
  IMAGE_PROMPT_BYTES,
  personaText,
  requestBytes,
  withSignature,
} from "./desk-turn-helpers";

export {
  DESK_CACHE_WRITE_FACTOR,
  type DeskFenceReason,
  type DeskOutboundTarget,
  type DeskSaved,
  deskConfigBody,
  deskPersonaBody,
  deskStepEstimateUsd,
  freeSlots,
  IMAGE_PROMPT_BYTES,
  MAX_DESK_DEBOUNCE_MS,
  requestBytes,
};

const {
  credentials,
  deskTurns,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
  outsideCalendars,
  pluginInstallations,
  processes,
  sectors,
  workspaces,
} = schema;
type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;
type SectorRow = typeof sectors.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const DEFAULT_DESK_DEBOUNCE_MS = 1_500;
export const DESK_LEAD_FIELDS = ["name", "email", "phone", "company", "interest", "preferred_time"] as const;
const INTAKE_KEY = "intake";

const noNul = (v: string) => !v.includes("\0");
const text = (max: number, min = 1) =>
  z.string().trim().min(min).max(max).refine(noNul, { message: "must not contain NUL bytes" });

export interface DeskBindingInput {
  sectorId?: string | null;
  intakeProcessId?: string | null;
  outboundPersona?: T.DeskOutboundPersona | null;
  deskConfig?: T.DeskConfigInput;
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

async function checkDeskConfig(
  db: Db,
  workspaceId: string,
  raw: T.DeskConfigInput,
  now: Date,
  currentBases?: readonly T.DeskBaseGrant[],
  expectedFilterHashes?: Readonly<Record<string, string>>,
): Promise<T.DeskConfig> {
  const cfg = parsed(deskConfigBody, raw, "deskConfig");
  const bases = cfg.bases
    ? await captureDeskBaseGrants(db, workspaceId, cfg.bases, now, currentBases, expectedFilterHashes)
    : undefined;
  const calendarIds = cfg.calendarAvailability?.calendarIds ?? [];
  if (calendarIds.length) {
    const found = await db
      .select({ id: outsideCalendars.id })
      .from(outsideCalendars)
      .where(and(eq(outsideCalendars.workspaceId, workspaceId), inArray(outsideCalendars.id, calendarIds)));
    if (found.length !== calendarIds.length)
      throw badRequest("A granted calendar does not exist in this workspace", { field: "deskConfig" });
  }
  const fallbackCredIds = [
    ...new Set(
      (cfg.fallbackModels ?? [])
        .map((entry) => entry.credentialId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  if (fallbackCredIds.length) {
    const foundCreds = await db
      .select({ id: credentials.id })
      .from(credentials)
      .where(and(eq(credentials.workspaceId, workspaceId), inArray(credentials.id, fallbackCredIds)));
    if (foundCreds.length !== fallbackCredIds.length)
      throw badRequest("A fallback credential does not exist in this workspace", { field: "deskConfig" });
  }
  return bases !== undefined ? { ...cfg, bases } : (cfg as T.DeskConfig);
}

export async function resolveDeskBinding(
  db: Db,
  workspaceId: string,
  current: Pick<BridgeRow, "sectorId" | "intakeProcessId" | "deskConfig"> | null,
  input: DeskBindingInput,
  now = new Date(),
  expectedFilterHashes?: Readonly<Record<string, string>>,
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
      : sectorId === null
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
    patch.deskConfig = await checkDeskConfig(
      db,
      workspaceId,
      input.deskConfig,
      now,
      current?.deskConfig?.bases,
      expectedFilterHashes,
    );
  return patch;
}

export const deskDebounceMs = (b: Pick<BridgeRow, "deskConfig">) =>
  Math.min(
    Math.max(Math.trunc(b.deskConfig.debounceMs ?? DEFAULT_DESK_DEBOUNCE_MS), 0),
    MAX_DESK_DEBOUNCE_MS,
  );

export const autoReplyOn = (b: Pick<BridgeRow, "autoReplyEnabled">, c: Pick<ConvRow, "autoReplyOverride">) =>
  c.autoReplyOverride === "on" || (c.autoReplyOverride === "inherit" && b.autoReplyEnabled);

export const deskAutoReplies = (b: Pick<BridgeRow, "sectorId" | "enabled">) =>
  b.enabled && b.sectorId !== null;

export const deskModelOf = (
  b: Pick<BridgeRow, "deskConfig">,
  sector: Pick<SectorRow, "executionProfile">,
): string | null =>
  b.deskConfig.model ?? sector.executionProfile.fastModel ?? sector.executionProfile.model ?? null;

export interface DeskModel {
  provider: ModelProvider;
  model: string;
  test: boolean;
}

export interface DeskModelPort {
  resolve(input: {
    workspaceId: string;
    sectorId: string;
    model: string | null;
    credentialId?: string | null;
    expectedWorkspacePrimaryId?: string | null;
  }): Promise<DeskModel | { error: string }>;
}

export interface DeskRuntimePorts {
  faq: FaqCompilerPort;
  sectorBudget: SectorBudgetPort;
  model: DeskModelPort;
  clock?: DebounceClock;
}

const bound = new WeakMap<object, Partial<DeskRuntimePorts>>();

export function bindDeskRuntime(
  deps: Pick<AppDeps, "config">,
  ports: Partial<DeskRuntimePorts> | null,
): void {
  if (ports) bound.set(deps.config, ports);
  else bound.delete(deps.config);
}

const sectorModel = (deps: AppDeps): DeskModelPort => ({
  async resolve({ workspaceId, sectorId, model, credentialId, expectedWorkspacePrimaryId }) {
    const provider = await deps.runtime.providerForSector(
      workspaceId,
      sectorId,
      model,
      credentialId,
      expectedWorkspacePrimaryId,
    );
    if ("error" in provider) return { error: provider.error };
    return {
      provider,
      model: model ?? utilityModelFor(provider, DEFAULT_MODEL),
      test: provider.kind === "fake",
    };
  },
});

export function deskRuntimePortsOf(deps: AppDeps): DeskRuntimePorts {
  const b = bound.get(deps.config) ?? {};
  return {
    faq: b.faq ?? faqCompiler(deps),
    sectorBudget: b.sectorBudget ?? sectorBudget(deps.db),
    model: b.model ?? sectorModel(deps),
    clock: b.clock,
  };
}

const portsOf = deskRuntimePortsOf;

const PREFIX_CACHE_MAX = 256;
const prefixes = new Map<string, CompiledPrefix>();
const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

export async function compileDeskPrefix(
  deps: AppDeps,
  input: {
    workspaceId: string;
    sector: Pick<SectorRow, "id" | "name" | "description">;
    persona: T.DeskOutboundPersona | null;
    limit?: number;
  },
): Promise<CompiledPrefix> {
  const ports = portsOf(deps);
  const [faq, wsRows, policyPages] = await Promise.all([
    ports.faq.compileExternalFaqPackage({
      workspaceId: input.workspaceId,
      sectorId: input.sector.id,
    }),
    deps.db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, input.workspaceId)),
    publishablePolicyPages(deps, { workspaceId: input.workspaceId, sectorId: input.sector.id }),
  ]);
  const business = `${wsRows[0]?.name ?? "the business"} (${input.sector.name})`;
  const persona = personaText(input.persona);
  const policies = policyPages.map(formatPolicyEntry);
  const key = [
    input.workspaceId,
    input.sector.id,
    faq.hash,
    String(input.limit ?? ""),
    sha256(JSON.stringify([business, persona, policies])),
  ].join(":");
  const hit = prefixes.get(key);
  if (hit) return hit;
  const compiled = compilePrefix({ business, persona, faq: faqEntries(faq.text), policies }, input.limit);
  if (prefixes.size >= PREFIX_CACHE_MAX) {
    const oldest = prefixes.keys().next().value;
    if (oldest !== undefined) prefixes.delete(oldest);
  }
  prefixes.set(key, compiled);
  return compiled;
}

export function deskReserveStep(deps: AppDeps, snap: Snapshot, model: DeskModel): ReserveStep {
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

export interface Snapshot {
  workspaceId: string;
  bridgeId: string;
  version: number;
  epoch: number;
  sectorId: string;
  conversationId: string;
}

export class GrantRevoked extends Error {
  constructor() {
    super("The bridge's grant changed");
    this.name = "GrantRevoked";
  }
}

export const isGrantRevokedError = (err: unknown): err is GrantRevoked => err instanceof GrantRevoked;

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

export async function deskCatalogSearch(
  deps: AppDeps,
  snap: Snapshot,
  query: CatalogQuery,
  signal: AbortSignal,
): Promise<CatalogLookupResult> {
  try {
    return await deps.db.transaction(
      async (tx) => {
        const txDb = tx as unknown as Db;
        const bridge = await liveBridge(txDb, snap);
        return searchDeskCatalog({ ...deps, db: txDb }, bridge, snap, query, signal);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
    if (isGrantRevokedError(err)) return { status: "unavailable", items: [], reason: "grant_revoked" };
    if (err instanceof DeskCatalogUnavailableError) {
      return { status: "unavailable", items: [], reason: err.reason };
    }
    log.warn("desk.catalog_lookup_failed", {
      workspaceId: snap.workspaceId,
      bridgeId: snap.bridgeId,
      errorName: err instanceof Error ? err.name : "unknown",
    });
    return { status: "unavailable", items: [], reason: "lookup_failed" };
  }
}

export async function deskCalendarCheck(
  deps: AppDeps,
  snap: Snapshot,
  query: CalendarQuery,
  signal: AbortSignal,
): Promise<CalendarLookupResult> {
  try {
    const bridge = await liveBridge(deps.db, snap);
    return await checkDeskCalendarAvailability(deps, bridge, snap, query, signal);
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
    if (isGrantRevokedError(err)) return { status: "unavailable", slots: [], reason: "grant_revoked" };
    log.warn("desk.calendar_lookup_failed", {
      workspaceId: snap.workspaceId,
      bridgeId: snap.bridgeId,
      errorName: err instanceof Error ? err.name : "unknown",
    });
    return { status: "unavailable", slots: [], reason: "lookup_failed" };
  }
}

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

export async function deskToolsetFor(
  deps: AppDeps,
  bridge: Pick<BridgeRow, "deskConfig" | "intakeProcessId">,
  snap: Snapshot,
  opts?: { activeProcessIds?: ReadonlySet<string> },
): Promise<{ toolset: DeskToolset; processIds: ReadonlyMap<string, string> }> {
  const allowed = new Set(bridge.deskConfig.tools ?? []);
  const ports: DeskPorts = {};
  if (allowed.has("catalog_search") && (bridge.deskConfig.bases?.length ?? 0) > 0)
    ports.catalogSearch = (q, signal) => deskCatalogSearch(deps, snap, q, signal);
  if (allowed.has("calendar_check") && (bridge.deskConfig.calendarAvailability?.calendarIds.length ?? 0) > 0)
    ports.calendarCheck = (q, signal) => deskCalendarCheck(deps, snap, q, signal);
  const loadedProcess = allowed.has("trigger_sector_process")
    ? await intakeProcess(deps.db, snap, bridge.intakeProcessId)
    : null;
  const process = loadedProcess && !opts?.activeProcessIds?.has(loadedProcess.id) ? loadedProcess : null;
  const toolset = new DeskToolset({
    ports,
    leadFields: allowed.has("save_lead_field") ? DESK_LEAD_FIELDS : [],
    processes: process
      ? [{ key: INTAKE_KEY, description: [process.name, process.description].filter(Boolean).join(": ") }]
      : [],
  });
  return { toolset, processIds: new Map(process ? [[INTAKE_KEY, process.id]] : []) };
}

export interface DeskTurnCommitFence {
  turnId: string;
  claimToken: string;
  claimedSeq: number;
  automationGeneration: number;
  quietMs: number;
  attempt?: Omit<RecordDeskTurnAttemptInput, "workspaceId" | "turnId" | "attemptNo">;
}

class DuplicateBatch extends Error {}

export async function saveDeskOutcome(
  deps: AppDeps,
  input: {
    snap: Snapshot;
    out: DeskOutboundTarget;
    batch: readonly (Pick<MsgRow, "id" | "createdAt" | "senderId"> & { inboundSeq?: number | null })[];
    result: Pick<DeskTurnResult, "outcome" | "leadFields" | "consult">;
    processIds: ReadonlyMap<string, string>;
    signal?: AbortSignal;
    turn?: DeskTurnCommitFence;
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
      const txDb = tx as unknown as Db;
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
      if (b.provider === "plugin_adapter") {
        if (!b.pluginInstallationId) return fenced("bridge_paused");
        const [plugin] = await tx
          .select({
            status: pluginInstallations.status,
            uninstalledAt: pluginInstallations.uninstalledAt,
            grantedScopes: pluginInstallations.grantedScopes,
            manifestJson: pluginInstallations.manifestJson,
          })
          .from(pluginInstallations)
          .where(
            and(
              eq(pluginInstallations.workspaceId, snap.workspaceId),
              eq(pluginInstallations.id, b.pluginInstallationId),
            ),
          )
          .for("share");
        if (
          plugin?.status !== "active" ||
          plugin.uninstalledAt !== null ||
          !plugin.grantedScopes.includes("desk:bridge") ||
          !plugin.manifestJson.deskAdapter
        ) {
          return fenced("bridge_paused");
        }
      }
      const [c] = await tx
        .select()
        .from(convs)
        .where(and(eq(convs.workspaceId, snap.workspaceId), eq(convs.id, snap.conversationId)))
        .for("no key update");
      if (!c || c.bridgeId !== b.id || c.destinationEpoch !== snap.epoch)
        return fenced("conversation_deleted");

      let lockedTurnRow: typeof deskTurns.$inferSelect | null = null;
      if (input.turn) {
        const [lockedTurn] = await tx
          .select()
          .from(deskTurns)
          .where(eq(deskTurns.id, input.turn.turnId))
          .for("update");
        const [turnClock] = lockedTurn
          ? await tx
              .select({
                leaseLive: sql<boolean>`(${deskTurns.leaseUntil} is not null and ${deskTurns.leaseUntil} > clock_timestamp())`,
                beforeMaxWait: sql<boolean>`clock_timestamp() < ${deskTurns.maxWaitAt}`,
                deadlineExpired: sql<boolean>`clock_timestamp() >= ${deskTurns.autoReplyDeadlineAt}`,
              })
              .from(deskTurns)
              .where(eq(deskTurns.id, lockedTurn.id))
          : [];
        if (c.automationGeneration !== input.turn.automationGeneration) {
          return fenced("turn_canceled");
        }
        if (lockedTurn?.status === "canceled") {
          return fenced("turn_canceled");
        }
        if (
          lockedTurn?.status !== "running" ||
          lockedTurn.claimToken !== input.turn.claimToken ||
          !turnClock?.leaseLive
        ) {
          return fenced("ownership_lost");
        }
        lockedTurnRow = lockedTurn;
        const [already] = await tx
          .select({ id: msgs.id })
          .from(msgs)
          .where(and(eq(msgs.conversationId, c.id), eq(msgs.runId, key)))
          .limit(1);
        if (already) {
          await tx
            .update(deskTurns)
            .set({
              status: "done",
              outcomeKind: deskTurnOutcomeKind(result.outcome),
              batchKey: key,
              claimToken: null,
              leaseUntil: null,
              updatedAt: sql`clock_timestamp()`,
            })
            .where(eq(deskTurns.id, lockedTurnRow.id));
          if (input.turn.attempt) {
            await recordDeskTurnAttempt(txDb, {
              workspaceId: snap.workspaceId,
              turnId: lockedTurnRow.id,
              attemptNo: lockedTurnRow.attempts,
              ...input.turn.attempt,
            });
          }
          const followUp =
            lockedTurnRow.wantedSeq > input.turn.claimedSeq
              ? await spawnFollowUpTurnInTx(
                  txDb,
                  lockedTurnRow,
                  input.turn.quietMs,
                  undefined,
                  resolveDeskAutoReplyDeadlineMs(b, getDeskTurnLimits().autoReplyDeadlineMs),
                )
              : null;
          return { kind: "duplicate", ...(followUp ? { followUpTurnId: followUp.id } : {}) };
        }
        if (input.signal?.aborted) return fenced("turn_canceled");
        if (!autoReplyOn(b, c)) return fenced("auto_reply_disabled");
        if (c.status === "resolved") return fenced("turn_canceled");
        if (await hasPendingFromMeReconciliationInTx(txDb, c.id)) return fenced("superseded");
        if (turnClock.deadlineExpired && result.outcome.kind !== "configuration_error") {
          return fenced("deadline_exceeded");
        }
        if (lockedTurn.wantedSeq > input.turn.claimedSeq && turnClock.beforeMaxWait) {
          return fenced("superseded");
        }
      } else {
        const [already] = await tx
          .select({ id: msgs.id })
          .from(msgs)
          .where(and(eq(msgs.conversationId, c.id), eq(msgs.runId, key)))
          .limit(1);
        if (already) return { kind: "duplicate" };
        if (input.signal?.aborted) return fenced("turn_canceled");
        if (!autoReplyOn(b, c)) return fenced("auto_reply_disabled");
        if (c.status === "resolved") return fenced("turn_canceled");
        const eligibleInbound = or(isNull(msgs.admissionStatus), eq(msgs.admissionStatus, "eligible"));
        const [newer] = await tx
          .select({ id: msgs.id })
          .from(msgs)
          .where(
            typeof last.inboundSeq === "number"
              ? and(
                  eq(msgs.conversationId, c.id),
                  eq(msgs.direction, "inbound"),
                  eligibleInbound,
                  gt(msgs.inboundSeq, last.inboundSeq),
                )
              : and(
                  eq(msgs.conversationId, c.id),
                  eq(msgs.direction, "inbound"),
                  eligibleInbound,
                  gte(msgs.createdAt, last.createdAt),
                  notInArray(msgs.id, batchIds),
                ),
          )
          .limit(1);
        if (newer) return fenced("superseded");
      }

      if (result.outcome.kind === "triggered_process" && !input.processIds.has(result.outcome.process))
        return fenced("bridge_config_changed");

      const o = result.outcome;
      const keepAutoReply =
        o.kind === "configuration_error" || (o.kind === "handoff" && o.reason === "budget");
      let eventBatchIds = batchIds;
      if (
        input.turn &&
        lockedTurnRow &&
        lockedTurnRow.wantedSeq > input.turn.claimedSeq &&
        (o.kind === "handoff" || o.kind === "gap") &&
        !keepAutoReply
      ) {
        const allEligible = await tx
          .select({ id: msgs.id })
          .from(msgs)
          .where(
            and(
              eq(msgs.workspaceId, snap.workspaceId),
              eq(msgs.conversationId, c.id),
              eq(msgs.direction, "inbound"),
              eq(msgs.admissionStatus, "eligible"),
              gte(msgs.inboundSeq, lockedTurnRow.firstInboundSeq),
              lte(msgs.inboundSeq, lockedTurnRow.wantedSeq),
            ),
          )
          .orderBy(asc(msgs.inboundSeq), asc(msgs.id));
        if (allEligible.length > 0) eventBatchIds = allEligible.map((m) => m.id);
      }

      const eventIds = await insertOutcomeEvents(tx, {
        snap,
        key,
        batchIds: eventBatchIds,
        result,
        processIds: input.processIds,
        turnId: lockedTurnRow?.id ?? null,
      });
      const pausesAutoReply = (o.kind === "handoff" && o.reason !== "budget") || o.kind === "gap";
      const now = deps.now();
      const reply = deskOutcomeReply(o, b.deskConfig);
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
              expectedAutomationGeneration: c.automationGeneration,
              ...(pausesAutoReply ? { isClosingReply: true, closingBatchKey: key } : {}),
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
            .set({
              bindingRevision: b.version,
              lastMessageAt: now,
              lastMessagePreview: msg.body.slice(0, 160),
              updatedAt: now,
            })
            .where(eq(convs.id, c.id));
      }
      await applyDeskOutcomePauseInTx(txDb, {
        workspaceId: snap.workspaceId,
        conversation: c,
        bridge: b,
        pausesAutoReply,
        outcomeKind: o.kind,
        hasMessage: Boolean(messageId),
        now,
      });
      if (Object.keys(result.leadFields).length > 0) {
        await recordLeadFieldsAsFactsInTx(txDb, {
          workspaceId: c.workspaceId,
          bridgeId: c.bridgeId,
          conversationId: c.id,
          destinationEpoch: c.destinationEpoch,
          fields: result.leadFields,
          sourceMessageId: last.id,
          sourceTurnId: lockedTurnRow?.id ?? null,
        });
      }
      if (reply && messageId) {
        await recordOutboundAskedQuestionsInTx(txDb, {
          workspaceId: c.workspaceId,
          bridgeId: c.bridgeId,
          conversationId: c.id,
          destinationEpoch: c.destinationEpoch,
          body: reply,
          sourceMessageId: messageId,
          sourceTurnId: lockedTurnRow?.id ?? null,
        });
      }

      let followUpTurnId: string | undefined;
      if (input.turn && lockedTurnRow) {
        const finalStatus =
          o.kind === "configuration_error"
            ? "waiting_config"
            : o.kind === "handoff" || o.kind === "gap"
              ? "escalated"
              : "done";
        await tx
          .update(deskTurns)
          .set({
            status: finalStatus,
            outcomeKind: deskTurnOutcomeKind(o),
            batchKey: key,
            lastErrorCode: o.kind === "configuration_error" ? o.code : null,
            claimToken: null,
            leaseUntil: null,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(deskTurns.id, lockedTurnRow.id));
        if (input.turn.attempt) {
          await recordDeskTurnAttempt(txDb, {
            workspaceId: snap.workspaceId,
            turnId: lockedTurnRow.id,
            attemptNo: lockedTurnRow.attempts,
            ...input.turn.attempt,
          });
        }
        if (
          (finalStatus === "done" || (finalStatus === "escalated" && keepAutoReply)) &&
          lockedTurnRow.wantedSeq > input.turn.claimedSeq
        ) {
          const followUp = await spawnFollowUpTurnInTx(
            txDb,
            lockedTurnRow,
            input.turn.quietMs,
            undefined,
            resolveDeskAutoReplyDeadlineMs(b, getDeskTurnLimits().autoReplyDeadlineMs),
          );
          if (followUp) followUpTurnId = followUp.id;
        }
      }
      return { kind: "saved", messageId, eventIds, ...(followUpTurnId ? { followUpTurnId } : {}) };
    });
  } catch (err) {
    if (err instanceof DuplicateBatch) return { kind: "duplicate" };
    throw err;
  }
}

async function insertOutcomeEvents(
  tx: Tx,
  input: {
    snap: Snapshot;
    key: string;
    batchIds: string[];
    result: Pick<DeskTurnResult, "outcome" | "leadFields" | "consult">;
    processIds: ReadonlyMap<string, string>;
    turnId?: string | null;
    signal?: AbortSignal;
  },
): Promise<string[]> {
  const { snap, key, result } = input;
  const base = {
    workspaceId: snap.workspaceId,
    sectorId: snap.sectorId,
    subjectKind: "desk_conversation",
    subjectId: snap.conversationId,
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
    if (processId) {
      const turnId = input.turnId ?? null;
      const intent = await createDeskIntentInTx(tx as unknown as Db, {
        workspaceId: snap.workspaceId,
        sectorId: snap.sectorId,
        bridgeId: snap.bridgeId,
        conversationId: snap.conversationId,
        turnId,
        processId,
        destinationEpoch: snap.epoch,
        bindingRevision: snap.version,
        summary: o.summary,
        fields: o.fields,
      });
      events.push({
        ...base,
        type: "desk.process_requested",
        dedupeKey: `${key}:process`,
        payload: {
          ...meta,
          intentId: intent.id,
          turnId,
          destinationEpoch: snap.epoch,
          bindingRevision: snap.version,
          bridgeVersion: snap.version,
          processId,
          summary: o.summary,
          fields: o.fields,
          leadFields,
        },
      });
    }
  } else if (o.kind === "configuration_error") {
    events.push({
      ...base,
      type: "desk.configuration_error",
      dedupeKey: `${key}:config_error`,
      payload: {
        ...meta,
        state: o.state,
        code: o.code,
        summary: o.summary,
        tokens: o.tokens,
        limit: o.limit,
      },
    });
  }
  events.push(
    ...deskConsultAndNoReplyEvents({
      base,
      meta,
      key,
      turnId: input.turnId ?? null,
      result,
    }),
  );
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
    if (id === null) {
      if (ev.type === "desk.configuration_error") continue;
      throw new DuplicateBatch();
    }
    ids.push(id);
  }
  return ids;
}

export async function deskKnownLeadFields(db: Db, snap: Snapshot): Promise<Record<string, string>> {
  return loadDeskKnownLeadFields(db, {
    workspaceId: snap.workspaceId,
    conversationId: snap.conversationId,
  });
}

export interface DeskTurnHooks {
  admit(bridge: BridgeRow, conv: ConvRow): Promise<Omit<DeskOutboundTarget, "sectorName"> | null>;
  ingestMedia?(bridge: BridgeRow, conv: ConvRow, messageId: string, signal: AbortSignal): Promise<void>;
  dispatch(messageId: string): Promise<void>;
}

export function cancelDeskBridgeTurns(deps: Pick<AppDeps, "config">, bridgeId: string, reason: string): void {
  getDeskWorkerLifecycle()?.cancelBridge(deps, bridgeId, reason);
}

export function cancelDeskConversationTurns(
  deps: Pick<AppDeps, "config">,
  bridgeId: string,
  epoch: number,
  conversationId: string,
  reason: string,
): void {
  getDeskWorkerLifecycle()?.cancelConversation(deps, bridgeId, epoch, conversationId, reason);
}

export async function deskRuntimeIdle(deps: Pick<AppDeps, "config">): Promise<void> {
  await getDeskWorkerLifecycle()?.idle(deps);
}

export async function stopDeskRuntime(deps: Pick<AppDeps, "config">): Promise<void> {
  await getDeskWorkerLifecycle()?.stop(deps);
}

export function resetDeskRuntimeForTest(deps: Pick<AppDeps, "config">): void {
  getDeskWorkerLifecycle()?.reset(deps);
  prefixes.clear();
}
