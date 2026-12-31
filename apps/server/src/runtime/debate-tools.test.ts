import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { memberOf, type Person, principalIn, seedChannel, seedWorkspace } from "../../test/seed";
import { channelRow, toolRun } from "../../test/tool-run";
import { toolsFor } from "../integrations/tools";
import type { RunningServer } from "../server";
import { AGENT_TOOLS } from "./content-tools";
import { DEBATE_TOOLS } from "./debate-tools";

const { agents, channelMemberships, debates, debatePosts, messages, sectorMembers, sectors } = schema;

let server: RunningServer;
let ana: Person;
beforeAll(async () => {
  server = await startTestServer();
  ana = await signedIn(server, "Ana", "ana@debate-tools.test");
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;

async function setup() {
  const { db } = server.deps;
  const { workspaceId, general } = await seedWorkspace(server, ana, "Debate tools");
  const beto = await memberOf(server, workspaceId, "Beto", `beto${++n}@debate-tools.test`);
  const agent = await principalIn(server, workspaceId);
  const sector = async (name: string, slug: string, set: Partial<typeof sectors.$inferInsert> = {}) => {
    const id = newId("sec");
    await db.insert(sectors).values({ id, workspaceId, name, slug, ...set });
    return id;
  };
  const sales = await sector("Vendas É", "sales");
  const finance = await sector("Finance", "money");
  const archived = await sector("Archived", "archived", { archivedAt: new Date() });
  await db
    .insert(sectorMembers)
    .values({ workspaceId, sectorId: sales, userId: beto.user.id, role: "member" });
  const debate = async (title: string, set: Partial<typeof debates.$inferInsert> = {}) => {
    const id = newId("deb");
    await db.insert(debates).values({
      id,
      workspaceId,
      title,
      goal: "Decide",
      createdBy: { type: "person", id: ana.user.id },
      status: "done",
      ...set,
    });
    return id;
  };
  const as = (asker: Person | null) => toolRun(server, { workspaceId, agent, channelId: general, asker });
  return { workspaceId, general, beto, agent, sector, sales, finance, archived, debate, as };
}

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
const proposal = { title: "Second shop", goal: "Decide" };

async function opened(content: string) {
  const id = /Opened debate (\S+)\./.exec(content)?.[1] ?? "";
  const [row] = await server.deps.db.select().from(debates).where(eq(debates.id, id));
  if (!row) throw new Error(`not opened: ${content}`);
  return row;
}

describe("open_debate", () => {
  test(
    "seats sectors named by id, slug or name, once each, led by the Principal Agent",
    async () => {
      const t = await setup();
      const { call } = await t.as(ana);
      for (const ref of [t.sales, "SALES", "vendas é"]) {
        const row = await opened(
          (await call("open_debate", { ...proposal, sectorIds: [ref, t.sales, "Finance"], open: true }))
            .content,
        );
        expect(row.sectorIds).toEqual([t.sales, t.finance]);
        expect(row.agentIds).toEqual([]);
        expect(row.leadAgentId).toBe(t.agent.id);
      }
      await server.deps.runtime.settle();
    },
    SERVER_TEST_MS,
  );

  test(
    "seats agents and sectors together, and agents alone",
    async () => {
      const t = await setup();
      const { call } = await t.as(ana);
      const handles = [`@${t.agent.handle}`];
      const mixed = await opened(
        (await call("open_debate", { ...proposal, agents: handles, sectorIds: ["sales"], open: true }))
          .content,
      );
      expect([mixed.agentIds, mixed.sectorIds]).toEqual([[t.agent.id], [t.sales]]);
      const alone = await opened(
        (await call("open_debate", { ...proposal, agents: handles, open: true })).content,
      );
      expect([alone.agentIds, alone.sectorIds]).toEqual([[t.agent.id], []]);
      await server.deps.runtime.settle();
    },
    SERVER_TEST_MS,
  );

  test(
    "a suggestion carries the sectors and opens nothing",
    async () => {
      const t = await setup();
      const run = await t.as(ana);
      expect((await run.call("open_debate", { ...proposal, sectorIds: ["sales"] })).isError).toBe(false);
      expect(run.cards.map((c) => c.meta)).toEqual([
        {
          debateSuggestion: {
            ...proposal,
            agentIds: [],
            sectorIds: [t.sales],
            state: "pending",
            debateId: null,
          },
        },
      ]);
      const rows = await server.deps.db.select().from(debates).where(eq(debates.workspaceId, t.workspaceId));
      expect(rows).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "accepting a sector suggestion preserves sectors, checks access and Principal availability",
    async () => {
      const t = await setup();
      const run = await t.as(ana);
      expect((await run.call("open_debate", { ...proposal, sectorIds: ["finance"] })).isError).toBe(false);
      const [msg] = await server.deps.db.select().from(messages).where(eq(messages.channelId, t.general));
      if (!msg) throw new Error("suggestion message missing");
      const acceptUrl = `/api/v1/workspaces/${t.workspaceId}/debate-suggestions/${msg.id}/accept`;

      const denied = await t.beto.browser.json(acceptUrl, "POST", {});
      expect(denied.status).toBe(404);

      await server.deps.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, t.agent.id));
      const noPrincipal = await ana.browser.json(acceptUrl, "POST", {});
      expect(noPrincipal.status).toBe(404);

      await server.deps.db.update(agents).set({ archivedAt: null }).where(eq(agents.id, t.agent.id));
      const accepted = await ana.browser.json(acceptUrl, "POST", {});
      expect(accepted.status).toBe(201);
      const payload = (await accepted.json()) as { debate: { id: string } };
      const [row] = await server.deps.db.select().from(debates).where(eq(debates.id, payload.debate.id));
      expect(row?.sectorIds).toEqual([t.finance]);
      expect(row?.agentIds).toEqual([]);
      expect(row?.leadAgentId).toBe(t.agent.id);
      await server.deps.runtime.settle();
    },
    SERVER_TEST_MS,
  );

  test(
    "refuses an empty table, an ambiguous name and a sector table with no Principal Agent",
    async () => {
      const t = await setup();
      const run = await t.as(ana);
      const { call } = run;
      for (const input of [proposal, { ...proposal, agents: [], sectorIds: [] }]) {
        const out = await call("open_debate", input);
        expect([out.isError, out.content]).toEqual([true, expect.stringContaining("at least one")]);
      }
      const twin = await t.sector("Finance", "finance-2");
      const ambiguous = await call("open_debate", { ...proposal, sectorIds: ["finance"] });
      expect([ambiguous.isError, ambiguous.content]).toEqual([true, expect.stringContaining("use its id")]);
      expect((await call("open_debate", { ...proposal, sectorIds: [twin] })).isError).toBe(false);
      await server.deps.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, t.agent.id));
      const openTool = DEBATE_TOOLS.find((tool) => tool.name === "open_debate");
      if (!openTool) throw new Error("open_debate missing");
      await expect(
        openTool.run(run.ctx(), { ...proposal, sectorIds: ["sales"], open: true }),
      ).rejects.toThrow("no Principal Agent");
    },
    SERVER_TEST_MS,
  );

  test(
    "answers alike for a sector that is hidden, archived, foreign or absent, and needs a person",
    async () => {
      const t = await setup();
      const foreign = (await setup()).sales;
      const beto = await t.as(t.beto);
      const nobody = await t.as(null);
      for (const [name, input] of [
        ["open_debate", (ref: string) => ({ ...proposal, sectorIds: [ref] })],
        ["list_debates", (ref: string) => ({ sectorId: ref })],
      ] as const) {
        for (const ref of [t.finance, "Finance", "money", t.archived, "archived", foreign, "nothing"]) {
          const out = await beto.call(name, input(ref));
          expect([out.isError, out.content]).toEqual([
            true,
            expect.stringContaining(`Sector ${ref} not found`),
          ]);
        }
        expect((await beto.call(name, input("sales"))).isError).toBe(false);
        const out = await nobody.call(name, input(t.sales));
        expect([out.isError, out.content]).toEqual([true, expect.stringContaining("person's request")]);
      }
      await t.sector("Vendas É", "hidden-twin");
      expect((await beto.call("open_debate", { ...proposal, sectorIds: ["Vendas É"] })).isError).toBe(false);
    },
    SERVER_TEST_MS,
  );
});

describe("list_debates", () => {
  test(
    "filters by status and sector, newest first, up to the limit",
    async () => {
      const t = await setup();
      const old = await t.debate("Old", {
        sectorIds: [t.sales],
        updatedAt: at(1),
        synthesis: { revision: 1, format: "decision", structured: { summary: "", decision: "Open it" } },
      });
      const mid = await t.debate("Mid", {
        sectorIds: [t.sales, t.finance],
        status: "stalled",
        updatedAt: at(2),
      });
      const last = await t.debate("Last", { status: "canceled", updatedAt: at(3) });
      await (await setup()).debate("Foreign");
      const { call } = await t.as(ana);
      const ids = async (input: object) =>
        [...(await call("list_debates", input)).content.matchAll(/^- (\S+)/gm)].map((m) => m[1]);
      expect(await ids({})).toEqual([last, mid, old]);
      expect(await ids({ limit: 2 })).toEqual([last, mid]);
      expect(await ids({ status: "stalled" })).toEqual([mid]);
      expect(await ids({ sectorId: "sales" })).toEqual([mid, old]);
      expect(await ids({ sectorId: t.finance, status: "done" })).toEqual([]);
      const done = (await call("list_debates", { status: "done" })).content;
      expect(done).toContain(`Vendas É (${t.sales})`);
      expect(done).toContain("Open it");
      expect(done).toContain(at(1).toISOString());
    },
    SERVER_TEST_MS,
  );

  test(
    "hides private channels from whoever cannot read them, and they never use up the limit",
    async () => {
      const t = await setup();
      const { db } = server.deps;
      const board = await seedChannel(server, t.workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      const seen = await t.debate("Seen", { channelId: t.general, updatedAt: at(1) });
      await t.debate("Secret 1", { channelId: board, updatedAt: at(10) });
      const newest = await t.debate("Secret 2", { channelId: board, updatedAt: at(11) });
      const list = async (who: Person | null) =>
        (await (await t.as(who)).call("list_debates", { limit: 1 })).content;
      const read = async (who: Person | null) =>
        (await (await t.as(who)).call("read_debate", { debateId: newest })).content;

      for (const who of [ana, null]) {
        expect(await list(who)).toContain(seen);
        expect(await read(who)).toContain("Debate not found");
      }
      await db
        .insert(channelMemberships)
        .values({ channelId: board, memberType: "agent", memberId: t.agent.id });
      for (const who of [ana, null]) {
        expect(await list(who)).toContain(newest);
        expect(await read(who)).toContain("Secret 2");
      }
      expect(await list(t.beto)).toContain(seen);
      expect(await read(t.beto)).toContain("Debate not found");

      await db.delete(channelMemberships).where(eq(channelMemberships.memberId, t.agent.id));
      const seated = await t.debate("Seated", {
        channelId: board,
        agentIds: [t.agent.id],
        updatedAt: at(20),
      });
      expect(await list(ana)).toContain(seated);
      expect(await list(t.beto)).toContain(seen);
    },
    SERVER_TEST_MS,
  );
});

describe("read_debate", () => {
  test(
    "in a blind round: the sectors and how many are pending, never who holds which letter",
    async () => {
      const t = await setup();
      const id = await t.debate("Blind", {
        status: "open",
        phase: "debating",
        sectorIds: [t.sales, t.finance],
        pseudonyms: { [t.sales]: "A", [t.finance]: "B" },
        pendingSpeakers: [{ type: "sector", id: t.finance }],
      });
      const post = { debateId: id, author: { type: "sector" as const, id: t.sales }, kind: "turn" as const };
      await server.deps.db.insert(debatePosts).values([
        { ...post, id: newId("dpost"), round: 0, body: "Shown" },
        { ...post, id: newId("dpost"), round: 1, body: "Sealed", hiddenUntilRoundEnd: true },
      ]);
      const { call } = await t.as(ana);
      const { content } = await call("read_debate", { debateId: id });
      expect(content).toContain(`Sectors: Vendas É (${t.sales}), Finance (${t.finance})`);
      expect(content).toContain("Pending: 1 speaker(s)");
      expect(content).toContain("participant A: Shown");
      expect(content).not.toContain("Sealed");
      expect(content).not.toContain("sector:");

      await server.deps.db
        .update(debates)
        .set({ status: "stalled", stallInfo: { agentId: t.finance, round: 0, reason: "Model down" } })
        .where(eq(debates.id, id));
      const stalled = (await call("read_debate", { debateId: id })).content;
      expect(stalled).toContain("Stalled in round 0: Model down");
      expect(stalled.split(t.finance)).toHaveLength(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "once done: the authors, the whole synthesis and nobody pending",
    async () => {
      const t = await setup();
      const id = await t.debate("Done", {
        sectorIds: [t.sales],
        synthesis: {
          revision: 1,
          format: "plan",
          structured: {
            summary: "Go ahead",
            decision: "Yes",
            agreements: ["Demand is there"],
            disagreements: [{ point: "When", sides: [{ position: "Now", mustProve: "Cash" }] }],
            dissent: ["Too early"],
            items: [{ title: "Find a place", owner: "Sales", step: "1" }],
          },
        },
      });
      await server.deps.db.insert(debatePosts).values({
        id: newId("dpost"),
        debateId: id,
        author: { type: "sector", id: t.sales },
        kind: "turn",
        round: 0,
        body: "Mine",
      });
      const { content } = await (await t.as(ana)).call("read_debate", { debateId: id });
      for (const text of [
        "Decision: Yes",
        "Summary: Go ahead",
        "- Demand is there",
        "- When: Now (must prove: Cash)",
        "- Too early",
        "- 1. Find a place (owner: Sales)",
        `sector:${t.sales}: Mine`,
      ])
        expect(content).toContain(text);
      expect(content).not.toContain("Pending");
    },
    SERVER_TEST_MS,
  );
});

test(
  "each debate tool is registered once, also for the Principal Agent with its coordinator tools",
  async () => {
    const t = await setup();
    const channel = await channelRow(server, t.general);
    const principal = await toolsFor(server.deps, t.agent, { channel, threadId: null });
    expect(principal.length).toBeGreaterThan(AGENT_TOOLS.length);
    const regular = await toolsFor(
      server.deps,
      { ...t.agent, isPrimary: false },
      { channel, threadId: null },
    );
    for (const tools of [AGENT_TOOLS, principal, regular]) {
      const names = tools.map((tool) => tool.name);
      expect(new Set(names).size).toBe(names.length);
      for (const name of ["open_debate", "read_debate", "list_debates", "post_in_debate"])
        expect(names).toContain(name);
    }
  },
  SERVER_TEST_MS,
);
