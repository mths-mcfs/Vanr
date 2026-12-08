// The Principal Agent's sector tools, called as the runtime calls them (`runTool`, with the gate) on the real server,
// over test doubles of the ports the server binds later. The agent reads and starts only what the person who asked
// may: a sector's member sees that sector and starts its processes, the owner sees every sector and its spend, a
// member never sees spend or the whole workspace's coverage, and nothing of a paused or archived sector, of another
// sector or of another workspace gets through. They answer only in the asker's own DM with the agent, only to them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  CoveragePort,
  MessageMeta,
  ProcessLaunchInput,
  ProcessLaunchResult,
  ProcessRunRef,
  ProcessStatus,
  SectorBudgetPort,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { RiskTracker } from "@vanr/engine/effects";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { memberOf, type Person, seedChannel, seedDm, seedWorkspace } from "../../test/seed";
import { channelRow, seedAgent, toolRun } from "../../test/tool-run";
import { type AgentRow, lockPrincipal, takePrincipal } from "../agents";
import { openDm } from "../channels";
import { postMessage } from "../messages";
import type { RunningServer } from "../server";
import { type CoordinatorPorts, coordinatorTools, PROCESS_INPUT_MAX_CHARS } from "./coordinator";
import type { ToolDef } from "./tools";

const { agents, sectors, sectorMembers, processes, processVersions, processRuns } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@coordinator-tools.test`;

/**
 * Ports that record what they were asked and answer as told. The launcher keeps the real port's promise: one run per
 * process and key, so a retry with the same key gets the first run back.
 */
function fakePorts() {
  const launches: (ProcessLaunchInput & { authorize?: { userId: string } })[] = [];
  const coverageAsked: (string | null)[] = [];
  const byKey = new Map<string, ProcessRunRef>();
  let launchAnswer: (input: ProcessLaunchInput) => Promise<ProcessLaunchResult> = async (input) => {
    const key = input.dedupeKey ? `${input.processId}|${input.dedupeKey}` : null;
    const first = key ? byKey.get(key) : undefined;
    if (first) return { ok: true, duplicate: true, run: first };
    const run: ProcessRunRef = {
      id: `prun_${launches.length}`,
      processId: input.processId,
      sectorId: sectorOf(input),
      status: "queued",
      version: 1,
    };
    if (key) byKey.set(key, run);
    return { ok: true, duplicate: false, run };
  };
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
    coverage: () => coverage,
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

/** Hands the workspace's Principal Agent role to `agent`, as `takePrincipal` does (the workspace was made with one). */
async function makePrimary(agent: AgentRow): Promise<AgentRow> {
  return server.deps.db.transaction(async (tx) => {
    await lockPrincipal(tx, agent.workspaceId);
    await takePrincipal(tx, agent.workspaceId, agent.id);
    const [row] = await tx.select().from(agents).where(eq(agents.id, agent.id));
    if (!row) throw new Error("agent gone");
    return row;
  });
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
  /** A run of `agent` in the asker's own DM with it (no asker: Ana's DM, as a routine posts). */
  const session = async (asker: Person | null, agent: AgentRow = lia, channelId?: string) => {
    const dm =
      channelId ??
      (await openDm(server.deps.db, {
        workspaceId,
        userId: (asker ?? ana).user.id,
        other: { type: "agent", id: agent.id },
      }));
    return { channelId: dm, ...(await toolRun(server, { workspaceId, agent, channelId: dm, asker, tools })) };
  };
  const as = async (asker: Person | null, agent: AgentRow = lia) => (await session(asker, agent)).call;
  return {
    fake,
    workspaceId,
    general,
    ana,
    beto,
    carla,
    lia,
    as,
    session,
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
    "trigger: a sector's lead starts its process through the port, once per key, under their own authority",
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
          dedupeKey: `coordinator:${w.beto.user.id}:live:lead-L-1`,
          startedBy: { type: "agent", id: w.lia.id },
          trigger: "coordinator",
          authorize: { userId: w.beto.user.id },
        },
      ]);
      const again = await beto("trigger_sector_process", {
        sector: w.sector.sales,
        process: w.process.followUp,
        input: { leadId: "L-1" },
        idempotencyKey: "lead-L-1",
      });
      expect(again.content).toContain("This key already started run prun_1");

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
      // A plain member sees the sector but starts nothing, as over HTTP (D5): only its leads and admins.
      await join(w.workspaceId, w.sector.sales, w.carla);
      for (const dryRun of [false, true]) {
        const member = await (await w.as(w.carla))("trigger_sector_process", {
          sector: "sales",
          process: "Follow up",
          dryRun,
        });
        expect(member.isError).toBe(true);
        expect(member.content).toBe(
          "Only Sales's leads and workspace admins start its processes; ask one of them.",
        );
      }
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
      const max = await seedAgent(server, w.workspaceId, w.ana, { name: "Max" });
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
  test(
    "attack: only in the asker's own DM, only while no one else spoke, never for a routine or an assignment's turn",
    async () => {
      const w = await world();
      const refused = (out: { content: string; isError: boolean }, says: string) => {
        expect(out.isError).toBe(true);
        expect(out.content).toBe(says);
      };
      const inDm = "Ask the Principal Agent in a direct message to inspect or coordinate sectors.";
      const nobody = "Sectors are read only for a person who asked in this conversation.";
      // A shared channel: its readers would see what only Ana may.
      const shared = await w.session(w.ana, w.lia, w.general);
      refused(await shared.call("list_sectors_status", {}), inDm);
      // A channel only Ana is in today: anyone who joins later reads the run.
      const alone = await seedChannel(server, w.workspaceId, {
        name: "ana-notes",
        visibility: "private",
        members: [w.ana],
      });
      refused(await (await w.session(w.ana, w.lia, alone)).call("list_sectors_status", {}), inDm);
      // A DM between two people the agent was brought into.
      const pair = await w.session(w.ana, w.lia, await seedDm(server, w.workspaceId, w.ana, w.beto));
      refused(await pair.call("list_sectors_status", {}), inDm);
      // Beto spoke in Ana's run: the run is no longer hers alone.
      const own = await w.session(w.ana);
      refused(
        await own.call(
          "trigger_sector_process",
          { sector: "sales", process: "Follow up" },
          {
            personStore: () => w.beto.user.id,
          },
        ),
        "Someone else spoke in this run; ask again.",
      );
      // No `personId` (nobody asked), even with a trigger message's author.
      refused(await own.call("list_sectors_status", {}, { personId: undefined }), nobody);
      // A routine's test or review run.
      refused(await own.call("list_sectors_status", {}, { routineMode: { review: true } }), nobody);
      // An assignment's turn and a routine's post go out as Ana while she isn't there.
      const channel = await channelRow(server, own.channelId);
      for (const meta of [
        { assignmentTurn: { assignmentId: "asg_1", itemId: "i1", n: 1 } },
        { routine: { name: "Daily", routineId: "rtn_1" } },
      ] satisfies MessageMeta[]) {
        const { message } = await postMessage(server.deps, {
          workspaceId: w.workspaceId,
          channel,
          author: { type: "person", id: w.ana.user.id },
          body: "turn",
          meta,
          clientId: null,
        });
        refused(
          await own.call(
            "trigger_sector_process",
            { sector: "sales", process: "Follow up" },
            {
              trigger: { id: message.id, authorId: w.ana.user.id, authorName: w.ana.user.name },
            },
          ),
          nobody,
        );
      }
      expect(w.fake.launches).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "every result, refusals included, is the asker's only (never archived as shared)",
    async () => {
      const w = await world();
      const ana = await w.as(w.ana);
      const carla = await w.as(w.carla);
      const outs = [
        await ana("list_sectors_status", {}),
        await ana("list_sector_processes", { sector: "sales" }),
        await ana("trigger_sector_process", { sector: "sales", process: "Follow up" }),
        await ana("inspect_knowledge_coverage", {}),
        await carla("list_sectors_status", {}),
        await carla("list_sector_processes", { sector: "sales" }),
        await carla("trigger_sector_process", { sector: "sales", process: "Follow up" }),
        await carla("inspect_knowledge_coverage", {}),
      ];
      expect(outs.map((o) => o.isError)).toEqual([false, false, false, false, false, true, true, true]);
      expect(outs.map((o) => o.requesterScoped)).toEqual(outs.map(() => true));
    },
    SERVER_TEST_MS,
  );

  test(
    "a dry run and a live start with the same key are two runs; a retry within a mode gets the first",
    async () => {
      const w = await world();
      const beto = await w.as(w.beto);
      const start = (dryRun: boolean) =>
        beto("trigger_sector_process", {
          sector: "sales",
          process: "Follow up",
          idempotencyKey: "k1",
          dryRun,
        });
      expect((await start(true)).content).toStartWith("Started run prun_1");
      expect((await start(false)).content).toStartWith("Started run prun_2");
      expect((await start(false)).content).toContain("This key already started run prun_2");
      expect(w.fake.launches.map((l) => [l.mode, l.dedupeKey])).toEqual([
        ["dry_run", `coordinator:${w.beto.user.id}:dry_run:k1`],
        ["live", `coordinator:${w.beto.user.id}:live:k1`],
        ["live", `coordinator:${w.beto.user.id}:live:k1`],
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a rename or a new version between the plan and the run never starts another process",
    async () => {
      const w = await world();
      const { ctx } = await w.session(w.beto);
      const tool = w.tools.find((t) => t.name === "trigger_sector_process") as ToolDef<unknown>;
      const input = { sector: "sales", process: "Follow up" };
      const plan = async () => (await tool.plan?.(ctx(), input))?.payload;

      // Renamed, and another process takes its name: the planned one starts, not the newcomer.
      const planned = await plan();
      await server.deps.db
        .update(processes)
        .set({ name: "Old follow up" })
        .where(eq(processes.id, w.process.followUp));
      const newcomer = await seedProcess(w.workspaceId, w.sector.sales, "Follow up", "active", w.fake);
      const out = await tool.run(ctx(), input, { payload: planned });
      expect(typeof out === "string" ? out : !!out.isError).toBe(false);
      expect(w.fake.launches.map((l) => l.processId)).toEqual([w.process.followUp]);
      expect(w.fake.launches.map((l) => l.processId)).not.toContain(newcomer);

      // Published again while the call waited: refused, nothing starts.
      const again = await plan();
      await server.deps.db.update(processes).set({ version: 2 }).where(eq(processes.id, newcomer));
      const bumped = await tool.run(ctx(), input, { payload: again });
      expect(typeof bumped === "string" ? null : bumped.isError).toBe(true);
      expect(typeof bumped === "string" ? bumped : bumped.content).toContain("changed (now v2)");
      expect(w.fake.launches).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a tainted run asks only when the requester owns the agent, and refuses before the gate otherwise",
    async () => {
      const w = await world();
      const tainted = () =>
        new RiskTracker([
          { flag: "A", source: "web page" },
          { flag: "B", source: "secret" },
        ]);
      // Ana owns Lia, so asking in her own DM routes the approval only to herself.
      const ana = await w.session(w.ana);
      const askedOwner: string[] = [];
      const ownerOut = await ana.call(
        "trigger_sector_process",
        { sector: "sales", process: "Follow up" },
        {
          risk: tainted(),
          async requestApproval(req) {
            askedOwner.push(req.tool);
            return { id: "apr_1", decision: "rejected", reason: null, byName: "Ana" };
          },
        },
      );
      expect(askedOwner).toEqual(["trigger_sector_process"]);
      expect(ownerOut.isError).toBe(true);
      expect(w.fake.launches).toEqual([]);

      // Beto does not own Lia (and vice versa if a plain member owns Lia while an admin asks): refuse before the gate
      // so the agent's owner never receives another person's DM input or stored approval result (even for K0 reads).
      const beto = await w.session(w.beto);
      const askedOther: string[] = [];
      const denyAsk = async (req: { tool: string }) => {
        askedOther.push(req.tool);
        return { id: "apr_2", decision: "approved" as const, reason: null, byName: "Ana" };
      };
      const startDenied = await beto.call(
        "trigger_sector_process",
        { sector: "sales", process: "Follow up", input: { salary: 18500 } },
        { risk: tainted(), requestApproval: denyAsk },
      );
      expect(startDenied.isError).toBe(true);
      expect(startDenied.content).toContain("outside content and used a secret");
      const readDenied = await beto.call(
        "list_sectors_status",
        {},
        {
          risk: new RiskTracker([
            { flag: "A", source: "web page" },
            { flag: "B", source: "secret" },
            { flag: "C", source: "write" },
          ]),
          requestApproval: denyAsk,
        },
      );
      expect(readDenied.isError).toBe(true);
      expect(readDenied.content).toContain("outside content and used a secret");
      expect(askedOther).toEqual([]);
      expect(w.fake.launches).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});
