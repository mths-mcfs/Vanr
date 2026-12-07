// The Principal Agent's sector tools, called as the runtime calls them (`runTool`, with the gate) on the real server,
// over test doubles of the ports the server binds later. The agent reads and starts only what the person who asked
// may: a sector's member sees that sector and starts its processes, the owner sees every sector and its spend, a
// member never sees spend or the whole workspace's coverage, and nothing of a paused or archived sector, of another
// sector or of another workspace gets through.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  CoveragePort,
  ProcessLaunchInput,
  ProcessLaunchResult,
  ProcessStatus,
  SectorBudgetPort,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { memberOf, type Person, seedWorkspace } from "../../test/seed";
import { seedAgent, toolRun } from "../../test/tool-run";
import type { AgentRow } from "../agents";
import type { RunningServer } from "../server";
import { type CoordinatorPorts, coordinatorTools, PROCESS_INPUT_MAX_CHARS } from "./coordinator-tools";

const { agents, sectors, sectorMembers, processes, processVersions, processRuns } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@coordinator-tools.test`;

/** Ports that record what they were asked and answer as told. */
function fakePorts() {
  const launches: ProcessLaunchInput[] = [];
  const coverageAsked: (string | null)[] = [];
  let launchAnswer: (input: ProcessLaunchInput) => Promise<ProcessLaunchResult> = async (input) => ({
    ok: true,
    duplicate: launches.filter((l) => l.dedupeKey && l.dedupeKey === input.dedupeKey).length > 1,
    run: {
      id: `prun_${launches.length}`,
      processId: input.processId,
      sectorId: sectorOf(input),
      status: "queued",
      version: 1,
    },
  });
  const sectorByProcess = new Map<string, string>();
  const sectorOf = (input: ProcessLaunchInput) => sectorByProcess.get(input.processId) ?? "unknown";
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
      coverageAsked.push(sectorId);
      return { sectorId, window, total: 20, automatic: 15, blocked: 3, gaps: 2 };
    },
  };
  const ports: CoordinatorPorts = {
    budget,
    coverage,
    launch: {
      async launch(input) {
        launches.push(input);
        return launchAnswer(input);
      },
    },
  };
  return {
    ports,
    launches,
    coverageAsked,
    sectorByProcess,
    answer: (f: typeof launchAnswer) => {
      launchAnswer = f;
    },
  };
}

async function seedSector(
  workspaceId: string,
  name: string,
  opts: { paused?: boolean; archived?: boolean } = {},
) {
  const id = newId("sec");
  await server.deps.db.insert(sectors).values({
    id,
    workspaceId,
    name,
    slug: name.toLowerCase(),
    status: opts.paused ? "paused" : "active",
    pausedReason: opts.paused ? "Audit week" : null,
    archivedAt: opts.archived ? new Date() : null,
  });
  return id;
}

async function seedProcess(
  workspaceId: string,
  sectorId: string,
  name: string,
  status: ProcessStatus = "active",
  fake?: ReturnType<typeof fakePorts>,
) {
  const id = newId("proc");
  const published = status !== "draft";
  await server.deps.db.insert(processes).values({
    id,
    workspaceId,
    sectorId,
    name,
    description: `How ${name} goes`,
    status,
    version: published ? 1 : null,
  });
  if (published)
    await server.deps.db.insert(processVersions).values({
      id: newId("pver"),
      workspaceId,
      processId: id,
      n: 1,
      spec: { steps: [] },
      specHash: "h",
      author: { type: "person", id: "u" },
    });
  fake?.sectorByProcess.set(id, sectorId);
  return id;
}

const join = (workspaceId: string, sectorId: string, who: Person, role: "lead" | "member" = "member") =>
  server.deps.db.insert(sectorMembers).values({ workspaceId, sectorId, userId: who.user.id, role });

async function makePrimary(agent: AgentRow): Promise<AgentRow> {
  const [row] = await server.deps.db
    .update(agents)
    .set({ isPrimary: true })
    .where(eq(agents.id, agent.id))
    .returning();
  if (!row) throw new Error("agent gone");
  return row;
}

/**
 * Ana owns the workspace. Beto belongs to Sales only; Carla to no sector. Sales has an active process with a run in
 * progress, a draft and a paused one; Support has one; Ops is paused; Old is archived. Lia is the Principal Agent.
 */
async function world() {
  const fake = fakePorts();
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Bakery");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const carla = await memberOf(server, workspaceId, "Carla", email("carla"));
  const sales = await seedSector(workspaceId, "Sales");
  const support = await seedSector(workspaceId, "Support");
  const ops = await seedSector(workspaceId, "Ops", { paused: true });
  const old = await seedSector(workspaceId, "Old", { archived: true });
  await join(workspaceId, sales, beto, "lead");
  await join(workspaceId, ops, beto);
  await join(workspaceId, old, beto);
  const followUp = await seedProcess(workspaceId, sales, "Follow up", "active", fake);
  const draft = await seedProcess(workspaceId, sales, "Draft offer", "draft", fake);
  const resting = await seedProcess(workspaceId, sales, "Cold calls", "paused", fake);
  const refund = await seedProcess(workspaceId, support, "Refund", "active", fake);
  const opsRun = await seedProcess(workspaceId, ops, "Night close", "active", fake);
  const oldRun = await seedProcess(workspaceId, old, "Legacy", "active", fake);
  await server.deps.db.insert(processRuns).values({
    id: newId("prun"),
    workspaceId,
    sectorId: sales,
    processId: followUp,
    version: 1,
    status: "running",
    trigger: "manual",
  });
  const lia = await makePrimary(await seedAgent(server, workspaceId, ana, { channels: [general] }));
  const tools = coordinatorTools(fake.ports);
  const as = async (asker: Person | null, agent: AgentRow = lia) =>
    (await toolRun(server, { workspaceId, agent, channelId: general, asker, tools })).call;
  return {
    fake,
    workspaceId,
    general,
    ana,
    beto,
    carla,
    lia,
    as,
    tools,
    sector: { sales, support, ops, old },
    process: { followUp, draft, resting, refund, opsRun, oldRun },
  };
}

describe("coordinator tools: the Principal Agent across sectors", () => {
  test(
    "status: the owner sees every live sector with its spend; a member sees only theirs, with no spend",
    async () => {
      const w = await world();
      const owner = (await (await w.as(w.ana))("list_sectors_status", {})).content;
      expect(owner).toContain('"Sales" (sales) · active · 1 active processes · 1 runs in progress');
      expect(owner).toContain("$12.50 of $50.00 spent in 2026-12");
      expect(owner).toContain('"Support"');
      expect(owner).toContain('"Ops" (ops) · paused: Audit week');
      expect(owner).not.toContain('"Old"');

      const member = (await (await w.as(w.beto))("list_sectors_status", {})).content;
      expect(member).toContain('"Sales"');
      expect(member).toContain('"Ops"');
      expect(member).not.toContain('"Support"');
      expect(member).not.toContain('"Old"');
      expect(member).not.toContain("$");

      expect((await (await w.as(w.carla))("list_sectors_status", {})).content).toBe(
        "No sectors you can see.",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "processes: a member lists their sector's; another sector, an archived one and another workspace's read as missing",
    async () => {
      const w = await world();
      const beto = await w.as(w.beto);
      const list = (await beto("list_sector_processes", { sector: "sales" })).content;
      expect(list).toContain(`${w.process.followUp} · "Follow up" · active · v1 · can start`);
      expect(list).toContain('"Draft offer" · draft · never published');
      expect(list).toContain('"Cold calls" · paused · v1');
      expect(list).not.toContain('"Cold calls" · paused · v1 · can start');
      expect(list).not.toContain("Refund");

      const missing = await beto("list_sector_processes", { sector: w.sector.support });
      expect(missing.isError).toBe(true);
      expect(missing.content).toBe(`Sector ${w.sector.support} not found. Use list_sectors_status.`);
      expect((await beto("list_sector_processes", { sector: w.sector.old })).isError).toBe(true);

      const paused = (await beto("list_sector_processes", { sector: "ops" })).content;
      expect(paused).toContain("Ops is paused");
      expect(paused).not.toContain("can start");

      const other = await world();
      const across = await (await other.as(other.ana))("list_sector_processes", { sector: w.sector.sales });
      expect(across.isError).toBe(true);
      expect(across.content).not.toContain("Follow up");
    },
    SERVER_TEST_MS,
  );

  test(
    "trigger: a sector's member starts its process through the port, once per key",
    async () => {
      const w = await world();
      const beto = await w.as(w.beto);
      const first = await beto("trigger_sector_process", {
        sector: "sales",
        process: "follow up",
        input: { leadId: "L-1" },
        idempotencyKey: "lead-L-1",
      });
      expect(first.isError).toBe(false);
      expect(first.content).toBe('Started run prun_1 of "Follow up" in Sales (v1, queued).');
      expect(w.fake.launches).toEqual([
        {
          workspaceId: w.workspaceId,
          processId: w.process.followUp,
          input: { leadId: "L-1" },
          mode: "live",
          dedupeKey: `coordinator:${w.beto.user.id}:lead-L-1`,
          startedBy: { type: "agent", id: w.lia.id },
          trigger: "coordinator",
        },
      ]);
      const again = await beto("trigger_sector_process", {
        sector: w.sector.sales,
        process: w.process.followUp,
        input: { leadId: "L-1" },
        idempotencyKey: "lead-L-1",
      });
      expect(again.content).toContain("This key already started run prun_2");

      // The owner starts in any live sector, here as a dry run.
      const owner = await (await w.as(w.ana))("trigger_sector_process", {
        sector: "support",
        process: "Refund",
        dryRun: true,
      });
      expect(owner.isError).toBe(false);
      expect(w.fake.launches.at(-1)).toMatchObject({
        processId: w.process.refund,
        mode: "dry_run",
        dedupeKey: null,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: no start outside the member's sector, in a paused or archived sector, of a draft, paused or foreign process",
    async () => {
      const w = await world();
      const beto = await w.as(w.beto);
      const refused = async (input: Record<string, unknown>, says: string) => {
        const out = await beto("trigger_sector_process", input);
        expect(out.isError).toBe(true);
        expect(out.content).toContain(says);
      };
      await refused({ sector: "support", process: "Refund" }, "Sector support not found");
      await refused({ sector: "ops", process: "Night close" }, "Ops is paused");
      await refused({ sector: "old", process: "Legacy" }, "Sector old not found");
      await refused({ sector: "sales", process: "Draft offer" }, "it is not published");
      await refused({ sector: "sales", process: "Cold calls" }, "it is paused");
      // Another sector's process by its id, under a sector the member does see.
      await refused({ sector: "sales", process: w.process.refund }, "not found in Sales");
      // Carla belongs to no sector.
      const carla = await (await w.as(w.carla))("trigger_sector_process", {
        sector: "sales",
        process: "Follow up",
      });
      expect(carla.content).toContain("Sector sales not found");
      // Another workspace's owner, with this workspace's ids.
      const other = await world();
      const across = await (await other.as(other.ana))("trigger_sector_process", {
        sector: w.sector.sales,
        process: w.process.followUp,
      });
      expect(across.content).toContain("not found");
      expect(w.fake.launches).toEqual([]);
      expect(other.fake.launches).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: only the Principal Agent, and only for a person who asked",
    async () => {
      const w = await world();
      const max = await seedAgent(server, w.workspaceId, w.ana, { name: "Max", channels: [w.general] });
      const notPrimary = await (await w.as(w.ana, max))("list_sectors_status", {});
      expect(notPrimary.content).toBe("Only the workspace's Principal Agent coordinates sectors.");
      // A routine: nobody asked, so no one's authority to read sectors with.
      const routine = await (await w.as(null))("list_sectors_status", {});
      expect(routine.content).toBe("Sectors are read only for a person who asked in this conversation.");
      // The role handed over mid-run stops the tools at once.
      const call = await w.as(w.ana);
      await server.deps.db.update(agents).set({ isPrimary: false }).where(eq(agents.id, w.lia.id));
      expect((await call("trigger_sector_process", { sector: "sales", process: "Follow up" })).isError).toBe(
        true,
      );
      expect(w.fake.launches).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: the input is checked before anything starts",
    async () => {
      const w = await world();
      const beto = await w.as(w.beto);
      const big = { blob: "x".repeat(PROCESS_INPUT_MAX_CHARS) };
      for (const input of [
        { sector: "sales", process: "Follow up", input: big },
        { sector: "sales", process: "Follow up", extra: true },
        { sector: "sales", process: "Follow up", idempotencyKey: "has spaces" },
        { sector: "sales", process: "Follow up", input: { note: "nul\u0000" } },
        { sector: "x".repeat(65), process: "Follow up" },
      ]) {
        const out = await beto("trigger_sector_process", input);
        expect(out.isError).toBe(true);
        expect(out.content).toStartWith("Invalid input");
      }
      expect(w.fake.launches).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the port's refusals and failures come back in plain words, never its internals nor another sector's run",
    async () => {
      const w = await world();
      const beto = await w.as(w.beto);
      const start = () => beto("trigger_sector_process", { sector: "sales", process: "Follow up" });
      w.fake.answer(async () => ({ ok: false, reason: "budget" }));
      expect((await start()).content).toBe(
        'Sales has spent its budget for the month: "Follow up" didn\'t start.',
      );
      w.fake.answer(async () => ({ ok: false, reason: "sector_paused" }));
      expect((await start()).content).toContain("Sales is paused");
      w.fake.answer(async () => {
        throw new Error("connection to db-internal-7 refused");
      });
      const failed = await start();
      expect(failed.isError).toBe(true);
      expect(failed.content).toBe('"Follow up" could not start now. Try again later.');
      w.fake.answer(async (input) => ({
        ok: true,
        duplicate: false,
        run: {
          id: "prun_x",
          processId: input.processId,
          sectorId: w.sector.support,
          status: "queued",
          version: 1,
        },
      }));
      const mismatch = await start();
      expect(mismatch.isError).toBe(true);
      expect(mismatch.content).not.toContain("prun_x");
    },
    SERVER_TEST_MS,
  );

  test(
    "coverage: a member reads their sector's; the whole workspace's needs usage access",
    async () => {
      const w = await world();
      const beto = await w.as(w.beto);
      const sales = await beto("inspect_knowledge_coverage", { sector: "sales", window: "30d" });
      expect(sales.content).toBe(
        "Sales, last 30d: 20 decisions · 15 automatic (75%) · 3 blocked (15%) · 2 knowledge gaps (10%)",
      );
      expect((await beto("inspect_knowledge_coverage", { sector: "support" })).content).toContain(
        "not found",
      );
      const whole = await beto("inspect_knowledge_coverage", {});
      expect(whole.isError).toBe(true);
      expect(whole.content).toContain("needs usage access");
      const owner = await (await w.as(w.ana))("inspect_knowledge_coverage", {});
      expect(owner.content).toStartWith("The workspace, last 7d: 20 decisions");
      expect(w.fake.coverageAsked).toEqual([w.sector.sales, null]);
    },
    SERVER_TEST_MS,
  );
});
