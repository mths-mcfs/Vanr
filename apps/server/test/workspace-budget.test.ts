import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createClient } from "@vanr/client";
import { schema } from "@vanr/engine/db";
import { fakeProvider } from "@vanr/engine/models/fake";
import { and, eq, isNull } from "drizzle-orm";
import { draftNewAgent } from "../src/agent-builder";
import type { AppDeps, WorkspaceMember } from "../src/context";
import { postMessage } from "../src/messages";
import { askSources } from "../src/search-ask";
import type { RunningServer } from "../src/server";
import { checkWorkspace } from "../src/wiki-checks";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, ws } from "./route-calls";
import { memberOf, principalIn, seedWorkspace } from "./seed";
import { wikiApi } from "./wiki-api";

let server: RunningServer;
let paid: AppDeps;
beforeAll(async () => {
  server = await startTestServer();
  paid = { ...server.deps, testModelFor: async () => () => false };
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@workspace-budget.test`;

async function team(defaultBudget: number) {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Budget");
  await server.deps.db
    .update(schema.workspaces)
    .set({ agentBudgetDefaultUsd: defaultBudget })
    .where(eq(schema.workspaces.id, workspaceId));
  const me: WorkspaceMember = { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" };
  const channel = (
    await server.deps.db.select().from(schema.channels).where(eq(schema.channels.id, general))
  )[0];
  if (!channel) throw new Error("no general");
  await postMessage(server.deps, {
    workspaceId,
    channel,
    author: { type: "person", id: ana.user.id },
    body: "the onboarding checklist lives in the wiki",
    clientId: `seed${n}`,
  });
  return { ana, me, workspaceId };
}

const unowned = (workspaceId: string) =>
  server.deps.db
    .select()
    .from(schema.usageLines)
    .where(and(eq(schema.usageLines.workspaceId, workspaceId), isNull(schema.usageLines.agentId)));

const refused = { status: 402, code: "workspace.budget" };
const DRAFT = JSON.stringify({ name: "Sales", handle: "sales", instructions: "Help with sales.", why: "" });

describe("the workspace's month budget", () => {
  test(
    "a search answer and a new agent's draft are charged to it, and stop when it is spent",
    async () => {
      const { me, workspaceId } = await team(20);
      const asked = await askSources(paid, me, "where is the onboarding checklist?");
      expect(asked.blocks.length).toBeGreaterThan(0);
      const draft = await draftNewAgent(paid, me, `A sales helper [[reply:${DRAFT}]]`);
      expect(draft.testModel).toBe(false);
      const lines = await unowned(workspaceId);
      expect(lines.map((l) => l.source).sort()).toEqual(["other", "search"]);
      expect(lines.every((l) => l.costMicros > 0)).toBe(true);

      await server.deps.db
        .update(schema.workspaces)
        .set({ agentBudgetDefaultUsd: 1 })
        .where(eq(schema.workspaces.id, workspaceId));
      const lia = await principalIn(server, workspaceId);
      await server.deps.ledger.record(
        {
          workspaceId,
          agentId: lia.id,
          userId: me.userId,
          runId: null,
          source: "chat",
          model: "claude-opus-5-5",
          usage: { inputTokens: 300_000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
          at: server.deps.now(),
        },
        [],
      );
      await expect(askSources(paid, me, "where is the onboarding checklist?")).rejects.toMatchObject(refused);
      await expect(draftNewAgent(paid, me, "Another helper")).rejects.toMatchObject(refused);
      expect((await unowned(workspaceId)).length).toBe(2);
      const open = await server.deps.db
        .select()
        .from(schema.usageReservations)
        .where(
          and(
            eq(schema.usageReservations.workspaceId, workspaceId),
            eq(schema.usageReservations.status, "open"),
          ),
        );
      expect(open).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the platform's embeddings never spend it; a run from before the ledger does, once",
    async () => {
      const { ana, me, workspaceId } = await team(1);
      const emb = await principalIn(server, workspaceId);
      const embed = (source: "embedding" | "search") =>
        server.deps.ledger.record(
          {
            workspaceId,
            agentId: null,
            userId: null,
            runId: null,
            source,
            model: "voyage-4",
            usage: { inputTokens: 50_000_000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
            at: server.deps.now(),
          },
          [],
        );
      await embed("embedding");
      await embed("search");
      expect(
        (await askSources(paid, me, "where is the onboarding checklist?")).blocks.length,
      ).toBeGreaterThan(0);
      const debateId = `deb_open${n}`;
      await server.deps.db.insert(schema.debates).values({
        id: debateId,
        workspaceId,
        title: "Open",
        goal: "g",
        createdBy: { type: "person", id: me.userId },
      });
      await server.deps.db.insert(schema.runs).values({
        debateId,
        id: `run_legacy${n}`,
        workspaceId,
        agentId: emb.id,
        status: "done",
        model: "claude-haiku-5-5",
        costUsd: 1,
        createdAt: server.deps.now(),
      });
      await expect(askSources(paid, me, "where is the onboarding checklist?")).rejects.toMatchObject(refused);
      expect(
        (await call(ana, "GET", `${ws(workspaceId)}/overview`)).body.budgetSpentPct,
      ).toBeGreaterThanOrEqual(100);
    },
    SERVER_TEST_MS,
  );

  test(
    "the overview counts an anonymous debate's run, and a run with its ledger rows once",
    async () => {
      const { ana, me, workspaceId } = await team(1);
      const agent = await principalIn(server, workspaceId);
      const scope = { kind: "workspace" as const, id: workspaceId, limitUsd: 1, period: "month" as const };
      const debateId = `deb_anon${n}`;
      await server.deps.db.insert(schema.debates).values({
        id: debateId,
        workspaceId,
        title: "A",
        goal: "g",
        createdBy: { type: "person", id: me.userId },
      });
      await server.deps.db.insert(schema.runs).values({
        debateId,
        id: `run_anon${n}`,
        workspaceId,
        agentId: agent.id,
        status: "done",
        model: "claude-haiku-5-5",
        costUsd: 0.5,
        createdAt: server.deps.now(),
      });
      const pct = async () => (await call(ana, "GET", `${ws(workspaceId)}/overview`)).body.budgetSpentPct;
      expect(await pct()).toBeCloseTo(50, 0);
      const runId = `run_led${n}`;
      await server.deps.db.insert(schema.runs).values({
        id: runId,
        workspaceId,
        agentId: agent.id,
        status: "done",
        model: "claude-haiku-5-5",
        costUsd: 0,
        createdAt: server.deps.now(),
      });
      const { costUsd } = await server.deps.ledger.record(
        {
          workspaceId,
          agentId: agent.id,
          userId: null,
          runId,
          source: "chat",
          model: "claude-haiku-5-5",
          usage: { inputTokens: 1_000_000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
          at: server.deps.now(),
        },
        [],
      );
      await server.deps.db.update(schema.runs).set({ costUsd }).where(eq(schema.runs.id, runId));
      expect(costUsd).toBeGreaterThan(0);
      expect(await server.deps.ledger.spent(scope, server.deps.now())).toBeCloseTo(0.5 + costUsd, 6);
    },
    SERVER_TEST_MS,
  );

  test(
    "embeddings show in the usage report, outside the month's spend",
    async () => {
      const { ana, workspaceId } = await team(1);
      await server.deps.ledger.record(
        {
          workspaceId,
          agentId: null,
          userId: null,
          runId: null,
          source: "embedding",
          model: "voyage-4",
          usage: { inputTokens: 10_000_000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
          at: server.deps.now(),
        },
        [],
      );
      const report = (await call(ana, "GET", `${ws(workspaceId)}/usage/report`)).body;
      expect(report.perKind.map((k: { kind: string }) => k.kind)).toContain("embedding");
      expect(report.spendUsd).toBeGreaterThan(0);
      expect((await call(ana, "GET", `${ws(workspaceId)}/overview`)).body.budgetSpentPct).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "a wiki check asks pair by pair on it, and stops asking once it is spent",
    async () => {
      const { ana, workspaceId } = await team(20);
      const wiki = wikiApi(ana.browser);
      await wiki.createWikiPage(workspaceId, {
        title: "One",
        body: "The deadline is Friday. [[Two]] [[Three]]",
      });
      await wiki.createWikiPage(workspaceId, { title: "Two", body: "The deadline is Thursday." });
      await wiki.createWikiPage(workspaceId, { title: "Three", body: "The deadline is Monday." });
      const provider = fakeProvider();
      const check = () => checkWorkspace(paid, workspaceId, { gapMs: 0, model: async () => provider });
      expect(await check()).toBe("ran");
      expect((await unowned(workspaceId)).filter((l) => l.source === "wiki")).toHaveLength(2);
      await server.deps.db
        .update(schema.workspaces)
        .set({ agentBudgetDefaultUsd: 0 })
        .where(eq(schema.workspaces.id, workspaceId));
      await wiki.replaceWikiPage(workspaceId, "two", { body: "The deadline is Tuesday.", parentVersion: 1 });
      expect(await check()).toBe("out_of_budget");
      expect((await unowned(workspaceId)).filter((l) => l.source === "wiki")).toHaveLength(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "the usage report's budget is the cap's own: an anonymous debate counts, an old index row doesn't",
    async () => {
      const { ana, me, workspaceId } = await team(0.1);
      const first = await principalIn(server, workspaceId);
      const runOf = (id: string, costUsd: number, debateId: string | null) =>
        server.deps.db.insert(schema.runs).values({
          debateId,
          id,
          workspaceId,
          agentId: first.id,
          status: "done",
          model: "claude-haiku-5-5",
          costUsd,
          createdAt: server.deps.now(),
        });
      const debateId = `deb_cap${n}`;
      await server.deps.db.insert(schema.debates).values({
        id: debateId,
        workspaceId,
        title: "Anon",
        goal: "g",
        createdBy: { type: "person", id: me.userId },
      });
      await runOf(`run_cap_anon${n}`, 0.05, debateId);
      await server.deps.ledger.record(
        {
          workspaceId,
          agentId: null,
          userId: null,
          runId: null,
          source: "search",
          model: "voyage-4",
          usage: { inputTokens: 50_000_000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
          at: server.deps.now(),
        },
        [],
      );
      const budget = async () => (await call(ana, "GET", `${ws(workspaceId)}/usage/report`)).body.budget;
      expect(await budget()).toEqual({ capUsd: 0.1, countedUsd: 0.05, exhausted: false });
      await runOf(`run_cap_last${n}`, 0.05, null);
      const spent = await budget();
      expect([spent.countedUsd, spent.exhausted]).toEqual([0.1, true]);
      await expect(askSources(paid, me, "where is the onboarding checklist?")).rejects.toMatchObject(refused);
    },
    SERVER_TEST_MS,
  );

  test(
    "a sector's own run (no agent) counts once in the report and stays out of the per-agent usage",
    async () => {
      const { ana, workspaceId } = await team(20);
      const at = server.deps.now();
      await server.deps.db
        .insert(schema.sectors)
        .values({ id: `sec_${n}`, workspaceId, name: "Ops", slug: "ops" });
      await server.deps.db.insert(schema.runs).values({
        id: `run_sector_${n}`,
        workspaceId,
        agentId: null,
        sectorId: `sec_${n}`,
        model: "claude-haiku-5-5",
        status: "done",
        costUsd: 0.5,
        createdAt: at,
      });
      await server.deps.ledger.record(
        {
          workspaceId,
          agentId: null,
          userId: null,
          runId: `run_sector_${n}`,
          source: "embedding",
          model: "voyage-4",
          usage: { inputTokens: 10_000_000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
          at,
        },
        [],
      );
      const report = (await call(ana, "GET", `${ws(workspaceId)}/usage/report`)).body;
      const ledgerUsd = (report.perKind as { kind: string; costUsd: number }[])
        .filter((k) => k.kind !== "model")
        .reduce((sum, k) => sum + k.costUsd, 0);
      expect(ledgerUsd).toBeGreaterThan(0);
      expect(report.perKind.map((k: { kind: string }) => k.kind)).not.toContain("model");
      expect(report.spendUsd).toBeCloseTo(ledgerUsd, 9);
      expect((await call(ana, "GET", `${ws(workspaceId)}/usage`)).body.usage).toEqual([]);
      const client = createClient({
        baseUrl: ana.browser.base,
        fetch: (url, init) => ana.browser.fetch(url, init),
      });
      expect(await client.api.getUsage({ workspaceId })).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the usage report shows what they cost to whoever has view_usage",
    async () => {
      const { ana, me, workspaceId } = await team(20);
      await askSources(paid, me, "where is the onboarding checklist?");
      const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
      const report = await call(ana, "GET", `${ws(workspaceId)}/usage/report`);
      expect(report.status).toBe(200);
      const search = report.body.perKind.find((k: { kind: string }) => k.kind === "search");
      expect(search.calls).toBe(1);
      expect(search.costUsd).toBeGreaterThan(0);
      expect(report.body.spendUsd).toBeCloseTo(search.costUsd, 9);
      expect(
        (await call(ana, "GET", `${ws(workspaceId)}/overview`)).body.budgetSpentPct,
      ).toBeGreaterThanOrEqual(0);
      expect((await call(beto, "GET", `${ws(workspaceId)}/usage/report`)).status).toBe(403);
      expect((await call(beto, "GET", `${ws(workspaceId)}/overview`)).body.budgetSpentPct).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "direct usage_lines inserts enforce the workspace budget and cross-month lines suppress earlier legacy runs",
    async () => {
      const { ana, me, workspaceId } = await team(1);
      const agent = await principalIn(server, workspaceId);
      const now = server.deps.now();
      const prevMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 28, 23, 55, 0));
      const scope = { kind: "workspace" as const, id: workspaceId, limitUsd: 1, period: "month" as const };

      const prevRunId = `run_prev_${n}`;
      await server.deps.db.insert(schema.runs).values({
        id: prevRunId,
        workspaceId,
        agentId: agent.id,
        status: "done",
        model: "claude-haiku-5-5",
        costUsd: 0.6,
        createdAt: prevMonth,
      });
      expect(await server.deps.ledger.spent(scope, prevMonth)).toBeCloseTo(0.6, 6);

      await server.deps.db.insert(schema.usageLines).values({
        id: `use_direct_cross_${n}`,
        workspaceId,
        agentId: agent.id,
        userId: me.userId,
        runId: prevRunId,
        source: "chat",
        model: "claude-haiku-5-5",
        costMicros: 600_000,
        at: now,
      });
      expect(await server.deps.ledger.spent(scope, prevMonth)).toBe(0);
      expect(await server.deps.ledger.spent(scope, now)).toBeCloseTo(0.6, 6);
      expect((await call(ana, "GET", `${ws(workspaceId)}/overview`)).body.budgetSpentPct).toBeCloseTo(60, 0);

      await server.deps.db.insert(schema.usageLines).values({
        id: `use_direct_fill_${n}`,
        workspaceId,
        agentId: null,
        userId: me.userId,
        runId: null,
        source: "other",
        model: "claude-haiku-5-5",
        costMicros: 400_000,
        at: now,
      });
      expect(
        (await call(ana, "GET", `${ws(workspaceId)}/overview`)).body.budgetSpentPct,
      ).toBeGreaterThanOrEqual(100);
      await expect(askSources(paid, me, "where is the onboarding checklist?")).rejects.toMatchObject(refused);
    },
    SERVER_TEST_MS,
  );
});
