import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  ActorRef,
  DecisionBrief,
  DecisionOutcomeRecord,
  DecisionResolution,
  Role,
  WikiDocStatus,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { swapPrincipal } from "../../test/principal";
import { memberOf, seedWorkspace } from "../../test/seed";
import type { AppEnv, WorkspaceMember } from "../context";
import { errorBody, HttpError } from "../http";
import { registerDecisions } from "../routes/decisions";
import type { RunningServer } from "../server";
import { WORKSPACE } from "../workspace-scope";
import { listDecisionOutcomes } from "./outcomes";
import { fromApproval, fromDeskHandoff, fromKnowledgeGap } from "./projectors";
import { getDecision, listDecisions } from "./query";
import { type DecisionPorts, enqueueDecision } from "./service";

const {
  approvals,
  decisionItems,
  domainEvents,
  externalBridges,
  externalConversations,
  externalMessages,
  knowledgePages,
  memories,
  processes,
  processRuns,
  processVersions,
  sectorMembers,
  sectors,
} = schema;

let server: RunningServer;
let ws: string;
let otherWs: string;
let secA: string;
let secB: string;
let primaryAgentId: string;
let bridgeId: string;
let convId: string;

const people: Record<"owner" | "leadA" | "outsider" | "foreignOwner", WorkspaceMember> = {} as never;
const noopPorts = {} as DecisionPorts;

let currentMember: WorkspaceMember;
let app: Hono<AppEnv>;

beforeAll(async () => {
  server = await startTestServer();
  const owner = await signedIn(server, "Owner", "owner@outcomes.test");
  ({ workspaceId: ws } = await seedWorkspace(server, owner, "Outcomes"));
  people.owner = { workspaceId: ws, userId: owner.user.id, role: "owner", handle: "owner" };

  const add = async (key: "leadA" | "outsider", role: Role) => {
    const p = await memberOf(server, ws, key, `${key}@outcomes.test`, role);
    people[key] = { workspaceId: ws, userId: p.user.id, role, handle: key };
  };
  await add("leadA", "member");
  await add("outsider", "member");

  const foreign = await signedIn(server, "Foreign", "foreign@outcomes.test");
  ({ workspaceId: otherWs } = await seedWorkspace(server, foreign, "Other"));
  people.foreignOwner = {
    workspaceId: otherWs,
    userId: foreign.user.id,
    role: "owner",
    handle: "foreign",
  };

  secA = newId("sec");
  secB = newId("sec");
  await server.deps.db.insert(sectors).values([
    { id: secA, workspaceId: ws, name: "Alpha", slug: "alpha" },
    { id: secB, workspaceId: ws, name: "Beta", slug: "beta" },
  ]);
  await server.deps.db
    .insert(sectorMembers)
    .values([{ workspaceId: ws, sectorId: secA, userId: people.leadA.userId, role: "lead" }]);

  primaryAgentId = newId("agt");
  await swapPrincipal(server.deps.db, {
    id: primaryAgentId,
    workspaceId: ws,
    name: "Chief",
    handle: "chief",
    model: "claude-haiku-5-5",
    ownerUserId: people.owner.userId,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });

  bridgeId = newId("brg");
  convId = newId("ecv");
  const now = server.deps.now();
  await server.deps.db.insert(externalBridges).values({
    id: bridgeId,
    workspaceId: ws,
    platform: "whatsapp",
    provider: "uazapi",
    label: "Support WA",
    sealedSecrets: "sealed",
    webhookSecretHash: `wh-${newId("h")}`,
    destinationEpoch: 1,
    version: 1,
    autoReplyEnabled: true,
    audienceMode: "allowlist",
    allowlistJson: ["5511999990000"],
    enabled: true,
    sectorId: secA,
    deskConfig: { debounceMs: 0 },
  });
  await server.deps.db.insert(externalConversations).values({
    id: convId,
    workspaceId: ws,
    bridgeId,
    destinationEpoch: 1,
    platform: "whatsapp",
    externalKey: "5511999990000",
    contactHandle: "5511999990000",
    contactName: "Dana",
    status: "pending",
    autoReplyOverride: "off",
    pauseReason: "handoff",
    pausedAt: now,
    automationGeneration: 1,
    createdAt: now,
    updatedAt: now,
  });

  currentMember = people.owner;
  app = new Hono<AppEnv>();
  app.onError((err, c) =>
    err instanceof HttpError
      ? c.json(errorBody(err.code, err.message, err.params), err.status)
      : c.json(errorBody("internal", String(err)), 500),
  );
  app.use("*", async (c, next) => {
    c.set("deps", server.deps);
    c.set("member", currentMember);
    await next();
  });
  registerDecisions(app, noopPorts);
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
});

async function seedPage(opts: {
  workspaceId?: string;
  title?: string;
  docStatus?: WikiDocStatus;
  access?: unknown;
  deletedAt?: Date | null;
}) {
  const id = newId("pg");
  const docStatus = opts.docStatus ?? "draft";
  await server.deps.db.insert(knowledgePages).values({
    id,
    workspaceId: opts.workspaceId ?? ws,
    slug: id,
    title: opts.title ?? id,
    docStatus,
    officialVersion: docStatus === "official" ? 1 : null,
    updatedBy: { type: "person", id: people.owner.userId },
    access: (opts.access ?? null) as never,
    deletedAt: opts.deletedAt ?? null,
  });
  return id;
}

async function seedRun(
  status: typeof processRuns.$inferSelect.status,
  opts: { sectorId?: string; errorCode?: string | null; error?: string | null } = {},
) {
  const processId = newId("prc");
  const runId = newId("prun");
  const sectorId = opts.sectorId ?? secA;
  const author: ActorRef = { type: "person", id: people.owner.userId };
  await server.deps.db.insert(processes).values({
    id: processId,
    workspaceId: ws,
    sectorId,
    name: "Flow",
    status: "active",
    version: 1,
  });
  await server.deps.db.insert(processVersions).values({
    id: newId("prv"),
    workspaceId: ws,
    processId,
    n: 1,
    spec: {},
    specHash: "h",
    author,
  });
  await server.deps.db.insert(processRuns).values({
    id: runId,
    workspaceId: ws,
    sectorId,
    processId,
    version: 1,
    status,
    trigger: "manual",
    errorCode: opts.errorCode ?? null,
    error: opts.error ?? null,
    finishedAt:
      status === "succeeded" || status === "failed" || status === "canceled" ? server.deps.now() : null,
  });
  return { processId, runId };
}

async function seedDecision(opts: {
  workspaceId?: string;
  sectorId?: string | null;
  processRunId?: string | null;
  resolution?: DecisionResolution | null;
  subjectKind?: string;
  subjectId?: string;
  brief?: Partial<DecisionBrief>;
}) {
  const workspaceId = opts.workspaceId ?? ws;
  const { row } = await enqueueDecision(
    server.deps.db,
    fromKnowledgeGap({
      workspaceId,
      sectorId: opts.sectorId === undefined ? secA : opts.sectorId,
      processRunId: opts.processRunId ?? null,
      gap: "gap_criterion",
      question: "Need decision",
      subjectKind: opts.subjectKind ?? "agent_call",
      subjectId: opts.subjectId ?? newId("subj"),
      ...(opts.brief ? { brief: opts.brief } : {}),
    }),
  );
  if (opts.resolution) {
    const at = server.deps.now();
    await server.deps.db
      .update(decisionItems)
      .set({
        status: "resolved",
        resolution: opts.resolution,
        resolvedAt: at,
        resolvedBy: people.owner.userId,
      })
      .where(eq(decisionItems.id, row.id));
  }
  return row.id;
}

describe("listDecisionOutcomes", () => {
  test("projects wiki outcomes with promotion status and fails closed for unreadable or deleted pages", async () => {
    const visibleCases: {
      docStatus: WikiDocStatus;
      wikiPromotion: DecisionResolution["wikiPromotion"];
      expected: DecisionOutcomeRecord["status"];
    }[] = [
      { docStatus: "official", wikiPromotion: "promoted", expected: "succeeded" },
      { docStatus: "official", wikiPromotion: "conflicts", expected: "succeeded" },
      { docStatus: "draft", wikiPromotion: "conflicts", expected: "pending" },
      { docStatus: "draft", wikiPromotion: "over_budget", expected: "pending" },
      { docStatus: "draft", wikiPromotion: "failed", expected: "failed" },
    ];
    for (const tc of visibleCases) {
      const pageId = await seedPage({ title: `Policy ${tc.wikiPromotion}`, docStatus: tc.docStatus });
      const decisionId = await seedDecision({
        resolution: {
          choice: "approve",
          note: null,
          wikiPageId: pageId,
          wikiPromotion: tc.wikiPromotion,
        },
      });
      const outcomes = await listDecisionOutcomes(server.deps.db, people.leadA, decisionId);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({
        id: `outcome:${decisionId}:wiki_write:${pageId}`,
        decisionItemId: decisionId,
        effectKind: "wiki_write",
        targetKind: "wiki_page",
        targetId: pageId,
        status: tc.expected,
        detail: `Policy ${tc.wikiPromotion} (${tc.docStatus})`,
      });
    }

    const secretPageId = await seedPage({
      title: "Executive Compensation",
      docStatus: "official",
      access: { kind: "private", principals: [`user:${people.owner.userId}`] },
    });
    const deletedPageId = await seedPage({
      title: "Deleted Rule",
      docStatus: "draft",
      deletedAt: server.deps.now(),
    });
    const foreignPageId = await seedPage({
      workspaceId: otherWs,
      title: "Other Tenant Rule",
      docStatus: "official",
    });

    for (const hiddenId of [secretPageId, deletedPageId, foreignPageId]) {
      const decisionId = await seedDecision({
        resolution: { choice: "approve", note: null, wikiPageId: hiddenId, wikiPromotion: "conflicts" },
      });
      const outcomes = await listDecisionOutcomes(server.deps.db, people.leadA, decisionId);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({
        id: `outcome:${decisionId}:wiki_write`,
        decisionItemId: decisionId,
        effectKind: "wiki_write",
        targetKind: null,
        targetId: null,
        status: "pending",
        detail: null,
      });
      expect(JSON.stringify(outcomes)).not.toContain(hiddenId);
      expect(JSON.stringify(outcomes)).not.toContain("Executive Compensation");
      expect(JSON.stringify(outcomes)).not.toContain("Deleted Rule");
      expect(JSON.stringify(outcomes)).not.toContain("Other Tenant Rule");
    }
  });

  test("projects precedent outcomes with sector visibility checks and missing-precedent failure", async () => {
    const longText = "A".repeat(200);
    const visibleMemId = newId("mem");
    const wsMemId = newId("mem");
    const hiddenMemId = newId("mem");
    await server.deps.db.insert(memories).values([
      {
        id: visibleMemId,
        workspaceId: ws,
        scope: "sector",
        sectorId: secA,
        path: "refund/limit",
        text: longText,
        kind: "decision",
      },
      {
        id: wsMemId,
        workspaceId: ws,
        scope: "workspace",
        sectorId: null,
        path: "global/rule",
        text: "Always verify receipt",
        kind: "decision",
      },
      {
        id: hiddenMemId,
        workspaceId: ws,
        scope: "sector",
        sectorId: secB,
        path: "beta/secret",
        text: "Classified beta rule",
        kind: "decision",
      },
    ]);

    const decVisible = await seedDecision({
      resolution: { choice: "approve", note: null, precedentId: visibleMemId },
    });
    const [visibleOutcome] = await listDecisionOutcomes(server.deps.db, people.leadA, decVisible);
    expect(visibleOutcome).toMatchObject({
      id: `outcome:${decVisible}:precedent_write:${visibleMemId}`,
      effectKind: "precedent_write",
      targetKind: "precedent",
      targetId: visibleMemId,
      status: "succeeded",
    });
    expect(visibleOutcome?.detail?.startsWith("refund/limit: ")).toBe(true);
    expect(visibleOutcome?.detail?.length).toBe(160);

    const decWs = await seedDecision({
      resolution: { choice: "approve", note: null, precedentId: wsMemId },
    });
    const [wsOutcome] = await listDecisionOutcomes(server.deps.db, people.leadA, decWs);
    expect(wsOutcome).toMatchObject({
      targetKind: "precedent",
      targetId: wsMemId,
      status: "succeeded",
      detail: "global/rule: Always verify receipt",
    });

    const decHidden = await seedDecision({
      resolution: { choice: "approve", note: null, precedentId: hiddenMemId },
    });
    const [hiddenOutcome] = await listDecisionOutcomes(server.deps.db, people.leadA, decHidden);
    expect(hiddenOutcome).toMatchObject({
      id: `outcome:${decHidden}:precedent_write`,
      effectKind: "precedent_write",
      targetKind: "precedent",
      targetId: null,
      status: "succeeded",
      detail: null,
    });
    expect(JSON.stringify(hiddenOutcome)).not.toContain("Classified beta rule");
    expect(JSON.stringify(hiddenOutcome)).not.toContain(hiddenMemId);

    const decMissing = await seedDecision({
      resolution: { choice: "approve", note: null, precedentId: "mem_nonexistent" },
    });
    const [missingOutcome] = await listDecisionOutcomes(server.deps.db, people.leadA, decMissing);
    expect(missingOutcome).toMatchObject({
      id: `outcome:${decMissing}:precedent_write`,
      effectKind: "precedent_write",
      targetKind: "precedent",
      targetId: null,
      status: "failed",
      detail: null,
    });
  });

  test("projects desk relay outcomes from external_messages, event payloads, pending/skipped/dead states, resume-only actions, and redacts inaccessible conversations", async () => {
    const insertRelayDecision = async (opts: {
      payload?: Record<string, unknown>;
      deliveryStatus?: typeof externalMessages.$inferSelect.deliveryStatus;
      deliveryError?: string | null;
      withEvent?: boolean;
      replyText?: string;
      resumeAi?: boolean;
      resolvedEventStatus?: typeof domainEvents.$inferSelect.status;
    }) => {
      const { row } = await enqueueDecision(
        server.deps.db,
        fromDeskHandoff({
          workspaceId: ws,
          sectorId: secA,
          bridgeId,
          conversationId: convId,
          reason: "Escalated",
          title: `Handoff ${newId("t")}`,
        }),
      );
      const now = server.deps.now();
      const deskActions =
        opts.replyText || opts.resumeAi
          ? {
              ...(opts.replyText ? { replyCustomer: { text: opts.replyText } } : {}),
              ...(opts.resumeAi ? { resumeAi: true } : {}),
            }
          : undefined;
      await server.deps.db
        .update(decisionItems)
        .set({
          status: "resolved",
          resolvedAt: now,
          resolvedBy: people.leadA.userId,
          resolution: {
            choice: "taken",
            note: null,
            ...(deskActions ? { deskActions } : {}),
          },
        })
        .where(eq(decisionItems.id, row.id));

      if (opts.resolvedEventStatus) {
        await server.deps.db.insert(domainEvents).values({
          id: newId("evt"),
          workspaceId: ws,
          sectorId: secA,
          type: "desk.decision_resolved",
          subjectKind: "decision_item",
          subjectId: row.id,
          dedupeKey: `desk_decision_resolved:${row.id}`,
          payload: { decisionId: row.id, conversationId: convId },
          status: opts.resolvedEventStatus,
          deliveredAt: opts.resolvedEventStatus === "delivered" ? now : null,
          occurredAt: now,
        });
      }

      let messageId: string | undefined;
      if (opts.deliveryStatus) {
        messageId = newId("emsg");
        await server.deps.db.insert(externalMessages).values({
          id: messageId,
          workspaceId: ws,
          conversationId: convId,
          bridgeId,
          destinationEpoch: 1,
          direction: "outbound",
          senderType: "person",
          senderId: people.leadA.userId,
          body: "Hello",
          deliveryStatus: opts.deliveryStatus,
          deliveryError: opts.deliveryError ?? null,
        });
      }
      if (opts.withEvent !== false) {
        await server.deps.db.insert(domainEvents).values({
          id: newId("evt"),
          workspaceId: ws,
          sectorId: secA,
          type: "desk.decision_relay_applied",
          subjectKind: "decision_item",
          subjectId: row.id,
          payload: {
            decisionId: row.id,
            conversationId: convId,
            ...(messageId ? { messageId } : {}),
            ...(opts.payload ?? {}),
          },
          status: "delivered",
          deliveredAt: now,
          occurredAt: now,
        });
      }
      return row.id;
    };

    const cases: {
      opts: Parameters<typeof insertRelayDecision>[0];
      expectedEffect?: string;
      expectedStatus: DecisionOutcomeRecord["status"];
      expectedDetail: string | null;
      expectedIdSuffix?: string;
    }[] = [
      { opts: { deliveryStatus: "sent" }, expectedStatus: "succeeded", expectedDetail: "sent" },
      { opts: { deliveryStatus: "delivered" }, expectedStatus: "succeeded", expectedDetail: "delivered" },
      {
        opts: { deliveryStatus: "failed", deliveryError: "timeout" },
        expectedStatus: "failed",
        expectedDetail: "timeout",
      },
      { opts: { deliveryStatus: "ambiguous" }, expectedStatus: "ambiguous", expectedDetail: "ambiguous" },
      {
        opts: { payload: { status: "canceled", detail: "operator_canceled" } },
        expectedStatus: "canceled",
        expectedDetail: "operator_canceled",
      },
      {
        opts: { payload: { replyStatus: "skipped", replySkipReason: "empty_target" } },
        expectedStatus: "failed",
        expectedDetail: "empty_target",
      },
      {
        opts: { payload: { replyStatus: "enqueued" } },
        expectedStatus: "pending",
        expectedDetail: "enqueued",
      },
      {
        opts: { payload: { replyStatus: "none", resumeStatus: "resumed" } },
        expectedEffect: "desk_resume",
        expectedStatus: "succeeded",
        expectedDetail: "ai_resumed",
      },
      {
        opts: {
          payload: {
            replyStatus: "none",
            resumeStatus: "blocked",
            resumeBlockReason: "operator_pause_protected",
          },
        },
        expectedEffect: "desk_resume",
        expectedStatus: "canceled",
        expectedDetail: "operator_pause_protected",
      },
      {
        opts: { withEvent: false, replyText: "We are looking into it" },
        expectedStatus: "pending",
        expectedDetail: null,
        expectedIdSuffix: "desk_reply:pending",
      },
      {
        opts: { withEvent: false, replyText: "Pending relay", resolvedEventStatus: "pending" },
        expectedStatus: "pending",
        expectedDetail: null,
        expectedIdSuffix: "desk_reply:pending",
      },
      {
        opts: { withEvent: false, replyText: "Skipped relay", resolvedEventStatus: "delivered" },
        expectedStatus: "failed",
        expectedDetail: "reply_skipped",
      },
      {
        opts: { withEvent: false, replyText: "Dead relay", resolvedEventStatus: "dead" },
        expectedStatus: "failed",
        expectedDetail: "reply_skipped",
      },
      {
        opts: { withEvent: false, resumeAi: true },
        expectedEffect: "desk_resume",
        expectedStatus: "pending",
        expectedDetail: null,
        expectedIdSuffix: "desk_resume:pending",
      },
      {
        opts: { withEvent: false, resumeAi: true, resolvedEventStatus: "delivered" },
        expectedEffect: "desk_resume",
        expectedStatus: "failed",
        expectedDetail: "resume_blocked",
      },
      {
        opts: { withEvent: false, resumeAi: true, resolvedEventStatus: "dead" },
        expectedEffect: "desk_resume",
        expectedStatus: "failed",
        expectedDetail: "resume_blocked",
      },
    ];

    for (const tc of cases) {
      const decisionId = await insertRelayDecision(tc.opts);
      const outcomes = await listDecisionOutcomes(server.deps.db, people.leadA, decisionId);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({
        decisionItemId: decisionId,
        effectKind: tc.expectedEffect ?? "desk_reply",
        targetKind: "desk_conversation",
        targetId: convId,
        status: tc.expectedStatus,
        detail: tc.expectedDetail,
      });
      if (tc.expectedIdSuffix) {
        expect(outcomes[0]?.id).toBe(`outcome:${decisionId}:${tc.expectedIdSuffix}`);
      }
    }

    const appliedMovedId = await insertRelayDecision({
      deliveryStatus: "failed",
      deliveryError: "secret_provider_detail",
    });
    const skippedMovedId = await insertRelayDecision({
      withEvent: false,
      replyText: "Moved bridge reply",
      resolvedEventStatus: "delivered",
    });
    const pendingMovedId = await insertRelayDecision({
      withEvent: false,
      resumeAi: true,
      resolvedEventStatus: "pending",
    });

    await server.deps.db
      .update(externalBridges)
      .set({ sectorId: secB })
      .where(eq(externalBridges.id, bridgeId));
    try {
      const movedCases: {
        id: string;
        effectKind: string;
        status: DecisionOutcomeRecord["status"];
      }[] = [
        { id: appliedMovedId, effectKind: "desk_reply", status: "failed" },
        { id: skippedMovedId, effectKind: "desk_reply", status: "failed" },
        { id: pendingMovedId, effectKind: "desk_resume", status: "pending" },
      ];
      for (const tc of movedCases) {
        const outcomes = await listDecisionOutcomes(server.deps.db, people.leadA, tc.id);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]).toMatchObject({
          decisionItemId: tc.id,
          effectKind: tc.effectKind,
          targetKind: null,
          targetId: null,
          status: tc.status,
          detail: null,
        });
        expect(JSON.stringify(outcomes)).not.toContain(convId);
        expect(JSON.stringify(outcomes)).not.toContain("secret_provider_detail");
        const fetched = await getDecision(server.deps.db, people.leadA, tc.id);
        const fetchedBrief = fetched.payload.brief as { evidence: { kind: string; refId?: string }[] };
        expect(fetchedBrief.evidence.some((e) => e.kind === "desk_conversation")).toBe(false);
        const listedPage = await listDecisions(server.deps.db, people.leadA, {
          status: "closed",
          kind: "desk_handoff",
          limit: 100,
        });
        const listedItem = listedPage.decisions.find((d) => d.id === tc.id);
        expect(listedItem).toBeDefined();
        const listedBrief = listedItem?.payload.brief as { evidence: { kind: string; refId?: string }[] };
        expect(listedBrief.evidence.some((e) => e.kind === "desk_conversation")).toBe(false);
      }
    } finally {
      await server.deps.db
        .update(externalBridges)
        .set({ sectorId: secA })
        .where(eq(externalBridges.id, bridgeId));
    }
  });

  test("projects live process_run outcomes and hides processRunId when seesWork is false", async () => {
    const runCases: {
      status: typeof processRuns.$inferSelect.status;
      errorCode?: string | null;
      expected: DecisionOutcomeRecord["status"];
      hasError?: boolean;
    }[] = [
      { status: "succeeded", expected: "succeeded" },
      { status: "failed", errorCode: "STEP_TIMEOUT", expected: "failed", hasError: true },
      { status: "canceled", expected: "canceled" },
      { status: "running", expected: "pending" },
      { status: "waiting", expected: "pending" },
    ];
    for (const tc of runCases) {
      const { processId, runId } = await seedRun(tc.status, { errorCode: tc.errorCode ?? null });
      const decisionId = await seedDecision({ processRunId: runId });
      const outcomes = await listDecisionOutcomes(server.deps.db, people.leadA, decisionId);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({
        id: `outcome:${decisionId}:process_resume:${runId}`,
        decisionItemId: decisionId,
        effectKind: "process_resume",
        targetKind: "process_run",
        targetId: runId,
        status: tc.expected,
        detail: tc.hasError ? `${processId} (${tc.errorCode})` : processId,
      });
    }

    const [workspace] = await server.deps.db
      .select({ general: schema.workspaces.defaultChannelId })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, ws));
    const generalChannelId = workspace?.general;
    if (!generalChannelId) throw new Error("expected defaultChannelId on seeded workspace");
    const { runId: privateRunId } = await seedRun("succeeded", { sectorId: secB });
    const [approval] = await server.deps.db
      .insert(approvals)
      .values({
        id: newId("apr"),
        workspaceId: ws,
        agentId: primaryAgentId,
        tool: "mail_send",
        scope: "mail",
        title: "Cross-sector approval",
        requesterUserId: people.owner.userId,
        channelId: generalChannelId,
        sectorId: secB,
        status: "pending",
        expiresAt: new Date(server.deps.now().getTime() + 60_000),
      })
      .returning();
    if (!approval) throw new Error("approval insert failed");
    const { row: approvalDecision } = await enqueueDecision(
      server.deps.db,
      fromApproval(approval, privateRunId),
    );

    const outsiderItem = await getDecision(server.deps.db, people.outsider, approvalDecision.id);
    expect(outsiderItem.processRunId).toBeNull();
    expect((outsiderItem.payload.brief as DecisionBrief).evidence).toEqual([
      { kind: "channel", label: "Channel", refId: generalChannelId },
    ]);
    expect(JSON.stringify(outsiderItem)).not.toContain(privateRunId);

    const outsiderList = await listDecisions(server.deps.db, people.outsider, { limit: 100 });
    const listedApproval = outsiderList.decisions.find((d) => d.id === approvalDecision.id);
    if (!listedApproval) throw new Error("expected approval decision in outsider list");
    expect(listedApproval.processRunId).toBeNull();
    expect((listedApproval.payload.brief as DecisionBrief).evidence).toEqual([
      { kind: "channel", label: "Channel", refId: generalChannelId },
    ]);
    expect(JSON.stringify(listedApproval)).not.toContain(privateRunId);
    expect(await listDecisionOutcomes(server.deps.db, people.outsider, approvalDecision.id)).toEqual([]);

    const ownerOutcomes = await listDecisionOutcomes(server.deps.db, people.owner, approvalDecision.id);
    expect(ownerOutcomes).toHaveLength(1);
    expect(ownerOutcomes[0]).toMatchObject({
      effectKind: "process_resume",
      targetKind: "process_run",
      targetId: privateRunId,
      status: "succeeded",
    });
  });

  test("redacts unreadable wiki_page evidence from payload.brief.evidence in list and get", async () => {
    const openPage = await seedPage({ title: "Public Policy" });
    const restrictedPage = await seedPage({
      title: "Secret Salary Band",
      access: { kind: "private", principals: [`user:${people.owner.userId}`] },
    });
    const decisionId = await seedDecision({
      brief: {
        evidence: [
          { kind: "wiki_page", label: "Public Policy", refId: openPage },
          { kind: "wiki_page", label: "Secret Salary Band", refId: restrictedPage },
          { kind: "wiki_page", label: "Missing Page", refId: "pg_missing" },
        ],
      },
    });

    const fetched = await getDecision(server.deps.db, people.leadA, decisionId);
    expect((fetched.payload.brief as DecisionBrief).evidence).toEqual([
      { kind: "wiki_page", label: "Public Policy", refId: openPage },
    ]);

    const listed = await listDecisions(server.deps.db, people.leadA, { limit: 100 });
    const listedItem = listed.decisions.find((d) => d.id === decisionId);
    expect(listedItem).toBeDefined();
    expect((listedItem?.payload.brief as DecisionBrief | undefined)?.evidence).toEqual([
      { kind: "wiki_page", label: "Public Policy", refId: openPage },
    ]);
  });

  test("serves GET /decisions/:decisionId/outcomes and returns 404 for invisible decisions", async () => {
    const pageId = await seedPage({ title: "Route Policy", docStatus: "official" });
    const visibleId = await seedDecision({
      sectorId: secA,
      resolution: { choice: "approve", note: null, wikiPageId: pageId, wikiPromotion: "promoted" },
    });
    const otherSectorId = await seedDecision({ sectorId: secB });
    const restrictedPageId = await seedPage({
      title: "Restricted Host",
      access: { kind: "private", principals: [`user:${people.owner.userId}`] },
    });
    const restrictedDecisionId = await seedDecision({
      sectorId: secA,
      subjectKind: "page",
      subjectId: restrictedPageId,
    });
    const foreignDecisionId = await seedDecision({ workspaceId: otherWs, sectorId: null });

    const base = WORKSPACE.replace(":workspaceId", ws);

    currentMember = people.leadA;
    const okRes = await app.request(`${base}/decisions/${visibleId}/outcomes`);
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as DecisionOutcomeRecord[];
    expect(okBody).toMatchObject([
      {
        decisionItemId: visibleId,
        effectKind: "wiki_write",
        targetKind: "wiki_page",
        targetId: pageId,
        status: "succeeded",
        detail: "Route Policy (official)",
      },
    ]);

    for (const hiddenId of [otherSectorId, restrictedDecisionId, foreignDecisionId]) {
      const res = await app.request(`${base}/decisions/${hiddenId}/outcomes`);
      expect(res.status).toBe(404);
      await expect(listDecisionOutcomes(server.deps.db, people.leadA, hiddenId)).rejects.toMatchObject({
        status: 404,
      });
    }
  });
});
