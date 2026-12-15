// Regression and parity tests for batched `summarizeSectorActivity`, `countOpenDecisionsBySector`,
// `coverageFor().coverageBatch()`, and `sectorBudget().statuses()` on PGlite.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CoveragePort, KnowledgeCoverage, SectorBudgetPort, SectorBudgetStatus } from "@vanr/contract";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { DEFAULT_MODEL } from "@vanr/engine/models/catalog";
import { CONTRACT_PRICES } from "@vanr/engine/usage-contract";
import { and, eq } from "drizzle-orm";
import type { WorkspaceMember } from "../src/context";
import { coverageFor } from "../src/decisions/coverage";
import { countOpenDecisionsBySector, listDecisions } from "../src/decisions/service";
import { HttpError } from "../src/http";
import { createWorkspace, joinWorkspace } from "../src/members";
import { sectorBudget } from "../src/sectors";
import { type SectorActivityPorts, summarizeSectorActivity } from "../src/sectors-summary";
import { postgresLedger } from "../src/usage-ledger";
import { SERVER_TEST_MS } from "./harness";

const at = new Date("2026-12-15T12:00:00Z");
const dayAgo = new Date(at.getTime() - 86_400_000);
const twentyDaysAgo = new Date(at.getTime() - 20 * 86_400_000);
const lastMonth = new Date("2026-11-28T12:00:00Z");

let opened: OpenDb;
let ws = "";
let otherWs = "";
let primaryAgentId = "";
let publicChannelId = "";
let privateChannelId = "";

const ana = { id: "u_sum_ana", name: "Ana" };
const bia = { id: "u_sum_bia", name: "Bia" };
const caio = { id: "u_sum_caio", name: "Caio" };
const dani = { id: "u_sum_dani", name: "Dani" };

let meAna: WorkspaceMember;
let meBia: WorkspaceMember;
let meCaio: WorkspaceMember;

function realPorts(): SectorActivityPorts {
  return {
    budget: sectorBudget(opened.db),
    coverage: (viewer) => coverageFor(opened.db, viewer),
  };
}

async function countSql<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
  // biome-ignore lint/suspicious/noExplicitAny: instrument PGlite query count in tests
  const client = (opened as any).client ?? (opened.db as any).$client;
  const orig = client.query.bind(client);
  let queries = 0;
  client.query = (...args: unknown[]) => {
    queries++;
    return orig(...args);
  };
  try {
    const result = await fn();
    return { result, queries };
  } finally {
    client.query = orig;
  }
}

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  const { db } = opened;
  await db
    .insert(schema.users)
    .values([ana, bia, caio, dani].map((u) => ({ ...u, email: `${u.id}@summary.test` })));
  ws = (await createWorkspace(db, { name: "Main", context: "", user: ana })).workspaceId;
  otherWs = (await createWorkspace(db, { name: "Other", context: "", user: dani })).workspaceId;
  await joinWorkspace(db, { workspaceId: ws, userId: bia.id, name: bia.name, role: "member" });
  await joinWorkspace(db, { workspaceId: ws, userId: caio.id, name: caio.name, role: "member" });

  meAna = { workspaceId: ws, userId: ana.id, role: "owner", handle: "ana" };
  meBia = { workspaceId: ws, userId: bia.id, role: "member", handle: "bia" };
  meCaio = { workspaceId: ws, userId: caio.id, role: "member", handle: "caio" };

  const [primary] = await db
    .select({ id: schema.agents.id })
    .from(schema.agents)
    .where(and(eq(schema.agents.workspaceId, ws), eq(schema.agents.isPrimary, true)));
  if (!primary) throw new Error("Missing workspace principal agent");
  primaryAgentId = primary.id;

  publicChannelId = newId("ch");
  privateChannelId = newId("ch");
  await db.insert(schema.channels).values([
    { id: publicChannelId, workspaceId: ws, name: "lobby", visibility: "public", createdBy: ana.id },
    { id: privateChannelId, workspaceId: ws, name: "secret", visibility: "private", createdBy: ana.id },
  ]);
  await db.insert(schema.channelMemberships).values([
    { channelId: privateChannelId, memberType: "person", memberId: ana.id },
    { channelId: publicChannelId, memberType: "person", memberId: ana.id },
    { channelId: publicChannelId, memberType: "person", memberId: bia.id },
    { channelId: publicChannelId, memberType: "person", memberId: caio.id },
  ]);
}, SERVER_TEST_MS * 2);

afterAll(() => opened?.close());

describe("summarizeSectorActivity batching and parity", () => {
  test(
    "approval-linked effective status, visibility, and seesWorkSql match listDecisions exactly",
    async () => {
      const { db } = opened;
      const secA = newId("sec");
      const secB = newId("sec");
      await db.insert(schema.sectors).values([
        {
          id: secA,
          workspaceId: ws,
          name: "Alpha Decisions",
          slug: "alpha-decisions",
          budgetPerMonthUsd: 50,
        },
        {
          id: secB,
          workspaceId: ws,
          name: "Beta Decisions",
          slug: "beta-decisions",
          budgetPerMonthUsd: null,
        },
      ]);
      await db.insert(schema.sectorMembers).values([
        { workspaceId: ws, sectorId: secA, userId: bia.id, role: "member" },
        { workspaceId: ws, sectorId: secB, userId: bia.id, role: "member" },
      ]);

      // Approval 1: decision_items.status='pending' BUT approvals.status='approved' -> NOT open
      const appSettled = newId("apr");
      // Approval 2: decision_items.status='resolved' BUT approvals.status='pending' -> STILL open (effectiveStatus)
      const appStillPending = newId("apr");
      // Approval 3: pending in private channel (ana sees it, bia does NOT because not member of private channel and not owner)
      const appPrivate = newId("apr");
      // Approval 4: pending in public channel, owned by ana, sector secA -> bia sees it (secA member), caio sees approval via channel but seesWorkSql=false
      const appPublic = newId("apr");

      const expiresAt = new Date(at.getTime() + 3_600_000);
      await db.insert(schema.approvals).values([
        {
          id: appSettled,
          workspaceId: ws,
          agentId: primaryAgentId,
          requesterUserId: ana.id,
          channelId: publicChannelId,
          sectorId: secA,
          tool: "send",
          scope: "s",
          title: "Already approved",
          status: "approved",
          expiresAt,
        },
        {
          id: appStillPending,
          workspaceId: ws,
          agentId: primaryAgentId,
          requesterUserId: bia.id,
          channelId: publicChannelId,
          sectorId: secA,
          tool: "send",
          scope: "s",
          title: "Still pending on approval",
          status: "pending",
          expiresAt,
        },
        {
          id: appPrivate,
          workspaceId: ws,
          agentId: primaryAgentId,
          requesterUserId: ana.id,
          channelId: privateChannelId,
          sectorId: secA,
          tool: "send",
          scope: "s",
          title: "Private pending",
          status: "pending",
          expiresAt,
        },
        {
          id: appPublic,
          workspaceId: ws,
          agentId: primaryAgentId,
          requesterUserId: ana.id,
          channelId: publicChannelId,
          sectorId: secA,
          tool: "send",
          scope: "s",
          title: "Public pending",
          status: "pending",
          expiresAt,
        },
      ]);

      await db.insert(schema.decisionItems).values([
        {
          id: newId("dec"),
          workspaceId: ws,
          sectorId: secA,
          kind: "action_approval",
          status: "pending",
          approvalId: appSettled,
          title: "Settled approval item",
        },
        {
          id: newId("dec"),
          workspaceId: ws,
          sectorId: secA,
          kind: "action_approval",
          status: "resolved",
          approvalId: appStillPending,
          title: "Stale decision status with pending approval",
        },
        {
          id: newId("dec"),
          workspaceId: ws,
          sectorId: secA,
          kind: "action_approval",
          status: "pending",
          approvalId: appPrivate,
          title: "Private channel approval",
        },
        {
          id: newId("dec"),
          workspaceId: ws,
          sectorId: secA,
          kind: "action_approval",
          status: "pending",
          approvalId: appPublic,
          title: "Public channel approval",
        },
        {
          id: newId("dec"),
          workspaceId: ws,
          sectorId: secA,
          kind: "knowledge_gap",
          status: "pending",
          title: "Open gap A",
        },
        {
          id: newId("dec"),
          workspaceId: ws,
          sectorId: secA,
          kind: "knowledge_gap",
          status: "resolved",
          title: "Closed gap A",
        },
        {
          id: newId("dec"),
          workspaceId: ws,
          sectorId: secB,
          kind: "knowledge_gap",
          status: "pending",
          title: "Open gap B",
        },
      ]);

      for (const viewer of [meAna, meBia, meCaio]) {
        const batched = await countOpenDecisionsBySector(db, viewer, [secA, secB]);
        for (const sid of [secA, secB]) {
          const listed = await listDecisions(db, viewer, { status: "open", sectorId: sid, limit: 100 });
          expect(batched.get(sid) ?? 0, `${viewer.handle}:${sid}`).toBe(listed.decisions.length);
        }
      }

      // Explicit counts:
      // Ana (owner, reads private channel): appStillPending + appPrivate + appPublic + Open gap A = 4
      expect((await countOpenDecisionsBySector(db, meAna, [secA, secB])).get(secA)).toBe(4);
      // Bia (member of secA, owns memberAgentId, cannot read private channel): appStillPending + appPublic + Open gap A = 3
      expect((await countOpenDecisionsBySector(db, meBia, [secA, secB])).get(secA)).toBe(3);
      // Caio (not in secA, not decider -> seesWorkSql=false for secA approvals, not inSector for gaps): 0
      expect((await countOpenDecisionsBySector(db, meCaio, [secA, secB])).get(secA) ?? 0).toBe(0);
      // Empty input returns empty map with 0 SQL
      const empty = await countSql(() => countOpenDecisionsBySector(db, meAna, []));
      expect(empty.queries).toBe(0);
      expect(empty.result.size).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "pendingDecisions clamps at 100 and sets pendingDecisionsMore only when count > 100",
    async () => {
      const { db } = opened;
      const secExact = newId("sec");
      const secOver = newId("sec");
      await db.insert(schema.sectors).values([
        { id: secExact, workspaceId: ws, name: "Clamp 100", slug: "clamp-100" },
        { id: secOver, workspaceId: ws, name: "Clamp 101", slug: "clamp-101" },
      ]);

      const items = [
        ...Array.from({ length: 100 }, (_, i) => ({
          id: newId("dec"),
          workspaceId: ws,
          sectorId: secExact,
          kind: "knowledge_gap" as const,
          status: "pending" as const,
          title: `Exact ${i}`,
        })),
        ...Array.from({ length: 101 }, (_, i) => ({
          id: newId("dec"),
          workspaceId: ws,
          sectorId: secOver,
          kind: "knowledge_gap" as const,
          status: "pending" as const,
          title: `Over ${i}`,
        })),
      ];
      await db.insert(schema.decisionItems).values(items);

      const ports = realPorts();
      const [exact] = await summarizeSectorActivity(db, ports, meAna, {
        sectorId: secExact,
        window: "7d",
        at,
      });
      const [over] = await summarizeSectorActivity(db, ports, meAna, { sectorId: secOver, window: "7d", at });

      expect(exact?.pendingDecisions).toBe(100);
      expect(exact?.pendingDecisionsMore).toBe(false);
      expect(over?.pendingDecisions).toBe(100);
      expect(over?.pendingDecisionsMore).toBe(true);

      // Cross-check with listDecisions
      const exactList = await listDecisions(db, meAna, { status: "open", sectorId: secExact, limit: 100 });
      const overList = await listDecisions(db, meAna, { status: "open", sectorId: secOver, limit: 100 });
      expect(exact?.pendingDecisions).toBe(exactList.decisions.length);
      expect(exact?.pendingDecisionsMore).toBe(exactList.nextCursor !== null);
      expect(over?.pendingDecisions).toBe(overList.decisions.length);
      expect(over?.pendingDecisionsMore).toBe(overList.nextCursor !== null);
    },
    SERVER_TEST_MS,
  );

  test(
    "batched budget statuses and coverageBatch match single-sector methods across edge cases",
    async () => {
      const { db } = opened;
      const ledger = postgresLedger(db, CONTRACT_PRICES);
      const sec1 = newId("sec");
      const sec2 = newId("sec");
      const secOtherWs = newId("sec");
      await db.insert(schema.sectors).values([
        { id: sec1, workspaceId: ws, name: "Budget One", slug: "budget-one", budgetPerMonthUsd: 25 },
        {
          id: sec2,
          workspaceId: ws,
          name: "Budget Two",
          slug: "budget-two",
          status: "paused",
          pausedReason: "Maintenance",
          budgetPerMonthUsd: null,
        },
        { id: secOtherWs, workspaceId: otherWs, name: "Foreign", slug: "foreign", budgetPerMonthUsd: 999 },
      ]);

      // Usage lines: current month + previous month (must be excluded) + foreign workspace
      await db.insert(schema.usageLines).values([
        {
          id: newId("use"),
          workspaceId: ws,
          sectorId: sec1,
          source: "process",
          model: DEFAULT_MODEL,
          costMicros: 4_250_000,
          at: dayAgo,
        },
        {
          id: newId("use"),
          workspaceId: ws,
          sectorId: sec1,
          source: "process",
          model: DEFAULT_MODEL,
          costMicros: 9_000_000,
          at: lastMonth,
        },
        {
          id: newId("use"),
          workspaceId: ws,
          sectorId: sec2,
          source: "process",
          model: DEFAULT_MODEL,
          costMicros: 1_500_000,
          at: dayAgo,
        },
      ]);

      // Open reservation (still valid at `at`) + expired reservation (must be excluded) + cross-month open hold (must be included)
      const openRes = await ledger.reserve({
        workspaceId: ws,
        scopes: [{ kind: "sector", id: sec1, limitUsd: 25, period: "month" }],
        estimateUsd: 2.5,
        at: new Date(at.getTime() - 10_000),
        sectorId: sec1,
      });
      expect(openRes.ok).toBe(true);
      const expiredRes = await ledger.reserve({
        workspaceId: ws,
        scopes: [{ kind: "sector", id: sec1, limitUsd: 25, period: "month" }],
        estimateUsd: 7,
        at: new Date(at.getTime() - 24 * 60 * 60_000),
        sectorId: sec1,
      });
      expect(expiredRes.ok).toBe(true);
      // Open hold started before month boundary with expiresAt after `at`
      const crossMonthResId = newId("res");
      await db.insert(schema.usageReservations).values({
        id: crossMonthResId,
        workspaceId: ws,
        estimateMicros: 750_000,
        status: "open",
        scopes: [{ kind: "sector", id: sec1, limitUsd: 25, period: "month" }],
        at: new Date("2026-11-30T23:59:00Z"),
        expiresAt: new Date(at.getTime() + 60_000),
      });
      await db.insert(schema.usageReservationScopes).values({
        reservationId: crossMonthResId,
        scope: `sector:${sec1}`,
        period: "2026-11",
      });

      const budgetPort = sectorBudget(db);
      const batchedBudgets = await budgetPort.statuses?.({
        workspaceId: ws,
        sectorIds: [sec1, sec2, secOtherWs],
        at,
      });
      expect(batchedBudgets).toBeDefined();
      // Foreign workspace sector is never leaked
      expect(batchedBudgets?.has(secOtherWs)).toBe(false);
      for (const sid of [sec1, sec2]) {
        const single = await budgetPort.status({ workspaceId: ws, sectorId: sid, at });
        expect(batchedBudgets?.get(sid)).toEqual(single);
      }
      expect(batchedBudgets?.get(sec1)?.spentUsd).toBe(4.25);
      expect(batchedBudgets?.get(sec1)?.reservedUsd).toBe(3.25);
      expect(batchedBudgets?.get(sec1)?.remainingUsd).toBe(17.5);
      expect(batchedBudgets?.get(sec2)?.paused).toBe(true);
      expect(batchedBudgets?.get(sec2)?.limitUsd).toBeNull();

      // Empty statuses executes 0 SQL
      const emptyBudgets = await countSql(
        () => budgetPort.statuses?.({ workspaceId: ws, sectorIds: [], at }) ?? Promise.resolve(new Map()),
      );
      expect(emptyBudgets.queries).toBe(0);
      expect(emptyBudgets.result.size).toBe(0);

      // Coverage: gate decisions on readable + private + null channels, inside + outside 7d window, plus gaps
      const privApproval = newId("apr");
      await db.insert(schema.approvals).values({
        id: privApproval,
        workspaceId: ws,
        agentId: primaryAgentId,
        requesterUserId: ana.id,
        channelId: privateChannelId,
        sectorId: sec1,
        tool: "x",
        scope: "s",
        title: "Private gate",
        status: "pending",
        expiresAt: new Date(at.getTime() + 3_600_000),
      });
      await db.insert(schema.gateDecisions).values([
        {
          id: newId("gd"),
          workspaceId: ws,
          agentId: primaryAgentId,
          tool: "a",
          effect: "K1",
          decision: "allow",
          sectorId: sec1,
          createdAt: dayAgo,
        },
        {
          id: newId("gd"),
          workspaceId: ws,
          agentId: primaryAgentId,
          tool: "b",
          effect: "K2",
          decision: "ask",
          approvalId: privApproval,
          sectorId: sec1,
          createdAt: dayAgo,
        },
        {
          id: newId("gd"),
          workspaceId: ws,
          agentId: primaryAgentId,
          tool: "c",
          effect: "K3",
          decision: "deny",
          sectorId: sec1,
          createdAt: twentyDaysAgo,
        },
        {
          id: newId("gd"),
          workspaceId: ws,
          agentId: primaryAgentId,
          tool: "d",
          effect: "K1",
          decision: "allow",
          sectorId: sec2,
          createdAt: dayAgo,
        },
      ]);
      await db.insert(schema.decisionItems).values([
        {
          id: newId("dec"),
          workspaceId: ws,
          sectorId: sec1,
          kind: "knowledge_gap",
          title: "Gap 1",
          createdAt: dayAgo,
        },
        {
          id: newId("dec"),
          workspaceId: ws,
          sectorId: sec1,
          kind: "knowledge_gap",
          title: "Old gap",
          createdAt: twentyDaysAgo,
        },
      ]);

      for (const viewer of [meAna, meBia]) {
        const port = coverageFor(db, { workspaceId: ws, userId: viewer.userId });
        for (const window of ["7d", "30d"] as const) {
          const batch = await port.coverageBatch?.({ workspaceId: ws, sectorIds: [sec1, sec2], window, at });
          expect(batch).toBeDefined();
          for (const sid of [sec1, sec2]) {
            const single = await port.coverage({ workspaceId: ws, sectorId: sid, window, at });
            expect(batch?.get(sid), `${viewer.handle}:${window}:${sid}`).toEqual(single);
          }
        }
      }
      // Empty coverageBatch executes 0 SQL
      const emptyCov = await countSql(
        () =>
          coverageFor(db, { workspaceId: ws, userId: ana.id }).coverageBatch?.({
            workspaceId: ws,
            sectorIds: [],
            window: "7d",
            at,
          }) ?? Promise.resolve(new Map()),
      );
      expect(emptyCov.queries).toBe(0);
      expect(emptyCov.result.size).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "view_usage redaction skips budget queries, non-member explicit sectorId answers 404, and mock ports fall back",
    async () => {
      const { db } = opened;
      const secVisible = newId("sec");
      const secHidden = newId("sec");
      await db.insert(schema.sectors).values([
        {
          id: secVisible,
          workspaceId: ws,
          name: "Visible Sector",
          slug: "visible-sector",
          budgetPerMonthUsd: 40,
        },
        {
          id: secHidden,
          workspaceId: ws,
          name: "Hidden Sector",
          slug: "hidden-sector",
          budgetPerMonthUsd: 80,
        },
      ]);
      await db
        .insert(schema.sectorMembers)
        .values({ workspaceId: ws, sectorId: secVisible, userId: caio.id, role: "member" });

      // Non-member requesting an explicit sector gets 404
      const err = await summarizeSectorActivity(db, realPorts(), meCaio, {
        sectorId: secHidden,
        window: "7d",
        at,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(404);

      // Mock ports implementing ONLY status/check and coverage (no statuses / coverageBatch)
      const statusCalls: string[] = [];
      const coverageCalls: string[] = [];
      const mockBudget: SectorBudgetPort = {
        async status({ sectorId }): Promise<SectorBudgetStatus> {
          statusCalls.push(sectorId);
          return {
            sectorId,
            period: "2026-12",
            spentUsd: 11.25,
            reservedUsd: 0,
            limitUsd: 40,
            remainingUsd: 28.75,
            paused: false,
          };
        },
        async check({ sectorId }) {
          return { ok: true, status: await mockBudget.status({ workspaceId: ws, sectorId, at }) };
        },
      };
      const mockCoverage: CoveragePort = {
        async coverage({ sectorId, window }): Promise<KnowledgeCoverage> {
          coverageCalls.push(sectorId ?? "");
          return { sectorId, window, automatic: 7, blocked: 2, gaps: 1, total: 10 };
        },
      };
      const mockPorts: SectorActivityPorts = {
        budget: mockBudget,
        coverage: () => mockCoverage,
      };

      // Plain member (no view_usage): redacts money and NEVER calls budget port
      const memberRes = await summarizeSectorActivity(db, mockPorts, meCaio, {
        sectorId: secVisible,
        window: "7d",
        at,
      });
      expect(memberRes).toHaveLength(1);
      const [firstMember] = memberRes;
      expect(firstMember).toBeDefined();
      expect("spendUsd" in (firstMember ?? {})).toBe(false);
      expect("capUsd" in (firstMember ?? {})).toBe(false);
      expect(statusCalls).toEqual([]);
      expect(coverageCalls).toEqual([secVisible]);
      expect(memberRes[0]?.coverage).toEqual({
        sectorId: secVisible,
        window: "7d",
        automatic: 7,
        blocked: 2,
        gaps: 1,
        total: 10,
      });

      // Owner (has view_usage): falls back to per-sector mock budget.status and coverage.coverage
      statusCalls.length = 0;
      coverageCalls.length = 0;
      const ownerRes = await summarizeSectorActivity(db, mockPorts, meAna, {
        sectorId: secVisible,
        window: "7d",
        at,
      });
      expect(ownerRes).toHaveLength(1);
      expect(statusCalls).toEqual([secVisible]);
      expect(coverageCalls).toEqual([secVisible]);
      expect(ownerRes[0]?.spendUsd).toBe(11.25);
      expect(ownerRes[0]?.capUsd).toBe(40);

      // Real budget port with statuses is also NOT called for non-usage member
      let statusesCalled = false;
      const realBudget = sectorBudget(db);
      const spyingPorts: SectorActivityPorts = {
        budget: {
          ...realBudget,
          statuses: async (input) => {
            statusesCalled = true;
            return (await realBudget.statuses?.(input)) ?? new Map();
          },
        },
        coverage: (viewer) => coverageFor(db, viewer),
      };
      await summarizeSectorActivity(db, spyingPorts, meCaio, { sectorId: secVisible, window: "7d", at });
      expect(statusesCalled).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "O(1) SQL count stays constant regardless of sector count and matches per-sector totals",
    async () => {
      const { db } = opened;
      // Create a fresh workspace with 30 sectors to verify constant query count vs 1 sector
      const owner = { id: "u_sum_scale", name: "Scale" };
      const member = { id: "u_sum_scale_m", name: "ScaleMember" };
      await db.insert(schema.users).values([
        { ...owner, email: "scale@summary.test" },
        { ...member, email: "scalem@summary.test" },
      ]);
      const scaleWs = (await createWorkspace(db, { name: "Scale", context: "", user: owner })).workspaceId;
      await joinWorkspace(db, { workspaceId: scaleWs, userId: member.id, name: member.name, role: "member" });
      const meScaleOwner: WorkspaceMember = {
        workspaceId: scaleWs,
        userId: owner.id,
        role: "owner",
        handle: "scale",
      };
      const meScaleMember: WorkspaceMember = {
        workspaceId: scaleWs,
        userId: member.id,
        role: "member",
        handle: "scalem",
      };

      const countSectors = 30;
      const sectorSpecs = Array.from({ length: countSectors }, (_, index) => ({
        sectorId: newId("sec"),
        processId: newId("proc"),
        index,
      }));
      await db.insert(schema.sectors).values(
        sectorSpecs.map(({ sectorId, index }) => ({
          id: sectorId,
          workspaceId: scaleWs,
          name: `Scale ${String(index).padStart(2, "0")}`,
          slug: `scale-${index}`,
          budgetPerMonthUsd: 50 + index,
        })),
      );
      await db.insert(schema.sectorMembers).values(
        sectorSpecs.map(({ sectorId }) => ({
          workspaceId: scaleWs,
          sectorId,
          userId: member.id,
          role: "member" as const,
        })),
      );
      await db.insert(schema.processes).values(
        sectorSpecs.map(({ sectorId, processId, index }) => ({
          id: processId,
          workspaceId: scaleWs,
          sectorId,
          name: `Proc ${index}`,
          status: "active" as const,
          version: 1,
        })),
      );
      await db.insert(schema.processVersions).values(
        sectorSpecs.map(({ processId }) => ({
          id: newId("pver"),
          workspaceId: scaleWs,
          processId,
          n: 1,
          spec: { steps: [] },
          specHash: "h",
          author: { type: "person" as const, id: owner.id },
        })),
      );
      await db.insert(schema.processRuns).values(
        sectorSpecs.flatMap(({ sectorId, processId }) => [
          {
            id: newId("prun"),
            workspaceId: scaleWs,
            sectorId,
            processId,
            version: 1,
            status: "running" as const,
            mode: "live" as const,
            trigger: "manual" as const,
          },
          {
            id: newId("prun"),
            workspaceId: scaleWs,
            sectorId,
            processId,
            version: 1,
            status: "succeeded" as const,
            mode: "live" as const,
            trigger: "manual" as const,
            finishedAt: dayAgo,
          },
          {
            id: newId("prun"),
            workspaceId: scaleWs,
            sectorId,
            processId,
            version: 1,
            status: "failed" as const,
            mode: "live" as const,
            trigger: "manual" as const,
            finishedAt: dayAgo,
          },
        ]),
      );
      await db.insert(schema.usageLines).values(
        sectorSpecs.map(({ sectorId, index }) => ({
          id: newId("use"),
          workspaceId: scaleWs,
          sectorId,
          source: "process",
          model: DEFAULT_MODEL,
          costMicros: (index + 1) * 1_000_000,
          at: dayAgo,
        })),
      );

      const ports = realPorts();
      const oneSector = await countSql(() =>
        summarizeSectorActivity(db, ports, meScaleOwner, {
          sectorId: sectorSpecs[0]?.sectorId,
          window: "7d",
          at,
        }),
      );
      const thirtySectors = await countSql(() =>
        summarizeSectorActivity(db, ports, meScaleOwner, { window: "7d", at }),
      );
      const thirtyMember = await countSql(() =>
        summarizeSectorActivity(db, ports, meScaleMember, { window: "7d", at }),
      );

      expect(thirtySectors.result).toHaveLength(countSectors);
      expect(oneSector.queries).toBe(7);
      expect(thirtySectors.queries).toBe(7);
      // Without view_usage, budget query is skipped -> 6 SQL regardless of sector count
      expect(thirtyMember.queries).toBe(6);
      expect(thirtySectors.result[0]?.activeRuns).toBe(1);
      expect(thirtySectors.result[0]?.succeeded).toBe(1);
      expect(thirtySectors.result[0]?.failed).toBe(1);
      expect(thirtySectors.result[0]?.spendUsd).toBe(1);
      expect(thirtySectors.result[0]?.capUsd).toBe(50);
      expect(thirtySectors.result[29]?.spendUsd).toBe(30);
      expect(thirtySectors.result[29]?.capUsd).toBe(79);
    },
    SERVER_TEST_MS,
  );
});
