// What the desk runtime's outcomes become in the workspace, and a conversation's customer-service state as the Desk
// header reads it.
//
// - `desk.handoff_requested` queues a `desk_handoff` decision in the conversation's sector: one open item per bridge
//   and conversation (`fromDeskHandoff`'s key), and none twice for the same event.
// - `desk.process_requested` starts the bridge's intake process with `trigger: "desk"`, once per event (the run's
//   dedupe key), and only while the bridge is still bound to that sector and process.
// Both events are untrusted (flag A: the customer's words reach them through the model), and both come only from the
// runtime (`source` `desk:<bridgeId>`, no actor). Neither does what the customer wrote: the decision waits for a
// person, and the run reads its provenance back from its trigger.
import { can, type DeskConversationRuntime, type ProcessLaunchPort } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, desc, eq, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "./context";
import { fromDeskHandoff } from "./decisions/projectors";
import { enqueueDecision } from "./decisions/service";
import type { BusEvent, Subscriber } from "./events/bus";
import { log } from "./logger";
import { decisionChanged } from "./realtime/signals";

const {
  decisionItems,
  domainEvents,
  externalBridges: bridges,
  externalConversations: convs,
  processes,
  processRuns,
  sectorMembers,
  sectors,
} = schema;

export const DESK_HANDOFF_REQUESTED = "desk.handoff_requested";
export const DESK_PROCESS_REQUESTED = "desk.process_requested";

const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : null);
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

/** Acts on the runtime's handoffs and process requests. */
export function deskOutcomes(deps: AppDeps, launcher: ProcessLaunchPort): Subscriber {
  return {
    name: "desk.outcomes",
    types: [DESK_HANDOFF_REQUESTED, DESK_PROCESS_REQUESTED],
    untrusted: true,
    async handle(event) {
      const conv = await runtimeConversation(deps.db, event);
      if (!conv) return;
      if (event.type === DESK_HANDOFF_REQUESTED) await queueHandoff(deps, event, conv);
      else await startIntake(deps, launcher, event, conv);
    },
  };
}

type Conv = Pick<typeof convs.$inferSelect, "id" | "bridgeId" | "contactName" | "contactHandle">;

/** The event's conversation, when the runtime of its bridge wrote the event in the conversation's sector. */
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

async function queueHandoff(deps: AppDeps, event: BusEvent, conv: Conv) {
  const { db } = deps;
  const sectorId = event.sectorId as string;
  // A redelivery after the item was resolved must not queue it again.
  const [seen] = await db
    .select({ id: decisionItems.id })
    .from(decisionItems)
    .where(
      and(
        eq(decisionItems.workspaceId, event.workspaceId),
        eq(decisionItems.kind, "desk_handoff"),
        eq(decisionItems.subjectId, conv.id),
        sql`${decisionItems.payload}->>'eventId' = ${event.id}`,
      ),
    )
    .limit(1);
  if (seen) return;
  const reason = str(event.payload.reason) ?? "customer_request";
  const item = fromDeskHandoff({
    workspaceId: event.workspaceId,
    sectorId,
    bridgeId: conv.bridgeId,
    conversationId: conv.id,
    reason: str(event.payload.summary) ?? reason,
    title: conv.contactName ?? conv.contactHandle,
  });
  const { row, queued } = await enqueueDecision(db, {
    ...item,
    payload: { ...item.payload, conversationId: conv.id, sectorId, reason, eventId: event.id },
  });
  if (!queued) return;
  await decisionChanged(deps, event.workspaceId, { decisionId: row.id, sectorId }).catch((err) =>
    log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: row.id, err }),
  );
}

async function startIntake(deps: AppDeps, launcher: ProcessLaunchPort, event: BusEvent, conv: Conv) {
  const p = event.payload;
  const processId = str(p.processId);
  if (!processId) return;
  // The bridge as it is now: a rebind or an unbound intake since the turn starts nothing.
  const [bridge] = await deps.db
    .select({ sectorId: bridges.sectorId, intakeProcessId: bridges.intakeProcessId })
    .from(bridges)
    .where(and(eq(bridges.workspaceId, event.workspaceId), eq(bridges.id, conv.bridgeId)));
  if (bridge?.sectorId !== event.sectorId || bridge.intakeProcessId !== processId) {
    log.info("desk.intake_skipped", { eventId: event.id, reason: "rebound" });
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

// ---- The conversation's state ----

/** The sectors whose work the member sees; null: all of them (workspace admins). */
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

/**
 * The sector the bridge answers for now and why it won't reply on its own, and this conversation's open handoff and
 * latest run started from it (by the desk, or by a routine on one of its events), whatever the bridge is bound to now.
 */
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
  const handoffWhere: (SQL | undefined)[] = [
    eq(decisionItems.workspaceId, conv.workspaceId),
    eq(decisionItems.kind, "desk_handoff"),
    eq(decisionItems.status, "pending"),
    eq(decisionItems.subjectKind, "desk_conversation"),
    eq(decisionItems.subjectId, conv.id),
    inSeen(decisionItems.sectorId, seen),
  ];
  const [handoff] = await db
    .select({ id: decisionItems.id })
    .from(decisionItems)
    .where(and(...handoffWhere))
    .orderBy(desc(decisionItems.createdAt), desc(decisionItems.id))
    .limit(1);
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
    processRun: run ?? null,
  };
}
