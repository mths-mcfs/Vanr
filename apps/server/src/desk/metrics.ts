import type * as T from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, eq, gte, inArray, or, sql } from "drizzle-orm";
import type { WorkspaceMember } from "../context";
import { WORKSPACE_PRIMARY_CREDENTIAL_KEY } from "../models";
import { attachDeskBridgeFilterDrift } from "./catalog-projection";
import { DESK_TEAM_CONSULT_REQUESTED } from "./consult";
import { DESK_EFFECT_APPROVAL_SUBKIND } from "./effects-policy";
import { PLATFORM_LABEL, WORKSPACE_PRIMARY_LABEL } from "./health-queries";

const {
  credentials,
  decisionItems,
  deskCredentialHealth,
  deskIntents,
  deskTurnAttempts,
  deskTurns,
  domainEvents,
  externalBridges,
  externalMessages,
  sectorMembers,
  sectors,
  workspaces,
} = schema;

const DEFAULT_WINDOW_HOURS = 24;
const MIN_WINDOW_HOURS = 1;
const MAX_WINDOW_HOURS = 720;

const emptyTurns = (): T.DeskHealthTurnCounts => ({
  pending: 0,
  running: 0,
  waitingProvider: 0,
  waitingConfig: 0,
  done: 0,
  escalated: 0,
  canceled: 0,
});

const emptyDeliveries = (): T.DeskHealthDeliveryCounts => ({
  sent: 0,
  delivered: 0,
  read: 0,
  failed: 0,
  ambiguous: 0,
});

const emptyQuality = (): T.DeskHealthQualityCounts => ({
  repeatedQuestionDetected: 0,
  repeatedQuestionResolved: 0,
  noReply: 0,
  consultTeam: 0,
  intentsRejected: 0,
  intentsFailed: 0,
  pendingEffectApprovals: 0,
  driftedCatalogBridges: 0,
});

function addTurns(target: T.DeskHealthTurnCounts, src: T.DeskHealthTurnCounts): void {
  target.pending += src.pending;
  target.running += src.running;
  target.waitingProvider += src.waitingProvider;
  target.waitingConfig += src.waitingConfig;
  target.done += src.done;
  target.escalated += src.escalated;
  target.canceled += src.canceled;
}

function addDeliveries(target: T.DeskHealthDeliveryCounts, src: T.DeskHealthDeliveryCounts): void {
  target.sent += src.sent;
  target.delivered += src.delivered;
  target.read += src.read;
  target.failed += src.failed;
  target.ambiguous += src.ambiguous;
}

function addQuality(target: T.DeskHealthQualityCounts, src: T.DeskHealthQualityCounts): void {
  target.repeatedQuestionDetected += src.repeatedQuestionDetected;
  target.repeatedQuestionResolved += src.repeatedQuestionResolved;
  target.noReply += src.noReply;
  target.consultTeam += src.consultTeam;
  target.intentsRejected += src.intentsRejected;
  target.intentsFailed += src.intentsFailed;
  target.pendingEffectApprovals += src.pendingEffectApprovals;
  target.driftedCatalogBridges += src.driftedCatalogBridges;
}

function clampWindowHours(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_WINDOW_HOURS;
  return Math.min(Math.max(Math.trunc(raw), MIN_WINDOW_HOURS), MAX_WINDOW_HOURS);
}

function emptySummary(now: Date, windowHours: number, windowStart: Date): T.DeskHealthSummary {
  return {
    generatedAt: now.toISOString(),
    windowHours,
    windowStart: windowStart.toISOString(),
    openIncidents: 0,
    credentials: [],
    turns: emptyTurns(),
    deliveries: emptyDeliveries(),
    quality: emptyQuality(),
    driftedCatalogBridges: 0,
    pendingEffectApprovals: 0,
    sectors: [],
  };
}

function credentialLabelFor(
  key: string,
  credentialId: string | null,
  labelsById: ReadonlyMap<string, string>,
): string {
  if (key === WORKSPACE_PRIMARY_CREDENTIAL_KEY) return WORKSPACE_PRIMARY_LABEL;
  if (key.startsWith("platform:")) return PLATFORM_LABEL;
  if (credentialId && labelsById.has(credentialId)) return labelsById.get(credentialId) as string;
  const suffix = key.startsWith("cred:") ? key.slice(5) : key;
  return labelsById.get(suffix) ?? suffix;
}

function buildBridgeDriftStub(row: typeof externalBridges.$inferSelect): T.DeskBridge {
  return {
    id: row.id,
    platform: row.platform,
    provider: row.provider,
    label: row.label,
    mailConnectionId: row.mailConnectionId,
    pluginInstallationId: row.pluginInstallationId,
    baseUrl: row.baseUrl,
    accountRef: row.accountRef,
    audienceMode: row.audienceMode,
    allowlist: row.allowlistJson,
    blocklist: row.blocklistJson,
    autoReplyEnabled: row.autoReplyEnabled,
    enabled: row.enabled,
    sectorId: row.sectorId,
    intakeProcessId: row.intakeProcessId,
    outboundPersona: row.outboundPersona,
    deskConfig: row.deskConfig,
    destinationEpoch: row.destinationEpoch,
    version: row.version,
    webhookUrl: "",
    webhookSecretConfigured: true,
    verifyTokenConfigured: false,
    apiTokenConfigured: true,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function getDeskHealthSummary(
  deps: { db: Db; now: () => Date },
  me: Pick<WorkspaceMember, "workspaceId" | "userId" | "role">,
  query: T.DeskHealthWindowQuery = {},
): Promise<T.DeskHealthSummary> {
  const now = deps.now();
  const windowHours = clampWindowHours(query.windowHours);
  const windowStart = new Date(now.getTime() - windowHours * 3_600_000);
  const isAdmin = can(me.role, "configure");

  const allowedSectorIds = new Set<string>();
  if (!isAdmin) {
    const memberSectors = await deps.db
      .select({ sectorId: sectorMembers.sectorId })
      .from(sectorMembers)
      .where(and(eq(sectorMembers.workspaceId, me.workspaceId), eq(sectorMembers.userId, me.userId)));
    for (const row of memberSectors) allowedSectorIds.add(row.sectorId);
    if (allowedSectorIds.size === 0) return emptySummary(now, windowHours, windowStart);
    if (query.sectorId && !allowedSectorIds.has(query.sectorId)) {
      return emptySummary(now, windowHours, windowStart);
    }
  }

  const sectorWhere = [eq(sectors.workspaceId, me.workspaceId)];
  if (!isAdmin) sectorWhere.push(inArray(sectors.id, [...allowedSectorIds]));
  if (query.sectorId) sectorWhere.push(eq(sectors.id, query.sectorId));

  const bridgeWhere = [eq(externalBridges.workspaceId, me.workspaceId)];
  if (!isAdmin) bridgeWhere.push(inArray(externalBridges.sectorId, [...allowedSectorIds]));
  if (query.sectorId) bridgeWhere.push(eq(externalBridges.sectorId, query.sectorId));
  if (query.bridgeId) bridgeWhere.push(eq(externalBridges.id, query.bridgeId));

  const [wsRowList, sectorRows, bridgeRows] = await Promise.all([
    deps.db
      .select({ primaryCredentialId: workspaces.primaryCredentialId })
      .from(workspaces)
      .where(eq(workspaces.id, me.workspaceId))
      .limit(1),
    deps.db
      .select({
        id: sectors.id,
        name: sectors.name,
        executionProfile: sectors.executionProfile,
      })
      .from(sectors)
      .where(and(...sectorWhere))
      .orderBy(asc(sectors.name), asc(sectors.id)),
    deps.db
      .select()
      .from(externalBridges)
      .where(and(...bridgeWhere))
      .orderBy(asc(externalBridges.label), asc(externalBridges.id)),
  ]);

  if (query.bridgeId && bridgeRows.length === 0) return emptySummary(now, windowHours, windowStart);

  const primaryCredentialId = wsRowList[0]?.primaryCredentialId ?? null;
  const visibleBridgeIds = bridgeRows.map((b) => b.id);
  const sectorMap = new Map(sectorRows.map((s) => [s.id, s]));

  const visibleSectorIdsForCreds = new Set<string>();
  if (query.bridgeId) {
    for (const b of bridgeRows) if (b.sectorId) visibleSectorIdsForCreds.add(b.sectorId);
  } else {
    for (const s of sectorRows) visibleSectorIdsForCreds.add(s.id);
  }

  const sectorCredKeys = new Map<string, Set<string>>();
  const sectorUsesPlatform = new Set<string>();
  const allReferencedCredKeys = new Set<string>();
  const allReferencedCredIds = new Set<string>();
  const addSectorKey = (sid: string, key: string, credId?: string | null) => {
    const set = sectorCredKeys.get(sid) ?? new Set<string>();
    set.add(key);
    sectorCredKeys.set(sid, set);
    allReferencedCredKeys.add(key);
    if (credId) allReferencedCredIds.add(credId);
  };

  for (const s of sectorRows) {
    if (!visibleSectorIdsForCreds.has(s.id)) continue;
    const pinnedId = s.executionProfile.credentialId ?? null;
    if (pinnedId) {
      addSectorKey(s.id, `cred:${pinnedId}`, pinnedId);
    } else if (primaryCredentialId) {
      addSectorKey(s.id, `cred:${primaryCredentialId}`, primaryCredentialId);
      addSectorKey(s.id, WORKSPACE_PRIMARY_CREDENTIAL_KEY);
    } else {
      addSectorKey(s.id, WORKSPACE_PRIMARY_CREDENTIAL_KEY);
      sectorUsesPlatform.add(s.id);
    }
  }
  for (const b of bridgeRows) {
    if (!b.sectorId) continue;
    for (const fb of b.deskConfig.fallbackModels ?? []) {
      if (fb.credentialId) addSectorKey(b.sectorId, `cred:${fb.credentialId}`, fb.credentialId);
    }
  }

  const healthRows = await deps.db
    .select()
    .from(deskCredentialHealth)
    .where(eq(deskCredentialHealth.workspaceId, me.workspaceId))
    .orderBy(asc(deskCredentialHealth.credentialKey));

  const visibleHealthRows = healthRows.filter((row) => {
    if (isAdmin && !query.sectorId && !query.bridgeId) return true;
    if (allReferencedCredKeys.has(row.credentialKey)) return true;
    if (row.credentialKey.startsWith("platform:") && sectorUsesPlatform.size > 0) return true;
    return false;
  });

  const credIdsToLabel = new Set<string>(allReferencedCredIds);
  for (const row of visibleHealthRows) {
    if (row.credentialId) credIdsToLabel.add(row.credentialId);
    else if (row.credentialKey.startsWith("cred:")) credIdsToLabel.add(row.credentialKey.slice(5));
  }
  const labelRows =
    credIdsToLabel.size > 0
      ? await deps.db
          .select({ id: credentials.id, label: credentials.label })
          .from(credentials)
          .where(
            and(eq(credentials.workspaceId, me.workspaceId), inArray(credentials.id, [...credIdsToLabel])),
          )
      : [];
  const labelsById = new Map(labelRows.map((r) => [r.id, r.label]));

  const toCredSummary = (row: typeof deskCredentialHealth.$inferSelect): T.DeskHealthCredentialSummary => ({
    credentialKey: row.credentialKey,
    label: credentialLabelFor(row.credentialKey, row.credentialId, labelsById),
    state: row.state,
    consecutiveFailures: row.consecutiveFailures,
    lastErrorCode: row.lastErrorCode,
    lastErrorStatus: row.lastErrorStatus,
    incidentId: row.incidentId,
    openedAt: row.openedAt ? row.openedAt.toISOString() : null,
    cooldownUntil: row.cooldownUntil ? row.cooldownUntil.toISOString() : null,
    recoveredAt: row.recoveredAt ? row.recoveredAt.toISOString() : null,
  });

  const visibleCredentials = visibleHealthRows.map(toCredSummary);
  const hydratedBridges =
    bridgeRows.length > 0
      ? await attachDeskBridgeFilterDrift(deps.db, me.workspaceId, bridgeRows.map(buildBridgeDriftStub))
      : [];

  const bridgeSummaries = new Map<string, T.DeskHealthBridgeSummary>();
  for (const b of hydratedBridges) {
    const driftedViewIds = [...new Set((b.deskConfig?.bases ?? []).flatMap((g) => g.driftedViewIds ?? []))];
    const quality = emptyQuality();
    if (b.viewFilterDrifted) quality.driftedCatalogBridges = 1;
    bridgeSummaries.set(b.id, {
      bridgeId: b.id,
      label: b.label,
      platform: b.platform,
      provider: b.provider,
      sectorId: b.sectorId ?? null,
      sectorName: b.sectorId ? (sectorMap.get(b.sectorId)?.name ?? null) : null,
      enabled: b.enabled,
      autoReplyEnabled: b.autoReplyEnabled,
      viewFilterDrifted: Boolean(b.viewFilterDrifted),
      driftedViewIds,
      turns: emptyTurns(),
      deliveries: emptyDeliveries(),
      quality,
    });
  }

  if (visibleBridgeIds.length > 0) {
    const [turnRows, attemptRows, deliveryRows, consultRows, intentRows, approvalRows] = await Promise.all([
      deps.db
        .select({
          bridgeId: deskTurns.bridgeId,
          status: deskTurns.status,
          outcomeKind: deskTurns.outcomeKind,
          count: sql<number>`count(*)::int`,
        })
        .from(deskTurns)
        .where(
          and(
            eq(deskTurns.workspaceId, me.workspaceId),
            inArray(deskTurns.bridgeId, visibleBridgeIds),
            or(
              inArray(deskTurns.status, ["pending", "running", "waiting_provider", "waiting_config"]),
              gte(deskTurns.updatedAt, windowStart),
            ),
            !isAdmin ? inArray(deskTurns.sectorId, [...allowedSectorIds]) : undefined,
          ),
        )
        .groupBy(deskTurns.bridgeId, deskTurns.status, deskTurns.outcomeKind),
      deps.db
        .select({
          bridgeId: deskTurns.bridgeId,
          detected: sql<number>`count(*) filter (where ${deskTurnAttempts.metaJson}->'repeatedQuestion'->>'detected' = 'true')::int`,
          resolved: sql<number>`count(*) filter (where ${deskTurnAttempts.metaJson}->'repeatedQuestion'->>'resolved' = 'true')::int`,
        })
        .from(deskTurnAttempts)
        .innerJoin(deskTurns, eq(deskTurns.id, deskTurnAttempts.turnId))
        .where(
          and(
            eq(deskTurnAttempts.workspaceId, me.workspaceId),
            inArray(deskTurns.bridgeId, visibleBridgeIds),
            gte(deskTurnAttempts.createdAt, windowStart),
            !isAdmin ? inArray(deskTurns.sectorId, [...allowedSectorIds]) : undefined,
          ),
        )
        .groupBy(deskTurns.bridgeId),
      deps.db
        .select({
          bridgeId: externalMessages.bridgeId,
          status: externalMessages.deliveryStatus,
          count: sql<number>`count(*)::int`,
        })
        .from(externalMessages)
        .where(
          and(
            eq(externalMessages.workspaceId, me.workspaceId),
            eq(externalMessages.direction, "outbound"),
            inArray(externalMessages.bridgeId, visibleBridgeIds),
            inArray(externalMessages.deliveryStatus, ["sent", "delivered", "read", "failed", "ambiguous"]),
            gte(externalMessages.updatedAt, windowStart),
          ),
        )
        .groupBy(externalMessages.bridgeId, externalMessages.deliveryStatus),
      deps.db
        .select({
          bridgeId: sql<string>`${domainEvents.payload}->>'bridgeId'`,
          count: sql<number>`count(*)::int`,
        })
        .from(domainEvents)
        .where(
          and(
            eq(domainEvents.workspaceId, me.workspaceId),
            eq(domainEvents.type, DESK_TEAM_CONSULT_REQUESTED),
            gte(domainEvents.occurredAt, windowStart),
            inArray(sql`${domainEvents.payload}->>'bridgeId'`, visibleBridgeIds),
            !isAdmin ? inArray(domainEvents.sectorId, [...allowedSectorIds]) : undefined,
          ),
        )
        .groupBy(sql`${domainEvents.payload}->>'bridgeId'`),
      deps.db
        .select({
          bridgeId: deskIntents.bridgeId,
          status: deskIntents.status,
          count: sql<number>`count(*)::int`,
        })
        .from(deskIntents)
        .where(
          and(
            eq(deskIntents.workspaceId, me.workspaceId),
            inArray(deskIntents.bridgeId, visibleBridgeIds),
            inArray(deskIntents.status, ["rejected", "failed"]),
            gte(deskIntents.updatedAt, windowStart),
            !isAdmin ? inArray(deskIntents.sectorId, [...allowedSectorIds]) : undefined,
          ),
        )
        .groupBy(deskIntents.bridgeId, deskIntents.status),
      deps.db
        .select({
          bridgeId: sql<string>`${decisionItems.payload}->>'bridgeId'`,
          count: sql<number>`count(*)::int`,
        })
        .from(decisionItems)
        .where(
          and(
            eq(decisionItems.workspaceId, me.workspaceId),
            eq(decisionItems.status, "pending"),
            eq(decisionItems.kind, "desk_handoff"),
            sql`${decisionItems.payload}->>'subKind' = ${DESK_EFFECT_APPROVAL_SUBKIND}`,
            inArray(sql`${decisionItems.payload}->>'bridgeId'`, visibleBridgeIds),
            !isAdmin ? inArray(decisionItems.sectorId, [...allowedSectorIds]) : undefined,
          ),
        )
        .groupBy(sql`${decisionItems.payload}->>'bridgeId'`),
    ]);

    for (const row of turnRows) {
      const target = bridgeSummaries.get(row.bridgeId);
      if (!target) continue;
      const n = Number(row.count);
      if (row.status === "pending") target.turns.pending += n;
      else if (row.status === "running") target.turns.running += n;
      else if (row.status === "waiting_provider") target.turns.waitingProvider += n;
      else if (row.status === "waiting_config") target.turns.waitingConfig += n;
      else if (row.status === "done") target.turns.done += n;
      else if (row.status === "escalated") target.turns.escalated += n;
      else if (row.status === "canceled") target.turns.canceled += n;
      if (row.outcomeKind?.startsWith("no_reply:")) target.quality.noReply += n;
    }

    for (const row of attemptRows) {
      const target = bridgeSummaries.get(row.bridgeId);
      if (!target) continue;
      target.quality.repeatedQuestionDetected += Number(row.detected);
      target.quality.repeatedQuestionResolved += Number(row.resolved);
    }

    for (const row of deliveryRows) {
      const target = bridgeSummaries.get(row.bridgeId);
      if (!target) continue;
      const n = Number(row.count);
      if (row.status === "sent") target.deliveries.sent += n;
      else if (row.status === "delivered") target.deliveries.delivered += n;
      else if (row.status === "read") target.deliveries.read += n;
      else if (row.status === "failed") target.deliveries.failed += n;
      else if (row.status === "ambiguous") target.deliveries.ambiguous += n;
    }

    for (const row of consultRows) {
      const target = bridgeSummaries.get(row.bridgeId);
      if (target) target.quality.consultTeam += Number(row.count);
    }

    for (const row of intentRows) {
      const target = bridgeSummaries.get(row.bridgeId);
      if (!target) continue;
      const n = Number(row.count);
      if (row.status === "rejected") target.quality.intentsRejected += n;
      else if (row.status === "failed") target.quality.intentsFailed += n;
    }

    for (const row of approvalRows) {
      const target = bridgeSummaries.get(row.bridgeId);
      if (target) target.quality.pendingEffectApprovals += Number(row.count);
    }
  }

  const sectorBuckets = new Map<string, T.DeskHealthSectorSummary>();
  const ensureBucket = (sid: string | null, name: string): T.DeskHealthSectorSummary => {
    const key = sid ?? "__unbound__";
    let bucket = sectorBuckets.get(key);
    if (!bucket) {
      const creds = sid
        ? visibleHealthRows
            .filter(
              (row) =>
                sectorCredKeys.get(sid)?.has(row.credentialKey) ||
                (row.credentialKey.startsWith("platform:") && sectorUsesPlatform.has(sid)),
            )
            .map(toCredSummary)
        : [];
      bucket = {
        sectorId: sid,
        sectorName: name,
        bridgeCount: 0,
        openIncidents: creds.filter((c) => c.state !== "healthy").length,
        credentials: creds,
        turns: emptyTurns(),
        deliveries: emptyDeliveries(),
        quality: emptyQuality(),
        bridges: [],
      };
      sectorBuckets.set(key, bucket);
    }
    return bucket;
  };

  for (const s of sectorRows) {
    if (query.bridgeId && !visibleSectorIdsForCreds.has(s.id)) continue;
    if (isAdmin && !query.sectorId && !query.bridgeId) ensureBucket(s.id, s.name);
    else if (visibleSectorIdsForCreds.has(s.id)) ensureBucket(s.id, s.name);
  }

  const totalTurns = emptyTurns();
  const totalDeliveries = emptyDeliveries();
  const totalQuality = emptyQuality();
  for (const b of bridgeSummaries.values()) {
    const bucket = ensureBucket(b.sectorId, b.sectorName ?? "Unbound");
    bucket.bridges.push(b);
    bucket.bridgeCount += 1;
    addTurns(bucket.turns, b.turns);
    addDeliveries(bucket.deliveries, b.deliveries);
    addQuality(bucket.quality, b.quality);
    addTurns(totalTurns, b.turns);
    addDeliveries(totalDeliveries, b.deliveries);
    addQuality(totalQuality, b.quality);
  }

  const sortedSectors = [...sectorBuckets.values()].sort((a, b) => {
    if (a.sectorId === null && b.sectorId !== null) return 1;
    if (a.sectorId !== null && b.sectorId === null) return -1;
    return a.sectorName.localeCompare(b.sectorName);
  });

  return {
    generatedAt: now.toISOString(),
    windowHours,
    windowStart: windowStart.toISOString(),
    openIncidents: visibleCredentials.filter((c) => c.state !== "healthy").length,
    credentials: visibleCredentials,
    turns: totalTurns,
    deliveries: totalDeliveries,
    quality: totalQuality,
    driftedCatalogBridges: totalQuality.driftedCatalogBridges,
    pendingEffectApprovals: totalQuality.pendingEffectApprovals,
    sectors: sortedSectors,
  };
}
