import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { can, type DecisionItem, type Role, type SectorMemberRole } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { swapPrincipal } from "../../test/principal";
import { memberOf, seedChannel, seedWorkspace } from "../../test/seed";
import type { AppEnv, WorkspaceMember } from "../context";
import { canDecideFor, ownersOf } from "../control";
import { errorBody, HttpError } from "../http";
import { registerDecisions } from "../routes/decisions";
import type { RunningServer } from "../server";
import { type ActionableDecisionSummary, getActionableDecisionSummary } from "./actionable-summary";
import {
  fromApproval,
  fromCrossSectorDebate,
  fromKnowledgeGap,
  fromPremiseChallenged,
  fromProcessAsk,
  fromWikiPromoteConflict,
} from "./projectors";
import { type DecisionPorts, enqueueDecision, listDecisions } from "./service";

const { approvals, dbDatabases, decisionItems, knowledgePages, sectorMembers, sectors } = schema;

const NOW = new Date("2026-12-30T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const atOffset = (ms: number) => new Date(NOW.getTime() + ms);

let server: RunningServer;
let ws: string;
let otherWs: string;
let secA: string;
let secB: string;
let primaryAgentId: string;
let nonPrimaryOwnedByAna: string;
let nonPrimaryOwnedByBia: string;
let nonPrimaryGoneOwner: string;
let foreignAgentId: string;
let privateChannelAna: string;
let openBaseId: string;

const people: Record<"owner" | "admin" | "leadA" | "memberA" | "outsider", WorkspaceMember> = {} as never;

async function insertPage(opts: { workspaceId?: string; access?: unknown; ownerId: string; host?: boolean }) {
  const id = newId("pg");
  await server.deps.db.insert(knowledgePages).values({
    id,
    workspaceId: opts.workspaceId ?? ws,
    slug: id,
    title: id,
    updatedBy: { type: "person", id: opts.ownerId },
    access: (opts.access ?? null) as never,
  });
  return id;
}

async function seedApproval(opts: {
  agentId: string;
  requesterUserId: string | null;
  status?: "pending" | "approved" | "rejected" | "expired" | "canceled";
  sectorId?: string | null;
  channelId?: string | null;
  workspaceId?: string;
  dueAt?: Date | null;
}) {
  const workspaceId = opts.workspaceId ?? ws;
  const [approval] = await server.deps.db
    .insert(approvals)
    .values({
      id: newId("apr"),
      workspaceId,
      agentId: opts.agentId,
      tool: "mail_send",
      scope: "mail",
      title: `Approval ${newId("t")}`,
      requesterUserId: opts.requesterUserId,
      sectorId: opts.sectorId ?? null,
      channelId: opts.channelId ?? null,
      status: opts.status ?? "pending",
      expiresAt: atOffset(DAY_MS),
    })
    .returning();
  if (!approval) throw new Error("approval insert failed");
  const { row } = await enqueueDecision(server.deps.db, {
    ...fromApproval(approval, null),
    dueAt: opts.dueAt ?? null,
  });
  return { approval, item: row };
}

async function listAllOpen(me: WorkspaceMember): Promise<DecisionItem[]> {
  const out: DecisionItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await listDecisions(server.deps.db, me, {
      status: "open",
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    out.push(...page.decisions);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

async function referenceSummary(me: WorkspaceMember): Promise<ActionableDecisionSummary> {
  const { db } = server.deps;
  const open = await listAllOpen(me);
  const roleRows = await db
    .select({ sectorId: sectorMembers.sectorId, role: sectorMembers.role })
    .from(sectorMembers)
    .where(eqAnd(me.workspaceId, me.userId));
  const roles = new Map<string, SectorMemberRole>(roleRows.map((r) => [r.sectorId, r.role]));
  const approvalRows = open.filter((d) => d.kind === "action_approval" && d.approvalId !== null);
  const approvalIds = approvalRows.map((d) => d.approvalId as string);
  const allApprovals =
    approvalIds.length === 0 ? [] : await db.select().from(approvals).where(inWorkspace(me.workspaceId));
  const approvalById = new Map(allApprovals.map((a) => [a.id, a]));
  const owners = await ownersOf(
    db,
    me.workspaceId,
    allApprovals.map((a) => a.agentId),
  );
  const soon = NOW.getTime() + DAY_MS;
  let approvalCount = 0;
  let other = 0;
  let urgentOther = 0;
  for (const item of open) {
    if (item.kind === "action_approval") {
      const approval = item.approvalId ? approvalById.get(item.approvalId) : undefined;
      if (approval && canDecideFor(me, owners.get(approval.agentId), approval)) {
        approvalCount += 1;
      }
      continue;
    }
    const otherSector =
      item.kind === "cross_sector_debate" &&
      Array.isArray(item.payload.sectors) &&
      item.payload.sectors.some((id) => id !== item.sectorId);
    const allowed =
      can(me.role, "configure") ||
      (item.sectorId !== null && roles.get(item.sectorId) === "lead" && !otherSector);
    if (!allowed) continue;
    other += 1;
    if (item.dueAt !== null && Date.parse(item.dueAt) <= soon) urgentOther += 1;
  }
  return {
    actionable: approvalCount + other,
    urgent: approvalCount + urgentOther,
    approvals: approvalCount,
    other,
  };
}

const eqAnd = (workspaceId: string, userId: string) =>
  and(eq(sectorMembers.workspaceId, workspaceId), eq(sectorMembers.userId, userId));

const inWorkspace = (workspaceId: string) => eq(approvals.workspaceId, workspaceId);

const summaryOf = (me: WorkspaceMember, now = NOW) => getActionableDecisionSummary(server.deps.db, me, now);

beforeAll(async () => {
  server = await startTestServer();
  const { db } = server.deps;
  const owner = await signedIn(server, "Ana", "ana@summary.test");
  ({ workspaceId: ws } = await seedWorkspace(server, owner, "Summary"));
  const otherOwner = await signedIn(server, "Zed", "zed@summary.test");
  ({ workspaceId: otherWs } = await seedWorkspace(server, otherOwner, "Foreign"));

  const mk = async (key: "admin" | "leadA" | "memberA" | "outsider", role: Role) => {
    const p = await memberOf(server, ws, key, `${key}@summary.test`, role);
    people[key] = { workspaceId: ws, userId: p.user.id, role, handle: key };
  };
  people.owner = { workspaceId: ws, userId: owner.user.id, role: "owner", handle: "ana" };
  await mk("admin", "admin");
  await mk("leadA", "member");
  await mk("memberA", "member");
  await mk("outsider", "member");

  secA = newId("sec");
  secB = newId("sec");
  await db.insert(sectors).values([
    { id: secA, workspaceId: ws, name: "Alpha", slug: "alpha" },
    { id: secB, workspaceId: ws, name: "Beta", slug: "beta" },
  ]);
  await db.insert(sectorMembers).values([
    { workspaceId: ws, sectorId: secA, userId: people.leadA.userId, role: "lead" },
    { workspaceId: ws, sectorId: secA, userId: people.memberA.userId, role: "member" },
  ]);

  const appearance = { color: "blue", eyes: "dot", adornment: "none" } as const;
  primaryAgentId = newId("agt");
  await swapPrincipal(db, {
    id: primaryAgentId,
    workspaceId: ws,
    name: "Prime",
    handle: "prime",
    model: "claude-haiku-5-5",
    ownerUserId: people.owner.userId,
    appearance,
  });
  nonPrimaryOwnedByAna = newId("agt");
  await swapPrincipal(db, {
    id: nonPrimaryOwnedByAna,
    workspaceId: ws,
    name: "WorkerAna",
    handle: "worker-ana",
    model: "claude-haiku-5-5",
    ownerUserId: people.owner.userId,
    archivedAt: atOffset(-DAY_MS),
    appearance,
  });
  nonPrimaryOwnedByBia = newId("agt");
  await swapPrincipal(db, {
    id: nonPrimaryOwnedByBia,
    workspaceId: ws,
    name: "WorkerBia",
    handle: "worker-bia",
    model: "claude-haiku-5-5",
    ownerUserId: people.leadA.userId,
    archivedAt: atOffset(-DAY_MS),
    appearance,
  });
  nonPrimaryGoneOwner = newId("agt");
  await swapPrincipal(db, {
    id: nonPrimaryGoneOwner,
    workspaceId: ws,
    name: "WorkerGone",
    handle: "worker-gone",
    model: "claude-haiku-5-5",
    ownerUserId: "usr_former_owner",
    archivedAt: atOffset(-DAY_MS),
    appearance,
  });
  foreignAgentId = newId("agt");
  await swapPrincipal(db, {
    id: foreignAgentId,
    workspaceId: otherWs,
    name: "Foreign",
    handle: "foreign",
    model: "claude-haiku-5-5",
    ownerUserId: otherOwner.user.id,
    appearance,
  });

  privateChannelAna = await seedChannel(server, ws, {
    name: "secret-summary",
    visibility: "private",
    members: [owner],
  });
  openBaseId = newId("dbs");
  await db.insert(dbDatabases).values({
    id: openBaseId,
    workspaceId: ws,
    title: "Open Base",
    kind: "database",
    createdBy: { type: "person", id: people.owner.userId },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
});

async function clearDecisions() {
  const { db } = server.deps;
  await db.delete(decisionItems);
  await db.delete(approvals);
}

describe("getActionableDecisionSummary", () => {
  test("roles: admin counts all non-approval open items, lead counts own sector only, member and outsider count none", async () => {
    await clearDecisions();
    const { db } = server.deps;
    await enqueueDecision(
      db,
      fromKnowledgeGap({
        workspaceId: ws,
        sectorId: secA,
        gap: "gap_criterion",
        question: "A?",
        subjectKind: "test",
        subjectId: "s1",
      }),
    );
    await enqueueDecision(
      db,
      fromKnowledgeGap({
        workspaceId: ws,
        sectorId: secB,
        gap: "gap_criterion",
        question: "B?",
        subjectKind: "test",
        subjectId: "s2",
      }),
    );
    await enqueueDecision(
      db,
      fromKnowledgeGap({
        workspaceId: ws,
        sectorId: null,
        gap: "gap_criterion",
        question: "Global?",
        subjectKind: "test",
        subjectId: "s3",
      }),
    );
    await enqueueDecision(
      db,
      fromKnowledgeGap({
        workspaceId: otherWs,
        sectorId: null,
        gap: "gap_criterion",
        question: "Other ws?",
        subjectKind: "test",
        subjectId: "s4",
      }),
    );

    expect(await summaryOf(people.owner)).toEqual({ actionable: 3, urgent: 0, approvals: 0, other: 3 });
    expect(await summaryOf(people.admin)).toEqual({ actionable: 3, urgent: 0, approvals: 0, other: 3 });
    expect(await summaryOf(people.leadA)).toEqual({ actionable: 1, urgent: 0, approvals: 0, other: 1 });
    expect(await summaryOf(people.memberA)).toEqual({ actionable: 0, urgent: 0, approvals: 0, other: 0 });
    expect(await summaryOf(people.outsider)).toEqual({ actionable: 0, urgent: 0, approvals: 0, other: 0 });
  });

  test("cross_sector_debate: lead counts own-only and missing sectors, rejects other sector and non-string/null entries", async () => {
    await clearDecisions();
    const { db } = server.deps;
    const debate = (sectorsList: unknown) =>
      enqueueDecision(
        db,
        fromCrossSectorDebate({
          workspaceId: ws,
          sectorId: secA,
          debateId: newId("deb"),
          question: "Debate?",
          synthesis: "",
          objection: "Obj",
          sectors: sectorsList as string[],
        }),
      );
    await debate([secA]);
    await debate([secA, secB]);
    await debate([secA, null]);
    await debate([secA, 123]);
    await debate([secA, true]);
    await db.insert(decisionItems).values({
      id: newId("dec"),
      workspaceId: ws,
      sectorId: secA,
      kind: "cross_sector_debate",
      title: "Missing sectors field",
      payload: {},
    });

    expect(await summaryOf(people.leadA)).toEqual({ actionable: 2, urgent: 0, approvals: 0, other: 2 });
    expect(await summaryOf(people.admin)).toEqual({ actionable: 6, urgent: 0, approvals: 0, other: 6 });
    expect(await summaryOf(people.memberA)).toEqual({ actionable: 0, urgent: 0, approvals: 0, other: 0 });
  });

  test("action_approval: Principal uses requester only, non-primary uses owner, former owner falls back to manage_agents", async () => {
    await clearDecisions();
    await seedApproval({ agentId: primaryAgentId, requesterUserId: people.leadA.userId, sectorId: secA });
    await seedApproval({ agentId: primaryAgentId, requesterUserId: null, sectorId: secA });
    await seedApproval({ agentId: nonPrimaryOwnedByAna, requesterUserId: people.memberA.userId });
    await seedApproval({ agentId: nonPrimaryOwnedByBia, requesterUserId: people.admin.userId });
    await seedApproval({ agentId: nonPrimaryGoneOwner, requesterUserId: people.outsider.userId });
    await seedApproval({
      agentId: foreignAgentId,
      requesterUserId: people.admin.userId,
      workspaceId: otherWs,
    });

    expect(await summaryOf(people.leadA)).toEqual({ actionable: 2, urgent: 2, approvals: 2, other: 0 });
    expect(await summaryOf(people.owner)).toEqual({ actionable: 2, urgent: 2, approvals: 2, other: 0 });
    expect(await summaryOf(people.admin)).toEqual({ actionable: 1, urgent: 1, approvals: 1, other: 0 });
    expect(await summaryOf(people.memberA)).toEqual({ actionable: 0, urgent: 0, approvals: 0, other: 0 });
    expect(await summaryOf(people.outsider)).toEqual({ actionable: 0, urgent: 0, approvals: 0, other: 0 });
  });

  test("action_approval with non-pending approval status is excluded even while decision_items stays pending", async () => {
    await clearDecisions();
    for (const status of ["approved", "rejected", "expired", "canceled"] as const) {
      await seedApproval({
        agentId: primaryAgentId,
        requesterUserId: people.owner.userId,
        status,
      });
    }
    await seedApproval({
      agentId: primaryAgentId,
      requesterUserId: people.owner.userId,
      status: "pending",
    });

    expect(await summaryOf(people.owner)).toEqual({ actionable: 1, urgent: 1, approvals: 1, other: 0 });
  });

  test("action_approval fails closed when its approval points to a cross-workspace agent", async () => {
    await clearDecisions();
    const [crossApr] = await server.deps.db
      .insert(approvals)
      .values({
        id: newId("apr"),
        workspaceId: ws,
        agentId: foreignAgentId,
        tool: "mail_send",
        scope: "mail",
        title: "Cross-workspace agent",
        requesterUserId: people.admin.userId,
        status: "pending",
        expiresAt: atOffset(DAY_MS),
      })
      .returning();
    if (crossApr) await enqueueDecision(server.deps.db, fromApproval(crossApr, null));

    expect(await summaryOf(people.admin)).toEqual({ actionable: 0, urgent: 0, approvals: 0, other: 0 });
    expect(await summaryOf(people.owner)).toEqual({ actionable: 0, urgent: 0, approvals: 0, other: 0 });
  });

  test("visibleSql fails closed for restricted page, hostPageId, sourceHostPageId, and private channel", async () => {
    await clearDecisions();
    const { db } = server.deps;
    const secret = await insertPage({
      ownerId: people.owner.userId,
      access: { kind: "private", principals: [`user:${people.owner.userId}`] },
    });
    const open = await insertPage({ ownerId: people.owner.userId });

    await enqueueDecision(
      db,
      fromPremiseChallenged({
        workspaceId: ws,
        sectorId: secA,
        watcherId: "kw1",
        pageId: secret,
        databaseId: openBaseId,
        title: "Secret subject",
        observed: "x",
        eventId: newId("evt"),
      }),
    );
    await enqueueDecision(
      db,
      fromPremiseChallenged({
        workspaceId: ws,
        sectorId: secA,
        watcherId: "kw2",
        pageId: open,
        databaseId: openBaseId,
        hostPageId: secret,
        title: "Secret host",
        observed: "x",
        eventId: newId("evt"),
      }),
    );
    await enqueueDecision(
      db,
      fromWikiPromoteConflict({
        workspaceId: ws,
        sectorId: secA,
        pageId: open,
        pageTitle: "Open",
        version: 1,
        conflicts: [],
      }),
    );
    await db.insert(decisionItems).values({
      id: newId("dec"),
      workspaceId: ws,
      sectorId: secA,
      kind: "knowledge_gap",
      title: "Secret source host",
      payload: { sourceHostPageId: secret },
    });
    await db.insert(decisionItems).values({
      id: newId("dec"),
      workspaceId: ws,
      sectorId: secA,
      kind: "knowledge_gap",
      title: "Secret channel",
      payload: { channelId: privateChannelAna },
    });

    expect(await summaryOf(people.owner)).toEqual({ actionable: 5, urgent: 0, approvals: 0, other: 5 });
    expect(await summaryOf(people.leadA)).toEqual({ actionable: 1, urgent: 0, approvals: 0, other: 1 });
    expect(await summaryOf(people.admin)).toEqual({ actionable: 1, urgent: 0, approvals: 0, other: 1 });
  });

  test("urgency counts approvals plus other actionable items due at or before now + 24h", async () => {
    await clearDecisions();
    const { db } = server.deps;
    await seedApproval({
      agentId: primaryAgentId,
      requesterUserId: people.leadA.userId,
      dueAt: atOffset(10 * DAY_MS),
    });
    await seedApproval({
      agentId: nonPrimaryOwnedByBia,
      requesterUserId: people.owner.userId,
      dueAt: null,
    });
    const gap = (title: string, dueAt: Date | null) =>
      enqueueDecision(db, {
        ...fromKnowledgeGap({
          workspaceId: ws,
          sectorId: secA,
          gap: "gap_criterion",
          question: title,
          subjectKind: "test",
          subjectId: newId("sub"),
        }),
        dueAt,
      });
    await gap("overdue", atOffset(-60_000));
    await gap("boundary", atOffset(DAY_MS));
    await gap("later", atOffset(DAY_MS + 1000));
    await gap("undated", null);

    expect(await summaryOf(people.leadA)).toEqual({ actionable: 6, urgent: 4, approvals: 2, other: 4 });
    expect(await summaryOf(people.admin)).toEqual({ actionable: 4, urgent: 2, approvals: 0, other: 4 });
  });

  test("matches reference listDecisions + mayResolve + canDecideFor across roles", async () => {
    await clearDecisions();
    const { db } = server.deps;
    const secret = await insertPage({
      ownerId: people.owner.userId,
      access: { kind: "private", principals: [`user:${people.owner.userId}`] },
    });
    await seedApproval({ agentId: primaryAgentId, requesterUserId: people.leadA.userId, sectorId: secA });
    await seedApproval({ agentId: primaryAgentId, requesterUserId: people.owner.userId, sectorId: secB });
    await seedApproval({ agentId: nonPrimaryOwnedByAna, requesterUserId: people.memberA.userId });
    await seedApproval({ agentId: nonPrimaryOwnedByBia, requesterUserId: people.owner.userId });
    await seedApproval({ agentId: nonPrimaryGoneOwner, requesterUserId: people.memberA.userId });
    await seedApproval({
      agentId: primaryAgentId,
      requesterUserId: people.owner.userId,
      status: "approved",
    });
    await enqueueDecision(db, {
      ...fromKnowledgeGap({
        workspaceId: ws,
        sectorId: secA,
        gap: "gap_criterion",
        question: "Urgent A",
        subjectKind: "test",
        subjectId: newId("p"),
      }),
      dueAt: atOffset(3_600_000),
    });
    await enqueueDecision(db, {
      ...fromKnowledgeGap({
        workspaceId: ws,
        sectorId: secB,
        gap: "gap_criterion",
        question: "Later B",
        subjectKind: "test",
        subjectId: newId("p"),
      }),
      dueAt: atOffset(2 * DAY_MS),
    });
    await enqueueDecision(
      db,
      fromCrossSectorDebate({
        workspaceId: ws,
        sectorId: secA,
        debateId: newId("deb"),
        question: "Own",
        synthesis: "",
        objection: "",
        sectors: [secA],
      }),
    );
    await enqueueDecision(
      db,
      fromCrossSectorDebate({
        workspaceId: ws,
        sectorId: secA,
        debateId: newId("deb"),
        question: "Cross",
        synthesis: "",
        objection: "",
        sectors: [secA, secB],
      }),
    );
    await enqueueDecision(
      db,
      fromPremiseChallenged({
        workspaceId: ws,
        sectorId: secA,
        watcherId: "kw",
        pageId: secret,
        databaseId: openBaseId,
        title: "Hidden",
        observed: "x",
        eventId: newId("evt"),
      }),
    );
    await enqueueDecision(db, {
      ...fromProcessAsk({
        workspaceId: ws,
        sectorId: secA,
        processRunId: "ask",
        stepId: "s",
        attempt: 1,
        question: "No run ask",
      }),
      processRunId: null,
      dueAt: atOffset(DAY_MS),
    });

    for (const member of Object.values(people)) {
      expect(await summaryOf(member)).toEqual(await referenceSummary(member));
    }
  });

  test("HTTP route GET /decisions/actionable-summary returns exact shape without colliding with /:decisionId", async () => {
    await clearDecisions();
    await seedApproval({ agentId: primaryAgentId, requesterUserId: people.leadA.userId, sectorId: secA });
    await enqueueDecision(server.deps.db, {
      ...fromKnowledgeGap({
        workspaceId: ws,
        sectorId: secA,
        gap: "gap_criterion",
        question: "Due soon",
        subjectKind: "test",
        subjectId: newId("http"),
      }),
      dueAt: atOffset(60_000),
    });
    let currentMember = people.leadA;
    const mounted = new Hono<AppEnv>();
    mounted.onError((err, c) =>
      err instanceof HttpError
        ? c.json(errorBody(err.code, err.message, err.params), err.status)
        : c.json(errorBody("internal", String(err)), 500),
    );
    mounted.use("*", async (c, next) => {
      c.set("deps", { ...server.deps, now: () => NOW });
      c.set("member", currentMember);
      await next();
    });
    const unused = {} as DecisionPorts;
    registerDecisions(mounted, unused);

    const res = await mounted.request(`/api/v1/workspaces/${ws}/decisions/actionable-summary`);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ actionable: 2, urgent: 2, approvals: 1, other: 1 });

    currentMember = people.memberA;
    const memberRes = await mounted.request(`/api/v1/workspaces/${ws}/decisions/actionable-summary`);
    expect(memberRes.status).toBe(200);
    expect(await body(memberRes)).toEqual({ actionable: 0, urgent: 0, approvals: 0, other: 0 });
  });
});
