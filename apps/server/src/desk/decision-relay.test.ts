import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Role } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, seedWorkspace } from "../../test/seed";
import type { AppDeps, WorkspaceMember } from "../context";
import { fromDeskHandoff, fromKnowledgeGap } from "../decisions/projectors";
import {
  DESK_DECISION_RESOLVED,
  type DecisionPorts,
  enqueueDecision,
  resolveDecision,
} from "../decisions/service";
import { type BusEvent, toBusEvent } from "../events/bus";
import { serverSubscribers } from "../events/subscribers";
import type { RunningServer } from "../server";
import { wikiTxWriter } from "../wiki/official";
import {
  DESK_DECISION_RELAY_APPLIED,
  DESK_DECISION_RELAY_EFFECT_KIND,
  DESK_DECISION_RELAY_SKIPPED,
  type DeskDecisionRelaySkipReason,
  deskDecisionRelay,
  listDeskDecisionRelayOutcomes,
  readDeskDecisionRelayOutcome,
} from "./decision-relay";
import {
  DESK_SEND_MESSAGE_TOOL,
  DeskRiskSession,
  deskEffectStorageKey,
  sendDeskMessageWithEffect,
} from "./effects";
import { deskConversationRuntime } from "./outcomes";

const {
  decisionItems,
  deskTurns,
  domainEvents,
  effectKeys,
  externalBridges,
  externalConversations,
  externalMessages,
  knowledgePages,
  mailConnections,
  processes,
  processRuns,
  processVersions,
  sectorMembers,
  sectors,
} = schema;

let server: RunningServer;
let workspaceId: string;
let owner: WorkspaceMember;
let lead: WorkspaceMember;
let outsider: WorkspaceMember;
let ownerClient: Awaited<ReturnType<typeof signedIn>>;
let sectorId: string;
let otherSectorId: string;
let bridgeSeq = 0;

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: Object.assign(async () => Response.json({ ok: true }), { preconnect: () => {} }),
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  ownerClient = await signedIn(server, "Owner", "owner@decision-relay.test");
  ({ workspaceId } = await seedWorkspace(server, ownerClient, "RelayOps"));
  const mk = async (name: string, role: Role): Promise<WorkspaceMember> => {
    const p = await memberOf(server, workspaceId, name, `${name.toLowerCase()}@decision-relay.test`, role);
    return { workspaceId, userId: p.user.id, role, handle: name.toLowerCase() };
  };
  owner = { workspaceId, userId: ownerClient.user.id, role: "owner", handle: "owner" };
  lead = await mk("Lead", "member");
  outsider = await mk("Outsider", "member");
  sectorId = newId("sec");
  otherSectorId = newId("sec");
  await server.deps.db.insert(sectors).values([
    { id: sectorId, workspaceId, name: "Support", slug: "support" },
    { id: otherSectorId, workspaceId, name: "Billing", slug: "billing" },
  ]);
  await server.deps.db.insert(sectorMembers).values([
    { workspaceId, sectorId, userId: lead.userId, role: "lead" },
    { workspaceId, sectorId: otherSectorId, userId: outsider.userId, role: "lead" },
  ]);
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
});

function ports(): DecisionPorts {
  return {
    wiki: wikiTxWriter(server.deps),
    memory: {
      async writePrecedent() {
        throw new Error("unexpected precedent write");
      },
    },
  };
}

async function seedDeskScenario(opts?: {
  audienceMode?: "allowlist" | "open";
  autoReplyEnabled?: boolean;
  autoReplyOverride?: "inherit" | "on" | "off";
  enabled?: boolean;
  pauseReason?: "human_reply" | "handoff" | "takeover" | "operator" | null;
  pausedAt?: Date | null;
  pauseExpiresAt?: Date | null;
  status?: "open" | "pending" | "resolved";
  destinationEpoch?: number;
  bridgeEpoch?: number;
  prefixTokenLimit?: number;
  humanReplyPauseTtlMinutes?: number;
  withActiveTurn?: boolean;
}) {
  const n = ++bridgeSeq;
  const phone = `551190000${String(1000 + n).slice(-4)}`;
  const created = await call(ownerClient, "POST", `${ws(workspaceId)}/desk/bridges`, {
    platform: "whatsapp",
    provider: "uazapi",
    label: `Relay Bridge ${n}`,
    baseUrl: "https://uaz.example",
    apiToken: `relay-tok-${n}-${newId("k")}`,
    autoReplyEnabled: opts?.autoReplyEnabled ?? true,
    audienceMode: opts?.audienceMode ?? "allowlist",
    ...(opts?.audienceMode === "open" ? {} : { allowlist: [phone] }),
    enabled: opts?.enabled ?? true,
    sectorId,
    deskConfig: {
      debounceMs: 0,
      ...(opts?.prefixTokenLimit !== undefined ? { prefixTokenLimit: opts.prefixTokenLimit } : {}),
      ...(opts?.humanReplyPauseTtlMinutes !== undefined
        ? { humanReplyPauseTtlMinutes: opts.humanReplyPauseTtlMinutes }
        : {}),
    },
  });
  expect(created.status).toBe(201);
  const bridgeId = created.body.bridge.id as string;
  const convEpoch = opts?.destinationEpoch ?? 1;
  const bridgeEpoch = opts?.bridgeEpoch ?? convEpoch;
  if (bridgeEpoch !== 1) {
    await server.deps.db
      .update(externalBridges)
      .set({ destinationEpoch: bridgeEpoch })
      .where(eq(externalBridges.id, bridgeId));
  }
  const convId = newId("ecv");
  const paused = opts?.pauseReason !== null && opts?.pauseReason !== undefined;
  const now = server.deps.now();
  await server.deps.db.insert(externalConversations).values({
    id: convId,
    workspaceId,
    bridgeId,
    destinationEpoch: convEpoch,
    platform: "whatsapp",
    externalKey: phone,
    contactHandle: phone,
    contactName: `Customer ${n}`,
    status: opts?.status ?? (paused ? "pending" : "open"),
    autoReplyOverride: opts?.autoReplyOverride ?? (paused ? "off" : "inherit"),
    pauseReason: opts?.pauseReason ?? null,
    pausedAt: opts?.pausedAt !== undefined ? opts.pausedAt : paused ? now : null,
    pauseExpiresAt: opts?.pauseExpiresAt ?? null,
    unreadCount: 2,
    automationGeneration: 1,
    createdAt: now,
    updatedAt: now,
  });
  if (opts?.withActiveTurn) {
    await server.deps.db.insert(deskTurns).values({
      id: newId("dtn"),
      workspaceId,
      sectorId,
      bridgeId,
      conversationId: convId,
      destinationEpoch: convEpoch,
      bindingRevision: 1,
      automationGeneration: 1,
      status: "pending",
      batchKey: `batch:${convId}:1`,
      firstInboundSeq: 1,
      lastInboundSeq: 1,
      wantedSeq: 1,
      availableAt: now,
      maxWaitAt: new Date(now.getTime() + 60_000),
      autoReplyDeadlineAt: new Date(now.getTime() + 120_000),
    });
  }
  return { bridgeId, convId, convEpoch, bridgeEpoch, phone };
}

async function eventForDecision(decisionId: string, consume = false): Promise<BusEvent> {
  const [row] = await server.deps.db
    .select()
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, workspaceId),
        eq(domainEvents.type, DESK_DECISION_RESOLVED),
        eq(domainEvents.subjectId, decisionId),
      ),
    );
  if (!row) throw new Error(`missing ${DESK_DECISION_RESOLVED} for ${decisionId}`);
  if (consume && row.status === "pending") {
    await server.deps.db
      .update(domainEvents)
      .set({ status: "delivered", deliveredAt: server.deps.now() })
      .where(and(eq(domainEvents.id, row.id), eq(domainEvents.status, "pending")));
  }
  return toBusEvent(row);
}

async function relayAppliedEventForDecision(decisionId: string) {
  const [row] = await server.deps.db
    .select()
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, workspaceId),
        eq(domainEvents.type, "desk.decision_relay_applied"),
        eq(domainEvents.subjectId, decisionId),
      ),
    );
  if (!row) throw new Error(`missing desk.decision_relay_applied for ${decisionId}`);
  return row;
}

describe("desk decision relay", () => {
  test("is registered in serverSubscribers", () => {
    const fakeMotor = {
      wakeTarget: () => ({
        send: async () => {},
        workflowFor: async () => null,
      }),
      launch: async () => ({ ok: false as const, reason: "disabled" }),
    };
    const names = serverSubscribers(server.deps, fakeMotor as never).map((s) => s.name);
    expect(names).toContain("desk.decision_relay");
  });

  test("resolveDecision emits desk.decision_resolved without directly mutating desk tables", async () => {
    const s = await seedDeskScenario({ pauseReason: "handoff", withActiveTurn: true });
    const { row: handoff } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Needs human review",
        title: "Customer handoff",
      }),
    );
    const { row: gap } = await enqueueDecision(
      server.deps.db,
      fromKnowledgeGap({
        workspaceId,
        sectorId,
        gap: "gap_evidence",
        question: "What is the warranty period?",
        bridgeId: s.bridgeId,
        destinationEpoch: s.convEpoch,
        subjectKind: "desk_conversation",
        subjectId: s.convId,
      }),
    );

    await resolveDecision(server.deps, ports(), lead, handoff.id, {
      outcome: "resolved",
      choice: "answered",
      note: "Handled",
      desk: {
        replyCustomer: { text: "Your order ships tomorrow." },
        resumeAi: true,
      },
    });
    await resolveDecision(server.deps, ports(), lead, gap.id, {
      outcome: "resolved",
      choice: "answered",
      note: "Confirmed 2 years",
      desk: {
        replyCustomer: { text: "Warranty is 2 years." },
        knowledgeAction: "none",
      },
    });

    const handoffEvent = await eventForDecision(handoff.id, true);
    const gapEvent = await eventForDecision(gap.id, true);
    expect(handoffEvent.source).toBe("decisions");
    expect(handoffEvent.actor).toEqual({ type: "person", id: lead.userId });
    expect(handoffEvent.payload.conversationId).toBe(s.convId);
    expect(handoffEvent.payload.bridgeId).toBe(s.bridgeId);
    expect(handoffEvent.payload.destinationEpoch).toBe(s.convEpoch);
    expect(handoffEvent.payload.replyCustomer).toEqual({ text: "Your order ships tomorrow." });
    expect(handoffEvent.payload.resumeAi).toBe(true);
    expect(gapEvent.payload.conversationId).toBe(s.convId);
    expect(gapEvent.payload.replyCustomer).toEqual({ text: "Warranty is 2 years." });

    const [convAfter] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, s.convId));
    const msgsAfter = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, s.convId));
    const turnsAfter = await server.deps.db
      .select()
      .from(deskTurns)
      .where(eq(deskTurns.conversationId, s.convId));

    expect(convAfter?.pauseReason).toBe("handoff");
    expect(convAfter?.autoReplyOverride).toBe("off");
    expect(convAfter?.automationGeneration).toBe(1);
    expect(msgsAfter).toHaveLength(0);
    expect(turnsAfter[0]?.status).toBe("pending");
  });

  test("Act 1 enqueues authorized outbound reply and is idempotent on replay", async () => {
    const s = await seedDeskScenario({ pauseReason: "handoff" });
    const dispatched: string[] = [];
    const relay = deskDecisionRelay(server.deps, {
      dispatch: async (_deps, messageId) => {
        dispatched.push(messageId);
        return true;
      },
    });
    const { row: handoff } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Shipping question",
        title: "Shipping handoff",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, handoff.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: {
        replyCustomer: { text: "  Tracking arrives shortly.  " },
        resumeAi: false,
      },
    });
    const evt = await eventForDecision(handoff.id, true);
    await relay.handle(evt);
    await relay.handle(evt);
    await relay.handle(evt);

    const outMsgs = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, s.convId));
    expect(outMsgs).toHaveLength(1);
    expect(outMsgs[0]?.direction).toBe("outbound");
    expect(outMsgs[0]?.senderType).toBe("person");
    expect(outMsgs[0]?.senderId).toBe(lead.userId);
    expect(outMsgs[0]?.authorizedByUserId).toBe(lead.userId);
    expect(outMsgs[0]?.body).toBe("Tracking arrives shortly.");
    expect(outMsgs[0]?.externalMessageId).toBe(`decision_reply:${handoff.id}`);
    expect(outMsgs[0]?.deliveryPayloadJson?.isAutoReply).toBe(false);
    expect(outMsgs[0]?.deliveryPayloadJson?.authorizedByUserId).toBe(lead.userId);
    expect(dispatched).toEqual([outMsgs[0]?.id as string]);

    const [convAfter] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, s.convId));
    expect(convAfter?.pauseReason).toBe("handoff");
    expect(convAfter?.autoReplyOverride).toBe("off");
    expect(convAfter?.unreadCount).toBe(0);
    expect(convAfter?.lastMessagePreview).toBe("Tracking arrives shortly.");
    expect(convAfter?.automationGeneration).toBe(1);
  });

  test("Act 1 pauses unpaused open-mode bridge on human reply when resumeAi is false", async () => {
    const s = await seedDeskScenario({ audienceMode: "open", pauseReason: null, withActiveTurn: true });
    const relay = deskDecisionRelay(server.deps, { dispatch: async () => true });
    const { row: handoff } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Quick answer",
        title: "Open reply",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, handoff.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: {
        replyCustomer: { text: "We received your request." },
        resumeAi: false,
      },
    });
    const evt = await eventForDecision(handoff.id, true);
    await relay.handle(evt);

    const [convAfter] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, s.convId));
    const [turnAfter] = await server.deps.db
      .select()
      .from(deskTurns)
      .where(eq(deskTurns.conversationId, s.convId));
    expect(convAfter?.pauseReason).toBe("human_reply");
    expect(convAfter?.autoReplyOverride).toBe("off");
    expect(convAfter?.automationGeneration).toBe(2);
    expect(turnAfter?.status).toBe("canceled");
  });

  test("skips Act 1 safely on paused bridge while still executing Act 3 resumeAi", async () => {
    const s = await seedDeskScenario({ enabled: false, pauseReason: "handoff", withActiveTurn: true });
    const dispatched: string[] = [];
    const relay = deskDecisionRelay(server.deps, {
      dispatch: async (_deps, id) => {
        dispatched.push(id);
        return true;
      },
    });
    const { row: handoff } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Paused bridge",
        title: "Paused handoff",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, handoff.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: {
        replyCustomer: { text: "Should not be queued." },
        resumeAi: true,
      },
    });
    const evt = await eventForDecision(handoff.id, true);
    await relay.handle(evt);

    const outMsgs = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, s.convId));
    const [convAfter] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, s.convId));
    const [turnAfter] = await server.deps.db
      .select()
      .from(deskTurns)
      .where(eq(deskTurns.conversationId, s.convId));
    expect(outMsgs).toHaveLength(0);
    expect(dispatched).toHaveLength(0);
    expect(convAfter?.autoReplyOverride).toBe("inherit");
    expect(convAfter?.pauseReason).toBeNull();
    expect(convAfter?.status).toBe("open");
    expect(convAfter?.automationGeneration).toBe(2);
    expect(turnAfter?.status).toBe("canceled");
  });

  test("skips completely on destinationEpoch mismatch and access denial", async () => {
    const mismatch = await seedDeskScenario({
      pauseReason: "handoff",
      destinationEpoch: 1,
      bridgeEpoch: 2,
      withActiveTurn: true,
    });
    const relay = deskDecisionRelay(server.deps, { dispatch: async () => true });
    const { row: d1 } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: mismatch.bridgeId,
        conversationId: mismatch.convId,
        destinationEpoch: 1,
        reason: "Epoch mismatch",
        title: "Epoch handoff",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, d1.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Must not send" }, resumeAi: true },
    });
    await relay.handle(await eventForDecision(d1.id, true));
    const [mismatchConv] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, mismatch.convId));
    const mismatchMsgs = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, mismatch.convId));
    expect(mismatchConv?.pauseReason).toBe("handoff");
    expect(mismatchConv?.automationGeneration).toBe(1);
    expect(mismatchMsgs).toHaveLength(0);

    const denied = await seedDeskScenario({ pauseReason: "handoff", withActiveTurn: true });
    const { row: d2 } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: denied.bridgeId,
        conversationId: denied.convId,
        destinationEpoch: denied.convEpoch,
        reason: "Access test",
        title: "Access handoff",
      }),
    );
    await relay.handle({
      id: newId("evt"),
      workspaceId,
      sectorId,
      type: DESK_DECISION_RESOLVED,
      subjectKind: "decision_item",
      subjectId: d2.id,
      actor: { type: "person", id: outsider.userId },
      source: "decisions",
      untrusted: false,
      occurredAt: server.deps.now().toISOString(),
      attempt: 1,
      dedupeKey: null,
      payload: {
        decisionId: d2.id,
        conversationId: denied.convId,
        bridgeId: denied.bridgeId,
        destinationEpoch: denied.convEpoch,
        outcome: "resolved",
        resolvedByUserId: outsider.userId,
        replyCustomer: { text: "Unauthorized reply" },
        resumeAi: true,
      },
    });
    const [deniedConv] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, denied.convId));
    const deniedMsgs = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, denied.convId));
    expect(deniedConv?.pauseReason).toBe("handoff");
    expect(deniedMsgs).toHaveLength(0);
  });

  test("Act 3 clears handoff pause, bumps generation once on replay, and protects operator pause unless overridden", async () => {
    const h = await seedDeskScenario({ pauseReason: "handoff", withActiveTurn: true });
    const relay = deskDecisionRelay(server.deps, { dispatch: async () => true });
    const { row: dHandoff } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: h.bridgeId,
        conversationId: h.convId,
        destinationEpoch: h.convEpoch,
        reason: "Resume test",
        title: "Resume handoff",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, dHandoff.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { resumeAi: true },
    });
    const handoffEvt = await eventForDecision(dHandoff.id, true);
    await relay.handle(handoffEvt);
    await relay.handle(handoffEvt);

    const [hAfter] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, h.convId));
    const [hTurn] = await server.deps.db
      .select()
      .from(deskTurns)
      .where(eq(deskTurns.conversationId, h.convId));
    expect(hAfter?.pauseReason).toBeNull();
    expect(hAfter?.autoReplyOverride).toBe("inherit");
    expect(hAfter?.status).toBe("open");
    expect(hAfter?.automationGeneration).toBe(2);
    expect(hTurn?.status).toBe("canceled");

    const op = await seedDeskScenario({ pauseReason: "operator", withActiveTurn: true });
    const { row: dProtected } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: op.bridgeId,
        conversationId: op.convId,
        destinationEpoch: op.convEpoch,
        reason: "Protected operator pause",
        title: "Operator pause 1",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, dProtected.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { resumeAi: true },
    });
    await relay.handle(await eventForDecision(dProtected.id, true));
    const [opProtected] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, op.convId));
    expect(opProtected?.pauseReason).toBe("operator");
    expect(opProtected?.autoReplyOverride).toBe("off");
    expect(opProtected?.automationGeneration).toBe(1);

    const { row: dOverride } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: op.bridgeId,
        conversationId: op.convId,
        destinationEpoch: op.convEpoch,
        reason: "Override operator pause",
        title: "Operator pause 2",
      }),
    );
    await server.deps.db
      .update(decisionItems)
      .set({ dedupeKey: `handoff-override:${dOverride.id}` })
      .where(eq(decisionItems.id, dOverride.id));
    await resolveDecision(server.deps, ports(), lead, dOverride.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { resumeAi: true, overrideOperatorPause: true },
    });
    await relay.handle(await eventForDecision(dOverride.id, true));
    const [opCleared] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, op.convId));
    const [opTurn] = await server.deps.db
      .select()
      .from(deskTurns)
      .where(eq(deskTurns.conversationId, op.convId));
    expect(opCleared?.pauseReason).toBeNull();
    expect(opCleared?.autoReplyOverride).toBe("inherit");
    expect(opCleared?.status).toBe("open");
    expect(opCleared?.automationGeneration).toBe(2);
    expect(opTurn?.status).toBe("canceled");
  });

  test("governed wiki promotion handles valid faq_external, over-budget faq_external, and policy draft", async () => {
    const promoSectorId = newId("sec");
    await server.deps.db.insert(sectors).values({
      id: promoSectorId,
      workspaceId,
      name: "PromoSupport",
      slug: "promo-support",
    });
    await server.deps.db
      .insert(sectorMembers)
      .values({ workspaceId, sectorId: promoSectorId, userId: lead.userId, role: "lead" });
    const createdBridge = await call(ownerClient, "POST", `${ws(workspaceId)}/desk/bridges`, {
      platform: "whatsapp",
      provider: "uazapi",
      label: "Budget Bridge",
      baseUrl: "https://uaz.example",
      apiToken: `budget-tok-${newId("k")}`,
      autoReplyEnabled: true,
      allowlist: ["5511988887777"],
      sectorId: promoSectorId,
      deskConfig: { debounceMs: 0, prefixTokenLimit: 500 },
    });
    expect(createdBridge.status).toBe(201);
    const bridgeId = createdBridge.body.bridge.id as string;
    const convId = newId("ecv");
    await server.deps.db.insert(externalConversations).values({
      id: convId,
      workspaceId,
      bridgeId,
      destinationEpoch: 1,
      platform: "whatsapp",
      externalKey: "5511988887777",
      contactHandle: "5511988887777",
      status: "pending",
    });

    const { row: okGap } = await enqueueDecision(
      server.deps.db,
      fromKnowledgeGap({
        workspaceId,
        sectorId: promoSectorId,
        gap: "gap_evidence",
        question: "Exchange window?",
        bridgeId,
        destinationEpoch: 1,
        subjectKind: "desk_conversation",
        subjectId: convId,
      }),
    );
    const okRes = await resolveDecision(server.deps, ports(), owner, okGap.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      wiki: {
        pageId: null,
        title: "Exchange window",
        body: "Customers can exchange items within 30 days.",
        docKind: "faq_external",
      },
      desk: { knowledgeAction: "faq_external" },
    });
    expect(okRes.resolution?.wikiPromotion).toBe("promoted");
    const okPageId = okRes.resolution?.wikiPageId;
    if (!okPageId) throw new Error("missing promoted wikiPageId");
    const [okPage] = await server.deps.db
      .select()
      .from(knowledgePages)
      .where(eq(knowledgePages.id, okPageId));
    expect(okPage?.docStatus).toBe("official");

    const { row: bigGap } = await enqueueDecision(
      server.deps.db,
      fromKnowledgeGap({
        workspaceId,
        sectorId: promoSectorId,
        gap: "gap_evidence",
        question: "Detailed catalog rules?",
        bridgeId,
        destinationEpoch: 1,
        subjectKind: "desk_conversation",
        subjectId: convId,
      }),
    );
    const bigRes = await resolveDecision(server.deps, ports(), owner, bigGap.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      wiki: {
        pageId: null,
        title: "Oversized FAQ",
        body: "This external FAQ entry intentionally contains lots of words to exceed the 500 token desk prefix limit. ".repeat(
          45,
        ),
        docKind: "faq_external",
      },
      desk: { knowledgeAction: "faq_external" },
    });
    expect(bigRes.resolution?.wikiPromotion).toBe("over_budget");
    const bigPageId = bigRes.resolution?.wikiPageId;
    if (!bigPageId) throw new Error("missing over-budget wikiPageId");
    const [bigPage] = await server.deps.db
      .select()
      .from(knowledgePages)
      .where(eq(knowledgePages.id, bigPageId));
    expect(bigPage?.docStatus).toBe("draft");

    const { row: policyGap } = await enqueueDecision(
      server.deps.db,
      fromKnowledgeGap({
        workspaceId,
        sectorId: promoSectorId,
        gap: "gap_evidence",
        question: "Internal discount rule?",
        bridgeId,
        destinationEpoch: 1,
        subjectKind: "desk_conversation",
        subjectId: convId,
      }),
    );
    const policyRes = await resolveDecision(server.deps, ports(), owner, policyGap.id, {
      outcome: "resolved",
      choice: "approve",
      note: null,
      wiki: {
        pageId: null,
        title: "Internal discount policy",
        body: "Only managers approve discounts above 15 percent.",
        docKind: "policy",
      },
      desk: { knowledgeAction: "policy" },
    });
    const policyPageId = policyRes.resolution?.wikiPageId;
    if (!policyPageId) throw new Error("missing policy wikiPageId");
    const [policyPage] = await server.deps.db
      .select()
      .from(knowledgePages)
      .where(eq(knowledgePages.id, policyPageId));
    expect(policyPage?.docStatus).toBe("draft");
  });

  test("deskConversationRuntime returns both open and resolved desk decisions", async () => {
    const s = await seedDeskScenario({ pauseReason: "handoff" });
    const { row: openHandoff } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Open handoff",
        title: "Open handoff",
      }),
    );
    const { row: resolvedGap } = await enqueueDecision(
      server.deps.db,
      fromKnowledgeGap({
        workspaceId,
        sectorId,
        gap: "gap_evidence",
        question: "Resolved gap",
        bridgeId: s.bridgeId,
        destinationEpoch: s.convEpoch,
        subjectKind: "desk_conversation",
        subjectId: s.convId,
      }),
    );
    await resolveDecision(server.deps, ports(), lead, resolvedGap.id, {
      outcome: "resolved",
      choice: "answered",
      note: "Done",
      desk: { knowledgeAction: "none" },
    });

    const rt = await deskConversationRuntime(server.deps.db, lead, {
      id: s.convId,
      bridgeId: s.bridgeId,
      workspaceId,
    });
    expect(rt.handoffDecisionId).toBe(openHandoff.id);
    expect(rt.gapDecisionId).toBeNull();
    expect(rt.decisions?.map((d) => ({ id: d.id, kind: d.kind, status: d.status }))).toEqual([
      { id: openHandoff.id, kind: "desk_handoff", status: "pending" },
      { id: resolvedGap.id, kind: "knowledge_gap", status: "resolved" },
    ]);
  });

  test("M1: reply with resumeAi false on open bridge renews existing human_reply pause", async () => {
    const baseNow = server.deps.now();
    const oldPausedAt = new Date(baseNow.getTime() - 25 * 60_000);
    const oldExpiresAt = new Date(baseNow.getTime() + 5 * 60_000);
    const s = await seedDeskScenario({
      audienceMode: "open",
      pauseReason: "human_reply",
      pausedAt: oldPausedAt,
      pauseExpiresAt: oldExpiresAt,
      humanReplyPauseTtlMinutes: 30,
      withActiveTurn: true,
    });
    const relay = deskDecisionRelay(server.deps, { dispatch: async () => true });
    const { row: handoff } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Follow-up reply",
        title: "Renew human pause",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, handoff.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Following up now." }, resumeAi: false },
    });
    await relay.handle(await eventForDecision(handoff.id, true));

    const [convAfter] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, s.convId));
    const [turnAfter] = await server.deps.db
      .select()
      .from(deskTurns)
      .where(eq(deskTurns.conversationId, s.convId));
    expect(convAfter?.pauseReason).toBe("human_reply");
    expect(convAfter?.autoReplyOverride).toBe("off");
    expect(convAfter?.pausedAt?.getTime()).toBeGreaterThan(oldPausedAt.getTime());
    expect(convAfter?.pauseExpiresAt?.getTime()).toBeGreaterThan(oldExpiresAt.getTime());
    expect(turnAfter?.status).toBe("canceled");
  });

  test("M2: resumeAi protects takeover pause unless overrideOperatorPause is true", async () => {
    const s = await seedDeskScenario({ pauseReason: "takeover", withActiveTurn: true });
    const relay = deskDecisionRelay(server.deps, { dispatch: async () => true });
    const { row: blockedDec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Takeover protected",
        title: "Takeover pause 1",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, blockedDec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { resumeAi: true },
    });
    await relay.handle(await eventForDecision(blockedDec.id, true));

    const [afterBlocked] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, s.convId));
    expect(afterBlocked?.pauseReason).toBe("takeover");
    expect(afterBlocked?.autoReplyOverride).toBe("off");
    expect(afterBlocked?.automationGeneration).toBe(1);
    const blockedEvt = await relayAppliedEventForDecision(blockedDec.id);
    expect(blockedEvt.payload).toMatchObject({
      resumeStatus: "blocked",
      resumeBlockReason: "takeover_pause_protected",
    });

    const { row: overrideDec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Takeover override",
        title: "Takeover pause 2",
      }),
    );
    await server.deps.db
      .update(decisionItems)
      .set({ dedupeKey: `takeover-override:${overrideDec.id}` })
      .where(eq(decisionItems.id, overrideDec.id));
    await resolveDecision(server.deps, ports(), lead, overrideDec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { resumeAi: true, overrideOperatorPause: true },
    });
    await relay.handle(await eventForDecision(overrideDec.id, true));

    const [afterCleared] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, s.convId));
    const [turnAfter] = await server.deps.db
      .select()
      .from(deskTurns)
      .where(eq(deskTurns.conversationId, s.convId));
    expect(afterCleared?.pauseReason).toBeNull();
    expect(afterCleared?.autoReplyOverride).toBe("inherit");
    expect(afterCleared?.status).toBe("open");
    expect(afterCleared?.automationGeneration).toBe(2);
    expect(turnAfter?.status).toBe("canceled");
    const overrideEvt = await relayAppliedEventForDecision(overrideDec.id);
    expect(overrideEvt.payload).toMatchObject({
      resumeStatus: "resumed",
      resumeBlockReason: null,
    });
  });

  test("M3: resumeAi on unpaused conversation with autoReplyOverride on preserves override on", async () => {
    const s = await seedDeskScenario({
      autoReplyEnabled: false,
      autoReplyOverride: "on",
      pauseReason: null,
      status: "pending",
      withActiveTurn: true,
    });
    const relay = deskDecisionRelay(server.deps, { dispatch: async () => true });
    const { row: dec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Keep override on",
        title: "Override on resume",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, dec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { resumeAi: true },
    });
    await relay.handle(await eventForDecision(dec.id, true));

    const [convAfter] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, s.convId));
    const [turnAfter] = await server.deps.db
      .select()
      .from(deskTurns)
      .where(eq(deskTurns.conversationId, s.convId));
    expect(convAfter?.autoReplyOverride).toBe("on");
    expect(convAfter?.pauseReason).toBeNull();
    expect(convAfter?.status).toBe("open");
    expect(convAfter?.automationGeneration).toBe(2);
    expect(turnAfter?.status).toBe("canceled");
    const appliedEvt = await relayAppliedEventForDecision(dec.id);
    expect(appliedEvt.payload).toMatchObject({
      replyStatus: "none",
      replySkipReason: null,
      messageId: null,
      resumeStatus: "resumed",
      resumeBlockReason: null,
    });
  });

  test("M5: desk.decision_relay_applied payload durably records skipped and enqueued reply outcomes", async () => {
    const paused = await seedDeskScenario({ enabled: false, pauseReason: "handoff" });
    const relay = deskDecisionRelay(server.deps, { dispatch: async () => true });
    const { row: skippedDec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: paused.bridgeId,
        conversationId: paused.convId,
        destinationEpoch: paused.convEpoch,
        reason: "Bridge paused",
        title: "Skipped reply",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, skippedDec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Should skip." }, resumeAi: false },
    });
    await relay.handle(await eventForDecision(skippedDec.id, true));
    const skippedEvt = await relayAppliedEventForDecision(skippedDec.id);
    expect(skippedEvt.payload).toMatchObject({
      decisionId: skippedDec.id,
      conversationId: paused.convId,
      bridgeId: paused.bridgeId,
      destinationEpoch: paused.convEpoch,
      replyStatus: "skipped",
      replySkipReason: "bridge_paused",
      messageId: null,
      resumeStatus: "none",
      resumeBlockReason: null,
    });

    const live = await seedDeskScenario({ enabled: true, pauseReason: "handoff" });
    const { row: sentDec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: live.bridgeId,
        conversationId: live.convId,
        destinationEpoch: live.convEpoch,
        reason: "Bridge live",
        title: "Enqueued reply",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, sentDec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "On the way." }, resumeAi: false },
    });
    await relay.handle(await eventForDecision(sentDec.id, true));
    const [outMsg] = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, live.convId));
    expect(outMsg?.id).toBeDefined();
    const sentEvt = await relayAppliedEventForDecision(sentDec.id);
    expect(sentEvt.payload).toMatchObject({
      decisionId: sentDec.id,
      conversationId: live.convId,
      bridgeId: live.bridgeId,
      destinationEpoch: live.convEpoch,
      replyStatus: "enqueued",
      replySkipReason: null,
      messageId: outMsg?.id,
      resumeStatus: "none",
      resumeBlockReason: null,
    });
  });

  test("M6: non-Desk process_step knowledge_gap approved with new faq_external page stays draft", async () => {
    const processId = newId("prc");
    const runId = newId("prun");
    const author = { type: "person" as const, id: owner.userId };
    await server.deps.db.insert(processes).values({
      id: processId,
      workspaceId,
      sectorId,
      name: "Non-Desk Process",
      status: "active",
      version: 1,
    });
    await server.deps.db.insert(processVersions).values({
      id: newId("prv"),
      workspaceId,
      processId,
      n: 1,
      spec: {},
      specHash: "h-m6",
      author,
    });
    await server.deps.db.insert(processRuns).values({
      id: runId,
      workspaceId,
      sectorId,
      processId,
      version: 1,
      status: "waiting",
      trigger: "manual",
      workflowId: `proc:${runId}`,
    });
    const { row: stepGap } = await enqueueDecision(
      server.deps.db,
      fromKnowledgeGap({
        workspaceId,
        sectorId,
        processRunId: runId,
        processId,
        gap: "gap_criterion",
        question: "Publish FAQ from process step?",
        subjectKind: "process_step",
        subjectId: "step_faq",
        attempt: 1,
      }),
    );
    const resolved = await resolveDecision(server.deps, ports(), owner, stepGap.id, {
      outcome: "resolved",
      choice: "approve",
      note: null,
      wiki: {
        pageId: null,
        title: `Process step FAQ ${newId("t")}`,
        body: "Draft only because this is not a Desk decision.",
        docKind: "faq_external",
      },
    });
    expect(resolved.resolution?.wikiPromotion ?? null).toBeNull();
    const pageId = resolved.resolution?.wikiPageId;
    if (!pageId) throw new Error("missing wikiPageId");
    const [page] = await server.deps.db.select().from(knowledgePages).where(eq(knowledgePages.id, pageId));
    expect(page?.docStatus).toBe("draft");
  });

  test("m3: concurrent delivery and replay after email_imap externalMessageId overwrite emit one reply and one generation bump", async () => {
    const s = await seedDeskScenario({ pauseReason: "handoff", withActiveTurn: true });
    const dispatched: string[] = [];
    const relay = deskDecisionRelay(server.deps, {
      dispatch: async (_deps, id) => {
        dispatched.push(id);
        return true;
      },
    });
    const { row: concurrentDec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Concurrent delivery",
        title: "Concurrent handoff",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, concurrentDec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Exactly once." }, resumeAi: true },
    });
    const concurrentEv = await eventForDecision(concurrentDec.id, true);
    await Promise.all([relay.handle(concurrentEv), relay.handle(concurrentEv)]);

    const concurrentMsgs = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, s.convId));
    const [concurrentConv] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, s.convId));
    expect(concurrentMsgs).toHaveLength(1);
    expect(dispatched).toHaveLength(1);
    expect(concurrentConv?.automationGeneration).toBe(2);

    const mailConnId = newId("mc");
    const emailBridgeId = newId("ebr");
    const emailConvId = newId("ecv");
    const now = server.deps.now();
    await server.deps.db.insert(mailConnections).values({
      id: mailConnId,
      workspaceId,
      provider: "imap",
      via: "imap",
      address: `desk-${newId("m")}@relay.test`,
      label: "Relay Mail",
      status: "active",
    });
    await server.deps.db.insert(externalBridges).values({
      id: emailBridgeId,
      workspaceId,
      platform: "email",
      provider: "email_imap",
      label: "Email Relay Bridge",
      mailConnectionId: mailConnId,
      sealedSecrets: "sealed",
      webhookSecretHash: `wh-${newId("h")}`,
      destinationEpoch: 1,
      version: 1,
      autoReplyEnabled: true,
      audienceMode: "allowlist",
      allowlistJson: ["customer@relay.test"],
      enabled: true,
      sectorId,
      deskConfig: { debounceMs: 0 },
    });
    await server.deps.db.insert(externalConversations).values({
      id: emailConvId,
      workspaceId,
      bridgeId: emailBridgeId,
      destinationEpoch: 1,
      platform: "email",
      externalKey: "customer@relay.test",
      contactHandle: "customer@relay.test",
      contactName: "Email Customer",
      status: "pending",
      autoReplyOverride: "off",
      pauseReason: "handoff",
      pausedAt: now,
      automationGeneration: 1,
      createdAt: now,
      updatedAt: now,
    });
    await server.deps.db.insert(deskTurns).values({
      id: newId("dtn"),
      workspaceId,
      sectorId,
      bridgeId: emailBridgeId,
      conversationId: emailConvId,
      destinationEpoch: 1,
      bindingRevision: 1,
      automationGeneration: 1,
      status: "pending",
      batchKey: `batch:${emailConvId}:1`,
      firstInboundSeq: 1,
      lastInboundSeq: 1,
      wantedSeq: 1,
      availableAt: now,
      maxWaitAt: new Date(now.getTime() + 60_000),
      autoReplyDeadlineAt: new Date(now.getTime() + 120_000),
    });

    const emailDispatched: string[] = [];
    const emailRelay = deskDecisionRelay(server.deps, {
      dispatch: async (_deps, id) => {
        emailDispatched.push(id);
        await server.deps.db
          .update(externalMessages)
          .set({ externalMessageId: `<smtp-${id}@relay.test>`, deliveryStatus: "sent" })
          .where(eq(externalMessages.id, id));
        return true;
      },
    });
    const { row: emailDec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: emailBridgeId,
        conversationId: emailConvId,
        destinationEpoch: 1,
        reason: "Email replay",
        title: "Email handoff",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, emailDec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Email reply once." }, resumeAi: true },
    });
    const emailEv = await eventForDecision(emailDec.id, true);
    await emailRelay.handle(emailEv);
    await emailRelay.handle(emailEv);

    const emailMsgs = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, emailConvId));
    const [emailConv] = await server.deps.db
      .select()
      .from(externalConversations)
      .where(eq(externalConversations.id, emailConvId));
    expect(emailMsgs).toHaveLength(1);
    expect(emailMsgs[0]?.externalMessageId).toBe(`<smtp-${emailMsgs[0]?.id}@relay.test>`);
    expect(emailDispatched).toHaveLength(1);
    expect(emailConv?.automationGeneration).toBe(2);
  });

  test("persists durable skipped outcomes for all seven early-exit reasons and reads them individually and in batch", async () => {
    const withBridgeForShareOverride = (
      baseDeps: AppDeps,
      override: (rows: unknown[]) => unknown[],
    ): { deps: AppDeps; didIntercept: () => boolean } => {
      let intercepted = false;
      const wrapSelect = (origSelect: typeof baseDeps.db.select): typeof baseDeps.db.select =>
        ((...args: Parameters<typeof baseDeps.db.select>) => {
          const builder = origSelect(...args);
          const origFrom = builder.from.bind(builder);
          builder.from = ((table: unknown) => {
            const fromRes = origFrom(table as never);
            if (table === externalBridges) {
              const origWhere = fromRes.where.bind(fromRes);
              fromRes.where = ((cond: unknown) => {
                const whereRes = origWhere(cond as never);
                const origFor = whereRes.for.bind(whereRes);
                whereRes.for = ((strength: unknown, config?: unknown) => {
                  const forRes = origFor(strength as never, config as never);
                  if (strength === "share") {
                    return Promise.resolve(forRes).then((rows: unknown) => {
                      intercepted = true;
                      return override(Array.isArray(rows) ? rows : []);
                    });
                  }
                  return forRes;
                }) as typeof whereRes.for;
                return whereRes;
              }) as typeof fromRes.where;
            }
            return fromRes;
          }) as typeof builder.from;
          return builder;
        }) as typeof baseDeps.db.select;
      const wrappedDb = {
        transaction: (fn: (tx: unknown) => Promise<unknown>) =>
          baseDeps.db.transaction(async (tx) => {
            const target = tx as unknown as Record<string, unknown>;
            const proxiedTx = new Proxy(target, {
              get(obj, prop, receiver) {
                if (prop === "select") {
                  return wrapSelect((obj.select as typeof baseDeps.db.select).bind(obj));
                }
                const val = Reflect.get(obj, prop, receiver);
                return typeof val === "function" ? val.bind(obj) : val;
              },
            });
            return fn(proxiedTx);
          }),
      } as unknown as typeof baseDeps.db;
      return { deps: { ...baseDeps, db: wrappedDb }, didIntercept: () => intercepted };
    };

    const makeRelayEvent = (opts: {
      decisionId: string;
      conversationId: string;
      bridgeId?: string | null;
      destinationEpoch?: unknown;
      userId?: string;
      replyText?: string;
      resumeAi?: boolean;
    }): BusEvent => {
      const userId = opts.userId ?? lead.userId;
      return {
        id: newId("evt"),
        workspaceId,
        sectorId,
        type: DESK_DECISION_RESOLVED,
        subjectKind: "decision_item",
        subjectId: opts.decisionId,
        actor: { type: "person", id: userId },
        source: "decisions",
        untrusted: false,
        occurredAt: server.deps.now().toISOString(),
        attempt: 1,
        dedupeKey: null,
        payload: {
          decisionId: opts.decisionId,
          conversationId: opts.conversationId,
          bridgeId: opts.bridgeId ?? null,
          destinationEpoch: opts.destinationEpoch,
          outcome: "resolved",
          resolvedByUserId: userId,
          ...(opts.replyText !== undefined ? { replyCustomer: { text: opts.replyText } } : {}),
          resumeAi: opts.resumeAi ?? false,
        },
      };
    };

    const base = await seedDeskScenario({ pauseReason: "handoff" });
    const other = await seedDeskScenario({ pauseReason: "handoff" });
    const epochMismatch = await seedDeskScenario({
      pauseReason: "handoff",
      destinationEpoch: 1,
      bridgeEpoch: 2,
    });
    const relay = deskDecisionRelay(server.deps, { dispatch: async () => true });

    const cases: Array<{
      reason: DeskDecisionRelaySkipReason;
      decisionId: string;
      conversationId: string;
      expectReply: boolean;
      expectResume: boolean;
      run: () => Promise<void>;
    }> = [];

    const dInvalid = newId("dec");
    cases.push({
      reason: "destination_epoch_invalid",
      decisionId: dInvalid,
      conversationId: base.convId,
      expectReply: true,
      expectResume: false,
      run: () =>
        relay.handle(
          makeRelayEvent({
            decisionId: dInvalid,
            conversationId: base.convId,
            bridgeId: base.bridgeId,
            destinationEpoch: "not-an-integer",
            replyText: "Bad epoch",
            resumeAi: false,
          }),
        ),
    });

    const dMissingConv = newId("dec");
    const missingConvId = newId("ecv");
    cases.push({
      reason: "conversation_not_found",
      decisionId: dMissingConv,
      conversationId: missingConvId,
      expectReply: false,
      expectResume: true,
      run: () =>
        relay.handle(
          makeRelayEvent({
            decisionId: dMissingConv,
            conversationId: missingConvId,
            bridgeId: base.bridgeId,
            destinationEpoch: 1,
            resumeAi: true,
          }),
        ),
    });

    const dBridgeMismatch = newId("dec");
    cases.push({
      reason: "bridge_mismatch",
      decisionId: dBridgeMismatch,
      conversationId: base.convId,
      expectReply: true,
      expectResume: true,
      run: () =>
        relay.handle(
          makeRelayEvent({
            decisionId: dBridgeMismatch,
            conversationId: base.convId,
            bridgeId: other.bridgeId,
            destinationEpoch: base.convEpoch,
            replyText: "Wrong bridge",
            resumeAi: true,
          }),
        ),
    });

    const dSectorChanged = newId("dec");
    const sectorChangedOverride = withBridgeForShareOverride(server.deps, (rows) =>
      rows.map((row) => ({ ...(row as Record<string, unknown>), sectorId: otherSectorId })),
    );
    cases.push({
      reason: "bridge_sector_changed",
      decisionId: dSectorChanged,
      conversationId: base.convId,
      expectReply: true,
      expectResume: false,
      run: async () => {
        await deskDecisionRelay(sectorChangedOverride.deps, { dispatch: async () => true }).handle(
          makeRelayEvent({
            decisionId: dSectorChanged,
            conversationId: base.convId,
            bridgeId: base.bridgeId,
            destinationEpoch: base.convEpoch,
            replyText: "Sector changed",
            resumeAi: false,
          }),
        );
        expect(sectorChangedOverride.didIntercept()).toBe(true);
      },
    });

    const dBridgeNotFound = newId("dec");
    const missingBridgeOverride = withBridgeForShareOverride(server.deps, () => []);
    cases.push({
      reason: "bridge_not_found",
      decisionId: dBridgeNotFound,
      conversationId: base.convId,
      expectReply: false,
      expectResume: true,
      run: async () => {
        await deskDecisionRelay(missingBridgeOverride.deps, { dispatch: async () => true }).handle(
          makeRelayEvent({
            decisionId: dBridgeNotFound,
            conversationId: base.convId,
            bridgeId: base.bridgeId,
            destinationEpoch: base.convEpoch,
            resumeAi: true,
          }),
        );
        expect(missingBridgeOverride.didIntercept()).toBe(true);
      },
    });

    const { row: dEpochRow } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: epochMismatch.bridgeId,
        conversationId: epochMismatch.convId,
        destinationEpoch: 1,
        reason: "Epoch skip outcome",
        title: "Epoch skip outcome",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, dEpochRow.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Epoch mismatch" }, resumeAi: true },
    });
    cases.push({
      reason: "destination_epoch_mismatch",
      decisionId: dEpochRow.id,
      conversationId: epochMismatch.convId,
      expectReply: true,
      expectResume: true,
      run: async () => relay.handle(await eventForDecision(dEpochRow.id, true)),
    });

    const dDenied = newId("dec");
    cases.push({
      reason: "access_denied",
      decisionId: dDenied,
      conversationId: base.convId,
      expectReply: true,
      expectResume: true,
      run: () =>
        relay.handle(
          makeRelayEvent({
            decisionId: dDenied,
            conversationId: base.convId,
            bridgeId: base.bridgeId,
            destinationEpoch: base.convEpoch,
            userId: outsider.userId,
            replyText: "Denied reply",
            resumeAi: true,
          }),
        ),
    });

    for (const c of cases) await c.run();

    for (const c of cases) {
      const outcome = await readDeskDecisionRelayOutcome(server.deps.db, workspaceId, c.decisionId);
      expect(outcome).not.toBeNull();
      expect(outcome?.eventType).toBe(DESK_DECISION_RELAY_SKIPPED);
      expect(outcome?.decisionId).toBe(c.decisionId);
      expect(outcome?.conversationId).toBe(c.conversationId);
      expect(outcome?.skipReason).toBe(c.reason);
      expect(outcome?.replyStatus).toBe(c.expectReply ? "skipped" : "none");
      expect(outcome?.replySkipReason).toBe(c.expectReply ? c.reason : null);
      expect(outcome?.resumeStatus).toBe(c.expectResume ? "blocked" : "none");
      expect(outcome?.resumeBlockReason).toBe(c.expectResume ? c.reason : null);
      expect(outcome?.messageId).toBeNull();
      expect(outcome?.deliveryStatus).toBeNull();
      expect(outcome?.deliveryError).toBeNull();
      expect(outcome?.record).toMatchObject({
        id: outcome?.eventId,
        decisionItemId: c.decisionId,
        effectKind: DESK_DECISION_RELAY_EFFECT_KIND,
        targetKind: "desk_conversation",
        targetId: c.conversationId,
        status: "failed",
        detail: c.reason,
      });

      const rows = await server.deps.db
        .select()
        .from(domainEvents)
        .where(
          and(
            eq(domainEvents.workspaceId, workspaceId),
            eq(domainEvents.dedupeKey, `desk_decision_relay:${c.decisionId}`),
          ),
        );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.type).toBe(DESK_DECISION_RELAY_SKIPPED);
      expect(rows[0]?.source).toBe(DESK_DECISION_RELAY_EFFECT_KIND);
      if (
        c.reason === "destination_epoch_invalid" ||
        c.reason === "conversation_not_found" ||
        c.reason === "bridge_mismatch" ||
        c.reason === "bridge_sector_changed" ||
        c.reason === "bridge_not_found"
      ) {
        expect(rows[0]?.sectorId).toBeNull();
      } else {
        expect(rows[0]?.sectorId).toBe(sectorId);
      }
    }

    const batched = await listDeskDecisionRelayOutcomes(server.deps.db, workspaceId, [
      ...cases.map((c) => c.decisionId),
      "non-existent-decision",
    ]);
    expect(batched.size).toBe(cases.length);
    for (const c of cases) {
      const item = batched.get(c.decisionId);
      expect(item?.skipReason).toBe(c.reason);
      expect(item?.record.status).toBe("failed");
    }
    expect(await readDeskDecisionRelayOutcome(server.deps.db, workspaceId, "missing")).toBeNull();
    expect((await listDeskDecisionRelayOutcomes(server.deps.db, workspaceId, [])).size).toBe(0);
  });

  test("projects live deliveryStatus from external_messages without storing it in domain_events.payload", async () => {
    const s = await seedDeskScenario({ enabled: true, pauseReason: "handoff" });
    const relay = deskDecisionRelay(server.deps, { dispatch: async () => true });
    const { row: dec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: s.bridgeId,
        conversationId: s.convId,
        destinationEpoch: s.convEpoch,
        reason: "Live delivery projection",
        title: "Live delivery projection",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, dec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Status updates live." }, resumeAi: false },
    });
    await relay.handle(await eventForDecision(dec.id, true));

    const appliedEvt = await relayAppliedEventForDecision(dec.id);
    expect("deliveryStatus" in appliedEvt.payload).toBe(false);
    const [outMsg] = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, s.convId));
    if (!outMsg) throw new Error("missing enqueued message");

    const transitions: Array<{
      deliveryStatus:
        | "pending"
        | "sending"
        | "sent"
        | "delivered"
        | "read"
        | "failed"
        | "ambiguous"
        | "revoked";
      deliveryError: string | null;
      expectedStatus: "pending" | "succeeded" | "failed" | "ambiguous" | "canceled";
      expectedDetail: string | null;
    }> = [
      { deliveryStatus: "pending", deliveryError: null, expectedStatus: "pending", expectedDetail: null },
      { deliveryStatus: "sending", deliveryError: null, expectedStatus: "pending", expectedDetail: null },
      { deliveryStatus: "sent", deliveryError: null, expectedStatus: "succeeded", expectedDetail: null },
      { deliveryStatus: "delivered", deliveryError: null, expectedStatus: "succeeded", expectedDetail: null },
      { deliveryStatus: "read", deliveryError: null, expectedStatus: "succeeded", expectedDetail: null },
      {
        deliveryStatus: "failed",
        deliveryError: "smtp_550",
        expectedStatus: "failed",
        expectedDetail: "smtp_550",
      },
      {
        deliveryStatus: "failed",
        deliveryError: null,
        expectedStatus: "failed",
        expectedDetail: "delivery_failed",
      },
      {
        deliveryStatus: "ambiguous",
        deliveryError: null,
        expectedStatus: "ambiguous",
        expectedDetail: "delivery_ambiguous",
      },
      {
        deliveryStatus: "revoked",
        deliveryError: "deleted_by_sender",
        expectedStatus: "canceled",
        expectedDetail: "deleted_by_sender",
      },
      {
        deliveryStatus: "revoked",
        deliveryError: null,
        expectedStatus: "canceled",
        expectedDetail: "delivery_revoked",
      },
    ];

    let step = 1;
    for (const t of transitions) {
      const updatedAt = new Date(server.deps.now().getTime() + step++ * 1000);
      await server.deps.db
        .update(externalMessages)
        .set({ deliveryStatus: t.deliveryStatus, deliveryError: t.deliveryError, updatedAt })
        .where(eq(externalMessages.id, outMsg.id));

      const outcome = await readDeskDecisionRelayOutcome(server.deps.db, workspaceId, dec.id);
      expect(outcome?.eventType).toBe(DESK_DECISION_RELAY_APPLIED);
      expect(outcome?.replyStatus).toBe("enqueued");
      expect(outcome?.messageId).toBe(outMsg.id);
      expect(outcome?.deliveryStatus).toBe(t.deliveryStatus);
      expect(outcome?.deliveryError).toBe(t.deliveryError);
      expect(outcome?.record).toMatchObject({
        id: appliedEvt.id,
        decisionItemId: dec.id,
        effectKind: DESK_DECISION_RELAY_EFFECT_KIND,
        targetKind: "desk_message",
        targetId: outMsg.id,
        status: t.expectedStatus,
        detail: t.expectedDetail,
        recordedAt: updatedAt.toISOString(),
      });
    }

    const evtAfter = await relayAppliedEventForDecision(dec.id);
    expect("deliveryStatus" in evtAfter.payload).toBe(false);

    await server.deps.db.delete(externalMessages).where(eq(externalMessages.id, outMsg.id));
    const missingMsgOutcome = await readDeskDecisionRelayOutcome(server.deps.db, workspaceId, dec.id);
    expect(missingMsgOutcome?.deliveryStatus).toBeNull();
    expect(missingMsgOutcome?.deliveryError).toBeNull();
    expect(missingMsgOutcome?.record.status).toBe("failed");
    expect(missingMsgOutcome?.record.detail).toBe("message_not_found");

    const op = await seedDeskScenario({ enabled: true, pauseReason: "operator" });
    const { row: blockedReplyDec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: op.bridgeId,
        conversationId: op.convId,
        destinationEpoch: op.convEpoch,
        reason: "Reply sent but resume blocked",
        title: "Blocked resume with reply",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, blockedReplyDec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Reply still sent." }, resumeAi: true },
    });
    await relay.handle(await eventForDecision(blockedReplyDec.id, true));
    const [opMsg] = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, op.convId));
    if (!opMsg) throw new Error("missing operator reply message");
    const pendingBlocked = await readDeskDecisionRelayOutcome(
      server.deps.db,
      workspaceId,
      blockedReplyDec.id,
    );
    expect(pendingBlocked?.record.status).toBe("pending");
    expect(pendingBlocked?.record.detail).toBe("operator_pause_protected");
    await server.deps.db
      .update(externalMessages)
      .set({ deliveryStatus: "sent" })
      .where(eq(externalMessages.id, opMsg.id));
    const sentBlocked = await readDeskDecisionRelayOutcome(server.deps.db, workspaceId, blockedReplyDec.id);
    expect(sentBlocked?.record.status).toBe("failed");
    expect(sentBlocked?.record.detail).toBe("operator_pause_protected");

    const opPaused = await seedDeskScenario({ enabled: false, pauseReason: "operator" });
    const { row: bothFailedDec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: opPaused.bridgeId,
        conversationId: opPaused.convId,
        destinationEpoch: opPaused.convEpoch,
        reason: "Both skipped and blocked",
        title: "Skipped reply and blocked resume",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, bothFailedDec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Blocked send." }, resumeAi: true },
    });
    await relay.handle(await eventForDecision(bothFailedDec.id, true));
    const bothFailed = await readDeskDecisionRelayOutcome(server.deps.db, workspaceId, bothFailedDec.id);
    expect(bothFailed?.record.status).toBe("failed");
    expect(bothFailed?.record.detail).toBe("bridge_paused;operator_pause_protected");
  });

  test("preserves durable applied and skipped outcomes on duplicate replay even after state changes", async () => {
    const appliedScenario = await seedDeskScenario({ enabled: true, pauseReason: "handoff" });
    const relay = deskDecisionRelay(server.deps, { dispatch: async () => true });
    const { row: appliedDec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: appliedScenario.bridgeId,
        conversationId: appliedScenario.convId,
        destinationEpoch: appliedScenario.convEpoch,
        reason: "Replay after mutation",
        title: "Replay after mutation",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, appliedDec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Applied once." }, resumeAi: false },
    });
    const appliedInputEvt = await eventForDecision(appliedDec.id, true);
    await relay.handle(appliedInputEvt);

    const originalEvt = await relayAppliedEventForDecision(appliedDec.id);
    await server.deps.db
      .update(externalBridges)
      .set({ enabled: false, destinationEpoch: 99 })
      .where(eq(externalBridges.id, appliedScenario.bridgeId));
    await relay.handle(appliedInputEvt);
    await relay.handle({
      ...appliedInputEvt,
      id: newId("evt"),
      actor: { type: "person", id: outsider.userId },
      payload: { ...appliedInputEvt.payload, resolvedByUserId: outsider.userId },
    });

    const appliedRows = await server.deps.db
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, workspaceId),
          eq(domainEvents.dedupeKey, `desk_decision_relay:${appliedDec.id}`),
        ),
      );
    expect(appliedRows).toHaveLength(1);
    expect(appliedRows[0]?.id).toBe(originalEvt.id);
    expect(appliedRows[0]?.type).toBe(DESK_DECISION_RELAY_APPLIED);
    expect(appliedRows[0]?.payload).toEqual(originalEvt.payload);

    const skipScenario = await seedDeskScenario({
      enabled: true,
      pauseReason: "handoff",
      destinationEpoch: 1,
      bridgeEpoch: 2,
    });
    const { row: skippedDec } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId,
        sectorId,
        bridgeId: skipScenario.bridgeId,
        conversationId: skipScenario.convId,
        destinationEpoch: 1,
        reason: "Skip replay",
        title: "Skip replay",
      }),
    );
    await resolveDecision(server.deps, ports(), lead, skippedDec.id, {
      outcome: "resolved",
      choice: "answered",
      note: null,
      desk: { replyCustomer: { text: "Should stay skipped." }, resumeAi: false },
    });
    const skipInputEvt = await eventForDecision(skippedDec.id, true);
    await relay.handle(skipInputEvt);

    const firstSkip = await readDeskDecisionRelayOutcome(server.deps.db, workspaceId, skippedDec.id);
    expect(firstSkip?.eventType).toBe(DESK_DECISION_RELAY_SKIPPED);
    expect(firstSkip?.skipReason).toBe("destination_epoch_mismatch");

    await server.deps.db
      .update(externalBridges)
      .set({ destinationEpoch: 1 })
      .where(eq(externalBridges.id, skipScenario.bridgeId));
    await relay.handle(skipInputEvt);

    const skippedRows = await server.deps.db
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, workspaceId),
          eq(domainEvents.dedupeKey, `desk_decision_relay:${skippedDec.id}`),
        ),
      );
    expect(skippedRows).toHaveLength(1);
    expect(skippedRows[0]?.id).toBe(firstSkip?.eventId);
    expect(skippedRows[0]?.type).toBe(DESK_DECISION_RELAY_SKIPPED);
    const msgsAfterSkipReplay = await server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, skipScenario.convId));
    expect(msgsAfterSkipReplay).toHaveLength(0);
  });

  test("durably skips invalid destinationEpoch before approval execution and no-action early return", async () => {
    const s = await seedDeskScenario({ enabled: true, pauseReason: "handoff" });
    const dispatched: string[] = [];
    const relay = deskDecisionRelay(server.deps, {
      dispatch: async (_deps, id) => {
        dispatched.push(id);
        return true;
      },
    });
    const risk = new DeskRiskSession({ origin: "process", conversationId: s.convId, untrusted: true });
    risk.recordSource({ kind: "process_step_private", resourceId: "query_base:secret" });
    const effectKey = `invalid-epoch-approval:${newId("k")}`;
    const approval = await sendDeskMessageWithEffect(server.deps, {
      workspaceId,
      conversationId: s.convId,
      effectKey,
      origin: "process",
      body: "Private balance reply",
      risk,
      expectedBridgeId: s.bridgeId,
      expectedDestinationEpoch: s.convEpoch,
    });
    if (approval.kind !== "approval_required") {
      throw new Error(`expected approval_required: ${JSON.stringify(approval)}`);
    }

    await relay.handle({
      id: newId("evt"),
      workspaceId,
      sectorId,
      type: DESK_DECISION_RESOLVED,
      subjectKind: "decision_item",
      subjectId: approval.decisionId,
      actor: { type: "person", id: lead.userId },
      source: "decisions",
      untrusted: false,
      occurredAt: server.deps.now().toISOString(),
      attempt: 1,
      dedupeKey: null,
      payload: {
        decisionId: approval.decisionId,
        conversationId: s.convId,
        bridgeId: s.bridgeId,
        destinationEpoch: "bad",
        outcome: "resolved",
        resolvedByUserId: lead.userId,
        tool: DESK_SEND_MESSAGE_TOOL,
        choice: "approve",
        payloadHash: approval.payloadHash,
      },
    });

    const approvalEvents = await server.deps.db
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, workspaceId),
          eq(domainEvents.dedupeKey, `desk_decision_relay:${approval.decisionId}`),
        ),
      );
    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]?.type).toBe(DESK_DECISION_RELAY_SKIPPED);
    const approvalOutcome = await readDeskDecisionRelayOutcome(
      server.deps.db,
      workspaceId,
      approval.decisionId,
    );
    expect(approvalOutcome).toMatchObject({
      eventType: DESK_DECISION_RELAY_SKIPPED,
      skipReason: "destination_epoch_invalid",
      replyStatus: "none",
      resumeStatus: "none",
    });
    const [decisionAfter] = await server.deps.db
      .select({ status: decisionItems.status, resolvedBy: decisionItems.resolvedBy })
      .from(decisionItems)
      .where(eq(decisionItems.id, approval.decisionId));
    expect(decisionAfter).toEqual({ status: "pending", resolvedBy: null });
    const [effectAfter] = await server.deps.db
      .select({ status: effectKeys.status })
      .from(effectKeys)
      .where(
        and(
          eq(effectKeys.workspaceId, workspaceId),
          eq(effectKeys.key, deskEffectStorageKey(workspaceId, s.convId, effectKey)),
        ),
      );
    expect(effectAfter?.status).toBe("pending");
    expect(
      await server.deps.db
        .select()
        .from(externalMessages)
        .where(eq(externalMessages.conversationId, s.convId)),
    ).toHaveLength(0);
    expect(dispatched).toHaveLength(0);

    const noActionDecisionId = newId("dec");
    await relay.handle({
      id: newId("evt"),
      workspaceId,
      sectorId,
      type: DESK_DECISION_RESOLVED,
      subjectKind: "decision_item",
      subjectId: noActionDecisionId,
      actor: { type: "person", id: lead.userId },
      source: "decisions",
      untrusted: false,
      occurredAt: server.deps.now().toISOString(),
      attempt: 1,
      dedupeKey: null,
      payload: {
        decisionId: noActionDecisionId,
        conversationId: s.convId,
        bridgeId: s.bridgeId,
        destinationEpoch: 1.5,
        outcome: "resolved",
        resolvedByUserId: lead.userId,
        replyCustomer: null,
        resumeAi: false,
      },
    });

    const noActionEvents = await server.deps.db
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, workspaceId),
          eq(domainEvents.dedupeKey, `desk_decision_relay:${noActionDecisionId}`),
        ),
      );
    expect(noActionEvents).toHaveLength(1);
    expect(noActionEvents[0]?.type).toBe(DESK_DECISION_RELAY_SKIPPED);
    const noActionOutcome = await readDeskDecisionRelayOutcome(
      server.deps.db,
      workspaceId,
      noActionDecisionId,
    );
    expect(noActionOutcome).toMatchObject({
      eventType: DESK_DECISION_RELAY_SKIPPED,
      skipReason: "destination_epoch_invalid",
      replyStatus: "none",
      resumeStatus: "none",
    });
    expect(
      await server.deps.db
        .select()
        .from(externalMessages)
        .where(eq(externalMessages.conversationId, s.convId)),
    ).toHaveLength(0);
    expect(dispatched).toHaveLength(0);
  });
});
