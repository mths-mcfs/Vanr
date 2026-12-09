// Cross-sector debates on the real server (PGlite): sectors seated at the table speak through `completeForSector`
// (runs with no agent, on the sector), each from its own official policies open to the workspace, and the
// Principal Agent writes the synthesis. Who may seat a sector (404 before any 400, #286), what a paused sector does,
// and debate routines that seat sectors.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelRequest } from "@vanr/engine/models/types";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { textProvider } from "../src/debate-benchmark";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer, waitFor } from "./harness";
import { call, ws } from "./route-calls";
import { memberOf, type Person, principalIn, seedWorkspace } from "./seed";

const { sectors, sectorMembers, knowledgePages, runs, debates } = schema;

const lastText = (req: ModelRequest) =>
  req.messages
    .at(-1)
    ?.content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("") ?? "";
const position = (answer: string) =>
  `I argue for ${answer}.\n${JSON.stringify({ answer, confidence: 0.6, reason: "", evidence: [] })}`;

let server: RunningServer;
/** Each sector turn's system prompt, by the sector's name. */
const prompts = new Map<string, string[]>();
beforeAll(async () => {
  const scripted = textProvider(async (req) => {
    const sector = /^You speak for the sector "([^"]+)"/.exec(req.system)?.[1];
    if (sector) {
      prompts.set(sector, [...(prompts.get(sector) ?? []), req.system]);
      return position("Yes");
    }
    return JSON.stringify({ summary: "The sectors agree", decision: "Yes" });
  });
  const fake = fakeProvider();
  const debateCall = (req: ModelRequest) => /^(Round \d+ of|Write the synthesis)/.test(lastText(req));
  server = await startTestServer({
    modelProvider: { kind: "fake", stream: (req) => (debateCall(req) ? scripted : fake).stream(req) },
  });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@debates-sectors.test`;

async function seedSector(workspaceId: string, name: string): Promise<string> {
  const id = newId("sec");
  await server.deps.db.insert(sectors).values({ id, workspaceId, name, slug: `s-${++n}` });
  return id;
}

async function seedPolicy(
  workspaceId: string,
  sectorId: string,
  body: string,
  by: Person,
  extra: Partial<typeof knowledgePages.$inferInsert> = {},
) {
  await server.deps.db.insert(knowledgePages).values({
    id: newId("wiki"),
    workspaceId,
    sectorId,
    slug: `policy-${++n}`,
    title: `Policy ${n}`,
    body,
    updatedBy: { type: "person", id: by.user.id },
    docKind: "policy",
    docStatus: "official",
    ...extra,
  });
}

/** Ana owns the workspace; Beto is a member of Sales only. */
async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId } = await seedWorkspace(server, ana, "Sector debates");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const tag = ++n;
  const sales = await seedSector(workspaceId, `Sales${tag}`);
  const finance = await seedSector(workspaceId, `Finance${tag}`);
  const hidden = await seedSector(workspaceId, `Hidden${tag}`);
  const archived = await seedSector(workspaceId, `Archived${tag}`);
  await server.deps.db.update(sectors).set({ archivedAt: new Date() }).where(eq(sectors.id, archived));
  const { workspaceId: elsewhere } = await seedWorkspace(server, ana, "Elsewhere");
  const foreign = await seedSector(elsewhere, `Foreign${tag}`);
  await server.deps.db
    .insert(sectorMembers)
    .values({ workspaceId, sectorId: sales, userId: beto.user.id, role: "member" });
  return {
    workspaceId,
    base: `${ws(workspaceId)}/debates`,
    ana,
    beto,
    tag,
    sectors: { sales, finance, hidden, archived, foreign },
  };
}

const debateBody = (sectorIds: string[], extra: Record<string, unknown> = {}) => ({
  title: "Do we open a second shop?",
  goal: "Decide",
  agentIds: [],
  sectorIds,
  options: ["Yes", "No"],
  rounds: 0,
  ...extra,
});

async function finished(who: Person, base: string, id: string) {
  await waitFor(async () => (await call(who, "GET", `${base}/${id}`)).body.status === "done");
  return (await call(who, "GET", `${base}/${id}`)).body;
}

describe("a cross-sector debate", () => {
  test(
    "seats sectors that argue from their own open official policies, with no agent, and the Principal Agent sums up",
    async () => {
      const { workspaceId, base, ana, tag, sectors: s } = await team();
      await seedPolicy(workspaceId, s.sales, "Discounts go up to 10 percent.", ana);
      await seedPolicy(workspaceId, s.sales, "RESTRICTED-PRICING", ana, {
        access: { kind: "private", principals: [`user:${ana.user.id}`] },
      });
      await seedPolicy(workspaceId, s.sales, "DRAFT-PRICING", ana, { docStatus: "draft" });
      await seedPolicy(workspaceId, s.finance, "Margins stay above 30 percent.", ana);
      const principal = await principalIn(server, workspaceId);

      const opened = await call(ana, "POST", base, debateBody([s.sales, s.finance]));
      expect(opened.status).toBe(201);
      expect(opened.body.sectorIds).toEqual([s.sales, s.finance]);
      expect(opened.body.agentIds).toEqual([]);
      expect(opened.body.speakers).toEqual([
        { type: "sector", id: s.sales },
        { type: "sector", id: s.finance },
      ]);
      expect(opened.body.leadAgentId).toBe(principal.id);

      const done = await finished(ana, base, opened.body.id);
      const turns = done.posts.filter((p: { kind: string }) => p.kind === "turn");
      expect(turns.map((p: { author: unknown }) => p.author)).toEqual(
        expect.arrayContaining([
          { type: "sector", id: s.sales },
          { type: "sector", id: s.finance },
        ]),
      );
      const synthesis = done.posts.find((p: { kind: string }) => p.kind === "synthesis");
      expect(synthesis?.author).toEqual({ type: "agent", id: principal.id });
      expect(done.synthesis?.structured.decision).toBe("Yes");

      // Each turn ran on its sector, with no agent.
      const sectorRuns = await server.deps.db
        .select({ sectorId: runs.sectorId })
        .from(runs)
        .where(and(inArray(runs.sectorId, [s.sales, s.finance]), isNull(runs.agentId)));
      expect(sectorRuns.map((r) => r.sectorId).sort()).toEqual([s.sales, s.finance].sort());

      // Sales argued from its own official policy open to the workspace: never a restricted one, a draft, or
      // another sector's.
      const sales = (prompts.get(`Sales${tag}`) ?? []).join("\n");
      expect(sales).toContain("Discounts go up to 10 percent.");
      expect(sales).not.toContain("RESTRICTED-PRICING");
      expect(sales).not.toContain("DRAFT-PRICING");
      expect(sales).not.toContain("Margins stay above 30 percent.");
    },
    SERVER_TEST_MS,
  );

  test(
    "while open, a sector's post shows only by its letter",
    async () => {
      const { workspaceId, base, ana, sectors: s } = await team();
      const opened = await call(ana, "POST", base, debateBody([s.sales, s.finance], { rounds: 1 }));
      expect(opened.status).toBe(201);
      // Freeze it after round 0 is posted: the posts stay masked while it is open.
      await waitFor(async () => {
        const [row] = await server.deps.db.select().from(debates).where(eq(debates.id, opened.body.id));
        return row?.round === 1 || row?.status === "done";
      });
      await server.deps.db
        .update(debates)
        .set({ status: "open", phase: "debating", round: 1, pendingSpeakers: [{ type: "person", id: "x" }] })
        .where(eq(debates.id, opened.body.id));
      const read = await call(ana, "GET", `${base}/${opened.body.id}`);
      const turns = read.body.posts.filter((p: { kind: string }) => p.kind === "turn");
      expect(turns.length).toBeGreaterThan(0);
      for (const post of turns) {
        expect(post.author).toBeNull();
        expect(post.runId).toBeNull();
        expect(post.pseudonym).toMatch(/^[A-Z]$/);
      }
      await server.deps.db.update(debates).set({ status: "canceled" }).where(eq(debates.id, opened.body.id));
      expect(workspaceId).toBeTruthy();
    },
    SERVER_TEST_MS,
  );

  test(
    "a paused sector never speaks: its turn is skipped without a model call",
    async () => {
      const { base, ana, tag, sectors: s } = await team();
      await server.deps.db
        .update(sectors)
        .set({ status: "paused", pausedAt: new Date() })
        .where(eq(sectors.id, s.finance));
      const opened = await call(ana, "POST", base, debateBody([s.sales, s.finance]));
      expect(opened.status).toBe(201);
      const done = await finished(ana, base, opened.body.id);
      const skipped = done.posts.filter((p: { kind: string }) => p.kind === "out_of_budget");
      expect(skipped.map((p: { author: unknown }) => p.author)).toEqual([{ type: "sector", id: s.finance }]);
      expect(prompts.get(`Finance${tag}`)).toBeUndefined();
      const financeRuns = await server.deps.db.select().from(runs).where(eq(runs.sectorId, s.finance));
      expect(financeRuns).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});

describe("seating a sector", () => {
  test(
    "takes a sector the person reads: any other is 404, before any 400 of the body",
    async () => {
      const { base, ana, beto, sectors: s } = await team();
      const open = (who: Person, sectorIds: string[], extra: Record<string, unknown> = {}) =>
        call(who, "POST", base, debateBody(sectorIds, extra));
      // A sector Beto isn't in, another workspace's, an archived one and one that doesn't exist look the same.
      for (const id of [s.hidden, s.foreign, s.archived, "sec_missing"])
        expect((await open(beto, [s.sales, id])).status).toBe(404);
      // Repeating a foreign sector, or giving it a bad role, still answers 404 first.
      expect((await open(beto, [s.hidden, s.hidden])).status).toBe(404);
      const badRole = await open(beto, [s.hidden], {
        roles: [{ speaker: { type: "sector", id: s.hidden }, role: "checker" }],
      });
      expect(badRole.status).toBe(404);
      // Nor through `speakers`.
      const viaSpeakers = await open(beto, [s.sales], {
        speakers: [
          { type: "sector", id: s.sales },
          { type: "sector", id: s.hidden },
        ],
      });
      expect(viaSpeakers.status).toBe(404);
      // On his own sector the body's rules answer.
      const twice = await open(beto, [s.sales, s.sales]);
      expect([twice.status, twice.body.error?.code]).toEqual([400, "debate.sector_repeated"]);
      const checker = await open(beto, [s.sales], {
        roles: [{ speaker: { type: "sector", id: s.sales }, role: "checker" }],
      });
      expect([checker.status, checker.body.error?.code]).toEqual([400, "debate.checker_agent"]);
      const none = await call(beto, "POST", base, { title: "t", goal: "g", agentIds: [] });
      expect([none.status, none.body.error?.code]).toEqual([400, "debate.no_seats"]);
      // The estimate doesn't price a sector he can't seat either.
      const foreignEstimate = await call(beto, "GET", `${base}/estimate?sectorIds=${s.hidden}&rounds=1`);
      expect(foreignEstimate.status).toBe(404);
      const estimate = await call(beto, "GET", `${base}/estimate?sectorIds=${s.sales}&rounds=1`);
      expect(estimate.status).toBe(200);
      // Two turns of Sales and the Principal Agent's synthesis.
      expect(estimate.body.calls).toBe(3);
      // An admin reads every sector of the workspace.
      expect((await open(ana, [s.hidden, s.finance])).status).toBe(201);
      await server.deps.runtime.settle();
    },
    SERVER_TEST_MS,
  );

  test(
    "the host changes the people at a sector table without a 400 for the missing agents",
    async () => {
      const { base, ana, beto, sectors: s } = await team();
      const opened = await call(ana, "POST", base, debateBody([s.sales, s.finance], { rounds: 3 }));
      expect(opened.status).toBe(201);
      const changed = await call(ana, "PUT", `${base}/${opened.body.id}/participants`, {
        peopleToAdd: [beto.user.id],
      });
      expect(changed.status).toBe(200);
      expect(changed.body.leadAgentId).toBe(opened.body.leadAgentId);
      await call(ana, "POST", `${base}/${opened.body.id}/cancel`);
      await server.deps.runtime.settle();
    },
    SERVER_TEST_MS,
  );
});

describe("a debate routine that seats sectors", () => {
  test(
    "answers 404 for a sector its editor doesn't read, runs through the Principal Agent and opens the sector debate",
    async () => {
      const { workspaceId, ana, beto, sectors: s } = await team();
      const base = `${ws(workspaceId)}/routines`;
      const input = (sectorIds: string[]) => ({
        prompt: "Weigh the second shop",
        target: { kind: "debate", agentIds: [], sectorIds, roundLimit: 1 },
        trigger: { kind: "webhook" },
      });
      for (const id of [s.hidden, s.foreign, s.archived, "sec_missing"])
        expect((await call(beto, "POST", base, input([id]))).status).toBe(404);
      expect((await call(beto, "POST", base, input([s.hidden, s.hidden]))).status).toBe(404);
      const twice = await call(beto, "POST", base, input([s.sales, s.sales]));
      expect([twice.status, twice.body.error?.code]).toEqual([400, "routine.sector_repeated"]);
      // Agents and sectors at once, or neither, is not a debate routine.
      const both = await call(beto, "POST", base, {
        ...input([s.sales]),
        target: { kind: "debate", agentIds: ["agt_x"], sectorIds: [s.sales], roundLimit: 1 },
      });
      expect(both.status).toBe(400);

      const made = await call(ana, "POST", base, input([s.sales, s.finance]));
      expect(made.status).toBe(201);
      const principal = await principalIn(server, workspaceId);
      expect(made.body.agentId).toBe(principal.id);
      expect(made.body.target).toEqual({
        kind: "debate",
        agentIds: [],
        sectorIds: [s.sales, s.finance],
        roundLimit: 1,
      });
      expect((await call(ana, "POST", `${base}/${made.body.id}/run`, {})).body.running).toBe(true);
      await waitFor(async () => {
        const rows = await server.deps.db.select().from(debates).where(eq(debates.workspaceId, workspaceId));
        return rows.some((row) => row.origin?.routineId === made.body.id);
      });
      const [debate] = await server.deps.db
        .select()
        .from(debates)
        .where(eq(debates.workspaceId, workspaceId));
      expect(debate?.sectorIds).toEqual([s.sales, s.finance]);
      expect(debate?.leadAgentId).toBe(principal.id);
      await server.deps.runtime.settle();
    },
    SERVER_TEST_MS,
  );

  test(
    "fails its run once its creator no longer reads a seated sector",
    async () => {
      const { workspaceId, ana, beto, sectors: s } = await team();
      const base = `${ws(workspaceId)}/routines`;
      const made = await call(beto, "POST", base, {
        prompt: "Weigh it",
        target: { kind: "debate", agentIds: [], sectorIds: [s.sales], roundLimit: 1 },
        trigger: { kind: "webhook" },
      });
      expect(made.status).toBe(201);
      await server.deps.db
        .delete(sectorMembers)
        .where(and(eq(sectorMembers.sectorId, s.sales), eq(sectorMembers.userId, beto.user.id)));
      // Only an admin still sees it to run it.
      expect((await call(ana, "POST", `${base}/${made.body.id}/run`, {})).body.running).toBe(true);
      await waitFor(async () => {
        const history = await call(ana, "GET", `${base}/${made.body.id}/runs`);
        return (history.body.runs ?? []).some((r: { status: string }) => r.status === "failed");
      });
      const history = await call(ana, "GET", `${base}/${made.body.id}/runs`);
      expect(history.body.runs[0]).toMatchObject({
        status: "failed",
        summaryKey: "routines.run.debate_sector",
      });
      const opened = await server.deps.db.select().from(debates).where(eq(debates.workspaceId, workspaceId));
      expect(opened).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});
