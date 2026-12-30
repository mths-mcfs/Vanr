import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Role } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, seedWorkspace } from "../../test/seed";
import type { WorkspaceMember } from "../context";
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
import { deskDecisionRelay } from "./decision-relay";
import { deskConversationRuntime } from "./outcomes";

const {
  decisionItems,
  deskTurns,
  domainEvents,
  externalBridges,
  externalConversations,
  externalMessages,
  knowledgePages,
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
  enabled?: boolean;
  pauseReason?: "human_reply" | "handoff" | "takeover" | "operator" | null;
  status?: "open" | "pending" | "resolved";
  destinationEpoch?: number;
  bridgeEpoch?: number;
  prefixTokenLimit?: number;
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
    autoReplyEnabled: true,
    audienceMode: opts?.audienceMode ?? "allowlist",
    ...(opts?.audienceMode === "open" ? {} : { allowlist: [phone] }),
    enabled: opts?.enabled ?? true,
    sectorId,
    deskConfig: {
      debounceMs: 0,
      ...(opts?.prefixTokenLimit !== undefined ? { prefixTokenLimit: opts.prefixTokenLimit } : {}),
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
    autoReplyOverride: paused ? "off" : "inherit",
    pauseReason: opts?.pauseReason ?? null,
    pausedAt: paused ? now : null,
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
});
