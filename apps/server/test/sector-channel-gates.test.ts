// An agent's work in a sector's channel, through the real tool gate and the real runtime: Business CI reads the
// call's own numbers and the Base figures its policies name (S4), a knowledge gap shows only to the readers of its
// channel and never quotes a restricted policy (A2), a sector paused while a person decided runs nothing (A4), and
// the sector's pause, cap and spend cover its channels and the reviewer's calls (A5).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { CompleteInput } from "../src/context";
import { toolAccess } from "../src/integrations/tools";
import { define } from "../src/runtime/tools";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { call, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";
import { seedAgent, toolRun } from "./tool-run";

const {
  channels,
  connections,
  dbDatabases,
  dbRows,
  dbTables,
  debates,
  decisionItems,
  issues,
  knowledgePages,
  runs,
  sectorGrants,
  sectors,
} = schema;
const { sectorMembers, usageLines } = schema;

const TARGETS = [
  { name: "PGlite", postgres: false },
  { name: "Postgres", postgres: true },
] as const;

/** What the tool ran with: a write Business CI judges by its `amount`. */
const given: number[] = [];
const discount = define({
  name: "give_discount",
  description: "Gives a customer a discount",
  input: z.object({ amount: z.number(), customer: z.string() }).strict(),
  effect: "K1",
  async run(_ctx, input: { amount: number }) {
    given.push(input.amount);
    return "Discount given";
  },
});

const orderDiscount = define({
  name: "give_order_discount",
  description: "Gives an order a discount",
  input: z
    .object({
      order: z.object({ amount: z.number() }).optional(),
      by_year: z.record(z.string(), z.number()).optional(),
    })
    .passthrough(),
  effect: "K1",
  async run(_ctx, input: { order?: { amount: number }; by_year?: Record<string, number> }) {
    given.push(input.order?.amount ?? input.by_year?.["2026"] ?? 0);
    return "Order discount given";
  },
});

for (const target of TARGETS) {
  const skip = target.postgres && !TEST_POSTGRES_URL;
  describe.skipIf(skip)(skip ? `${target.name} (skipped: ${NO_POSTGRES})` : target.name, () => {
    let server: RunningServer;
    let ana: Person;
    let carla: Person;
    let workspaceId: string;
    let n = 0;
    /** The reviewer's scripted answer; null: the workspace's real (fake) model answers. */
    let reviewer: ((input: CompleteInput) => string) | null = null;
    const reviewed: CompleteInput[] = [];

    beforeAll(async () => {
      const env: Record<string, string> = target.postgres
        ? { DATABASE_URL: await testDatabaseUrl("sector_gates") }
        : {};
      server = await startTestServer({ env });
      ana = await signedIn(server, "Ana", `ana@${target.name}.gates.test`);
      ({ workspaceId } = await seedWorkspace(server, ana));
      carla = await memberOf(server, workspaceId, "Carla", `carla@${target.name}.gates.test`);
      const complete = server.deps.runtime.complete;
      server.deps.runtime.complete = async (input) => {
        if (input.source !== "review") return complete(input);
        reviewed.push(input);
        return reviewer ? { ok: true, text: reviewer(input), runId: newId("run") } : complete(input);
      };
    }, SERVER_TEST_MS);

    afterAll(() => server?.stop(), SERVER_TEST_MS);

    /** A sector with Carla as a member, a channel of it (private: only Ana), and an agent in that channel. */
    async function sectorWorld(opts: { private?: boolean; cap?: number } = {}) {
      const { db } = server.deps;
      const sectorId = newId("sec");
      await db.insert(sectors).values({
        id: sectorId,
        workspaceId,
        name: `Sector ${++n}`,
        slug: `sector-${n}-${sectorId.slice(-6).toLowerCase()}`,
        budgetPerMonthUsd: opts.cap ?? null,
      });
      await db.insert(sectorMembers).values({ workspaceId, sectorId, userId: carla.user.id, role: "member" });
      const channelId = await seedChannel(server, workspaceId, {
        name: `room-${n}`,
        visibility: opts.private ? "private" : "public",
        members: opts.private ? [ana] : [ana, carla],
      });
      await db.update(channels).set({ sectorId }).where(eq(channels.id, channelId));
      const agent = await seedAgent(server, workspaceId, ana, { channels: [channelId] });
      const run = await toolRun(server, {
        workspaceId,
        agent,
        channelId,
        asker: ana,
        tools: [discount, orderDiscount],
      });
      return { sectorId, channelId, agent, run };
    }

    async function policy(sectorId: string | null, values: Partial<typeof knowledgePages.$inferInsert> = {}) {
      const id = newId("wiki");
      await server.deps.db.insert(knowledgePages).values({
        id,
        workspaceId,
        sectorId,
        slug: `policy-${++n}`,
        title: `Policy ${n}`,
        body: "Discounts follow the rules.",
        updatedBy: { type: "person", id: ana.user.id },
        docKind: "policy",
        docStatus: "official",
        ...values,
      });
      return id;
    }

    const capRule = (right: Record<string, unknown>) => ({
      kind: "compare",
      id: "cap",
      left: { fact: "amount" },
      op: "<=",
      right,
      message: "The discount is above the cap",
    });
    const approves = (pageId: string) => () =>
      JSON.stringify({ outcome: "approved", reason: "Within the cap", citations: [pageId] });
    const gapsFor = (sectorId: string) =>
      server.deps.db
        .select()
        .from(decisionItems)
        .where(and(eq(decisionItems.sectorId, sectorId), eq(decisionItems.kind, "knowledge_gap")));
    /** Fails the call loudly if the gate asks a person. */
    const noAsk = {
      async requestApproval(): Promise<never> {
        throw new Error("asked a person");
      },
    };

    test(
      "a numeric rule reads the call's own amount: within the cap it runs, above it is blocked (S4)",
      async () => {
        const w = await sectorWorld();
        const pageId = await policy(w.sectorId, {
          policySpec: {
            version: 1,
            appliesTo: { tools: ["give_discount"] },
            rules: [capRule({ value: 100 })],
          } as never,
        });
        reviewer = approves(pageId);
        given.length = 0;
        const ok = await w.run.call("give_discount", { amount: 25, customer: "ACME" }, noAsk);
        expect(ok).toMatchObject({ isError: false, content: "Discount given" });
        const over = await w.run.call("give_discount", { amount: 150, customer: "ACME" }, noAsk);
        expect(over.isError).toBe(true);
        expect(over.content).toContain("Business CI blocked give_discount");
        expect(over.content).toContain("The discount is above the cap");
        expect(given).toEqual([25]);
        expect(await gapsFor(w.sectorId)).toEqual([]);
      },
      SERVER_TEST_MS,
    );

    test(
      "a rule against a Base figure reads the query its policy names (S4)",
      async () => {
        const w = await sectorWorld();
        const by = { type: "person" as const, id: ana.user.id };
        const databaseId = newId("db");
        const tableId = newId("dbt");
        const { db } = server.deps;
        await db.insert(dbDatabases).values({ id: databaseId, workspaceId, title: "Caps", createdBy: by });
        await db.insert(dbTables).values({
          id: tableId,
          workspaceId,
          databaseId,
          name: "Caps",
          titlePropId: "p_name",
          defs: [
            { id: "p_name", name: "Name", type: "text" },
            { id: "p_cap", name: "Cap", type: "number" },
          ],
        });
        await db.insert(dbRows).values({
          id: newId("dbr"),
          workspaceId,
          tableId,
          position: "a0",
          props: { p_name: "Retail", p_cap: 60 },
          createdBy: by,
          editedBy: by,
        });
        const pageId = await policy(w.sectorId, {
          policySpec: {
            version: 1,
            appliesTo: { tools: ["give_discount"] },
            rules: [capRule({ base: "discount_cap" })],
            baseQueries: [{ name: "discount_cap", databaseId, tableId, agg: "max", y: "p_cap" }],
          } as never,
        });
        reviewer = approves(pageId);
        given.length = 0;
        expect((await w.run.call("give_discount", { amount: 40, customer: "ACME" }, noAsk)).isError).toBe(
          false,
        );
        const over = await w.run.call("give_discount", { amount: 80, customer: "ACME" }, noAsk);
        expect(over.content).toContain("The discount is above the cap");
        expect(given).toEqual([40]);

        // An unrelated tool's policy reusing `discount_cap` with a different query must not discard this one (S6).
        const otherDbId = newId("db");
        const otherTableId = newId("dbt");
        await db.insert(dbDatabases).values({ id: otherDbId, workspaceId, title: "MailCaps", createdBy: by });
        await db.insert(dbTables).values({
          id: otherTableId,
          workspaceId,
          databaseId: otherDbId,
          name: "MailCaps",
          titlePropId: "p_name",
          defs: [
            { id: "p_name", name: "Name", type: "text" },
            { id: "p_cap", name: "Cap", type: "number" },
          ],
        });
        await db.insert(dbRows).values({
          id: newId("dbr"),
          workspaceId,
          tableId: otherTableId,
          position: "a0",
          props: { p_name: "High", p_cap: 1000 },
          createdBy: by,
          editedBy: by,
        });
        await policy(w.sectorId, {
          policySpec: {
            version: 1,
            appliesTo: { tools: ["mail_send"] },
            rules: [capRule({ base: "discount_cap" })],
            baseQueries: [
              { name: "discount_cap", databaseId: otherDbId, tableId: otherTableId, agg: "max", y: "p_cap" },
            ],
          } as never,
        });
        expect((await w.run.call("give_discount", { amount: 40, customer: "ACME" }, noAsk)).isError).toBe(
          false,
        );
        // Even an applicable sector policy reusing the same query name with a looser Base cannot weaken a
        // global policy's deterministic block into a gap or approval (A11).
        await policy(w.sectorId, {
          policySpec: {
            version: 1,
            appliesTo: { tools: ["give_discount"] },
            rules: [capRule({ base: "discount_cap" })],
            baseQueries: [
              { name: "discount_cap", databaseId: otherDbId, tableId: otherTableId, agg: "max", y: "p_cap" },
            ],
          } as never,
        });
        const stillBlocked = await w.run.call("give_discount", { amount: 500, customer: "ACME" }, noAsk);
        expect(stillBlocked.isError).toBe(true);
        expect(stillBlocked.content).toContain("Business CI blocked give_discount");
        expect(given).toEqual([40, 40]);
      },
      SERVER_TEST_MS,
    );

    test(
      "a flat dotted key cannot overwrite a nested numeric fact (A12)",
      async () => {
        const w = await sectorWorld();
        const pageId = await policy(w.sectorId, {
          policySpec: {
            version: 1,
            appliesTo: { tools: ["give_order_discount"] },
            rules: [
              {
                kind: "compare",
                id: "order-cap",
                left: { fact: "order.amount" },
                op: "<=",
                right: { value: 100 },
                message: "Order discount exceeds cap",
              },
            ],
          } as never,
        });
        reviewer = approves(pageId);
        given.length = 0;
        const forged = await w.run.call(
          "give_order_discount",
          { order: { amount: 5000 }, "order.amount": 1 } as never,
          noAsk,
        );
        expect(forged.isError).toBe(true);
        expect(forged.content).toContain("Order discount exceeds cap");
        expect(given).toEqual([]);
      },
      SERVER_TEST_MS,
    );

    test(
      "a nested numeric key such as by_year.2026 still evaluates deterministically (S9)",
      async () => {
        const w = await sectorWorld();
        const pageId = await policy(w.sectorId, {
          policySpec: {
            version: 1,
            appliesTo: { tools: ["give_order_discount"] },
            rules: [
              {
                kind: "compare",
                id: "year-cap",
                left: { fact: "by_year.2026" },
                op: "<=",
                right: { value: 100 },
                message: "2026 budget exceeded",
              },
            ],
          } as never,
        });
        reviewer = approves(pageId);
        given.length = 0;
        const ok = await w.run.call("give_order_discount", { by_year: { "2026": 50 } }, noAsk);
        expect(ok).toMatchObject({ isError: false, content: "Order discount given" });
        const over = await w.run.call("give_order_discount", { by_year: { "2026": 125 } }, noAsk);
        expect(over.isError).toBe(true);
        expect(over.content).toContain("2026 budget exceeded");
        expect(given).toEqual([50]);
      },
      SERVER_TEST_MS,
    );

    test(
      "a missing fact goes to a person: the agent is never told to supply the number itself (S6)",
      async () => {
        const w = await sectorWorld();
        await policy(w.sectorId, {
          policySpec: {
            version: 1,
            appliesTo: { tools: ["give_discount"] },
            rules: [{ ...capRule({ value: 100 }), id: "tier", left: { fact: "tier" } }],
          } as never,
        });
        const asked: string[] = [];
        const res = await w.run.call(
          "give_discount",
          { amount: 5, customer: "ACME" },
          {
            async requestApproval(req) {
              asked.push(req.tool);
              return { id: "apv_t", decision: "rejected", reason: null, byName: "Ana" };
            },
          },
        );
        expect(res.isError).toBe(true);
        expect(asked).toEqual(["give_discount"]);
        const [gap] = await gapsFor(w.sectorId);
        expect(gap?.payload).toMatchObject({ gap: "gap_evidence" });
      },
      SERVER_TEST_MS,
    );

    test(
      "a gap raised in a private channel shows only to the channel's readers (A2)",
      async () => {
        const w = await sectorWorld({ private: true });
        const asked: string[] = [];
        const res = await w.run.call(
          "give_discount",
          { amount: 5, customer: "40 people will be laid off on Friday" },
          {
            async requestApproval(req) {
              asked.push(req.tool);
              return { id: "apv_t", decision: "rejected", reason: null, byName: "Ana" };
            },
          },
        );
        expect(res.isError).toBe(true);
        expect(asked).toEqual(["give_discount"]);
        const [gap] = await gapsFor(w.sectorId);
        if (!gap) throw new Error("no gap");
        expect(gap.payload).toMatchObject({ channelId: w.channelId });
        const list = (who: Person) => call(who, "GET", `${ws(workspaceId)}/decisions?sectorId=${w.sectorId}`);
        const ids = (body: { decisions: { id: string }[] }) => body.decisions.map((d) => d.id);
        expect(ids((await list(ana)).body)).toEqual([gap.id]);
        const hers = await list(carla);
        expect(hers.status).toBe(200);
        expect(ids(hers.body)).toEqual([]);
        expect((await call(carla, "GET", `${ws(workspaceId)}/decisions/${gap.id}`)).status).toBe(404);
      },
      SERVER_TEST_MS,
    );

    test(
      "a gap a restricted policy left never shows its text or the reviewer's to a member who can't read it (A2)",
      async () => {
        const w = await sectorWorld();
        await policy(w.sectorId, {
          body: "RESTRICTED-BAND: L5 caps at USD 210k.",
          access: { kind: "private", principals: [`user:${ana.user.id}`, `agent:${w.agent.id}`] } as never,
        });
        reviewer = () =>
          JSON.stringify({
            outcome: "gap_evidence",
            reason: "RESTRICTED-BAND says L5 caps at 210k; level unknown",
          });
        const res = await w.run.call(
          "give_discount",
          { amount: 5, customer: "ACME" },
          {
            async requestApproval() {
              return { id: "apv_t", decision: "rejected", reason: null, byName: "Ana" };
            },
          },
        );
        expect(res.isError).toBe(true);
        const [gap] = await gapsFor(w.sectorId);
        if (!gap) throw new Error("no gap");
        const hers = await call(carla, "GET", `${ws(workspaceId)}/decisions?sectorId=${w.sectorId}`);
        expect(hers.body.decisions.map((d: { id: string }) => d.id)).toEqual([gap.id]);
        const text = JSON.stringify(hers.body);
        expect(text).not.toContain("RESTRICTED-BAND");
        expect(text).toContain("A restricted official policy could not decide this action.");
      },
      SERVER_TEST_MS,
    );

    test(
      "a sector paused while a person decided runs nothing, and the approval settles as refused (A4)",
      async () => {
        const w = await sectorWorld();
        const settled: { ok: boolean; text: string }[] = [];
        const res = await w.run.call(
          "create_issue",
          { title: "Paused sector work" },
          {
            async requestApproval() {
              await server.deps.db
                .update(sectors)
                .set({ status: "paused", pausedAt: new Date() })
                .where(eq(sectors.id, w.sectorId));
              return { id: "apv_t", decision: "approved", reason: null, byName: "Ana" };
            },
            async settleApproval(_id, result) {
              settled.push(result);
            },
          },
        );
        expect(res).toEqual({ content: "Not done: this sector is paused or archived.", isError: true });
        expect(settled).toEqual([{ ok: false, text: "Not done: this sector is paused or archived." }]);
        const made = await server.deps.db
          .select()
          .from(issues)
          .where(and(eq(issues.workspaceId, workspaceId), eq(issues.title, "Paused sector work")));
        expect(made).toEqual([]);
      },
      SERVER_TEST_MS,
    );

    /** Ana mentions the agent in the sector's channel; the run's row and its ledger lines once it ends. */
    async function mention(w: Awaited<ReturnType<typeof sectorWorld>>, body: string) {
      const posted = await call(ana, "POST", `${ws(workspaceId)}/channels/${w.channelId}/messages`, {
        body: `@${w.agent.handle} ${body}`,
        clientId: newId("c"),
      });
      expect(posted.status).toBe(201);
      await settle(server);
      const { db } = server.deps;
      const [run] = await db.select().from(runs).where(eq(runs.agentId, w.agent.id));
      const lines = await db.select().from(usageLines).where(eq(usageLines.agentId, w.agent.id));
      return { run, lines };
    }

    test(
      "a paused sector's channel makes no model call and runs no tool (A5)",
      async () => {
        const w = await sectorWorld();
        await server.deps.db
          .update(sectors)
          .set({ status: "paused", pausedAt: new Date() })
          .where(eq(sectors.id, w.sectorId));
        const { run, lines } = await mention(w, '[[tool:create_issue {"title":"From a paused sector"}]]');
        expect(run).toMatchObject({ status: "failed", sectorId: w.sectorId });
        expect(lines).toEqual([]);
        const posted = await server.deps.db
          .select({ meta: schema.messages.meta })
          .from(schema.messages)
          .where(and(eq(schema.messages.channelId, w.channelId), eq(schema.messages.authorKind, "agent")));
        expect(posted.map((m) => m.meta?.bodyTemplate)).toContain("run.sectorStopped");
        const made = await server.deps.db
          .select()
          .from(issues)
          .where(and(eq(issues.workspaceId, workspaceId), eq(issues.title, "From a paused sector")));
        expect(made).toEqual([]);
      },
      SERVER_TEST_MS,
    );

    test(
      "a sector past its monthly cap refuses its channel's turn (A5)",
      async () => {
        const w = await sectorWorld({ cap: 0.000001 });
        const { run, lines } = await mention(w, "hello");
        expect(run).toMatchObject({ status: "failed", sectorId: w.sectorId });
        expect(lines).toEqual([]);
      },
      SERVER_TEST_MS,
    );

    test(
      "an uncapped sector's channel turn and its Business CI review are charged to the sector (A5)",
      async () => {
        const w = await sectorWorld();
        const { run, lines } = await mention(w, "hello");
        expect(run).toMatchObject({ status: "done", sectorId: w.sectorId });
        expect(lines.length).toBeGreaterThan(0);
        expect(lines.every((l) => l.sectorId === w.sectorId)).toBe(true);

        // A text policy: the reviewer is the workspace's own model, and its call is the sector's spend too.
        await policy(w.sectorId, { body: "Discounts need a reason." });
        reviewer = null;
        await w.run.call(
          "give_discount",
          { amount: 5, customer: "ACME" },
          {
            async requestApproval() {
              return { id: "apv_t", decision: "rejected", reason: null, byName: "Ana" };
            },
          },
        );
        const review = await server.deps.db
          .select()
          .from(usageLines)
          .where(and(eq(usageLines.agentId, w.agent.id), eq(usageLines.source, "review")));
        expect(review.length).toBe(1);
        expect(review[0]?.sectorId).toBe(w.sectorId);
      },
      SERVER_TEST_MS,
    );

    test(
      "debates in a sector's channel respect pause and cap and charge spend to the sector (A13)",
      async () => {
        const runDebate = async (w: Awaited<ReturnType<typeof sectorWorld>>) => {
          const opened = await call(ana, "POST", `${ws(workspaceId)}/debates`, {
            title: "Pricing check",
            goal: "Confirm whether to keep the floor.",
            agentIds: [w.agent.id],
            rounds: 1,
            channelId: w.channelId,
          });
          expect(opened.status).toBe(201);
          const debateId: string = opened.body.id;
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            const [row] = await server.deps.db
              .select({ status: debates.status })
              .from(debates)
              .where(eq(debates.id, debateId));
            if (row && row.status !== "open") break;
            await Bun.sleep(40);
          }
          await settle(server);
          const { db } = server.deps;
          const debateRuns = await db.select().from(runs).where(eq(runs.debateId, debateId));
          const lines = await db
            .select()
            .from(usageLines)
            .where(and(eq(usageLines.agentId, w.agent.id), eq(usageLines.source, "debate")));
          return { debateRuns, lines };
        };

        const paused = await sectorWorld();
        await server.deps.db
          .update(sectors)
          .set({ status: "paused", pausedAt: new Date() })
          .where(eq(sectors.id, paused.sectorId));
        const pausedRes = await runDebate(paused);
        expect(pausedRes.debateRuns).toEqual([]);
        expect(pausedRes.lines).toEqual([]);

        const capped = await sectorWorld({ cap: 0.000001 });
        const cappedRes = await runDebate(capped);
        expect(cappedRes.debateRuns).toEqual([]);
        expect(cappedRes.lines).toEqual([]);

        const active = await sectorWorld();
        const activeRes = await runDebate(active);
        expect(activeRes.debateRuns.length).toBeGreaterThan(0);
        expect(activeRes.debateRuns.every((r) => r.sectorId === active.sectorId)).toBe(true);
        expect(activeRes.lines.length).toBeGreaterThan(0);
        expect(activeRes.lines.every((l) => l.sectorId === active.sectorId)).toBe(true);
      },
      SERVER_TEST_MS,
    );

    test(
      "a read-only sector connection grant allows read tools and refuses write tools, while use allows writes (C0-D3)",
      async () => {
        const w = await sectorWorld();
        const { db } = server.deps;
        const connId = newId("conn");
        const grantId = newId("sgr");
        await db.insert(connections).values({
          id: connId,
          workspaceId,
          connector: "linear",
          label: "Sector Linear",
          authKind: "none",
          status: "active",
          serverUrl: "https://mcp.linear.test/mcp",
          secret: server.deps.sealer.seal(JSON.stringify({ token: "tok" })),
          tools: [
            {
              name: "list_items",
              description: "List",
              label: "",
              access: "read",
              proposedAccess: "read",
              readOnlyHint: true,
              inputSchema: {},
              confirmed: true,
            },
            {
              name: "create_item",
              description: "Create",
              label: "",
              access: "write",
              proposedAccess: "write",
              readOnlyHint: false,
              inputSchema: {},
              confirmed: true,
            },
          ],
        });
        await db.insert(sectorGrants).values([
          {
            id: newId("sgr"),
            workspaceId,
            sectorId: w.sectorId,
            resourceKind: "agent",
            resourceId: w.agent.id,
            mode: "use",
          },
          {
            id: grantId,
            workspaceId,
            sectorId: w.sectorId,
            resourceKind: "connection",
            resourceId: connId,
            mode: "read",
          },
        ]);
        const check = (tool: string, access: "read" | "write") =>
          toolAccess(server.deps, {
            agentId: w.agent.id,
            channelId: w.channelId,
            connectionId: connId,
            tool,
            access,
            asks: false,
          });
        expect((await check("list_items", "read")).ok).toBe(true);
        expect(await check("create_item", "write")).toEqual({ ok: false, why: "off" });

        await db.update(sectorGrants).set({ mode: "use" }).where(eq(sectorGrants.id, grantId));
        expect((await check("create_item", "write")).ok).toBe(true);
      },
      SERVER_TEST_MS,
    );
  });
}
