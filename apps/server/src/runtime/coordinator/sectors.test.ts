// The Principal Agent's sector configuration tools, called as the runtime calls them (`runTool`, with the gate) on
// the real server. Every production change asks the person who asked, every time, with nothing to remember (S1); only
// an admin creates a sector, grants it resources and sets its budget, policy, credential and runner (S3); money shows
// only to whoever may see usage (S10); a member reads only their own sectors; a role lost while the card waited stops
// the change.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CoveragePort, SectorBudgetPort } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { gate, RiskTracker } from "@vanr/engine/effects";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../../test/harness";
import { memberOf, type Person, seedWorkspace } from "../../../test/seed";
import { seedAgent, toolRun } from "../../../test/tool-run";
import { openDm } from "../../channels";
import { HttpError } from "../../http";
import { summarizeSectorActivity } from "../../sectors-summary";
import type { RunningServer } from "../../server";
import { type ApprovalOutcome, type ApprovalRequest, planOf, type ToolContext, toolSpecs } from "../tools";
import type { CoordinatorPorts } from "./index";
import { sectorCoordinatorTools } from "./sectors";

const {
  members,
  sectors,
  sectorMembers,
  sectorGrants,
  processes,
  processVersions,
  processRuns,
  decisionItems,
} = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@coordinator-sectors.test`;

const budget: SectorBudgetPort = {
  async status({ sectorId }) {
    return {
      sectorId,
      limitUsd: 50,
      spentUsd: 12.5,
      reservedUsd: 0,
      remainingUsd: 37.5,
      paused: false,
      period: "2026-12",
    };
  },
  async check() {
    throw new Error("not used");
  },
};
const coverage: CoveragePort = {
  async coverage({ sectorId, window }) {
    return { sectorId, window, total: 20, automatic: 15, blocked: 3, gaps: 2 };
  },
};
const ports: CoordinatorPorts = {
  budget,
  coverage: () => coverage,
  launch: {
    async launch() {
      throw new Error("not used");
    },
  },
};

/**
 * Ana owns the workspace and Eva is an admin. Beto leads Sales; Carla is a plain member of Sales; Dani belongs to no
 * sector. Sales runs on Sonnet with a granted credential and runner; Support is someone else's; Ops is paused.
 */
async function world() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Bakery");
  const eva = await memberOf(server, workspaceId, "Eva", email("eva"), "admin");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const carla = await memberOf(server, workspaceId, "Carla", email("carla"));
  const dani = await memberOf(server, workspaceId, "Dani", email("dani"));
  const sector = async (name: string, paused = false) => {
    const id = newId("sec");
    await server.deps.db.insert(sectors).values({
      id,
      workspaceId,
      name,
      slug: name.toLowerCase(),
      status: paused ? "paused" : "active",
      pausedReason: paused ? "Audit week" : null,
      budgetPerMonthUsd: 50,
      executionProfile: {
        model: "claude-sonnet-5-5",
        fastModel: "claude-haiku-5-5",
        effort: "high",
        maxTokens: 4000,
      },
    });
    return id;
  };
  const sales = await sector("Sales");
  const support = await sector("Support");
  const ops = await sector("Ops", true);
  const join = (sectorId: string, who: Person, role: "lead" | "member") =>
    server.deps.db.insert(sectorMembers).values({ workspaceId, sectorId, userId: who.user.id, role });
  await join(sales, beto, "lead");
  await join(sales, carla, "member");
  await join(ops, beto, "lead");
  const credential = newId("cred");
  await server.deps.db.insert(schema.credentials).values({
    id: credential,
    workspaceId,
    label: "Key",
    provider: "anthropic",
    secret: "sealed",
    keyPreview: "sk-…1234",
  });
  const runner = newId("rn");
  await server.deps.db.insert(schema.runners).values({
    id: runner,
    workspaceId,
    name: "Box",
    tokenHash: runner,
    storeKey: "k",
    pairedByUserId: ana.user.id,
  });
  const grant = (sectorId: string, resourceKind: "credential" | "runner", resourceId: string) =>
    server.deps.db
      .insert(sectorGrants)
      .values({
        id: newId("sgr"),
        workspaceId,
        sectorId,
        resourceKind,
        resourceId,
        mode: "use",
        createdBy: ana.user.id,
      })
      .returning()
      .then((rows) => rows[0]?.id ?? "");
  const credentialGrant = await grant(sales, "credential", credential);
  await grant(sales, "runner", runner);
  const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
  const tools = sectorCoordinatorTools(ports);
  const session = async (asker: Person) => {
    const dm = await openDm(server.deps.db, {
      workspaceId,
      userId: asker.user.id,
      other: { type: "agent", id: lia.id },
    });
    return toolRun(server, { workspaceId, agent: lia, channelId: dm, asker, tools });
  };
  return {
    workspaceId,
    ana,
    eva,
    beto,
    carla,
    dani,
    lia,
    session,
    tools,
    credential,
    runner,
    credentialGrant,
    sector: { sales, support, ops },
  };
}

type World = Awaited<ReturnType<typeof world>>;

const sectorRow = async (id: string) => {
  const [row] = await server.deps.db.select().from(sectors).where(eq(sectors.id, id));
  if (!row) throw new Error("sector gone");
  return row;
};

/**
 * Calls the tool as `who`, answering its approval card with `decision`; returns what the card asked and the result.
 * The standing-rule lookup always finds a rule: a call that could be remembered would skip the card.
 */
async function asking(
  w: World,
  who: Person,
  name: string,
  input: unknown,
  decision: ApprovalOutcome["decision"] = "approved",
  over: Partial<ToolContext> = {},
) {
  const s = await w.session(who);
  const cards: ApprovalRequest[] = [];
  const ruleLookups: string[] = [];
  const result = await s.call(name, input, {
    async requestApproval(req) {
      cards.push(req);
      return { id: newId("apr"), decision, reason: null, byName: who.user.name };
    },
    async standingRule(tool) {
      ruleLookups.push(tool);
      return { id: "rule_1" } as Awaited<ReturnType<ToolContext["standingRule"]>>;
    },
    ...over,
  });
  return { result, cards, ruleLookups };
}

describe("coordinator sector tools", () => {
  test(
    "S1: every production change asks the person, with nothing to remember, even with a rule on file",
    async () => {
      const w = await world();
      const writes: [string, unknown][] = [
        ["create_sector", { name: "Billing", budgetPerMonthUsd: 20 }],
        ["update_sector", { sector: "sales", budgetPerMonthUsd: 80 }],
        ["update_sector", { sector: "sales", policy: { requireSandbox: true } }],
        ["update_sector", { sector: "sales", executionProfile: { credentialId: null } }],
        ["update_sector", { sector: "sales", executionProfile: { runnerId: null } }],
        ["update_sector", { sector: "sales", executionProfile: { maxConcurrency: 4 } }],
        ["update_sector", { sector: "sales", executionProfile: { maxConcurrency: null } }],
        ["pause_sector", { sector: "sales", reason: "Holiday" }],
        ["resume_sector", { sector: "ops" }],
        ["manage_sector_grant", { action: "revoke", sector: "sales", grantId: w.credentialGrant }],
        [
          "manage_sector_grant",
          { action: "grant", sector: "support", resourceKind: "credential", resourceId: w.credential },
        ],
      ];
      const s = await w.session(w.ana);
      for (const [name, input] of writes) {
        const tool = w.tools.find((t) => t.name === name);
        if (!tool) throw new Error(name);
        // The plan the gate sees: an internal write that asks by policy and names no rule.
        const plan = await planOf(s.ctx(), tool, tool.input.parse(input));
        expect(plan.policy, name).toBe("ask");
        expect(plan.rule, name).toBeUndefined();
        const decision = gate(new RiskTracker(), {
          tool: name,
          effect: plan.effect,
          destination: plan.destination,
          raises: plan.raises,
          policy: plan.policy,
          input: plan.payload,
          preview: plan.preview,
        });
        expect(decision.kind, name).toBe("ask");

        // Through the runtime: the card goes to the person, offers no rule, and the rule on file never settles it.
        const rejected = await asking(w, w.ana, name, input, "rejected");
        expect(
          rejected.cards.map((c) => [c.tool, c.gateReason, c.rule]),
          name,
        ).toEqual([[name, "policy", null]]);
        expect(rejected.ruleLookups, name).toEqual([]);
        expect(rejected.result.isError, name).toBe(true);
      }
      // Nothing changed while every card was rejected.
      const sales = await sectorRow(w.sector.sales);
      expect(sales.status).toBe("active");
      expect(sales.budgetPerMonthUsd).toBe(50);
      expect(sales.policy).toEqual({});
      expect(sales.executionProfile).toMatchObject({ model: "claude-sonnet-5-5" });
      expect((await sectorRow(w.sector.ops)).status).toBe("paused");
      const billing = await server.deps.db
        .select()
        .from(sectors)
        .where(and(eq(sectors.workspaceId, w.workspaceId), eq(sectors.name, "Billing")));
      expect(billing).toEqual([]);
      const [revoked] = await server.deps.db
        .select()
        .from(sectorGrants)
        .where(eq(sectorGrants.id, w.credentialGrant));
      expect(revoked?.revokedAt).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "approved, each change lands as planned; resuming wakes the sector's paused runs",
    async () => {
      const w = await world();
      const created = await asking(w, w.ana, "create_sector", {
        name: "Billing",
        budgetPerMonthUsd: 20,
        executionProfile: { model: "claude-opus-5-5" },
      });
      expect(created.result.isError).toBe(false);
      const [billing] = await server.deps.db
        .select()
        .from(sectors)
        .where(and(eq(sectors.workspaceId, w.workspaceId), eq(sectors.slug, "billing")));
      expect(billing).toMatchObject({ name: "Billing", budgetPerMonthUsd: 20, createdBy: w.ana.user.id });
      expect(billing?.executionProfile).toEqual({ model: "claude-opus-5-5" });
      expect(created.result.content).toBe(`Created sector ${billing?.id} · "Billing" (billing).`);

      const paused = await asking(w, w.beto, "pause_sector", { sector: "sales", reason: "Holiday" });
      expect(paused.result.isError).toBe(false);
      expect(await sectorRow(w.sector.sales)).toMatchObject({
        status: "paused",
        pausedReason: "Holiday",
        pausedBy: w.beto.user.id,
      });

      const woken: string[] = [];
      const processesPort = {
        async resumeSectorPaused(_ws: string, sectorId: string) {
          woken.push(sectorId);
        },
      } as unknown as NonNullable<ToolContext["deps"]["processes"]>;
      const resumed = await asking(w, w.beto, "resume_sector", { sector: "sales" }, "approved", {
        deps: { ...server.deps, processes: processesPort },
      });
      expect(resumed.result.isError).toBe(false);
      expect((await sectorRow(w.sector.sales)).status).toBe("active");
      expect(woken).toEqual([w.sector.sales]);

      const granted = await asking(w, w.ana, "manage_sector_grant", {
        action: "grant",
        sector: "support",
        resourceKind: "credential",
        resourceId: w.credential,
        mode: "use",
        policy: { maxCallsPerDay: 10 },
      });
      expect(granted.result.isError).toBe(false);
      const supportGrants = await server.deps.db
        .select()
        .from(sectorGrants)
        .where(eq(sectorGrants.sectorId, w.sector.support));
      expect(supportGrants).toHaveLength(1);
      expect(supportGrants[0]).toMatchObject({
        resourceKind: "credential",
        resourceId: w.credential,
        mode: "use",
        policy: { maxCallsPerDay: 10 },
        createdBy: w.ana.user.id,
      });

      const revoked = await asking(w, w.ana, "manage_sector_grant", {
        action: "revoke",
        sector: "sales",
        grantId: w.credentialGrant,
      });
      expect(revoked.result.isError).toBe(false);
      const [gone] = await server.deps.db
        .select()
        .from(sectorGrants)
        .where(eq(sectorGrants.id, w.credentialGrant));
      expect(gone?.revokedBy).toBe(w.ana.user.id);
    },
    SERVER_TEST_MS,
  );

  test(
    "S3: a lead changes the name and model alone, but never creates, grants, nor sets budget, policy, credential or runner",
    async () => {
      const w = await world();
      const before = await sectorRow(w.sector.sales);
      const refusals: [string, unknown, string][] = [
        ["create_sector", { name: "Billing" }, "Only workspace admins create sectors"],
        ["update_sector", { sector: "sales", budgetPerMonthUsd: 999 }, "Only workspace admins set"],
        ["update_sector", { sector: "sales", policy: { requireSandbox: true } }, "Only workspace admins set"],
        [
          "update_sector",
          { sector: "sales", executionProfile: { credentialId: w.credential } },
          "Only workspace admins set",
        ],
        [
          "update_sector",
          { sector: "sales", executionProfile: { runnerId: null } },
          "Only workspace admins set",
        ],
        [
          "update_sector",
          { sector: "sales", executionProfile: { maxConcurrency: 4 } },
          "Only workspace admins set",
        ],
        [
          "update_sector",
          { sector: "sales", executionProfile: { maxConcurrency: null } },
          "Only workspace admins set",
        ],
        [
          "manage_sector_grant",
          { action: "grant", sector: "sales", resourceKind: "credential", resourceId: w.credential },
          "Only workspace admins grant",
        ],
        [
          "manage_sector_grant",
          { action: "revoke", sector: "sales", grantId: w.credentialGrant },
          "Only workspace admins grant",
        ],
      ];
      for (const [name, input, why] of refusals) {
        const out = await asking(w, w.beto, name, input);
        expect(out.cards, name).toEqual([]);
        expect(out.result.isError, name).toBe(true);
        expect(out.result.content, name).toContain(why);
        expect(out.result.requesterScoped, name).toBe(true);
      }
      expect(await sectorRow(w.sector.sales)).toEqual(before);
      const [stillLive] = await server.deps.db
        .select()
        .from(sectorGrants)
        .where(eq(sectorGrants.id, w.credentialGrant));
      expect(stillLive?.revokedAt).toBeNull();

      // A plain member of the sector changes nothing at all, and pauses nothing.
      for (const [name, input] of [
        ["update_sector", { sector: "sales", name: "Sales 2" }],
        ["pause_sector", { sector: "sales" }],
      ] as const) {
        const out = await asking(w, w.carla, name, input);
        expect(out.cards, name).toEqual([]);
        expect(out.result.content, name).toContain("Only Sales's leads and workspace admins change it");
      }

      // The lead's own fields: an internal write with no card.
      const renamed = await asking(w, w.beto, "update_sector", {
        sector: "sales",
        name: "Sales & Partners",
        executionProfile: { effort: "low" },
      });
      expect(renamed.cards).toEqual([]);
      expect(renamed.result.isError).toBe(false);
      const after = await sectorRow(w.sector.sales);
      expect(after.name).toBe("Sales & Partners");
      expect(after.executionProfile).toEqual({
        model: "claude-sonnet-5-5",
        fastModel: "claude-haiku-5-5",
        effort: "low",
        maxTokens: 4000,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "D2: setting the credential or the runner keeps the sector's model settings",
    async () => {
      const w = await world();
      const set = await asking(w, w.ana, "update_sector", {
        sector: "sales",
        executionProfile: { credentialId: w.credential, runnerId: w.runner },
      });
      expect(set.result.isError).toBe(false);
      expect(set.cards[0]?.preview.body).toContain('"model": "claude-sonnet-5-5"');
      expect((await sectorRow(w.sector.sales)).executionProfile).toEqual({
        model: "claude-sonnet-5-5",
        fastModel: "claude-haiku-5-5",
        effort: "high",
        maxTokens: 4000,
        credentialId: w.credential,
        runnerId: w.runner,
      });
      // A credential the sector wasn't granted is refused (fail closed) and changes nothing.
      const other = newId("cred");
      await server.deps.db.insert(schema.credentials).values({
        id: other,
        workspaceId: w.workspaceId,
        label: "Other",
        provider: "anthropic",
        secret: "sealed",
        keyPreview: "sk-…9999",
      });
      const refused = await asking(w, w.ana, "update_sector", {
        sector: "sales",
        executionProfile: { credentialId: other },
      });
      expect(refused.result.isError).toBe(true);
      expect(refused.result.content).toContain("Grant the credential to the sector for use first");
      expect((await sectorRow(w.sector.sales)).executionProfile.credentialId).toBe(w.credential);
    },
    SERVER_TEST_MS,
  );

  test(
    "S5/O1: admin sets maxConcurrency with approval; lead model edit skips approval and keeps maxConcurrency",
    async () => {
      const w = await world();
      // Admin creates a sector with maxConcurrency.
      const created = await asking(w, w.ana, "create_sector", {
        name: "Workers",
        executionProfile: { maxConcurrency: 6 },
      });
      expect(created.result.isError).toBe(false);
      const [workers] = await server.deps.db
        .select()
        .from(sectors)
        .where(and(eq(sectors.workspaceId, w.workspaceId), eq(sectors.slug, "workers")));
      expect(workers?.executionProfile).toEqual({ maxConcurrency: 6 });

      // Admin sets maxConcurrency = 4 on sales (asks for approval).
      const set = await asking(w, w.ana, "update_sector", {
        sector: "sales",
        executionProfile: { maxConcurrency: 4 },
      });
      expect(set.cards).toHaveLength(1);
      expect(set.result.isError).toBe(false);
      expect((await sectorRow(w.sector.sales)).executionProfile).toEqual({
        model: "claude-sonnet-5-5",
        fastModel: "claude-haiku-5-5",
        effort: "high",
        maxTokens: 4000,
        maxConcurrency: 4,
      });

      // Lead edits effort without touching maxConcurrency: no approval card and maxConcurrency stays 4.
      const leadEdit = await asking(w, w.beto, "update_sector", {
        sector: "sales",
        executionProfile: { effort: "low" },
      });
      expect(leadEdit.cards).toEqual([]);
      expect(leadEdit.result.isError).toBe(false);
      expect((await sectorRow(w.sector.sales)).executionProfile).toEqual({
        model: "claude-sonnet-5-5",
        fastModel: "claude-haiku-5-5",
        effort: "low",
        maxTokens: 4000,
        maxConcurrency: 4,
      });

      // Admin resets maxConcurrency to default with null (asks for approval).
      const cleared = await asking(w, w.ana, "update_sector", {
        sector: "sales",
        executionProfile: { maxConcurrency: null },
      });
      expect(cleared.cards).toHaveLength(1);
      expect(cleared.result.isError).toBe(false);
      expect((await sectorRow(w.sector.sales)).executionProfile).toEqual({
        model: "claude-sonnet-5-5",
        fastModel: "claude-haiku-5-5",
        effort: "low",
        maxTokens: 4000,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "a role lost while the card waited, or before it runs, changes nothing",
    async () => {
      const w = await world();
      const demote = () =>
        server.deps.db
          .update(members)
          .set({ role: "member" })
          .where(and(eq(members.workspaceId, w.workspaceId), eq(members.userId, w.eva.user.id)));
      // Eva asks as an admin and loses the role before she approves: the plan no longer matches the card.
      const s = await w.session(w.eva);
      const lost = await s.call(
        "update_sector",
        { sector: "sales", budgetPerMonthUsd: 999 },
        {
          async requestApproval() {
            await demote();
            return { id: "apr_1", decision: "approved", reason: null, byName: "Eva" };
          },
        },
      );
      expect(lost.isError).toBe(true);
      expect((await sectorRow(w.sector.sales)).budgetPerMonthUsd).toBe(50);

      // The run itself reads her role again, whatever payload it is handed.
      const tool = w.tools.find((t) => t.name === "pause_sector");
      if (!tool) throw new Error("pause_sector");
      const out = await tool.run(
        s.ctx(),
        { sector: "sales" },
        { payload: { sectorId: w.sector.sales }, approved: true },
      );
      expect(typeof out === "string" ? out : out.content).toContain("Sector");
      expect(typeof out === "string" ? false : out.isError).toBe(true);
      expect((await sectorRow(w.sector.sales)).status).toBe("active");
    },
    SERVER_TEST_MS,
  );

  test(
    "isolation: a member reads only their sectors; another's grants, activity and switches read as missing",
    async () => {
      const w = await world();
      const beto = await w.session(w.beto);
      const grants = (await beto.call("list_sector_grants", { sector: "sales" })).content;
      expect(grants).toContain(`${w.credentialGrant} · credential ${w.credential} · use`);
      expect(grants).toContain(`runner ${w.runner} · use`);
      for (const [name, input] of [
        ["list_sector_grants", { sector: "support" }],
        ["summarize_sector_activity", { sector: w.sector.support }],
        ["pause_sector", { sector: "support" }],
        ["update_sector", { sector: "support", name: "Mine" }],
      ] as const) {
        const out = await asking(w, w.beto, name, input);
        expect(out.cards, name).toEqual([]);
        expect(out.result.isError, name).toBe(true);
        expect(out.result.content, name).toBe(`Sector ${input.sector} not found. Use list_sectors_status.`);
      }
      expect((await (await w.session(w.dani)).call("summarize_sector_activity", {})).content).toBe(
        "No sectors you can see.",
      );
      // The service itself answers 404 for a sector the person may not see, as for one that doesn't exist.
      const betoMember = {
        workspaceId: w.workspaceId,
        userId: w.beto.user.id,
        role: "member" as const,
        handle: "beto",
      };
      const missing = await summarizeSectorActivity(server.deps.db, ports, betoMember, {
        sectorId: w.sector.support,
        window: "7d",
        at: new Date(),
      }).catch((err: unknown) => err);
      expect(missing).toBeInstanceOf(HttpError);
      expect((missing as HttpError).status).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "S10: the summary counts runs and decisions for whoever sees the sector; money only with usage access",
    async () => {
      const w = await world();
      const process = newId("proc");
      await server.deps.db.insert(processes).values({
        id: process,
        workspaceId: w.workspaceId,
        sectorId: w.sector.sales,
        name: "Follow up",
        status: "active",
        version: 1,
      });
      await server.deps.db.insert(processVersions).values({
        id: newId("pver"),
        workspaceId: w.workspaceId,
        processId: process,
        n: 1,
        spec: { steps: [] },
        specHash: "h",
        author: { type: "person", id: w.ana.user.id },
      });
      const now = new Date();
      const run = (
        status: "running" | "waiting" | "succeeded" | "failed",
        opts: { daysAgo?: number; dry?: boolean } = {},
      ) => ({
        id: newId("prun"),
        workspaceId: w.workspaceId,
        sectorId: w.sector.sales,
        processId: process,
        version: 1,
        status,
        mode: opts.dry ? ("dry_run" as const) : ("live" as const),
        trigger: "manual" as const,
        finishedAt:
          status === "succeeded" || status === "failed"
            ? new Date(now.getTime() - (opts.daysAgo ?? 1) * 86_400_000)
            : null,
      });
      await server.deps.db
        .insert(processRuns)
        .values([
          run("running"),
          run("waiting"),
          run("succeeded"),
          run("succeeded"),
          run("succeeded", { daysAgo: 20 }),
          run("succeeded", { dry: true }),
          run("failed"),
        ]);
      await server.deps.db.insert(decisionItems).values([
        {
          id: newId("dec"),
          workspaceId: w.workspaceId,
          sectorId: w.sector.sales,
          kind: "knowledge_gap",
          title: "Refund rule?",
        },
        {
          id: newId("dec"),
          workspaceId: w.workspaceId,
          sectorId: w.sector.support,
          kind: "knowledge_gap",
          title: "Other",
        },
      ]);

      const owner = (await (await w.session(w.ana)).call("summarize_sector_activity", { sector: "sales" }))
        .content;
      expect(owner).toBe(
        `${w.sector.sales} · "Sales" (sales) · active · 2 runs in progress · last 7d: 2 succeeded, 1 failed · 1 decisions waiting · coverage 15/20 automatic, 3 blocked, 2 knowledge gaps · $12.50 of $50.00 spent this month`,
      );
      const month = (await (await w.session(w.ana)).call("summarize_sector_activity", { window: "30d" }))
        .content;
      expect(month).toContain("last 30d: 3 succeeded, 1 failed");
      expect(month).toContain('"Support"');
      expect(month).toContain('"Ops" (ops) · paused: Audit week');

      const lead = (await (await w.session(w.beto)).call("summarize_sector_activity", {})).content;
      expect(lead).toContain(
        '"Sales" (sales) · active · 2 runs in progress · last 7d: 2 succeeded, 1 failed · 1 decisions waiting',
      );
      expect(lead).toContain('"Ops"');
      expect(lead).not.toContain('"Support"');
      expect(lead).not.toContain("$");
      expect(lead).not.toContain("spent");

      // The service leaves the money fields out altogether, not as null.
      const asMember = {
        workspaceId: w.workspaceId,
        userId: w.beto.user.id,
        role: "member" as const,
        handle: "beto",
      };
      const [sales] = await summarizeSectorActivity(server.deps.db, ports, asMember, {
        sectorId: w.sector.sales,
        window: "7d",
        at: now,
      });
      expect(sales).toBeDefined();
      expect("spendUsd" in (sales ?? {})).toBe(false);
      expect("capUsd" in (sales ?? {})).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test("every tool's input schema is a top-level object, as the model providers require", () => {
    const specs = toolSpecs(sectorCoordinatorTools(ports));
    expect(specs.map((s) => s.name).sort()).toEqual([
      "create_sector",
      "list_sector_grants",
      "manage_sector_grant",
      "pause_sector",
      "resume_sector",
      "summarize_sector_activity",
      "update_sector",
    ]);
    for (const spec of specs) {
      expect(spec.inputSchema.type, spec.name).toBe("object");
      expect(spec.inputSchema.oneOf, spec.name).toBeUndefined();
      expect(spec.inputSchema.anyOf, spec.name).toBeUndefined();
    }
  });

  test(
    "manage_sector_grant: each action takes only its own fields, and text Postgres can't store is refused",
    async () => {
      const tool = sectorCoordinatorTools(ports).find((t) => t.name === "manage_sector_grant");
      if (!tool) throw new Error("manage_sector_grant");
      const ok = (input: unknown) => tool.input.safeParse(input).success;
      const grant = { action: "grant", sector: "sales", resourceKind: "credential", resourceId: "cred_1" };
      expect(ok(grant)).toBe(true);
      expect(ok({ ...grant, mode: "write", policy: { maxCallsPerDay: 10 } })).toBe(true);
      expect(ok({ action: "revoke", sector: "sales", grantId: "sgr_1" })).toBe(true);

      expect(ok({ action: "grant", sector: "sales", resourceKind: "credential" })).toBe(false);
      expect(ok({ action: "grant", sector: "sales", resourceId: "cred_1" })).toBe(false);
      expect(ok({ ...grant, grantId: "sgr_1" })).toBe(false);
      expect(ok({ action: "revoke", sector: "sales" })).toBe(false);
      for (const extra of [
        { resourceKind: "credential" },
        { resourceId: "x" },
        { mode: "use" },
        { policy: {} },
      ])
        expect(ok({ action: "revoke", sector: "sales", grantId: "sgr_1", ...extra })).toBe(false);
      expect(ok({ ...grant, unknown: 1 })).toBe(false);
      expect(ok({ ...grant, policy: { note: "a\u0000b" } })).toBe(false);
      expect(ok({ ...grant, policy: { "a\u0000b": 1 } })).toBe(false);

      // Through the runtime: refused as invalid input, before any card or write.
      const w = await world();
      const out = await asking(w, w.ana, "manage_sector_grant", {
        ...grant,
        sector: "support",
        resourceId: w.credential,
        policy: { note: "a\u0000b" },
      });
      expect(out.cards).toEqual([]);
      expect(out.result.isError).toBe(true);
      expect(out.result.content).toStartWith("Invalid input");
      expect(
        await server.deps.db.select().from(sectorGrants).where(eq(sectorGrants.sectorId, w.sector.support)),
      ).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});
