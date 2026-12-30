import {
  can,
  type DeskConversationRuntime,
  type DeskSectorResources,
  type ProcessLaunchPort,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, desc, eq, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { type DecisionInput, fromDeskHandoff, fromKnowledgeGap } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import type { BusEvent, Subscriber } from "../events/bus";
import { notFound } from "../http";
import { log } from "../logger";
import { decisionChanged } from "../realtime/signals";
import { externalFaqPages } from "../wiki/official";
import { sectorDeskFilterDrift } from "./catalog-projection";
import {
  closeDeskProviderIncidentNotifications,
  DESK_PROVIDER_INCIDENT,
  DESK_PROVIDER_RECOVERED,
  notifyDeskGap,
  notifyDeskHandoff,
  notifyDeskProviderIncident,
  notifyDeskProviderRecovered,
} from "./notify";

const {
  dbDatabases,
  decisionItems,
  deskCredentialHealth,
  domainEvents,
  externalBridges: bridges,
  externalConversations: convs,
  members,
  outsideCalendars,
  processes,
  processRuns,
  sectorGrants,
  sectorMembers,
  sectors,
  users,
} = schema;

export { DESK_PROVIDER_INCIDENT, DESK_PROVIDER_RECOVERED };
export const DESK_HANDOFF_REQUESTED = "desk.handoff_requested";
export const DESK_PROCESS_REQUESTED = "desk.process_requested";
export const DESK_KNOWLEDGE_GAP = "desk.knowledge_gap";

const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : null);
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

export function deskOutcomes(deps: AppDeps, launcher: ProcessLaunchPort): Subscriber {
  return {
    name: "desk.outcomes",
    types: [
      DESK_HANDOFF_REQUESTED,
      DESK_KNOWLEDGE_GAP,
      DESK_PROCESS_REQUESTED,
      DESK_PROVIDER_INCIDENT,
      DESK_PROVIDER_RECOVERED,
    ],
    untrusted: true,
    async handle(event) {
      if (event.type === DESK_PROVIDER_INCIDENT || event.type === DESK_PROVIDER_RECOVERED) {
        await handleProviderHealthEvent(deps, event);
        return;
      }
      const conv = await runtimeConversation(deps.db, event);
      if (!conv) return;
      if (event.type === DESK_HANDOFF_REQUESTED) await queueHandoff(deps, event, conv);
      else if (event.type === DESK_KNOWLEDGE_GAP) await queueGap(deps, event, conv);
      else await startIntake(deps, launcher, event, conv);
    },
  };
}

async function handleProviderHealthEvent(deps: AppDeps, event: BusEvent): Promise<void> {
  if (event.subjectKind !== "desk_credential" || event.source !== "desk:health" || event.actor !== null) {
    return;
  }
  const credentialKey = str(event.payload.credentialKey);
  const incidentId = str(event.payload.incidentId);
  const label = str(event.payload.label);
  if (!credentialKey || !incidentId || !label) return;
  const base = {
    workspaceId: event.workspaceId,
    credentialKey,
    credentialId: str(event.payload.credentialId),
    incidentId,
    label,
    sectorId: str(event.payload.sectorId),
    summary: str(event.payload.summary),
  };
  if (event.type === DESK_PROVIDER_INCIDENT) {
    const errorStatus = typeof event.payload.errorStatus === "number" ? event.payload.errorStatus : null;
    await notifyDeskProviderIncident(deps, {
      ...base,
      errorCode: str(event.payload.errorCode),
      errorStatus,
    });
    const [live] = await deps.db
      .select({ state: deskCredentialHealth.state, incidentId: deskCredentialHealth.incidentId })
      .from(deskCredentialHealth)
      .where(
        and(
          eq(deskCredentialHealth.workspaceId, event.workspaceId),
          eq(deskCredentialHealth.credentialKey, credentialKey),
        ),
      );
    if (!live || live.state === "healthy" || live.incidentId !== incidentId) {
      await closeDeskProviderIncidentNotifications(deps, event.workspaceId, credentialKey, incidentId);
    }
    return;
  }
  await notifyDeskProviderRecovered(deps, base);
}

type Conv = Pick<
  typeof convs.$inferSelect,
  "id" | "bridgeId" | "destinationEpoch" | "contactName" | "contactHandle"
>;

async function runtimeConversation(db: Db, event: BusEvent): Promise<Conv | null> {
  const bridgeId = str(event.payload.bridgeId);
  if (
    event.subjectKind !== "desk_conversation" ||
    !event.subjectId ||
    !event.sectorId ||
    event.actor !== null ||
    !bridgeId ||
    event.source !== `desk:${bridgeId}`
  )
    return null;
  const [conv] = await db
    .select({
      id: convs.id,
      bridgeId: convs.bridgeId,
      destinationEpoch: convs.destinationEpoch,
      contactName: convs.contactName,
      contactHandle: convs.contactHandle,
    })
    .from(convs)
    .where(
      and(
        eq(convs.workspaceId, event.workspaceId),
        eq(convs.id, event.subjectId),
        eq(convs.bridgeId, bridgeId),
      ),
    );
  return conv ?? null;
}

async function queueOnce(
  deps: AppDeps,
  event: BusEvent,
  conv: Conv,
  item: DecisionInput,
): Promise<{ decisionId: string; shouldNotify: boolean }> {
  const { db } = deps;
  const sectorId = event.sectorId as string;
  const [seen] = await db
    .select({ id: decisionItems.id, status: decisionItems.status })
    .from(decisionItems)
    .where(
      and(
        eq(decisionItems.workspaceId, event.workspaceId),
        eq(decisionItems.kind, item.kind),
        eq(decisionItems.subjectId, conv.id),
        sql`${decisionItems.payload}->>'eventId' = ${event.id}`,
      ),
    )
    .limit(1);
  if (seen) return { decisionId: seen.id, shouldNotify: seen.status === "pending" };
  const { row, queued } = await enqueueDecision(db, {
    ...item,
    payload: { ...item.payload, conversationId: conv.id, sectorId, eventId: event.id },
  });
  if (queued) {
    await decisionChanged(deps, event.workspaceId, { decisionId: row.id, sectorId }).catch((err) =>
      log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: row.id, err }),
    );
  }
  return { decisionId: row.id, shouldNotify: queued || row.status === "pending" };
}

async function queueHandoff(deps: AppDeps, event: BusEvent, conv: Conv) {
  const reason = str(event.payload.reason) ?? "customer_request";
  const summary = str(event.payload.summary) ?? reason;
  const contactLabel = conv.contactName ?? conv.contactHandle;
  const item = fromDeskHandoff({
    workspaceId: event.workspaceId,
    sectorId: event.sectorId,
    bridgeId: conv.bridgeId,
    conversationId: conv.id,
    destinationEpoch: conv.destinationEpoch,
    reason: summary,
    title: contactLabel,
  });
  const res = await queueOnce(deps, event, conv, { ...item, payload: { ...item.payload, reason } });
  if (!res.shouldNotify) return;
  await notifyDeskHandoff(deps, {
    workspaceId: event.workspaceId,
    conversationId: conv.id,
    bridgeId: conv.bridgeId,
    sectorId: event.sectorId,
    decisionId: res.decisionId,
    eventId: event.id,
    reason,
    summary,
    contactLabel,
  }).catch((err) =>
    log.warn("desk.notify_failed", {
      kind: "desk_handoff",
      conversationId: conv.id,
      eventId: event.id,
      err,
    }),
  );
}

async function queueGap(deps: AppDeps, event: BusEvent, conv: Conv) {
  const summary = str(event.payload.summary);
  const question = str(event.payload.question) ?? summary ?? "A customer asked what the FAQ does not answer";
  const item = fromKnowledgeGap({
    workspaceId: event.workspaceId,
    sectorId: event.sectorId,
    gap: "gap_evidence",
    question,
    detail: summary ?? "",
    bridgeId: conv.bridgeId,
    destinationEpoch: conv.destinationEpoch,
    subjectKind: "desk_conversation",
    subjectId: conv.id,
  });
  const res = await queueOnce(deps, event, conv, {
    ...item,
    payload: { ...item.payload, bridgeId: conv.bridgeId },
    dedupeKey: `desk_gap:${event.id}`,
  });
  if (!res.shouldNotify) return;
  await notifyDeskGap(deps, {
    workspaceId: event.workspaceId,
    conversationId: conv.id,
    bridgeId: conv.bridgeId,
    sectorId: event.sectorId,
    decisionId: res.decisionId,
    eventId: event.id,
    question,
    summary,
    contactLabel: conv.contactName ?? conv.contactHandle,
  }).catch((err) =>
    log.warn("desk.notify_failed", {
      kind: "desk_gap",
      conversationId: conv.id,
      eventId: event.id,
      err,
    }),
  );
}

async function startIntake(deps: AppDeps, launcher: ProcessLaunchPort, event: BusEvent, conv: Conv) {
  const p = event.payload;
  const processId = str(p.processId);
  if (!processId) return;
  const [bridge] = await deps.db
    .select({
      sectorId: bridges.sectorId,
      intakeProcessId: bridges.intakeProcessId,
      enabled: bridges.enabled,
      deskConfig: bridges.deskConfig,
    })
    .from(bridges)
    .where(and(eq(bridges.workspaceId, event.workspaceId), eq(bridges.id, conv.bridgeId)));
  const skip =
    bridge?.sectorId !== event.sectorId || bridge.intakeProcessId !== processId
      ? "rebound"
      : !bridge.enabled
        ? "bridge_paused"
        : !(bridge.deskConfig.tools ?? []).includes("trigger_sector_process")
          ? "tool_withdrawn"
          : null;
  if (skip) {
    log.info("desk.intake_skipped", { eventId: event.id, reason: skip });
    return;
  }
  const out = await launcher.launch({
    workspaceId: event.workspaceId,
    processId,
    trigger: "desk",
    untrusted: true,
    sourceEventId: event.id,
    dedupeKey: `desk:${event.id}`,
    startedBy: null,
    input: {
      conversationId: conv.id,
      bridgeId: conv.bridgeId,
      summary: str(p.summary) ?? "",
      fields: obj(p.fields),
      leadFields: obj(p.leadFields),
    },
  });
  if (!out.ok) log.info("desk.intake_skipped", { eventId: event.id, reason: out.reason });
}

async function seenSectors(db: Db, me: WorkspaceMember): Promise<string[] | null> {
  if (can(me.role, "configure")) return null;
  const rows = await db
    .select({ sectorId: sectorMembers.sectorId })
    .from(sectorMembers)
    .where(and(eq(sectorMembers.workspaceId, me.workspaceId), eq(sectorMembers.userId, me.userId)));
  return rows.map((r) => r.sectorId);
}

const inSeen = (col: typeof decisionItems.sectorId | typeof processRuns.sectorId, seen: string[] | null) =>
  seen === null ? undefined : seen.length ? or(isNull(col), inArray(col, seen)) : isNull(col);

export async function deskConversationRuntime(
  db: Db,
  me: WorkspaceMember,
  conv: Pick<typeof convs.$inferSelect, "id" | "bridgeId" | "workspaceId">,
): Promise<DeskConversationRuntime> {
  const seen = await seenSectors(db, me);
  const [bound] = await db
    .select({
      sectorId: sectors.id,
      name: sectors.name,
      status: sectors.status,
      archivedAt: sectors.archivedAt,
    })
    .from(bridges)
    .innerJoin(sectors, and(eq(sectors.workspaceId, bridges.workspaceId), eq(sectors.id, bridges.sectorId)))
    .where(and(eq(bridges.workspaceId, conv.workspaceId), eq(bridges.id, conv.bridgeId)));
  const decisionWhere: (SQL | undefined)[] = [
    eq(decisionItems.workspaceId, conv.workspaceId),
    inArray(decisionItems.kind, ["desk_handoff", "knowledge_gap"]),
    eq(decisionItems.subjectKind, "desk_conversation"),
    eq(decisionItems.subjectId, conv.id),
    inSeen(decisionItems.sectorId, seen),
  ];
  const decisionRows = await db
    .select({
      id: decisionItems.id,
      kind: decisionItems.kind,
      status: decisionItems.status,
      title: decisionItems.title,
    })
    .from(decisionItems)
    .where(and(...decisionWhere))
    .orderBy(
      sql`case when ${decisionItems.status} = 'pending' then 0 else 1 end asc`,
      desc(decisionItems.createdAt),
      desc(decisionItems.id),
    )
    .limit(10);
  const handoff = decisionRows.find((d) => d.kind === "desk_handoff" && d.status === "pending");
  const gap = decisionRows.find((d) => d.kind === "knowledge_gap" && d.status === "pending");
  const decisions = decisionRows
    .filter(
      (d): d is typeof d & { kind: "desk_handoff" | "knowledge_gap" } =>
        d.kind === "desk_handoff" || d.kind === "knowledge_gap",
    )
    .map((d) => ({ id: d.id, kind: d.kind, status: d.status, title: d.title }));
  const events = db
    .select({ id: domainEvents.id })
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, conv.workspaceId),
        eq(domainEvents.subjectKind, "desk_conversation"),
        eq(domainEvents.subjectId, conv.id),
      ),
    );
  const [run] = await db
    .select({
      id: processRuns.id,
      processId: processRuns.processId,
      processName: processes.name,
      status: processRuns.status,
    })
    .from(processRuns)
    .innerJoin(processes, eq(processes.id, processRuns.processId))
    .where(
      and(
        eq(processRuns.workspaceId, conv.workspaceId),
        inArray(processRuns.trigger, ["desk", "event"]),
        ne(processRuns.mode, "dry_run"),
        or(
          sql`${processRuns.input}->>'conversationId' = ${conv.id}`,
          inArray(processRuns.sourceEventId, events),
        ),
        inSeen(processRuns.sectorId, seen),
      ),
    )
    .orderBy(desc(processRuns.createdAt), desc(processRuns.id))
    .limit(1);
  return {
    sectorId: bound?.sectorId ?? null,
    sectorName: bound?.name ?? null,
    autoReplyStop: !bound
      ? "no_sector"
      : bound.archivedAt
        ? "sector_archived"
        : bound.status === "paused"
          ? "sector_paused"
          : null,
    handoffDecisionId: handoff?.id ?? null,
    gapDecisionId: gap?.id ?? null,
    decisions,
    processRun: run ?? null,
  };
}

export async function deskSectorResources(
  deps: AppDeps,
  me: WorkspaceMember,
  sectorId: string,
): Promise<DeskSectorResources> {
  const { db } = deps;
  const [sector] = await db
    .select({ id: sectors.id })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, me.workspaceId), eq(sectors.id, sectorId)));
  if (!sector) throw notFound("Sector not found");
  const pages = await externalFaqPages(deps, { workspaceId: me.workspaceId, sectorId });
  const calendars = await db
    .select({
      id: outsideCalendars.id,
      name: outsideCalendars.name,
      ownerUserId: outsideCalendars.userId,
      ownerName: users.name,
    })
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
        eq(sectorMembers.sectorId, sectorId),
      ),
    )
    .innerJoin(users, eq(users.id, outsideCalendars.userId))
    .where(eq(outsideCalendars.workspaceId, me.workspaceId))
    .orderBy(asc(users.name), asc(outsideCalendars.name), asc(outsideCalendars.id));
  const granted = db
    .select({ id: sectorGrants.resourceId })
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, me.workspaceId),
        eq(sectorGrants.sectorId, sectorId),
        eq(sectorGrants.resourceKind, "database"),
        isNull(sectorGrants.revokedAt),
      ),
    );
  const bases = await db
    .select({ id: dbDatabases.id })
    .from(dbDatabases)
    .where(
      and(
        eq(dbDatabases.workspaceId, me.workspaceId),
        eq(dbDatabases.kind, "database"),
        or(eq(dbDatabases.sectorId, sectorId), inArray(dbDatabases.id, granted)),
      ),
    )
    .orderBy(asc(dbDatabases.id));
  const driftedBridges = await sectorDeskFilterDrift(db, me.workspaceId, sectorId);
  return {
    sectorId,
    faq: { compiledAt: deps.now().toISOString(), pages },
    calendars,
    reachableBaseIds: bases.map((b) => b.id),
    viewFilterDrifted: driftedBridges.length > 0,
    driftedBridges,
  };
}
