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
import { isStorable } from "@vanr/core/props";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, sql } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../../test/harness";
import { memberOf, type Person, seedChannel, seedDm, seedWorkspace } from "../../../test/seed";
import { channelRow, seedAgent, toolRun } from "../../../test/tool-run";
import type { AgentRow } from "../../agents";
import { openDm } from "../../channels";
import { HttpError } from "../../http";
import { postMessage } from "../../messages";
import type { RunningServer } from "../../server";
import { TOOL_OUTPUT_MAX, type ToolDef } from "../tools";
import { type CoordinatorPorts, coordinatorTools } from "./index";

const { agents, members, sectors, sectorMembers, processes, processVersions } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@coordinator-batch.test`;

type RecordedLaunch = ProcessLaunchInput & { authorize?: { userId: string } };

interface BatchJson {
  batchKey: string;
  summary: { total: number; launched: number; reused: number; failed: number };
  results: Array<
    | {
        index: number;
        sectorId: string;
        sectorName: string;
        processId: string;
        processName: string;
        mode: "live" | "dry_run";
        status: "launched" | "reused";
        runId: string;
        runStatus: string;
        version: number;
      }
    | {
        index: number;
        sector: string;
        process: string;
        mode: "live" | "dry_run";
        status: "failed";
        code: string;
        error: string;
      }
  >;
}

function fakePorts() {
  const launches: RecordedLaunch[] = [];
  const byKey = new Map<string, ProcessRunRef>();
  const sectorByProcess = new Map<string, string>();
  let seq = 0;
  let launchAnswer: (input: RecordedLaunch) => Promise<ProcessLaunchResult> = async (input) => {
    const key = input.dedupeKey ? `${input.processId}|${input.dedupeKey}` : null;
    const first = key ? byKey.get(key) : undefined;
    if (first) return { ok: true, duplicate: true, run: first };
    const run: ProcessRunRef = {
      id: `prun_batch_${++seq}`,
      processId: input.processId,
      sectorId: sectorByProcess.get(input.processId) ?? "unknown",
      status: "queued",
      version: 1,
    };
    if (key) byKey.set(key, run);
    return { ok: true, duplicate: false, run };
  };
  const budget: SectorBudgetPort = {
    async status({ sectorId }) {
      return {
        sectorId,
        limitUsd: 50,
        spentUsd: 10,
        reservedUsd: 0,
        remainingUsd: 40,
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
      return { sectorId, window, total: 0, automatic: 0, blocked: 0, gaps: 0 };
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
    sectorByProcess,
    answer(fn: typeof launchAnswer) {
      launchAnswer = fn;
    },
  };
}

async function seedSector(
  workspaceId: string,
  name: string,
  opts: { paused?: boolean; archived?: boolean; slug?: string } = {},
) {
  const id = newId("sec");
  await server.deps.db.insert(sectors).values({
    id,
    workspaceId,
    name,
    slug: opts.slug ?? name.toLowerCase().replace(/\s+/g, "-"),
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
    description: `Runs ${name}`,
    status,
    version: published ? 1 : null,
  });
  if (published) {
    await server.deps.db.insert(processVersions).values({
      id: newId("pver"),
      workspaceId,
      processId: id,
      n: 1,
      spec: { steps: [] },
      specHash: "h",
      author: { type: "person", id: "u" },
    });
  }
  fake?.sectorByProcess.set(id, sectorId);
  return id;
}

const join = (workspaceId: string, sectorId: string, who: Person, role: "lead" | "member" = "member") =>
  server.deps.db.insert(sectorMembers).values({ workspaceId, sectorId, userId: who.user.id, role });

async function world() {
  const fake = fakePorts();
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Bakery");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const carla = await memberOf(server, workspaceId, "Carla", email("carla"));
  const sales = await seedSector(workspaceId, "Sales");
  const billing = await seedSector(workspaceId, "Billing");
  const support = await seedSector(workspaceId, "Support");
  const ops = await seedSector(workspaceId, "Ops", { paused: true });
  const old = await seedSector(workspaceId, "Old", { archived: true });
  await join(workspaceId, sales, beto, "lead");
  await join(workspaceId, billing, beto, "member");
  await join(workspaceId, ops, beto, "lead");
  await join(workspaceId, old, beto, "lead");
  const followUp = await seedProcess(workspaceId, sales, "Follow up", "active", fake);
  const draft = await seedProcess(workspaceId, sales, "Draft offer", "draft", fake);
  const pausedProc = await seedProcess(workspaceId, sales, "Cold calls", "paused", fake);
  const dupA = await seedProcess(workspaceId, sales, "Duplicate", "active", fake);
  const dupB = await seedProcess(workspaceId, sales, "Duplicate", "active", fake);
  const invoice = await seedProcess(workspaceId, billing, "Invoice", "active", fake);
  const refund = await seedProcess(workspaceId, support, "Refund", "active", fake);
  const nightClose = await seedProcess(workspaceId, ops, "Night close", "active", fake);
  const legacy = await seedProcess(workspaceId, old, "Legacy", "active", fake);
  const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
  const tools = coordinatorTools(fake.ports);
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
    tools,
    session,
    as,
    sector: { sales, billing, support, ops, old },
    process: { followUp, draft, pausedProc, dupA, dupB, invoice, refund, nightClose, legacy },
  };
}

const parseBatch = (content: string) => JSON.parse(content) as BatchJson;

describe("coordinate_sector_processes", () => {
  test(
    "launches permitted live and dry_run items in one batch and reports structured results",
    async () => {
      const w = await world();
      const ana = await w.as(w.ana);
      const out = await ana("coordinate_sector_processes", {
        batchKey: "batch-mixed-1",
        items: [
          { sector: "sales", process: "Follow up", input: { leadId: "L-1" } },
          { sector: "support", process: "Refund", input: { ticket: "T-9" }, mode: "dry_run" },
          { sector: "billing", process: "Invoice", mode: "live" },
        ],
      });
      expect(out.isError).toBe(false);
      expect(out.requesterScoped).toBe(true);
      const parsed = parseBatch(out.content);
      expect(parsed.batchKey).toBe("batch-mixed-1");
      expect(parsed.summary).toEqual({ total: 3, launched: 3, reused: 0, failed: 0 });
      expect(parsed.results).toEqual([
        {
          index: 0,
          sectorId: w.sector.sales,
          sectorName: "Sales",
          processId: w.process.followUp,
          processName: "Follow up",
          mode: "live",
          status: "launched",
          runId: "prun_batch_1",
          runStatus: "queued",
          version: 1,
        },
        {
          index: 1,
          sectorId: w.sector.support,
          sectorName: "Support",
          processId: w.process.refund,
          processName: "Refund",
          mode: "dry_run",
          status: "launched",
          runId: "prun_batch_2",
          runStatus: "queued",
          version: 1,
        },
        {
          index: 2,
          sectorId: w.sector.billing,
          sectorName: "Billing",
          processId: w.process.invoice,
          processName: "Invoice",
          mode: "live",
          status: "launched",
          runId: "prun_batch_3",
          runStatus: "queued",
          version: 1,
        },
      ]);
      expect(w.fake.launches).toEqual([
        {
          workspaceId: w.workspaceId,
          processId: w.process.followUp,
          input: { leadId: "L-1" },
          mode: "live",
          dedupeKey: `coordinator-batch:${w.ana.user.id}:live:batch-mixed-1:0`,
          startedBy: { type: "person", id: w.ana.user.id },
          trigger: "coordinator",
          authorize: { userId: w.ana.user.id },
        },
        {
          workspaceId: w.workspaceId,
          processId: w.process.refund,
          input: { ticket: "T-9" },
          mode: "dry_run",
          dedupeKey: `coordinator-batch:${w.ana.user.id}:dry_run:batch-mixed-1:1`,
          startedBy: { type: "person", id: w.ana.user.id },
          trigger: "coordinator",
          authorize: { userId: w.ana.user.id },
        },
        {
          workspaceId: w.workspaceId,
          processId: w.process.invoice,
          input: {},
          mode: "live",
          dedupeKey: `coordinator-batch:${w.ana.user.id}:live:batch-mixed-1:2`,
          startedBy: { type: "person", id: w.ana.user.id },
          trigger: "coordinator",
          authorize: { userId: w.ana.user.id },
        },
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "reuses runs for identical batchKey and starts fresh runs for a different batchKey",
    async () => {
      const w = await world();
      const beto = await w.as(w.beto);
      const items = [
        { sector: "sales", process: "Follow up", input: { step: 1 } },
        { sector: "sales", process: "Follow up", mode: "dry_run" as const },
      ];
      const first = parseBatch(
        (await beto("coordinate_sector_processes", { batchKey: "idem-A", items })).content,
      );
      expect(first.summary).toEqual({ total: 2, launched: 2, reused: 0, failed: 0 });
      const firstIds = first.results.map((r) => (r.status === "failed" ? null : r.runId));

      const retry = parseBatch(
        (await beto("coordinate_sector_processes", { batchKey: "idem-A", items })).content,
      );
      expect(retry.summary).toEqual({ total: 2, launched: 0, reused: 2, failed: 0 });
      expect(retry.results.map((r) => (r.status === "failed" ? null : r.runId))).toEqual(firstIds);

      const second = parseBatch(
        (await beto("coordinate_sector_processes", { batchKey: "idem-B", items })).content,
      );
      expect(second.summary).toEqual({ total: 2, launched: 2, reused: 0, failed: 0 });
      const secondIds = second.results.map((r) => (r.status === "failed" ? null : r.runId));
      expect(secondIds[0]).not.toBe(firstIds[0]);
      expect(secondIds[1]).not.toBe(firstIds[1]);
    },
    SERVER_TEST_MS,
  );

  test(
    "isolates forbidden, hidden, foreign, archived, member-only, ambiguous, and unstartable items fail-closed",
    async () => {
      const w = await world();
      const other = await world();
      const betoSession = await w.session(w.beto);
      const tool = w.tools.find((t) => t.name === "coordinate_sector_processes") as ToolDef<unknown>;
      const input = {
        batchKey: "iso-1",
        items: [
          { sector: "sales", process: "Follow up" },
          { sector: "support", process: "Refund" },
          { sector: other.sector.sales, process: "Follow up" },
          { sector: "old", process: "Legacy" },
          { sector: "billing", process: "Invoice" },
          { sector: "sales", process: "Follow up", mode: "dry_run" as const },
          { sector: "ops", process: "Night close" },
          { sector: "sales", process: "Draft offer" },
          { sector: "sales", process: "Cold calls" },
          { sector: "sales", process: "Duplicate" },
        ],
      };
      const plan = await tool.plan?.(betoSession.ctx(), input);
      expect(plan?.preview?.title).toBe("Launch 2 sector process(es) (batch iso-1)");
      expect(plan?.preview?.body).not.toContain("support");
      expect(plan?.preview?.body).not.toContain("billing");
      expect(plan?.preview?.body).not.toContain("old");

      const out = await betoSession.call("coordinate_sector_processes", input);
      expect(out.isError).toBe(false);
      const parsed = parseBatch(out.content);
      expect(parsed.summary).toEqual({ total: 10, launched: 2, reused: 0, failed: 8 });
      expect(parsed.results[0]).toMatchObject({
        index: 0,
        status: "launched",
        processId: w.process.followUp,
      });
      expect(parsed.results[5]).toMatchObject({ index: 5, status: "launched", mode: "dry_run" });
      for (const idx of [1, 2, 3, 4, 9]) {
        expect(parsed.results[idx]).toMatchObject({
          index: idx,
          status: "failed",
          code: "not_found",
          error: "Not found",
        });
      }
      expect(parsed.results[6]).toMatchObject({ index: 6, status: "failed", code: "not_startable" });
      expect(parsed.results[7]).toMatchObject({ index: 7, status: "failed", code: "not_startable" });
      expect(parsed.results[8]).toMatchObject({ index: 8, status: "failed", code: "not_startable" });
      expect(w.fake.launches.map((l) => l.authorize?.userId)).toEqual([w.beto.user.id, w.beto.user.id]);
      expect(other.fake.launches).toEqual([]);

      const allDeniedInput = {
        batchKey: "iso-none",
        items: [
          { sector: "support", process: "Refund" },
          { sector: "billing", process: "Invoice" },
        ],
      };
      const nonePlan = await tool.plan?.(betoSession.ctx(), allDeniedInput);
      expect(nonePlan?.effect).toBe("K0");
      expect(nonePlan?.destination).toEqual({ kind: "none" });
      const noneOut = await betoSession.call("coordinate_sector_processes", allDeniedInput);
      expect(noneOut.isError).toBe(true);
      expect(parseBatch(noneOut.content).summary).toEqual({ total: 2, launched: 0, reused: 0, failed: 2 });
    },
    SERVER_TEST_MS,
  );

  test(
    "revalidates authority, version, and port outcomes per item between plan and run",
    async () => {
      const w = await world();
      const { ctx } = await w.session(w.beto);
      const tool = w.tools.find((t) => t.name === "coordinate_sector_processes") as ToolDef<unknown>;
      const input = {
        batchKey: "recheck-1",
        items: [
          { sector: "sales", process: "Follow up" },
          { sector: "sales", process: "Follow up", mode: "dry_run" as const },
        ],
      };
      const planned = await tool.plan?.(ctx(), input);
      await server.deps.db
        .update(sectorMembers)
        .set({ role: "member" })
        .where(eq(sectorMembers.sectorId, w.sector.sales));
      const revoked = await tool.run(ctx(), input, { payload: planned?.payload });
      const revokedJson = parseBatch(typeof revoked === "string" ? revoked : revoked.content);
      expect(typeof revoked === "string" ? false : revoked.isError).toBe(true);
      expect(revokedJson.results).toMatchObject([
        { index: 0, status: "failed", code: "not_found", error: "Not found" },
        { index: 1, status: "failed", code: "not_found", error: "Not found" },
      ]);
      expect(w.fake.launches).toEqual([]);

      await server.deps.db
        .update(sectorMembers)
        .set({ role: "lead" })
        .where(eq(sectorMembers.sectorId, w.sector.sales));
      const versionPlan = await tool.plan?.(ctx(), { batchKey: "ver-1", items: [input.items[0]] });
      await server.deps.db.update(processes).set({ version: 2 }).where(eq(processes.id, w.process.followUp));
      const bumped = await tool.run(
        ctx(),
        { batchKey: "ver-1", items: [input.items[0]] },
        { payload: versionPlan?.payload },
      );
      expect(parseBatch(typeof bumped === "string" ? bumped : bumped.content).results[0]).toMatchObject({
        status: "failed",
        code: "version_changed",
      });

      const outcomes: Array<() => Promise<ProcessLaunchResult>> = [
        async () => {
          throw new HttpError(403, "forbidden", "Forbidden");
        },
        async () => {
          throw new Error("internal boom");
        },
        async () => ({
          ok: true,
          duplicate: false,
          run: {
            id: "prun_wrong",
            processId: w.process.followUp,
            sectorId: w.sector.support,
            status: "queued",
            version: 2,
          },
        }),
        async () => ({ ok: false, reason: "budget" }),
      ];
      let callIdx = 0;
      w.fake.answer(async () => {
        const fn = outcomes[callIdx++];
        if (!fn) throw new Error("unexpected launch call");
        return fn();
      });
      const portOut = parseBatch(
        (
          await (
            await w.as(w.beto)
          )("coordinate_sector_processes", {
            batchKey: "port-errors",
            items: [
              { sector: "sales", process: "Follow up" },
              { sector: "sales", process: "Follow up" },
              { sector: "sales", process: "Follow up" },
              { sector: "sales", process: "Follow up" },
            ],
          })
        ).content,
      );
      expect(portOut.summary).toEqual({ total: 4, launched: 0, reused: 0, failed: 4 });
      expect(portOut.results.map((r) => (r.status === "failed" ? [r.code, r.error] : r.status))).toEqual([
        ["not_found", "Not found"],
        ["launch_failed", "Could not start now. Try again later."],
        ["launch_failed", "Could not start now. Try again later."],
        ["budget", "Sector budget exhausted."],
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "includes resolved names, version, mode, and input in approval preview and hides revoked failed items",
    async () => {
      const w = await world();
      const { ctx } = await w.session(w.beto);
      const tool = w.tools.find((t) => t.name === "coordinate_sector_processes") as ToolDef<unknown>;

      const planA = await tool.plan?.(ctx(), {
        batchKey: "preview-1",
        items: [{ sector: "sales", process: "Follow up", input: { lead: "A" }, mode: "dry_run" }],
      });
      const planB = await tool.plan?.(ctx(), {
        batchKey: "preview-1",
        items: [{ sector: "sales", process: "Follow up", input: { lead: "B" }, mode: "dry_run" }],
      });
      expect(planA?.preview?.body).toBe('0: Sales / Follow up v1 (dry_run) {"lead":"A"}');
      expect(planB?.preview?.body).toBe('0: Sales / Follow up v1 (dry_run) {"lead":"B"}');
      expect(planA?.preview?.body).not.toBe(planB?.preview?.body);

      const emojiPlan = await tool.plan?.(ctx(), {
        batchKey: "preview-emoji",
        items: [{ sector: "sales", process: "Follow up", input: { x: `${"a".repeat(492)}😀` } }],
      });
      expect(emojiPlan?.preview?.body).toBeDefined();
      expect(isStorable(emojiPlan?.preview?.body ?? "")).toBe(true);
      await server.deps.db.execute(sql`select ${JSON.stringify(emojiPlan?.preview)}::jsonb`);

      const mixedInput = {
        batchKey: "revoke-failed",
        items: [
          { sector: "sales", process: "Follow up" },
          { sector: "sales", process: w.process.pausedProc },
        ],
      };
      const mixedPlan = await tool.plan?.(ctx(), mixedInput);
      await server.deps.db
        .update(sectorMembers)
        .set({ role: "member" })
        .where(eq(sectorMembers.sectorId, w.sector.sales));
      const res = await tool.run(ctx(), mixedInput, { payload: mixedPlan?.payload });
      const content = typeof res === "string" ? res : res.content;
      expect(content).not.toContain("Cold calls");
      expect(content).not.toContain("paused");
      expect(parseBatch(content).results).toMatchObject([
        { index: 0, status: "failed", code: "not_found", error: "Not found" },
        { index: 1, status: "failed", code: "not_found", error: "Not found" },
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "refreshes requester authority per item so mid-batch demotion hides subsequent duplicate runs",
    async () => {
      const w = await world();
      const demotedAdmin = await memberOf(server, w.workspaceId, "Dina", email("dina"), "admin");
      const dina = await w.as(demotedAdmin);
      const batchInput = {
        batchKey: "mid-batch-demote",
        items: [
          { sector: "sales", process: "Follow up" },
          { sector: "support", process: "Refund" },
        ],
      };
      const first = parseBatch((await dina("coordinate_sector_processes", batchInput)).content);
      expect(first.summary).toEqual({ total: 2, launched: 2, reused: 0, failed: 0 });
      const secondRunId = first.results[1]?.status === "launched" ? first.results[1].runId : "";
      expect(secondRunId).not.toBe("");

      w.fake.launches.length = 0;
      const baseLaunch = w.fake.ports.launch.launch.bind(w.fake.ports.launch);
      let calls = 0;
      w.fake.ports.launch.launch = async (input) => {
        calls++;
        const out = await baseLaunch(input);
        if (calls === 1) {
          await server.deps.db
            .update(members)
            .set({ role: "member" })
            .where(and(eq(members.workspaceId, w.workspaceId), eq(members.userId, demotedAdmin.user.id)));
        }
        return out;
      };
      const retry = await dina("coordinate_sector_processes", batchInput);
      expect(retry.isError).toBe(false);
      expect(retry.content).not.toContain(secondRunId);
      expect(calls).toBe(1);
      const parsed = parseBatch(retry.content);
      expect(parsed.summary).toEqual({ total: 2, launched: 0, reused: 1, failed: 1 });
      expect(parsed.results[0]).toMatchObject({ index: 0, status: "reused" });
      expect(parsed.results[1]).toEqual({
        index: 1,
        sector: "support",
        process: "Refund",
        mode: "live",
        status: "failed",
        code: "not_found",
        error: "Not found",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "refuses non-DM, non-Principal, routine, foreign speaker, and invalid inputs",
    async () => {
      const w = await world();
      const valid = { batchKey: "auth-1", items: [{ sector: "sales", process: "Follow up" }] };
      const shared = await w.session(w.ana, w.lia, w.general);
      expect((await shared.call("coordinate_sector_processes", valid)).isError).toBe(true);
      const pair = await w.session(w.ana, w.lia, await seedDm(server, w.workspaceId, w.ana, w.beto));
      expect((await pair.call("coordinate_sector_processes", valid)).isError).toBe(true);
      const priv = await seedChannel(server, w.workspaceId, {
        name: "notes",
        visibility: "private",
        members: [w.ana],
      });
      expect(
        (await (await w.session(w.ana, w.lia, priv)).call("coordinate_sector_processes", valid)).isError,
      ).toBe(true);
      const own = await w.session(w.ana);
      expect(
        (await own.call("coordinate_sector_processes", valid, { personStore: () => w.beto.user.id })).isError,
      ).toBe(true);
      expect((await own.call("coordinate_sector_processes", valid, { personId: undefined })).isError).toBe(
        true,
      );
      expect(
        (await own.call("coordinate_sector_processes", valid, { routineMode: { review: true } })).isError,
      ).toBe(true);
      const channel = await channelRow(server, own.channelId);
      const { message } = await postMessage(server.deps, {
        workspaceId: w.workspaceId,
        channel,
        author: { type: "person", id: w.ana.user.id },
        body: "routine",
        meta: { routine: { name: "Daily", routineId: "rtn_1" } } satisfies MessageMeta,
        clientId: null,
      });
      expect(
        (
          await own.call("coordinate_sector_processes", valid, {
            trigger: { id: message.id, authorId: w.ana.user.id, authorName: w.ana.user.name },
          })
        ).isError,
      ).toBe(true);
      const [otherAgent] = await server.deps.db
        .insert(agents)
        .values({
          id: newId("agent"),
          workspaceId: w.workspaceId,
          name: "Helper",
          handle: `helper${++n}`,
          model: "claude-haiku-5-5",
          ownerUserId: w.ana.user.id,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
          isPrimary: false,
          archivedAt: new Date(),
        })
        .returning();
      if (!otherAgent) throw new Error("agent not seeded");
      expect((await (await w.as(w.ana, otherAgent))("coordinate_sector_processes", valid)).isError).toBe(
        true,
      );

      const ana = await w.as(w.ana);
      const many = Array.from({ length: 21 }, () => ({ sector: "sales", process: "Follow up" }));
      for (const bad of [
        { batchKey: "empty", items: [] },
        { batchKey: "too-many", items: many },
        { batchKey: "has space", items: valid.items },
        { batchKey: "", items: valid.items },
        { batchKey: "x".repeat(97), items: valid.items },
        { batchKey: "extra", items: valid.items, extra: true },
        { batchKey: "nul", items: [{ sector: "sales", process: "Follow up", input: { a: "x\u0000y" } }] },
      ]) {
        const res = await ana("coordinate_sector_processes", bad);
        expect(res.isError).toBe(true);
        expect(res.content).toStartWith("Invalid input");
      }

      await server.deps.db
        .update(agents)
        .set({ isPrimary: false, archivedAt: new Date() })
        .where(eq(agents.id, w.lia.id));
      expect((await ana("coordinate_sector_processes", valid)).isError).toBe(true);
      expect(w.fake.launches).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});

describe("status pagination without silent truncation", () => {
  test(
    "list_sectors_status paginates explicitly and keeps unpaginated output unchanged",
    async () => {
      const w = await world();
      await seedSector(w.workspaceId, "Alpha");
      await seedSector(w.workspaceId, "Beta");
      const ana = await w.as(w.ana);
      const all = await ana("list_sectors_status", {});
      expect(all.isError).toBe(false);
      expect(all.content).not.toContain("Showing ");
      expect(all.content.split("\n")).toHaveLength(6);

      const p1 = (await ana("list_sectors_status", { limit: 2 })).content.split("\n");
      expect(p1).toHaveLength(3);
      expect(p1.at(-1)).toBe("Showing 1-2 of 6 sectors (4 more; pass offset: 2 to continue).");

      const p2 = (await ana("list_sectors_status", { limit: 2, offset: 2 })).content.split("\n");
      expect(p2).toHaveLength(3);
      expect(p2.at(-1)).toBe("Showing 3-4 of 6 sectors (2 more; pass offset: 4 to continue).");

      const p3 = (await ana("list_sectors_status", { limit: 2, offset: 4 })).content.split("\n");
      expect(p3).toHaveLength(3);
      expect(p3.at(-1)).toBe("Showing 5-6 of 6 sectors.");

      expect((await ana("list_sectors_status", { limit: 2, offset: 6 })).content).toBe(
        "No more sectors at offset 6 (6 total).",
      );
      expect((await (await w.as(w.carla))("list_sectors_status", {})).content).toBe(
        "No sectors you can see.",
      );

      for (const bad of [{ limit: 0 }, { limit: 201 }, { offset: -1 }, { extra: 1 }]) {
        expect((await ana("list_sectors_status", bad)).isError).toBe(true);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "list_sector_processes paginates explicitly and keeps unpaginated output unchanged",
    async () => {
      const w = await world();
      await seedProcess(w.workspaceId, w.sector.sales, "Archived proc", "archived", w.fake);
      const ana = await w.as(w.ana);
      const all = await ana("list_sector_processes", { sector: "sales" });
      expect(all.isError).toBe(false);
      expect(all.content).not.toContain("Showing ");
      expect(all.content.split("\n")).toHaveLength(5);

      const p1 = (await ana("list_sector_processes", { sector: "sales", limit: 2 })).content.split("\n");
      expect(p1).toHaveLength(3);
      expect(p1.at(-1)).toBe("Showing 1-2 of 5 processes (3 more; pass offset: 2 to continue).");

      const p3 = (await ana("list_sector_processes", { sector: "sales", limit: 2, offset: 4 })).content.split(
        "\n",
      );
      expect(p3).toHaveLength(2);
      expect(p3.at(-1)).toBe("Showing 5-5 of 5 processes.");

      expect((await ana("list_sector_processes", { sector: "sales", limit: 2, offset: 5 })).content).toBe(
        "No more processes in Sales at offset 5 (5 total).",
      );

      const empty = await seedSector(w.workspaceId, "Empty");
      expect((await ana("list_sector_processes", { sector: empty })).content).toBe("Empty has no processes.");

      for (const bad of [
        { sector: "sales", limit: 0 },
        { sector: "sales", limit: 501 },
        { sector: "sales", offset: -1 },
      ]) {
        expect((await ana("list_sector_processes", bad)).isError).toBe(true);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "preserves complete footer and exact continuation under TOOL_OUTPUT_MAX for sectors and processes",
    async () => {
      const w = await world();
      const ana = await w.as(w.ana);
      const longReason = "r".repeat(220);
      const sectorRows = Array.from({ length: 85 }, (_, i) => ({
        id: newId("sec"),
        workspaceId: w.workspaceId,
        name: `Bulk Sector ${String(i).padStart(3, "0")}`,
        slug: `bulk-sector-${i}-${++n}`,
        status: "paused" as const,
        pausedReason: `${i}-${longReason}`,
      }));
      await server.deps.db.insert(sectors).values(sectorRows);

      const walkPages = async (
        label: "sectors" | "processes",
        fetch: (offset: number) => Promise<{ content: string; isError: boolean }>,
      ) => {
        const seenIds: string[] = [];
        let offset = 0;
        let pages = 0;
        let total = 0;
        while (true) {
          const out = await fetch(offset);
          expect(out.isError).toBe(false);
          expect(out.content.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX);
          expect(out.content).not.toContain("[…cut]");
          const lines = out.content.split("\n");
          const footer = lines.at(-1) ?? "";
          const match = footer.match(
            new RegExp(
              `^Showing (\\d+)-(\\d+) of (\\d+) ${label}(?: \\((\\d+) more; pass offset: (\\d+) to continue\\))?\\.$`,
            ),
          );
          expect(match).not.toBeNull();
          const start = Number(match?.[1]);
          const end = Number(match?.[2]);
          total = Number(match?.[3]);
          const remaining = match?.[4] ? Number(match[4]) : 0;
          const next = match?.[5] ? Number(match[5]) : null;
          const body = lines.slice(0, -1);
          expect(start).toBe(offset + 1);
          expect(body).toHaveLength(end - start + 1);
          for (const line of body) seenIds.push(line.split(" · ")[0] ?? "");
          pages++;
          if (next === null) {
            expect(end).toBe(total);
            break;
          }
          expect(remaining).toBe(total - end);
          expect(next).toBe(end);
          offset = next;
        }
        expect(pages).toBeGreaterThanOrEqual(2);
        expect(seenIds).toHaveLength(total);
        expect(new Set(seenIds).size).toBe(total);
        return seenIds;
      };

      const sectorIds = await walkPages("sectors", (offset) => ana("list_sectors_status", { offset }));
      expect(sectorIds).toContain(w.sector.sales);
      for (const s of sectorRows) expect(sectorIds).toContain(s.id);

      const bulkSector = await seedSector(w.workspaceId, "Bulk");
      const longDesc = "d".repeat(200);
      const procRows = Array.from({ length: 110 }, (_, i) => ({
        id: newId("proc"),
        workspaceId: w.workspaceId,
        sectorId: bulkSector,
        name: `Bulk Process ${String(i).padStart(3, "0")}`,
        description: `${i}-${longDesc}`,
        status: "active" as const,
        version: 1,
      }));
      await server.deps.db.insert(processes).values(procRows);
      const procIds = await walkPages("processes", (offset) =>
        ana("list_sector_processes", { sector: bulkSector, offset }),
      );
      for (const p of procRows) expect(procIds).toContain(p.id);

      const giantSector = newId("sec");
      await server.deps.db.insert(sectors).values({
        id: giantSector,
        workspaceId: w.workspaceId,
        name: `000-${"G".repeat(TOOL_OUTPUT_MAX + 500)}`,
        slug: `giant-${++n}`,
        status: "active",
      });
      const giantPage = await ana("list_sectors_status", { offset: 0 });
      expect(giantPage.isError).toBe(false);
      expect(giantPage.content.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX);
      expect(giantPage.content).not.toContain("[…cut]");
      expect(giantPage.content.split("\n").at(-1)).toMatch(
        /^Showing 1-1 of \d+ sectors \(\d+ more; pass offset: 1 to continue\)\.$/,
      );
      const afterGiant = await ana("list_sectors_status", { offset: 1 });
      expect(afterGiant.isError).toBe(false);
      expect(afterGiant.content).not.toContain(giantSector);
    },
    SERVER_TEST_MS,
  );
});
