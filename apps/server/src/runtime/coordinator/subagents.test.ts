import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RiskTracker } from "@vanr/core/effects";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import {
  ModelError,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
  type Usage,
} from "@vanr/engine/models/types";
import { and, eq } from "drizzle-orm";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "../../../test/harness";
import { swapPrincipal } from "../../../test/principal";
import { memberOf, type Person, principalIn, seedChannel, seedWorkspace } from "../../../test/seed";
import { seedAgent, toolRun } from "../../../test/tool-run";
import { wikiApi } from "../../../test/wiki-api";
import { createDatabase, createRow, newPropId, rewriteRows } from "../../bases/write";
import { openDm } from "../../channels";
import { createFile } from "../../drive/drive";
import type { RunningServer } from "../../server";
import { TOOL_OUTPUT_MAX, toolSpecs } from "../tools";
import {
  SUBAGENT_RESPONSE_MAX_CHARS,
  type SubagentBatchResult,
  serializeSubagentBatch,
  spawnSubagents,
} from "./subagents";

const {
  agents,
  dbCalcDirty,
  dbRows,
  dbTables,
  knowledgePages,
  sectors,
  sectorMembers,
  skillGrants,
  skills,
  usageLines,
  wikiPageViews,
} = schema;

const SAMPLE_USAGE: Usage = {
  inputTokens: 100,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 40,
};

type ScriptHandler = (req: ModelRequest) => AsyncIterable<ModelEvent>;

function turnEvents(
  content: Extract<ModelEvent, { type: "turn" }>["content"],
  stop: Extract<ModelEvent, { type: "turn" }>["stop"] = "end_turn",
  usage: Usage = SAMPLE_USAGE,
): AsyncIterable<ModelEvent> {
  return (async function* () {
    yield { type: "turn", content, raw: undefined, stop, usage };
  })();
}

let activeHandler: ScriptHandler = () => turnEvents([{ type: "text", text: "ok" }]);
const recordedRequests: ModelRequest[] = [];

const scriptedProvider: ModelProvider = {
  kind: "fake",
  stream(req) {
    recordedRequests.push({ ...req, messages: [...req.messages] });
    return activeHandler(req);
  },
};

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ modelProvider: scriptedProvider });
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@subagents.test`;
const db = () => server.deps.db;

async function world() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Studio");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
  const tools = [spawnSubagents()];
  const session = async (asker: Person | null, opts: { channelId?: string; agent?: typeof lia } = {}) => {
    const agent = opts.agent ?? lia;
    const channelId =
      opts.channelId ??
      (await openDm(db(), {
        workspaceId,
        userId: (asker ?? ana).user.id,
        other: { type: "agent", id: agent.id },
      }));
    return toolRun(server, { workspaceId, agent, channelId, asker, tools });
  };
  return { workspaceId, general, ana, beto, lia, session };
}

function taskIdOf(req: ModelRequest): string {
  const m = /\(([^()]+)\)\s+for the Principal Agent/.exec(req.system);
  return m?.[1] ?? "unknown";
}

function lastToolResults(req: ModelRequest): { toolUseId: string; content: string; isError: boolean }[] {
  const last = req.messages.at(-1);
  if (!last || last.role !== "user") return [];
  return last.content.flatMap((b) =>
    b.type === "tool_result" ? [{ toolUseId: b.toolUseId, content: b.content, isError: b.isError }] : [],
  );
}

describe("Principal Agent spawn_subagents", () => {
  test(
    "live: bounded concurrency latch (peakActive === 2), requester ACLs, pure-read volatile Base, and billed failure isolation",
    async () => {
      const w = await world();
      const wiki = wikiApi(w.ana.browser);

      const publicPage = await wiki.createWikiPage(w.workspaceId, {
        title: "Shipping Policy",
        body: "Standard delivery takes 3 business days.",
      });
      const privatePage = await wiki.setWikiPageAccess(
        w.workspaceId,
        (
          await wiki.createWikiPage(w.workspaceId, {
            title: "Board Compensation",
            body: "TOP_SECRET_EXECUTIVE_BONUS_999",
          })
        ).slug,
        { kind: "private", userIds: [w.ana.user.id], agentIds: [] },
      );

      const publicFile = await createFile(server.deps, {
        workspaceId: w.workspaceId,
        title: "Q4 Notes",
        author: { type: "person", id: w.ana.user.id },
        content: { kind: "document", markdown: "Launch milestone reached on Friday." },
        channelId: null,
        threadId: null,
        note: null,
      });
      const secretChan = await seedChannel(server, w.workspaceId, {
        name: "exec-only",
        visibility: "private",
        members: [w.ana],
      });
      const secretFile = await createFile(server.deps, {
        workspaceId: w.workspaceId,
        title: "Exec Memo",
        author: { type: "person", id: w.ana.user.id },
        content: { kind: "document", markdown: "SECRET_ACQUISITION_TARGET" },
        channelId: secretChan,
        threadId: null,
        note: null,
      });

      const skillId = newId("skl");
      await db().insert(skills).values({
        id: skillId,
        workspaceId: w.workspaceId,
        name: "brief-summary",
        description: "Summarize findings in one sentence.",
        body: "Always start with BRIEF:",
        files: [],
        source: "custom",
        createdBy: w.ana.user.id,
      });
      await db().insert(skillGrants).values({ agentId: w.lia.id, skillId, enabled: true });

      const nameProp = newPropId();
      const dueProp = newPropId();
      const ageProp = newPropId();
      const openBase = await createDatabase(server.deps, {
        workspaceId: w.workspaceId,
        title: "Orders",
        actor: { type: "person", id: w.ana.user.id },
        defs: [
          { id: nameProp, name: "Order", type: "text" },
          { id: dueProp, name: "Due", type: "date" },
          {
            id: ageProp,
            name: "DaysLeft",
            type: "formula",
            formula: { expression: 'dateBetween(prop("Due"), today(), "days")', resultType: "number" },
          },
        ],
        titlePropId: nameProp,
      });
      const [openTable] = await db().select().from(dbTables).where(eq(dbTables.databaseId, openBase.id));
      if (!openTable) throw new Error("missing openTable");
      await rewriteRows(server.deps, openTable, { type: "person", id: w.ana.user.id }, async (ops) => {
        await ops.create({ props: { [nameProp]: "ORD-42", [dueProp]: { start: "2026-12-31" } } });
      });
      await db().update(dbTables).set({ calcDay: "2020-01-01" }).where(eq(dbTables.id, openTable.id));
      const [beforeTable] = await db().select().from(dbTables).where(eq(dbTables.id, openTable.id));
      const [beforeRow] = await db().select().from(dbRows).where(eq(dbRows.tableId, openTable.id));

      const privNameProp = newPropId();
      const privateHostBase = await createDatabase(server.deps, {
        workspaceId: w.workspaceId,
        title: "Payroll Secret",
        pageSlug: privatePage.slug,
        actor: { type: "person", id: w.ana.user.id },
        defs: [{ id: privNameProp, name: "Name", type: "text" }],
        titlePropId: privNameProp,
      });
      const [privTable] = await db()
        .select()
        .from(dbTables)
        .where(eq(dbTables.databaseId, privateHostBase.id));
      if (!privTable) throw new Error("missing privTable");
      await rewriteRows(server.deps, privTable, { type: "person", id: w.ana.user.id }, async (ops) => {
        await ops.create({ props: { [privNameProp]: "CEO_SALARY_LEAK" } });
      });

      const linkedMirrorBase = await createDatabase(server.deps, {
        workspaceId: w.workspaceId,
        title: "Public Mirror Of Secret",
        linkedTableId: privTable.id,
        actor: { type: "person", id: w.ana.user.id },
      });

      const financeSectorId = newId("sec");
      await db()
        .insert(sectors)
        .values({
          id: financeSectorId,
          workspaceId: w.workspaceId,
          name: "Finance",
          slug: `finance-${++seq}`,
        });
      await db().insert(sectorMembers).values({
        workspaceId: w.workspaceId,
        sectorId: financeSectorId,
        userId: w.ana.user.id,
        role: "lead",
      });
      const secNameProp = newPropId();
      const sectorBase = await createDatabase(server.deps, {
        workspaceId: w.workspaceId,
        title: "Finance Ledger",
        sectorId: financeSectorId,
        actor: { type: "person", id: w.ana.user.id },
        defs: [{ id: secNameProp, name: "Entry", type: "text" }],
        titlePropId: secNameProp,
      });

      let active = 0;
      let peakActive = 0;
      let arrivedFirstWave = 0;
      let releaseWave!: () => void;
      const firstWaveReady = new Promise<void>((resolve) => {
        releaseWave = resolve;
      });
      const turnByTask = new Map<string, number>();
      const observedToolResults = new Map<
        string,
        { toolUseId: string; content: string; isError: boolean }[]
      >();

      activeHandler = (req) =>
        (async function* () {
          const id = taskIdOf(req);
          const step = (turnByTask.get(id) ?? 0) + 1;
          turnByTask.set(id, step);
          active++;
          peakActive = Math.max(peakActive, active);
          try {
            if (step === 1 && arrivedFirstWave < 2) {
              arrivedFirstWave++;
              if (arrivedFirstWave === 2) releaseWave();
              await firstWaveReady;
            }
            if (id === "t1_docs") {
              if (step === 1) {
                yield {
                  type: "turn",
                  stop: "tool_use",
                  raw: undefined,
                  usage: SAMPLE_USAGE,
                  content: [
                    { type: "tool_use", id: "tu_sw", name: "search_wiki", input: { query: "delivery" } },
                    {
                      type: "tool_use",
                      id: "tu_rw",
                      name: "read_wiki_page",
                      input: { slug: publicPage.slug },
                    },
                    { type: "tool_use", id: "tu_ld", name: "list_drive_files", input: {} },
                    {
                      type: "tool_use",
                      id: "tu_rd",
                      name: "read_drive_file",
                      input: { fileId: publicFile.row.id },
                    },
                    { type: "tool_use", id: "tu_sk", name: "use_skill", input: { name: "brief-summary" } },
                  ],
                };
                return;
              }
              const res = lastToolResults(req);
              observedToolResults.set(id, res);
              yield {
                type: "turn",
                stop: "end_turn",
                raw: undefined,
                usage: SAMPLE_USAGE,
                content: [{ type: "text", text: `Docs OK: ${res.map((r) => r.content).join(" || ")}` }],
              };
              return;
            }
            if (id === "t2_base") {
              if (step === 1) {
                yield {
                  type: "turn",
                  stop: "tool_use",
                  raw: undefined,
                  usage: SAMPLE_USAGE,
                  content: [
                    { type: "tool_use", id: "tu_lb", name: "list_bases", input: {} },
                    { type: "tool_use", id: "tu_qb", name: "query_base", input: { base: openBase.id } },
                  ],
                };
                return;
              }
              const res = lastToolResults(req);
              observedToolResults.set(id, res);
              yield {
                type: "turn",
                stop: "end_turn",
                raw: undefined,
                usage: SAMPLE_USAGE,
                content: [{ type: "text", text: `Base OK: ${res.map((r) => r.content).join(" || ")}` }],
              };
              return;
            }
            if (id === "t3_denied") {
              if (step === 1) {
                yield {
                  type: "turn",
                  stop: "tool_use",
                  raw: undefined,
                  usage: SAMPLE_USAGE,
                  content: [
                    {
                      type: "tool_use",
                      id: "tu_priv_sw",
                      name: "search_wiki",
                      input: { query: "Compensation" },
                    },
                    {
                      type: "tool_use",
                      id: "tu_priv_rw",
                      name: "read_wiki_page",
                      input: { slug: privatePage.slug },
                    },
                    {
                      type: "tool_use",
                      id: "tu_priv_df",
                      name: "read_drive_file",
                      input: { fileId: secretFile.row.id },
                    },
                    {
                      type: "tool_use",
                      id: "tu_priv_b1",
                      name: "query_base",
                      input: { base: privateHostBase.id },
                    },
                    {
                      type: "tool_use",
                      id: "tu_priv_b2",
                      name: "query_base",
                      input: { base: linkedMirrorBase.id },
                    },
                    {
                      type: "tool_use",
                      id: "tu_priv_b3",
                      name: "query_base",
                      input: { base: sectorBase.id },
                    },
                    {
                      type: "tool_use",
                      id: "tu_bad_op",
                      name: "connector_action",
                      input: { action: "send_mail" },
                    },
                  ],
                };
                return;
              }
              const res = lastToolResults(req);
              observedToolResults.set(id, res);
              yield {
                type: "turn",
                stop: "end_turn",
                raw: undefined,
                usage: SAMPLE_USAGE,
                content: [{ type: "text", text: "Denied checks completed" }],
              };
              return;
            }
            if (id === "t4_fail") {
              throw new ModelError("overloaded", "Simulated mid-stream provider error", {
                inputTokens: 150,
                cachedTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 50,
              });
            }
            yield {
              type: "turn",
              stop: "end_turn",
              raw: undefined,
              usage: SAMPLE_USAGE,
              content: [{ type: "text", text: "unexpected" }],
            };
          } finally {
            active--;
          }
        })();

      const beto = await w.session(w.beto);
      const out = await beto.call("spawn_subagents", {
        maxConcurrency: 2,
        tools: [
          "search_wiki",
          "read_wiki_page",
          "list_drive_files",
          "read_drive_file",
          "list_bases",
          "query_base",
          "use_skill",
        ],
        tasks: [
          { id: "t1_docs", title: "Read allowed docs", instructions: "Read wiki, drive, and skill." },
          { id: "t2_base", title: "Query Orders", instructions: "List and query Orders base." },
          { id: "t3_denied", title: "Probe private items", instructions: "Attempt restricted reads." },
          { id: "t4_fail", title: "Failing task", instructions: "Trigger billed provider error." },
        ],
      });

      expect(out.isError, out.content).toBe(false);
      expect(out.requesterScoped).toBe(true);
      expect(peakActive).toBe(2);

      const parsed = JSON.parse(out.content) as SubagentBatchResult;
      expect(parsed.total).toBe(4);
      expect(parsed.succeeded).toBe(3);
      expect(parsed.failed).toBe(1);
      expect(parsed.results.map((r) => [r.id, r.status])).toEqual([
        ["t1_docs", "succeeded"],
        ["t2_base", "succeeded"],
        ["t3_denied", "succeeded"],
        ["t4_fail", "failed"],
      ]);

      const t1 = parsed.results[0];
      expect(t1?.output).toContain("3 business days");
      expect(t1?.output).toContain("Launch milestone reached on Friday.");
      expect(t1?.output).toContain("Always start with BRIEF:");
      expect(t1?.output).not.toContain("Exec Memo");
      expect(t1?.output).not.toContain("SECRET_ACQUISITION_TARGET");

      const [publicPageRow] = await db()
        .select({ id: knowledgePages.id })
        .from(knowledgePages)
        .where(and(eq(knowledgePages.workspaceId, w.workspaceId), eq(knowledgePages.slug, publicPage.slug)));
      if (!publicPageRow) throw new Error("missing publicPageRow");
      const views = await db().select().from(wikiPageViews).where(eq(wikiPageViews.pageId, publicPageRow.id));
      expect(views).toHaveLength(0);

      const t2 = parsed.results[1];
      expect(t2?.output).toContain("ORD-42");
      expect(t2?.output).toContain("Orders");
      expect(t2?.output).not.toContain("Payroll Secret");
      expect(t2?.output).not.toContain("Public Mirror Of Secret");
      expect(t2?.output).not.toContain("Finance Ledger");

      const [afterTable] = await db().select().from(dbTables).where(eq(dbTables.id, openTable.id));
      const [afterRow] = await db().select().from(dbRows).where(eq(dbRows.tableId, openTable.id));
      expect(afterTable?.calcDay).toBe("2020-01-01");
      expect(afterTable?.calcVersion).toBe(beforeTable?.calcVersion);
      expect(afterRow?.computed).toEqual(beforeRow?.computed);

      const t3Tools = observedToolResults.get("t3_denied") ?? [];
      expect(t3Tools.find((r) => r.toolUseId === "tu_priv_sw")?.content).toBe("No wiki pages found.");
      expect(t3Tools.find((r) => r.toolUseId === "tu_priv_rw")).toMatchObject({ isError: true });
      expect(t3Tools.find((r) => r.toolUseId === "tu_priv_df")).toMatchObject({ isError: true });
      expect(t3Tools.find((r) => r.toolUseId === "tu_priv_b1")).toMatchObject({ isError: true });
      expect(t3Tools.find((r) => r.toolUseId === "tu_priv_b2")).toMatchObject({ isError: true });
      expect(t3Tools.find((r) => r.toolUseId === "tu_priv_b3")).toMatchObject({ isError: true });
      expect(t3Tools.find((r) => r.toolUseId === "tu_bad_op")).toMatchObject({ isError: true });
      const allDeniedText = t3Tools.map((r) => r.content).join("\n");
      expect(allDeniedText).not.toContain("Board Compensation");
      expect(allDeniedText).not.toContain("TOP_SECRET_EXECUTIVE_BONUS_999");
      expect(allDeniedText).not.toContain("SECRET_ACQUISITION_TARGET");
      expect(allDeniedText).not.toContain("Payroll Secret");
      expect(allDeniedText).not.toContain("CEO_SALARY_LEAK");
      expect(allDeniedText).not.toContain("Finance Ledger");

      const t4 = parsed.results[3];
      expect(t4?.status).toBe("failed");
      expect(t4?.error).toContain("Simulated mid-stream provider error");
      expect(t4?.costUsd).toBeGreaterThan(0);

      const ledgerRows = await db()
        .select()
        .from(usageLines)
        .where(and(eq(usageLines.workspaceId, w.workspaceId), eq(usageLines.source, "delegation")));
      expect(ledgerRows).toHaveLength(7);
      const ledgerUsd = ledgerRows.reduce((sum, r) => sum + r.costMicros, 0) / 1_000_000;
      expect(parsed.costUsd).toBeCloseTo(ledgerUsd, 5);
    },
    SERVER_TEST_MS,
  );

  test(
    "S2: exhausted workspace budget cap blocks provider calls even when the Principal Agent still has agent budget left",
    async () => {
      const w = await world();
      await db().update(agents).set({ budgetPerMonthUsd: 5 }).where(eq(agents.id, w.lia.id));
      await db()
        .insert(usageLines)
        .values({
          id: newId("use"),
          workspaceId: w.workspaceId,
          agentId: null,
          userId: w.ana.user.id,
          channelId: null,
          assignmentId: null,
          runId: null,
          reservationId: null,
          seq: 0,
          source: "other",
          iteration: "message",
          model: w.lia.model,
          inputTokens: 1000,
          cachedTokens: 0,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          outputTokens: 500,
          batch: false,
          speed: "standard",
          inferenceGeo: null,
          serviceTier: null,
          keySource: "platform",
          costMicros: 5_000_000,
          priceVersion: "test",
          at: server.deps.now(),
          sectorId: null,
        });

      let providerCalls = 0;
      activeHandler = () => {
        providerCalls++;
        return turnEvents([{ type: "text", text: "should never run" }]);
      };

      const ana = await w.session(w.ana);
      const out = await ana.call("spawn_subagents", {
        tasks: [{ id: "budget_check", title: "Blocked by workspace cap", instructions: "Say hello." }],
      });

      expect(out.isError).toBe(false);
      expect(out.requesterScoped).toBe(true);
      expect(providerCalls).toBe(0);
      const parsed = JSON.parse(out.content) as SubagentBatchResult;
      expect(parsed.failed).toBe(1);
      expect(parsed.succeeded).toBe(0);
      expect(parsed.results[0]?.status).toBe("failed");
      expect(parsed.results[0]?.error).toContain("workspace budget cap");
      expect(parsed.costUsd).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "S3: 12 tasks with 1,800-char outputs stay valid JSON under runTool's 20,000-char cap preserving all 12 IDs and statuses",
    async () => {
      const w = await world();
      activeHandler = (req) => {
        const id = taskIdOf(req);
        const longOutput = `${id}: ${'line "quoted"\\n'.repeat(120)}`.slice(0, 1_800);
        return turnEvents([{ type: "text", text: longOutput }]);
      };

      const ana = await w.session(w.ana);
      const tasks = Array.from({ length: 12 }, (_, i) => ({
        id: `task_${String(i + 1).padStart(2, "0")}`,
        title: `Research item ${i + 1}`,
        instructions: `Analyze item ${i + 1}.`,
      }));
      const out = await ana.call("spawn_subagents", { tasks, maxConcurrency: 6 });

      expect(out.isError).toBe(false);
      expect(out.requesterScoped).toBe(true);
      expect(out.content.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX);
      expect(out.content).not.toContain("[…cut]");

      const parsed = JSON.parse(out.content) as SubagentBatchResult;
      expect(parsed.total).toBe(12);
      expect(parsed.succeeded).toBe(12);
      expect(parsed.failed).toBe(0);
      expect(parsed.results.map((r) => r.id)).toEqual(tasks.map((t) => t.id));
      expect(parsed.results.every((r) => r.status === "succeeded")).toBe(true);
      expect(parsed.results.every((r) => r.truncated === true && (r.output?.length ?? 0) > 100)).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test("S3 unit: serializeSubagentBatch stays within cap even with heavily escaped outputs and errors", () => {
    const hostile = '"\\\n\t'.repeat(2_000);
    const items = Array.from({ length: 12 }, (_, i) => ({
      id: `id_${i}`,
      title: `Title ${'"\\'.repeat(20)} ${i}`,
      status: (i % 3 === 0 ? "failed" : "succeeded") as "succeeded" | "failed",
      ...(i % 3 === 0 ? { error: hostile } : { output: hostile }),
      turns: 2,
      costUsd: 0.001234,
    }));
    const raw = serializeSubagentBatch(items, SUBAGENT_RESPONSE_MAX_CHARS);
    expect(raw.length).toBeLessThanOrEqual(SUBAGENT_RESPONSE_MAX_CHARS);
    const parsed = JSON.parse(raw) as SubagentBatchResult;
    expect(parsed.total).toBe(12);
    expect(parsed.results.map((r) => [r.id, r.status])).toEqual(items.map((r) => [r.id, r.status]));
  });

  test(
    "rejects outside DM, without requester, for non-Principal agent, and propagates AbortSignal",
    async () => {
      const w = await world();
      let providerCalls = 0;
      activeHandler = () => {
        providerCalls++;
        return turnEvents([{ type: "text", text: "done" }]);
      };

      const inGeneral = await w.session(w.ana, { channelId: w.general });
      const resGeneral = await inGeneral.call("spawn_subagents", {
        tasks: [{ id: "g1", title: "Shared", instructions: "Analyze." }],
      });
      expect(resGeneral.isError).toBe(true);
      expect(resGeneral.requesterScoped).toBe(true);
      expect(resGeneral.content).toContain("direct message");

      const noAsker = await w.session(null);
      const resNoAsker = await noAsker.call("spawn_subagents", {
        tasks: [{ id: "r1", title: "Routine", instructions: "Analyze." }],
      });
      expect(resNoAsker.isError).toBe(true);
      expect(resNoAsker.requesterScoped).toBe(true);

      const helper = await swapPrincipal(db(), {
        id: newId("agent"),
        workspaceId: w.workspaceId,
        name: "Helper",
        handle: `helper${++seq}`,
        model: "claude-haiku-5-5",
        ownerUserId: w.ana.user.id,
        instructions: "Helper.",
        appearance: { color: "green", eyes: "dot", adornment: "none" },
        archivedAt: new Date(),
      });
      const asHelper = await w.session(w.ana, { agent: helper });
      const resHelper = await asHelper.call("spawn_subagents", {
        tasks: [{ id: "h1", title: "Non-primary", instructions: "Analyze." }],
      });
      expect(resHelper.isError).toBe(true);
      expect(resHelper.content).toContain("archived");

      const ac = new AbortController();
      ac.abort(new Error("user stopped"));
      const dm = await w.session(w.ana);
      const resAborted = await dm.call(
        "spawn_subagents",
        { tasks: [{ id: "a1", title: "Aborted", instructions: "Analyze." }] },
        { signal: ac.signal },
      );
      expect(resAborted.isError).toBe(false);
      expect(resAborted.requesterScoped).toBe(true);
      const parsedAborted = JSON.parse(resAborted.content) as SubagentBatchResult;
      expect(parsedAborted.results[0]).toMatchObject({ id: "a1", status: "failed", error: "Canceled" });

      expect(providerCalls).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "tool schema is API-compatible object schema and Principal Agent prompt states both roles",
    async () => {
      const [spec] = toolSpecs([spawnSubagents()]);
      expect(spec?.name).toBe("spawn_subagents");
      expect(spec?.inputSchema.type).toBe("object");
      for (const union of ["oneOf", "anyOf", "allOf"]) {
        expect(spec?.inputSchema).not.toHaveProperty(union);
      }

      const w = await world();
      const principal = await principalIn(server, w.workspaceId);
      recordedRequests.length = 0;
      activeHandler = () => turnEvents([{ type: "text", text: "Ready." }]);
      const res = await w.ana.browser.json(
        `/api/v1/workspaces/${w.workspaceId}/agents/principal/threads`,
        "POST",
        {
          body: "Hello Principal",
          clientId: `dual-role-${++seq}`,
        },
      );
      expect(res.status).toBe(201);
      await settle(server);

      const req = recordedRequests.find((r) =>
        r.system.startsWith(`You are ${principal.name} (@${principal.handle})`),
      );
      expect(req).toBeDefined();
      expect(req?.system).toContain("# Control plane");
      expect(req?.system).toContain("Sectors own operational work.");
      expect(req?.system).toContain("spawn_subagents");
      expect(req?.system).toContain("Ad-hoc assistant");
      expect(req?.tools.map((t) => t.name)).toContain("spawn_subagents");
    },
    SERVER_TEST_MS,
  );

  test(
    "spawn_subagents propagates Flag A from untrusted wiki/base reads and suppresses stale deleted-target rollups",
    async () => {
      const w = await world();
      const wiki = wikiApi(w.ana.browser);
      const untrustedPage = await wiki.createWikiPage(w.workspaceId, {
        title: `SubUntrusted ${++seq}`,
        body: "External note",
      });
      await db()
        .update(knowledgePages)
        .set({ untrusted: true, untrustedReason: "wiki:hidden-slug" })
        .where(eq(knowledgePages.slug, untrustedPage.slug));

      const targetBase = await createDatabase(server.deps, {
        workspaceId: w.workspaceId,
        title: `SubTarget ${++seq}`,
        actor: { type: "person", id: w.ana.user.id },
        titlePropId: "t_name",
        defs: [
          { id: "t_name", name: "Name", type: "text" },
          { id: "t_hrs", name: "Hours", type: "number" },
        ],
      });
      const [targetTable] = await db().select().from(dbTables).where(eq(dbTables.databaseId, targetBase.id));
      if (!targetTable) throw new Error("missing target table");
      const targetRow = await createRow(server.deps, targetTable, {
        props: { t_name: "ExtItem", t_hrs: 9 },
        actor: { type: "agent", id: w.lia.id },
        untrusted: true,
      });

      const hostBase = await createDatabase(server.deps, {
        workspaceId: w.workspaceId,
        title: `SubHost ${++seq}`,
        actor: { type: "person", id: w.ana.user.id },
        titlePropId: "h_name",
        defs: [
          { id: "h_name", name: "Name", type: "text" },
          { id: "h_rel", name: "Items", type: "relation", relation: { tableId: targetTable.id } },
          {
            id: "h_sum",
            name: "HoursSum",
            type: "rollup",
            rollup: { relationPropId: "h_rel", targetPropId: "t_hrs", fn: "sum" },
          },
        ],
      });
      const [hostTable] = await db().select().from(dbTables).where(eq(dbTables.databaseId, hostBase.id));
      if (!hostTable) throw new Error("missing host table");
      await createRow(server.deps, hostTable, {
        props: { h_name: "HostRow", h_rel: [targetRow.id] },
        actor: { type: "person", id: w.ana.user.id },
      });

      let step = 0;
      const seenToolResults: string[] = [];
      activeHandler = (req) => {
        for (const m of req.messages) {
          for (const c of m.content) {
            if (c.type === "tool_result") seenToolResults.push(c.content);
          }
        }
        step++;
        if (step === 1) {
          return turnEvents(
            [
              {
                type: "tool_use",
                id: "tu_1",
                name: "read_wiki_page",
                input: { slug: untrustedPage.slug },
              },
              { type: "tool_use", id: "tu_2", name: "query_base", input: { base: hostBase.id } },
            ],
            "tool_use",
          );
        }
        return turnEvents([{ type: "text", text: "done" }]);
      };

      const run = await w.session(w.ana);
      const risk = new RiskTracker();
      const first = await run.call(
        "spawn_subagents",
        {
          tasks: [{ id: "t1", title: "Inspect", instructions: "Read wiki and base" }],
          tools: ["read_wiki_page", "query_base"],
          maxTurns: 3,
        },
        { risk },
      );
      expect(first.isError).toBe(false);
      expect(risk.flags.has("A")).toBe(true);
      expect(risk.reasons.some((r) => r.source === `wiki:${untrustedPage.slug}`)).toBe(true);
      expect(risk.reasons.some((r) => r.source === `base:${targetBase.id}`)).toBe(true);

      await db().delete(dbRows).where(eq(dbRows.id, targetRow.id));
      await db()
        .insert(dbCalcDirty)
        .values({
          id: newId("dcd"),
          workspaceId: w.workspaceId,
          tableId: targetTable.id,
          rowIds: [targetRow.id],
        });

      step = 0;
      seenToolResults.length = 0;
      activeHandler = (req) => {
        for (const m of req.messages) {
          for (const c of m.content) {
            if (c.type === "tool_result") seenToolResults.push(c.content);
          }
        }
        step++;
        if (step === 1) {
          return turnEvents(
            [{ type: "tool_use", id: "tu_3", name: "query_base", input: { base: hostBase.id } }],
            "tool_use",
          );
        }
        return turnEvents([{ type: "text", text: "checked" }]);
      };
      const second = await run.call("spawn_subagents", {
        tasks: [{ id: "t2", title: "Check rollup", instructions: "Query host base" }],
        tools: ["query_base"],
        maxTurns: 3,
      });
      expect(second.isError).toBe(false);
      expect(seenToolResults.join("\n")).not.toContain("HoursSum");
    },
    SERVER_TEST_MS,
  );
});
