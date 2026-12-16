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
import { answerRound } from "../src/debates";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer, waitFor } from "./harness";
import { call, ws } from "./route-calls";
import { memberOf, type Person, principalIn, seedChannel, seedWorkspace } from "./seed";

const { sectors, sectorMembers, knowledgePages, runs, debates, debatePosts, agents, threads } = schema;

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
/** Runs inside a sector's call, before it answers (a test archives something there). */
let duringSector: ((name: string) => Promise<void>) | null = null;
beforeAll(async () => {
  const scripted = textProvider(async (req) => {
    const sector = /^You speak for the sector "([^"]+)"/.exec(req.system)?.[1];
    if (sector) {
      prompts.set(sector, [...(prompts.get(sector) ?? []), req.system]);
      await duringSector?.(sector);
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
  const docStatus = extra.docStatus ?? "official";
  await server.deps.db.insert(knowledgePages).values({
    id: newId("wiki"),
    workspaceId,
    sectorId,
    slug: `policy-${++n}`,
    title: `Policy ${n}`,
    body,
    updatedBy: { type: "person", id: by.user.id },
    docKind: "policy",
    docStatus,
    officialVersion: docStatus === "official" ? (extra.version ?? 1) : null,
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

describe("a sector turn's run", () => {
  test(
    "carries the debate and its channel: hidden outside a private channel, and counted in the debates' cost",
    async () => {
      const { workspaceId, base, ana, beto, sectors: s } = await team();
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      const opened = await call(ana, "POST", base, debateBody([s.sales, s.finance], { channelId: board }));
      expect(opened.status).toBe(201);
      await finished(ana, base, opened.body.id);
      const sectorRuns = await server.deps.db
        .select()
        .from(runs)
        .where(inArray(runs.sectorId, [s.sales, s.finance]));
      expect(sectorRuns).toHaveLength(2);
      for (const run of sectorRuns) {
        expect(run.debateId).toBe(opened.body.id);
        expect(run.sourceChannelId).toBe(board);
      }
      // Beto is in Sales but not in the board: no run of the debate reaches him, by the list or by its id.
      const listed = await call(beto, "GET", `${ws(workspaceId)}/runs?limit=200`);
      expect(listed.status).toBe(200);
      const seen = new Set(listed.body.runs.map((r: { id: string }) => r.id));
      for (const run of sectorRuns) {
        expect(seen.has(run.id)).toBe(false);
        expect((await call(beto, "GET", `${ws(workspaceId)}/runs/${run.id}`)).status).toBe(404);
      }
      expect((await call(ana, "GET", `${ws(workspaceId)}/runs/${sectorRuns[0]?.id}`)).status).toBe(200);

      // The debates' mean cost counts what the sectors spent.
      await server.deps.db
        .update(runs)
        .set({ costUsd: 0.5 })
        .where(inArray(runs.sectorId, [s.sales, s.finance]));
      const all = await server.deps.db.select().from(runs).where(eq(runs.debateId, opened.body.id));
      const total = all.reduce((sum, r) => sum + r.costUsd, 0);
      expect(total).toBeGreaterThanOrEqual(1);
      const metrics = await call(ana, "GET", `${ws(workspaceId)}/debates/metrics`);
      expect(metrics.body.meanCostUsd).toBeCloseTo(total, 6);
    },
    SERVER_TEST_MS,
  );
});

describe("archiving a seated sector", () => {
  test(
    "while it thinks: nothing is posted in its name, it leaves the round, and the debate still ends",
    async () => {
      const { base, ana, tag, sectors: s } = await team();
      duringSector = async (name) => {
        if (name === `Finance${tag}`)
          await server.deps.db
            .update(sectors)
            .set({ archivedAt: new Date() })
            .where(eq(sectors.id, s.finance));
      };
      try {
        const opened = await call(ana, "POST", base, debateBody([s.sales, s.finance], { rounds: 1 }));
        expect(opened.status).toBe(201);
        const done = await finished(ana, base, opened.body.id);
        expect(done.stallInfo ?? null).toBeNull();
        const byFinance = done.posts.filter(
          (p: { author: { type: string; id: string } | null }) =>
            p.author?.type === "sector" && p.author.id === s.finance,
        );
        expect(byFinance).toEqual([]);
        // Archived, it was never asked again: the next round's turn left before calling.
        expect(prompts.get(`Finance${tag}`)).toHaveLength(1);
        expect(done.posts.some((p: { kind: string }) => p.kind === "synthesis")).toBe(true);
      } finally {
        duringSector = null;
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "while its call fails: it leaves the round instead of stalling the debate",
    async () => {
      const { base, ana, tag, sectors: s } = await team();
      duringSector = async (name) => {
        if (name !== `Finance${tag}`) return;
        await server.deps.db.update(sectors).set({ archivedAt: new Date() }).where(eq(sectors.id, s.finance));
        throw new Error("The model is down");
      };
      try {
        const opened = await call(ana, "POST", base, debateBody([s.sales, s.finance]));
        expect(opened.status).toBe(201);
        const done = await finished(ana, base, opened.body.id);
        expect(done.posts.some((p: { kind: string }) => p.kind === "synthesis")).toBe(true);
      } finally {
        duringSector = null;
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "right before its post commits: the post is dropped under the sector's row lock",
    async () => {
      const { base, ana, sectors: s } = await team();
      const opened = await call(ana, "POST", base, debateBody([s.sales, s.finance], { rounds: 1 }));
      expect(opened.status).toBe(201);
      await finished(ana, base, opened.body.id);
      // A round that still waits on Sales, archived after its turn's own checks.
      const pending = { type: "sector" as const, id: s.sales };
      await server.deps.db
        .update(debates)
        .set({
          status: "open",
          phase: "debating",
          round: 5,
          pendingSpeakers: [pending, { type: "person", id: "x" }],
        })
        .where(eq(debates.id, opened.body.id));
      await server.deps.db.update(sectors).set({ archivedAt: new Date() }).where(eq(sectors.id, s.sales));
      const [row] = await server.deps.db.select().from(debates).where(eq(debates.id, opened.body.id));
      if (!row) throw new Error("debate missing");
      const posted = await answerRound(server.deps, row, pending, {
        kind: "turn",
        body: "Too late",
        meta: {},
      });
      expect(posted).toBeNull();
      const late = await server.deps.db
        .select()
        .from(debatePosts)
        .where(and(eq(debatePosts.debateId, row.id), eq(debatePosts.round, 5)));
      expect(late).toEqual([]);
      const [after] = await server.deps.db.select().from(debates).where(eq(debates.id, row.id));
      expect(after?.pendingSpeakers).toEqual([{ type: "person", id: "x" }]);
      await server.deps.db.update(debates).set({ status: "canceled" }).where(eq(debates.id, row.id));
    },
    SERVER_TEST_MS,
  );
});

describe("a sector debate whose Principal Agent is gone at the end", () => {
  test(
    "closes on the votes with no synthesis post rather than one with no author",
    async () => {
      const { workspaceId, base, ana, sectors: s } = await team();
      const principal = await principalIn(server, workspaceId);
      duringSector = async () => {
        await server.deps.db
          .update(agents)
          .set({ archivedAt: new Date() })
          .where(eq(agents.id, principal.id));
      };
      try {
        const opened = await call(ana, "POST", base, debateBody([s.sales, s.finance]));
        expect(opened.status).toBe(201);
        const done = await finished(ana, base, opened.body.id);
        const synthesis = await server.deps.db
          .select({ author: debatePosts.author })
          .from(debatePosts)
          .where(and(eq(debatePosts.debateId, opened.body.id), eq(debatePosts.kind, "synthesis")));
        expect(synthesis).toEqual([]);
        expect(done.synthesis?.structured.decision).toBe("Yes");
      } finally {
        duringSector = null;
      }
    },
    SERVER_TEST_MS,
  );
});

describe("the letters of a sector table", () => {
  test(
    "stay on published sector posts when an agent joins, and a sector's role keeps agents from leaving",
    async () => {
      const { workspaceId, base, ana, sectors: s } = await team();
      const principal = await principalIn(server, workspaceId);
      const opened = await call(
        ana,
        "POST",
        base,
        debateBody([s.sales, s.finance], {
          rounds: 3,
          roles: [{ speaker: { type: "sector", id: s.finance }, role: "devil" }],
        }),
      );
      expect(opened.status).toBe(201);
      const id = opened.body.id;
      await waitFor(async () => {
        const [row] = await server.deps.db.select().from(debates).where(eq(debates.id, id));
        return (row?.round ?? 0) >= 1 || row?.status === "done";
      });
      await server.deps.db
        .update(debates)
        .set({ status: "open", phase: "debating", round: 1, pendingSpeakers: [{ type: "person", id: "x" }] })
        .where(eq(debates.id, id));
      const letters = async () => {
        const rows = await server.deps.db.select().from(debatePosts).where(eq(debatePosts.debateId, id));
        return Object.fromEntries(
          rows
            .filter((p) => p.author?.type === "sector")
            .map((p) => [p.id, (p.meta as { pseudonym?: string }).pseudonym]),
        );
      };
      const shown = (await call(ana, "GET", `${base}/${id}`)).body.posts.filter(
        (p: { kind: string }) => p.kind === "turn",
      );
      expect(shown.length).toBeGreaterThan(0);
      const before = Object.fromEntries(
        shown.map((p: { id: string; pseudonym: string }) => [p.id, p.pseudonym]),
      );

      const joined = await call(ana, "PUT", `${base}/${id}/participants`, { agentsToAdd: [principal.id] });
      expect(joined.status).toBe(200);
      // Each published sector post keeps the letter it was shown with, written on the post itself.
      const frozen = await letters();
      expect(Object.keys(frozen).length).toBe(shown.length);
      for (const [postId, letter] of Object.entries(frozen)) expect(letter).toBe(before[postId]);
      const after = (await call(ana, "GET", `${base}/${id}`)).body.posts.filter(
        (p: { kind: string }) => p.kind === "turn",
      );
      for (const p of after) expect(p.pseudonym).toBe(before[p.id]);

      // Finance holds the devil's role: while the debate is blind no agent leaves the table.
      // (Joining moved the round on: hold it open again.)
      await server.deps.db
        .update(debates)
        .set({ status: "open", phase: "debating", pendingSpeakers: [{ type: "person", id: "x" }] })
        .where(eq(debates.id, id));
      const left = await call(ana, "PUT", `${base}/${id}/participants`, { agentsToRemove: [principal.id] });
      expect([left.status, left.body.error?.code]).toEqual([409, "debate.role_held"]);
      await server.deps.db.update(debates).set({ status: "canceled" }).where(eq(debates.id, id));
      await server.deps.runtime.settle();
    },
    SERVER_TEST_MS,
  );

  test(
    "a create body cannot seat more than eight sectors through its speaker slots",
    async () => {
      const { workspaceId, base, ana } = await team();
      const many = await Promise.all(
        Array.from({ length: 9 }, (_, i) => seedSector(workspaceId, `Many${i}-${++n}`)),
      );
      const res = await call(ana, "POST", base, {
        ...debateBody(many.slice(0, 1)),
        speakers: many.map((id) => ({ type: "sector", id })),
      });
      expect([res.status, res.body.error?.code]).toEqual([400, "debate.too_many_sectors"]);
      const eight = await call(ana, "POST", base, {
        ...debateBody(many.slice(0, 1)),
        speakers: many.slice(0, 8).map((id) => ({ type: "sector", id })),
      });
      expect(eight.status).toBe(201);
      await call(ana, "POST", `${base}/${eight.body.id}/cancel`);
      await server.deps.runtime.settle();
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

  test(
    "fails its run when a seated sector was archived since",
    async () => {
      const { workspaceId, ana, sectors: s } = await team();
      const base = `${ws(workspaceId)}/routines`;
      const made = await call(ana, "POST", base, {
        prompt: "Weigh it",
        target: { kind: "debate", agentIds: [], sectorIds: [s.sales, s.finance], roundLimit: 1 },
        trigger: { kind: "webhook" },
      });
      expect(made.status).toBe(201);
      await server.deps.db.update(sectors).set({ archivedAt: new Date() }).where(eq(sectors.id, s.finance));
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

describe("a routine in the Principal Agent's DM", () => {
  test(
    "opens a thread of its own there, listed like a conversation with the Principal",
    async () => {
      const { workspaceId, ana } = await team();
      const base = `${ws(workspaceId)}/routines`;
      const made = await call(ana, "POST", base, {
        prompt: "Morning summary",
        target: { kind: "dm" },
        trigger: { kind: "webhook" },
      });
      expect(made.status).toBe(201);
      expect(made.body.agentId).toBe((await principalIn(server, workspaceId)).id);
      expect((await call(ana, "POST", `${base}/${made.body.id}/run`, {})).body.running).toBe(true);
      await waitFor(async () => {
        const history = await call(ana, "GET", `${base}/${made.body.id}/runs`);
        return (history.body.runs ?? []).some((r: { status: string }) => r.status !== "running");
      });
      const opened = await server.deps.db.select().from(threads).where(eq(threads.workspaceId, workspaceId));
      expect(opened).toHaveLength(1);
      const listed = await call(ana, "GET", `${ws(workspaceId)}/agents/principal/threads`);
      expect(listed.status).toBe(200);
      expect(JSON.stringify(listed.body)).toContain(opened[0]?.id ?? "missing");
      await server.deps.runtime.settle();
    },
    SERVER_TEST_MS,
  );
});
