import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SectorBudgetPort } from "@vanr/contract";
import { type GateCall, type GateDecision, gate } from "@vanr/core/effects";
import type { ProcessSpec, SectorWorkerTool } from "@vanr/core/process-spec";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import type { AppDeps, ModelTurnInput, SectorCompleteInput } from "../context";
import { createWorkspace } from "../members";
import { builderCompleter } from "./completer";
import { processExecutors } from "./executors";
import { riskBefore } from "./motor-policies";
import { type StepContext, type StepRow, withServerRisk } from "./motor-ports";
import { processAccess, publishProcess } from "./service";
import { detectUntrustedStepInputs, untrustedArtifactIds } from "./untrusted-trust";
import { runSectorFanOut, runSectorWorker, type SectorWorkerOutcome } from "./worker-loop";

const ana = { id: "u_ana", name: "Ana" };
const actor = { type: "person" as const, id: ana.id };
const sectorId = "sec_ops";
const spec: ProcessSpec = {
  version: 1,
  name: "Notify",
  triggers: [{ kind: "manual" }],
  entry: "read",
  steps: [{ id: "read", title: "Read", kind: "query_base", config: { baseId: "db_dirty" } }],
  edges: [],
};
const externalK2: GateCall = {
  tool: "mail.send",
  effect: "K2",
  destination: { kind: "external", allowed: false, target: "stranger@example.com" },
  input: {},
  preview: { title: "Send mail" },
};
const budget = {} as SectorBudgetPort;

let opened: OpenDb;
let deps: AppDeps;
let ws = "";
let processId = "";
let turnInputs: ModelTurnInput[] = [];
let completions: SectorCompleteInput[] = [];
let script: { name: SectorWorkerTool; input: Record<string, unknown> }[] = [];

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  const { db } = opened;
  await db.insert(schema.users).values({ ...ana, email: "ana@example.com" });
  ws = (await createWorkspace(db, { name: "Shop", context: "", user: ana })).workspaceId;
  await db.insert(schema.sectors).values({ id: sectorId, workspaceId: ws, name: "Ops", slug: "ops" });
  processId = newId("prc");
  await db
    .insert(schema.processes)
    .values({ id: processId, workspaceId: ws, sectorId, name: spec.name, draftSpec: spec });
  const access = await processAccess(
    db,
    { workspaceId: ws, userId: ana.id, role: "owner", handle: "ana" },
    processId,
  );
  await publishProcess(db, access, { by: ana.id, note: null, at: new Date() });

  const page = (slug: string, extra: Partial<typeof schema.knowledgePages.$inferInsert> = {}) => ({
    id: `pg_${slug}`,
    workspaceId: ws,
    slug,
    title: slug,
    body: `body of ${slug}`,
    updatedBy: actor,
    ...extra,
  });
  await db
    .insert(schema.knowledgePages)
    .values([
      page("clean"),
      page("scraped", { untrusted: true, untrustedReason: "imported from the web" }),
      page("drafted"),
    ]);
  for (const name of ["clean", "dirty", "drafted"]) {
    await db
      .insert(schema.dbDatabases)
      .values({ id: `db_${name}`, workspaceId: ws, sectorId, title: name, createdBy: actor });
    await db.insert(schema.dbTables).values({
      id: `tbl_${name}`,
      workspaceId: ws,
      databaseId: `db_${name}`,
      name,
      titlePropId: "title",
      defs: [{ id: "title", name: "Name", type: "text" }],
    });
    await db.insert(schema.dbRows).values({
      id: `row_${name}`,
      workspaceId: ws,
      tableId: `tbl_${name}`,
      position: "a0",
      props: { title: name },
      untrusted: name === "dirty",
      createdBy: actor,
      editedBy: actor,
    });
  }
  const authorRun = await newRun();
  await artifact(authorRun, "wiki_page", "pg_drafted", true);
  await artifact(authorRun, "base_row", "row_drafted", true);
  await artifact(authorRun, "wiki_page", "pg_clean", false);

  deps = {
    db,
    now: () => new Date(),
    runtime: {
      async providerForWorkspace() {
        return { error: "no_credential" };
      },
      async completeForSector(input: SectorCompleteInput) {
        completions.push(input);
        return { ok: true, text: "{}", runId: "run_1" };
      },
      async modelTurn(input: ModelTurnInput) {
        const call = script[turnInputs.length];
        turnInputs.push(input);
        const toolUses = call ? [{ type: "tool_use", id: `t${turnInputs.length}`, ...call }] : [];
        return {
          ok: true,
          stop: call ? "tool_use" : "end",
          toolUses,
          content: toolUses,
          text: "done",
          costUsd: 0,
          runId: "run_1",
        };
      },
    },
  } as unknown as AppDeps;
}, 60_000);

afterAll(() => opened?.close());

async function newRun(): Promise<string> {
  const id = newId("prun");
  await opened.db.insert(schema.processRuns).values({
    id,
    workspaceId: ws,
    sectorId,
    processId,
    version: 1,
    status: "running",
    trigger: "manual",
    input: {},
    startedBy: actor,
  });
  return id;
}

async function artifact(
  processRunId: string,
  artifactKind: "wiki_page" | "base_row" | "file",
  artifactId: string,
  untrusted: boolean,
) {
  await opened.db.insert(schema.processArtifacts).values({
    id: newId("part"),
    workspaceId: ws,
    processRunId,
    stepId: "write",
    sectorId,
    artifactKind,
    artifactId,
    untrusted,
  });
}

async function context(over: Partial<StepContext> = {}): Promise<StepContext> {
  return {
    workspaceId: ws,
    sectorId,
    processId,
    runId: over.runId ?? (await newRun()),
    version: 1,
    stepId: "read",
    attempt: 1,
    input: {},
    steps: {},
    trigger: "manual",
    actor,
    untrusted: false,
    risk: { flags: [], reasons: [] },
    signal: new AbortController().signal,
    ...over,
  };
}

async function work(
  calls: typeof script,
  over: Partial<StepContext> = {},
): Promise<{ outcome: SectorWorkerOutcome; decision: GateDecision }> {
  turnInputs = [];
  script = [...calls, { name: "connector_read", input: { service: "crm", action: "list", input: {} } }];
  const decisions: GateDecision[] = [];
  const outcome = await runSectorWorker(deps, {
    stepCtx: await context(over),
    signal: new AbortController().signal,
    instructions: "Read",
    userPrompt: "Read",
    what: "test",
    maxTurns: 6,
    tools: ["search_wiki", "read_wiki_page", "query_base", "connector_read"],
    untrusted: false,
    connectorRead: async ({ risk }) => {
      decisions.push(gate(risk, externalK2));
      throw new Error("gate probe");
    },
  });
  expect(outcome.kind).toBe("succeeded");
  expect(decisions).toHaveLength(1);
  return { outcome, decision: decisions[0] as GateDecision };
}

function expectTainted(result: Awaited<ReturnType<typeof work>>, source: string) {
  expect(result.outcome.risk.readExternal).toBe(true);
  expect(result.outcome.risk.sources).toEqual([source]);
  expect(result.decision).toMatchObject({ kind: "deny", reason: "untrusted_to_external" });
  expect(turnInputs.at(-1)?.system).toContain("came from outside the workspace");
}

function expectClean(result: Awaited<ReturnType<typeof work>>) {
  expect(result.outcome.risk.readExternal).toBeUndefined();
  expect(result.outcome.risk.sources).toBeUndefined();
  expect(result.decision).toMatchObject({ kind: "ask", reason: "destination_not_allowed" });
}

const search = (query: string) => ({ name: "search_wiki" as const, input: { query } });
const read = (slug: string) => ({ name: "read_wiki_page" as const, input: { slug } });
const query = (base: string) => ({ name: "query_base" as const, input: { base } });

describe("worker reads", () => {
  test.each([
    ["read_wiki_page of a marked page", read("scraped"), "wiki scraped: imported from the web"],
    ["search_wiki hitting a marked page", search("scraped"), "wiki scraped: imported from the web"],
    ["read_wiki_page of an untrusted artifact", read("drafted"), "wiki drafted"],
    ["search_wiki hitting an untrusted artifact", search("drafted"), "wiki drafted"],
    ["query_base of a marked row", query("dirty"), "base dirty row row_dirty"],
    ["query_base of an untrusted artifact", query("drafted"), "base drafted row row_drafted"],
  ])("%s raises Flag A and blocks an external effect", async (_name, call, source) => {
    expectTainted(await work([call]), source);
  });

  test("trusted pages, rows and artifacts stay clean", async () => {
    expectClean(await work([search("clean"), read("clean"), query("clean")]));
  });

  test("an artifact of another workspace never matches", async () => {
    expect(await untrustedArtifactIds(opened.db, "ws_other", "wiki_page", ["pg_drafted"])).toEqual(new Set());
    expect(await untrustedArtifactIds(opened.db, ws, "wiki_page", ["pg_drafted", "pg_clean"])).toEqual(
      new Set(["pg_drafted"]),
    );
  });
});

describe("step inputs", () => {
  test("an untrusted artifact of the current run raises Flag A before the first turn", async () => {
    const runId = await newRun();
    await artifact(runId, "file", "file_1", true);
    expectTainted(await work([], { runId }), "artifact file:file_1");
    expect(turnInputs[0]?.system).toContain("came from outside the workspace");
  });

  test.each([
    ["input.untrusted", { input: { draft: { untrusted: true } } }, "untrusted_input:input.draft"],
    ["untrustedSource", { input: { untrustedSource: true } }, "untrusted_input:input"],
    ["steps in an array", { steps: { a: { l: [{ untrusted: true }] } } }, "untrusted_input:steps.a.l.0"],
    ["a reason string", { steps: { a: { untrusted: "email body" } } }, "email body"],
    ["untrustedReason", { input: { d: { untrusted: true, untrustedReason: "web form" } } }, "web form"],
    ["meta.untrusted", { input: { meta: { untrusted: true } } }, "untrusted_input:input.meta"],
  ])("a marker in %s raises Flag A", async (_name, over, source) => {
    expectTainted(await work([], over), source);
  });

  test("clean data and negative markers do not raise Flag A", async () => {
    const runId = await newRun();
    await artifact(runId, "file", "file_2", false);
    expectClean(
      await work([], {
        runId,
        input: { untrusted: false, draft: { untrusted: "", untrustedReason: null, text: "untrusted" } },
        steps: { a: { rows: [{ id: 1 }] } },
      }),
    );
  });

  test("the scan survives cycles and fails closed past its limit", async () => {
    const at = { workspaceId: ws, runId: await newRun(), steps: {} };
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(await detectUntrustedStepInputs(opened.db, { ...at, input: cyclic })).toEqual([]);
    let deep: Record<string, unknown> = { untrusted: true };
    for (let i = 0; i < 100; i++) deep = { deep };
    expect(await detectUntrustedStepInputs(opened.db, { ...at, input: deep })).toEqual([
      "untrusted_input:scan_limit",
    ]);
  });
});

describe("query_base step", () => {
  const run = async (baseId: string) => {
    const { executors } = processExecutors(() => deps, budget);
    const ctx = await context();
    const result = await executors.queryBase?.query({ ...ctx, baseId, viewId: null, limit: 10 });
    if (!result) throw new Error("no query_base executor");
    const [row] = await opened.db
      .select()
      .from(schema.processRuns)
      .where(eq(schema.processRuns.id, ctx.runId));
    if (!row) throw new Error("no run");
    const step = {
      stepId: "read",
      kind: "query_base",
      status: "succeeded",
      output: withServerRisk(result.output, result.risk),
    } as unknown as StepRow;
    const risk = await riskBefore(
      deps,
      { budget, stepsPerSector: 1, executors: {} },
      row,
      spec,
      new Map([["read", step]]),
    );
    return { result, decision: gate(risk, externalK2) };
  };

  test.each([
    ["dirty", "base db_dirty row row_dirty"],
    ["drafted", "base db_drafted row row_drafted"],
  ])("%s rows carry Flag A to the next step's gate", async (name, source) => {
    const { result, decision } = await run(`db_${name}`);
    expect(result.risk).toEqual({ readExternal: true, readPrivate: true, sources: [source] });
    expect(decision).toMatchObject({ kind: "deny", reason: "untrusted_to_external" });
  });

  test("trusted rows do not", async () => {
    const { result, decision } = await run("db_clean");
    expect(result.risk).toBeUndefined();
    expect(decision).toMatchObject({ kind: "ask", reason: "destination_not_allowed" });
  });
});

describe("a workspace with no API credential", () => {
  const profile = (model?: string) =>
    opened.db
      .update(schema.sectors)
      .set({ executionProfile: model ? { model } : {} })
      .where(eq(schema.sectors.id, sectorId));

  test("the builder and agent_task send the sector's model or none, never a default", async () => {
    const { executors } = processExecutors(() => deps, budget);
    const ask = async (stepModel?: string) => {
      completions = [];
      await builderCompleter(() => deps)({
        description: "x",
        language: "en",
        context: {},
        instructions: "i",
        caller: { workspaceId: ws, sectorId, actor },
      });
      await executors.agentTask?.run({
        ...(await context()),
        instructions: "i",
        agentId: null,
        idempotencyKey: "k",
        checkpoint: null,
        ...(stepModel ? { model: { model: stepModel } } : {}),
      });
      return completions.map((c) => c.model);
    };
    await profile();
    expect(await ask()).toEqual([null, null]);
    expect(await ask("gpt-6-luna")).toEqual([null, "gpt-6-luna"]);
    await profile("gpt-6.2-sol");
    expect(await ask()).toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);
    await profile();
  });

  test("single-turn agent_task and fan_out planner propagate Flag A from untrusted draft inputs", async () => {
    const { executors } = processExecutors(() => deps, budget);
    completions = [];
    const ctx = await context({ input: { draft: { untrusted: true } } });
    const single = await executors.agentTask?.run({
      ...ctx,
      instructions: "Summarize",
      agentId: null,
      idempotencyKey: "k_single",
      checkpoint: null,
    });
    expect(single?.risk).toEqual({
      readExternal: true,
      readPrivate: true,
      sources: ["untrusted_input:input.draft"],
    });
    expect(completions[0]?.prompt).toContain("came partly from outside the workspace");
    const [runRow] = await opened.db
      .select()
      .from(schema.processRuns)
      .where(eq(schema.processRuns.id, ctx.runId));
    if (!runRow || !single) throw new Error("missing run or result");
    const step = {
      stepId: "read",
      kind: "agent_task",
      status: "succeeded",
      output: withServerRisk(single.output, single.risk),
    } as unknown as StepRow;
    const nextRisk = await riskBefore(
      deps,
      { budget, stepsPerSector: 1, executors: {} },
      runRow,
      spec,
      new Map([["read", step]]),
    );
    expect(gate(nextRisk, externalK2)).toMatchObject({ kind: "deny", reason: "untrusted_to_external" });

    turnInputs = [];
    script = [];
    const fanCtx = await context({ input: { draft: { untrusted: true } } });
    const stepRowId = newId("pstep");
    await opened.db.insert(schema.processRunSteps).values({
      id: stepRowId,
      workspaceId: ws,
      runId: fanCtx.runId,
      stepId: "plan",
      attempt: 1,
      kind: "fan_out",
      status: "running",
      input: { input: fanCtx.input, steps: {} },
    });
    const fanRes = await runSectorFanOut(
      {
        ...deps,
        runtime: {
          ...deps.runtime,
          async modelTurn(input: ModelTurnInput) {
            turnInputs.push(input);
            const text =
              turnInputs.length === 1
                ? JSON.stringify([{ id: "i1", role: "analyst", instructions: "Do it" }])
                : "item done";
            return {
              ok: true,
              stop: "end",
              toolUses: [],
              content: [{ type: "text", text }],
              text,
              costUsd: 0,
              runId: "run_fan",
            };
          },
        },
      } as unknown as AppDeps,
      {
        stepCtx: fanCtx,
        mode: "orchestrate",
        instructions: "Plan items",
        maxItems: 5,
        onItemError: "fail_fast",
        sectorCap: 2,
        admitWorker: async (_s, _c, fn) => fn(),
        stepRowId,
        checkpoint: null,
      },
    );
    expect(turnInputs[0]?.messages[0]?.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("came from outside the workspace"),
    });
    expect(fanRes.risk).toMatchObject({
      readExternal: true,
      readPrivate: true,
      sources: ["untrusted_input:input.draft"],
    });
  });
});
