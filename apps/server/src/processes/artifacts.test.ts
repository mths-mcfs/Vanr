import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ProcessArtifactRef, SectorBudgetPort, SectorBudgetStatus } from "@vanr/contract";
import type { ProcessSpec, ProcessStep } from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { newId, sha256Hex } from "@vanr/engine/ids";
import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { type ScriptedDesk, scriptedDesk } from "../../test/desk-kit";
import { deskWorld, rawConversation } from "../../test/desk-runtime-scenarios";
import { SERVER_TEST_MS, startTestServer } from "../../test/harness";
import type { AppDeps, AppEnv, WorkspaceMember } from "../context";
import { DESK_PROCESS_CUSTOMER_RETURN_EVENT } from "../desk/customer-return";
import { executeDeskProcessCustomerReturn } from "../desk/effects";
import { createDeskIntentInTx, handleDeskProcessRunTerminal } from "../desk/intents";
import { type BusEvent, takes } from "../events/bus";
import { browserSignals } from "../events/subscribers";
import { errorBody, HttpError } from "../http";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import { createWorkspace, joinWorkspace } from "../members";
import { registerProcesses } from "../routes/processes";
import type { RunningServer } from "../server";
import { registerWorkspaceScope } from "../workspace-scope";
import {
  listRunArtifacts,
  recordStepArtifacts,
  runCompletedEventExtras,
  summarizeDeliverables,
} from "./artifacts";
import { writeSuccess } from "./motor-effects";
import { processEventWaits } from "./motor-events";
import { stepExecute } from "./motor-exec";
import { stepNext } from "./motor-next";
import type { EffectPolicyPort, MotorConfig, ProcessExecutors } from "./motor-ports";
import { finishRun } from "./motor-read";
import { settleWait } from "./motor-waits";
import type { RunnerPort, StagingPin } from "./runner-port";
import { processAccess, publishProcess } from "./service";

const {
  decisionItems,
  deskIntents,
  domainEvents,
  effectKeys,
  externalBridges,
  notifications,
  processArtifacts,
  processes,
  processRuns,
  processRunSteps,
  runners,
  sectorGrants,
  sectorMembers,
  sectors,
  users,
  connections,
} = schema;

const clock = new Date("2026-12-30T12:00:00Z");
let server: RunningServer;
let model: ScriptedDesk;
let httpApp: Hono<AppEnv>;

const budgetStatus = (sectorId: string): SectorBudgetStatus => ({
  sectorId,
  limitUsd: 100,
  paused: false,
  period: "2026-12",
  remainingUsd: 100,
  reservedUsd: 0,
  spentUsd: 0,
});

const budget: SectorBudgetPort = {
  status: async ({ sectorId }) => budgetStatus(sectorId),
  check: async ({ sectorId }) => ({ ok: true, status: budgetStatus(sectorId) }),
};

const okFetch: typeof fetch = Object.assign(async () => Response.json({ ok: true }), {
  preconnect: () => {},
});

beforeAll(async () => {
  server = await startTestServer({
    now: () => clock,
    fetchExternal: okFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  model = scriptedDesk();
  bindDeskRuntime(server.deps, { model: model.port });

  httpApp = new Hono<AppEnv>();
  httpApp.onError((err, c) => {
    if (err instanceof HttpError) return c.json(errorBody(err.code, err.message, err.params), err.status);
    throw err;
  });
  httpApp.use("*", async (c, next) => {
    const uid = c.req.header("x-user") ?? null;
    c.set("deps", server.deps);
    c.set("user", uid ? { id: uid, name: uid, email: `${uid}@example.com`, image: null } : null);
    c.set("sessionId", null);
    c.set("member", null);
    await next();
  });
  registerWorkspaceScope(httpApp);
  registerProcesses(httpApp, { motor: () => null });
}, SERVER_TEST_MS);

afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

async function callApi(userId: string | null, method: string, path: string) {
  const headers: Record<string, string> = {};
  if (userId) headers["x-user"] = userId;
  const res = await httpApp.request(`/api/v1/workspaces/${path}`, { method, headers });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

async function seedActors() {
  const db = server.deps.db;
  const suffix = newId("t").slice(-6).toLowerCase();
  const owner = { id: `u_own_${suffix}`, name: "Owner" };
  const lead = { id: `u_lead_${suffix}`, name: "Lead" };
  const member = { id: `u_mem_${suffix}`, name: "Member" };
  const outsider = { id: `u_out_${suffix}`, name: "Outsider" };
  const foreign = { id: `u_for_${suffix}`, name: "Foreign" };
  await db
    .insert(users)
    .values([owner, lead, member, outsider, foreign].map((u) => ({ ...u, email: `${u.id}@example.com` })));
  const ws = (await createWorkspace(db, { name: `Ws-${suffix}`, context: "", user: owner })).workspaceId;
  const otherWs = (await createWorkspace(db, { name: `Other-${suffix}`, context: "", user: foreign }))
    .workspaceId;
  for (const u of [lead, member, outsider]) {
    await joinWorkspace(db, { workspaceId: ws, userId: u.id, name: u.name, role: "member" });
  }
  const sectorId = `sec_${suffix}`;
  await db.insert(sectors).values({ id: sectorId, workspaceId: ws, name: "Ops", slug: `ops-${suffix}` });
  await db.insert(sectorMembers).values([
    { workspaceId: ws, sectorId, userId: lead.id, role: "lead" },
    { workspaceId: ws, sectorId, userId: member.id, role: "member" },
  ]);
  const connId = newId("conn");
  await db.insert(connections).values({
    id: connId,
    workspaceId: ws,
    connector: "crm",
    label: "CRM",
    authKind: "none",
  });
  await db.insert(sectorGrants).values({
    id: newId("sgr"),
    workspaceId: ws,
    sectorId,
    resourceKind: "connection",
    resourceId: connId,
    mode: "write",
  });
  const me: WorkspaceMember = { workspaceId: ws, userId: owner.id, role: "owner", handle: "owner" };
  return { ws, otherWs, sectorId, owner, lead, member, outsider, foreign, me };
}

async function createAndPublish(db: AppDeps["db"], me: WorkspaceMember, sectorId: string, spec: ProcessSpec) {
  const processId = newId("prc");
  await db
    .insert(processes)
    .values({ id: processId, workspaceId: me.workspaceId, sectorId, name: spec.name, draftSpec: spec });
  const access = await processAccess(db, me, processId);
  await publishProcess(db, access, { by: me.userId, note: null, at: clock });
  return processId;
}

async function insertRun(
  db: AppDeps["db"],
  opts: {
    workspaceId: string;
    sectorId: string;
    processId: string;
    trigger: "manual" | "desk";
    input: Record<string, unknown>;
    startedBy?: { type: "person"; id: string } | null;
  },
) {
  const runId = newId("prun");
  await db.insert(processRuns).values({
    id: runId,
    workspaceId: opts.workspaceId,
    sectorId: opts.sectorId,
    processId: opts.processId,
    version: 1,
    status: "queued",
    mode: "live",
    trigger: opts.trigger,
    input: opts.input,
    startedBy: opts.startedBy ?? null,
  });
  return runId;
}

async function drive(cfg: MotorConfig, runId: string) {
  for (let i = 0; i < 40; i++) {
    const action = await stepNext(server.deps, cfg, runId);
    if (action.type === "end") return action.status;
    if (action.type === "wait") return "waiting";
    await stepExecute(server.deps, cfg, runId, action.stepId, action.attempt);
  }
  throw new Error("motor loop exceeded guard");
}

function makeCfg(overrides: Partial<ProcessExecutors> = {}): MotorConfig {
  const executors: ProcessExecutors = {
    mutate: {
      async apply(_tx, ctx) {
        if (ctx.target === "wiki_page") {
          return { output: { pageId: `pg_${ctx.stepId}`, version: 1 } };
        }
        if (ctx.target === "base_row") {
          return { output: { id: `row_${ctx.stepId}`, baseId: "base_1", tableId: "tbl_1" } };
        }
        if (ctx.target === "issue") {
          return { output: { id: `iss_${ctx.stepId}`, number: 1, title: "Tracked" } };
        }
        if (ctx.target === "calendar_event") {
          return { output: { id: `cal_${ctx.stepId}`, eventId: `cal_${ctx.stepId}` } };
        }
        return { output: { memoryId: `mem_${ctx.stepId}` } };
      },
    },
    connector: {
      async execute(ctx) {
        if (ctx.effect === "K0") {
          return { output: { messageId: "read_only_msg_1" }, risk: { readExternal: true, sources: ["crm"] } };
        }
        return { output: { externalId: `ext_${ctx.stepId}` } };
      },
    },
    queryBase: {
      async query() {
        return { output: { total: 1, rows: [{ id: "r1", secret: "private" }] } };
      },
    },
    ...overrides,
  };
  const effects: EffectPolicyPort = {
    async classify({ action }) {
      return action === "lookup" ? "K0" : "K2";
    },
    async approval() {
      return null;
    },
    async destinationAllowed() {
      return true;
    },
  };
  return { budget, stepsPerSector: 2, executors, effects };
}

async function latestRunEvent(workspaceId: string, runId: string, type: string) {
  const [row] = await server.deps.db
    .select()
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, workspaceId),
        eq(domainEvents.type, type),
        eq(domainEvents.subjectKind, "process_run"),
        eq(domainEvents.subjectId, runId),
      ),
    )
    .orderBy(desc(domainEvents.createdAt), desc(domainEvents.id))
    .limit(1);
  return row ?? null;
}

describe("process_artifacts, deliverables, and HTTP access", () => {
  test(
    "records durable artifacts across workspace/connector/decision steps, preserves untrusted, stays idempotent on replay, and enforces fail-closed GET /artifacts",
    async () => {
      const db = server.deps.db;
      const env = await seedActors();
      const cfg = makeCfg();

      const steps: ProcessStep[] = [
        {
          id: "write_wiki",
          title: "Write Wiki",
          kind: "mutate_workspace",
          config: { target: "wiki_page", operation: "create", input: { title: "Note", body: "Hi" } },
        },
        {
          id: "write_row",
          title: "Write Row",
          kind: "mutate_workspace",
          config: { target: "base_row", operation: "create", input: { baseId: "b1", props: {} } },
        },
        {
          id: "write_issue",
          title: "Write Issue",
          kind: "mutate_workspace",
          config: { target: "issue", operation: "update", input: { issueId: "iss_1", title: "Upd" } },
        },
        {
          id: "delete_issue",
          title: "Delete Issue",
          kind: "mutate_workspace",
          config: { target: "issue", operation: "delete", input: { issueId: "iss_del" } },
        },
        {
          id: "write_cal",
          title: "Write Calendar",
          kind: "mutate_workspace",
          config: { target: "calendar_event", operation: "create", input: { title: "Cal" } },
        },
        {
          id: "write_mem",
          title: "Write Memory",
          kind: "mutate_workspace",
          config: { target: "memory", operation: "create", input: { kind: "fact", text: "F" } },
        },
        {
          id: "crm_read",
          title: "CRM Read",
          kind: "connector_action",
          config: { service: "crm", action: "lookup", effect: "K0", input: {} },
        },
        {
          id: "crm_push",
          title: "CRM Push",
          kind: "connector_action",
          config: { service: "crm", action: "create_lead", effect: "K2", input: { name: "Ada" } },
        },
        {
          id: "ask_human",
          title: "Ask Human",
          kind: "wait_decision",
          config: { question: "Approve?", timeoutMs: 60_000 },
        },
      ];
      const edges = steps.slice(1).map((s, i) => ({ from: steps[i]?.id ?? "", to: s.id }));
      const spec: ProcessSpec = {
        version: 2,
        name: "Artifact pipeline",
        triggers: [{ kind: "manual" }],
        entry: steps[0]?.id,
        steps,
        edges,
        deliverables: [
          { key: "wiki_doc", kind: "wiki_page", title: "Summary Page", required: true },
          { key: "lead_row", kind: "base_row", title: "Lead Row", required: true },
          { key: "extra_row", kind: "base_row", title: "Second Row", required: true },
          { key: "crm_ext", kind: "external", title: "CRM Lead", required: false },
        ],
      };

      const processId = await createAndPublish(db, env.me, env.sectorId, spec);
      const runId = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId,
        trigger: "manual",
        input: {},
        startedBy: { type: "person", id: env.owner.id },
      });

      expect(await drive(cfg, runId)).toBe("waiting");
      const [dec] = await db
        .select()
        .from(decisionItems)
        .where(and(eq(decisionItems.workspaceId, env.ws), eq(decisionItems.processRunId, runId)));
      expect(dec).toBeDefined();
      await db
        .update(decisionItems)
        .set({ status: "resolved", resolution: { choice: "approve", note: null } })
        .where(eq(decisionItems.id, dec?.id ?? ""));

      expect(await drive(cfg, runId)).toBe("waiting");
      const [askDec] = await db
        .select()
        .from(decisionItems)
        .where(
          and(
            eq(decisionItems.workspaceId, env.ws),
            eq(decisionItems.processRunId, runId),
            eq(decisionItems.status, "pending"),
          ),
        );
      expect(askDec).toBeDefined();
      await db
        .update(decisionItems)
        .set({ status: "resolved", resolution: { choice: "approve", note: "ok" } })
        .where(eq(decisionItems.id, askDec?.id ?? ""));

      expect(await drive(cfg, runId)).toBe("succeeded");

      const artifacts = await listRunArtifacts(db, env.ws, runId);
      const byStep = Object.fromEntries(artifacts.map((a) => [a.stepId, a]));
      expect(artifacts).toHaveLength(5);
      expect(byStep.write_wiki).toMatchObject({
        artifactKind: "wiki_page",
        artifactId: "pg_write_wiki",
        untrusted: false,
      });
      expect(byStep.write_row).toMatchObject({
        artifactKind: "base_row",
        artifactId: "row_write_row",
        untrusted: false,
      });
      expect(byStep.write_issue).toMatchObject({
        artifactKind: "issue",
        artifactId: "iss_write_issue",
        untrusted: false,
      });
      expect(byStep.crm_push).toMatchObject({
        artifactKind: "external",
        artifactId: "ext_crm_push",
        untrusted: true,
      });
      expect(byStep.ask_human).toMatchObject({
        artifactKind: "decision",
        artifactId: askDec?.id,
        untrusted: true,
      });
      expect(byStep.delete_issue).toBeUndefined();
      expect(byStep.write_cal).toBeUndefined();
      expect(byStep.write_mem).toBeUndefined();
      expect(byStep.crm_read).toBeUndefined();

      await db
        .update(processRuns)
        .set({ status: "running", finishedAt: null })
        .where(eq(processRuns.id, runId));
      await db
        .update(processRunSteps)
        .set({ status: "pending", finishedAt: null })
        .where(and(eq(processRunSteps.runId, runId), eq(processRunSteps.stepId, "write_wiki")));
      expect(await stepExecute(server.deps, cfg, runId, "write_wiki", 1)).toBe("done");
      await db
        .update(processRunSteps)
        .set({ status: "pending", finishedAt: null })
        .where(and(eq(processRunSteps.runId, runId), eq(processRunSteps.stepId, "crm_push")));
      expect(await stepExecute(server.deps, cfg, runId, "crm_push", 1)).toBe("done");

      const runRow = (await db.select().from(processRuns).where(eq(processRuns.id, runId)))[0];
      if (!runRow) throw new Error("missing run");
      await recordStepArtifacts(db, {
        run: runRow,
        step: steps[0] as ProcessStep,
        output: { pageId: "pg_write_wiki" },
        untrusted: false,
        at: clock,
      });
      await db
        .update(processRuns)
        .set({ status: "succeeded", finishedAt: clock })
        .where(eq(processRuns.id, runId));

      const afterReplay = await listRunArtifacts(db, env.ws, runId);
      expect(afterReplay).toHaveLength(5);

      expect(runRow.output?.deliverables).toMatchObject({
        complete: false,
        producedCount: 3,
        requiredCount: 3,
        missingRequired: ["extra_row"],
      });
      expect(
        ((runRow.output?.artifacts as ProcessArtifactRef[] | undefined) ?? []).map((a) => a.artifactId),
      ).toEqual(artifacts.map((a) => a.artifactId));

      const completedEvt = await latestRunEvent(env.ws, runId, "process.run_completed");
      expect(completedEvt?.payload).toMatchObject({
        processRunId: runId,
        deliverables: {
          complete: false,
          producedCount: 3,
          requiredCount: 3,
          missingRequired: ["extra_row"],
        },
      });
      expect(((completedEvt?.payload.artifacts as ProcessArtifactRef[] | undefined) ?? []).length).toBe(5);

      const path = `${env.ws}/processes/${processId}/runs/${runId}/artifacts`;
      for (const allowed of [env.owner, env.lead, env.member]) {
        const res = await callApi(allowed.id, "GET", path);
        expect(res.status).toBe(200);
        expect(((res.json?.artifacts as ProcessArtifactRef[] | undefined) ?? []).map((a) => a.id)).toEqual(
          artifacts.map((a) => a.id),
        );
      }

      const runGet = await callApi(env.member.id, "GET", `${env.ws}/processes/${processId}/runs/${runId}`);
      expect(runGet.status).toBe(200);
      expect(
        (runGet.json?.run as { output?: { deliverables?: { missingRequired?: string[] } } })?.output
          ?.deliverables?.missingRequired ?? [],
      ).toEqual(["extra_row"]);

      expect((await callApi(env.outsider.id, "GET", path)).status).toBe(404);
      expect((await callApi(env.foreign.id, "GET", path)).status).toBe(404);
      expect(
        (
          await callApi(
            env.foreign.id,
            "GET",
            `${env.otherWs}/processes/${processId}/runs/${runId}/artifacts`,
          )
        ).status,
      ).toBe(404);
      expect(
        (await callApi(env.owner.id, "GET", `${env.ws}/processes/${processId}/runs/prun_missing/artifacts`))
          .status,
      ).toBe(404);
      const otherProcessId = await createAndPublish(db, env.me, env.sectorId, spec);
      expect(
        (await callApi(env.owner.id, "GET", `${env.ws}/processes/${otherProcessId}/runs/${runId}/artifacts`))
          .status,
      ).toBe(404);
      expect(
        (await callApi(env.owner.id, "GET", `${env.ws}/processes/${otherProcessId}/runs/${runId}`)).status,
      ).toBe(404);
      expect(
        (await callApi(env.outsider.id, "GET", `${env.ws}/processes/${processId}/runs/${runId}`)).status,
      ).toBe(404);
      expect(
        (await callApi(env.foreign.id, "GET", `${env.otherWs}/processes/${processId}/runs/${runId}`)).status,
      ).toBe(404);
      expect((await callApi(null, "GET", path)).status).toBe(401);
    },
    SERVER_TEST_MS,
  );

  test(
    "desk trigger marks all produced workspace artifacts untrusted: true and omits deliverables on deliverables: 'none'",
    async () => {
      const db = server.deps.db;
      const env = await seedActors();
      const cfg = makeCfg();
      const spec: ProcessSpec = {
        version: 2,
        name: "Desk untrusted writer",
        triggers: [{ kind: "desk" }],
        entry: "write_wiki",
        steps: [
          {
            id: "write_wiki",
            title: "Write Draft",
            kind: "mutate_workspace",
            config: { target: "wiki_page", operation: "create", input: { title: "Draft", body: "Lead" } },
          },
        ],
        edges: [],
        deliverables: "none",
        customerReturn: { kind: "none", reason: "internal_only" },
      };
      const processId = await createAndPublish(db, env.me, env.sectorId, spec);
      const runId = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId,
        trigger: "desk",
        input: { summary: "Customer note" },
        startedBy: { type: "person", id: env.owner.id },
      });

      expect(await drive(cfg, runId)).toBe("succeeded");
      const rows = await db
        .select()
        .from(processArtifacts)
        .where(and(eq(processArtifacts.workspaceId, env.ws), eq(processArtifacts.processRunId, runId)));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        artifactKind: "wiki_page",
        artifactId: "pg_write_wiki",
        untrusted: true,
      });

      const [run] = await db.select().from(processRuns).where(eq(processRuns.id, runId));
      expect(run?.output).not.toHaveProperty("deliverables");
      expect(run?.output?.customerReturn).toEqual({ kind: "none", reason: "internal_only" });
    },
    SERVER_TEST_MS,
  );

  test("summarizeDeliverables matches exact stepId key first and ignores v1 / none", () => {
    expect(summarizeDeliverables({ deliverables: undefined }, [])).toBeUndefined();
    expect(summarizeDeliverables({ deliverables: "none" }, [])).toBeUndefined();
    const mk = (id: string, stepId: string, artifactKind: ProcessArtifactRef["artifactKind"]) => ({
      id,
      artifactId: `target_${id}`,
      artifactKind,
      createdAt: clock.toISOString(),
      processRunId: "prun_1",
      sectorId: "sec_1",
      stepId,
      untrusted: false,
    });
    const summary = summarizeDeliverables(
      {
        deliverables: [
          { key: "draft_a", kind: "wiki_page", title: "A", required: true },
          { key: "draft_b", kind: "wiki_page", title: "B", required: true },
        ],
      },
      [mk("a1", "other_step", "wiki_page"), mk("a2", "draft_b", "wiki_page")],
    );
    expect(summary).toMatchObject({
      complete: true,
      producedCount: 2,
      requiredCount: 2,
      missingRequired: [],
    });
    expect(summary?.items.find((i) => i.key === "draft_b")?.artifacts.map((a) => a.id)).toEqual(["a2"]);
    expect(summary?.items.find((i) => i.key === "draft_a")?.artifacts.map((a) => a.id)).toEqual(["a1"]);
  });
});

describe("transactional customerReturn + Desk #542 integration", () => {
  async function setupDeskRun(spec: ProcessSpec, input: Record<string, unknown>) {
    const db = server.deps.db;
    const world = await deskWorld(server, model, { intake: true });
    const bridge = await world.bridgeRow();
    if (!bridge) throw new Error("missing bridge");
    const { cid } = await rawConversation(server, world, ["Need help"]);
    const me: WorkspaceMember = {
      workspaceId: world.workspaceId,
      userId: world.admin.user.id,
      role: "owner",
      handle: "admin",
    };
    const processId = await createAndPublish(db, me, world.sectorId, spec);
    const createdIntent = await db.transaction((tx) =>
      createDeskIntentInTx(tx as unknown as typeof db, {
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        bridgeId: world.bridgeId,
        conversationId: cid,
        turnId: null,
        processId,
        destinationEpoch: bridge.destinationEpoch,
        bindingRevision: bridge.version,
        summary: "Desk request",
        fields: {},
      }),
    );
    const runId = await insertRun(db, {
      workspaceId: world.workspaceId,
      sectorId: world.sectorId,
      processId,
      trigger: "desk",
      input: { conversationId: cid, bridgeId: world.bridgeId, intentId: createdIntent.id, ...input },
      startedBy: null,
    });
    const [intent] = await db
      .update(deskIntents)
      .set({ status: "started", processRunId: runId })
      .where(eq(deskIntents.id, createdIntent.id))
      .returning();
    if (!intent) throw new Error("missing intent");
    return { world, cid, processId, runId, intent };
  }

  function toBusEvent(row: typeof domainEvents.$inferSelect): BusEvent {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      sectorId: row.sectorId,
      type: row.type,
      subjectKind: row.subjectKind,
      subjectId: row.subjectId,
      actor: row.actor,
      untrusted: row.untrusted,
      source: row.source,
      payload: row.payload,
      occurredAt: row.occurredAt.toISOString(),
      attempt: 1,
      dedupeKey: row.dedupeKey,
    };
  }

  test(
    "resolves reply ValueBinding into process_runs.output and process.run_completed in the same TX and delivers via Desk #542",
    async () => {
      const db = server.deps.db;
      const spec: ProcessSpec = {
        version: 2,
        name: "Desk Reply",
        triggers: [{ kind: "desk" }],
        entry: "draft",
        steps: [
          {
            id: "draft",
            title: "Draft reply",
            kind: "deterministic_code",
            config: { source: JSON.stringify({ text: "Refund approved for #42" }) },
          },
          {
            id: "log_row",
            title: "Log row",
            kind: "mutate_workspace",
            context: { steps: ["draft"] },
            config: {
              target: "base_row",
              operation: "create",
              input: { baseId: "b1", props: { msg: { fromStep: "draft", path: "text" } } },
            },
          },
        ],
        edges: [{ from: "draft", to: "log_row" }],
        deliverables: [{ key: "log_row", kind: "base_row", title: "Log entry", required: true }],
        customerReturn: { kind: "reply", text: { fromStep: "draft", path: "text" } },
      };

      const { world, cid, runId } = await setupDeskRun(spec, { ticket: "42" });
      expect(await drive(makeCfg(), runId)).toBe("succeeded");

      const [run] = await db.select().from(processRuns).where(eq(processRuns.id, runId));
      expect(run?.status).toBe("succeeded");
      expect(run?.output?.customerReturn).toEqual({ kind: "reply", text: "Refund approved for #42" });
      expect(run?.output?.deliverables).toMatchObject({ complete: true, missingRequired: [] });
      expect(((run?.output?.artifacts as ProcessArtifactRef[] | undefined) ?? [])[0]).toMatchObject({
        artifactKind: "base_row",
        artifactId: "row_log_row",
        untrusted: true,
      });

      const evt = await latestRunEvent(world.workspaceId, runId, "process.run_completed");
      expect(evt).not.toBeNull();
      expect(evt?.payload.customerReturn).toEqual({ kind: "reply", text: "Refund approved for #42" });

      const dispatched: string[] = [];
      await handleDeskProcessRunTerminal(server.deps, toBusEvent(evt as typeof domainEvents.$inferSelect), {
        dispatch: async (_deps, messageId) => {
          dispatched.push(messageId);
          return true;
        },
      });
      expect(dispatched).toHaveLength(1);
      expect((await world.outbound(cid)).map((m) => m.body)).toEqual(["Refund approved for #42"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "keeps process_run succeeded with output.customerReturn and artifacts intact when Desk delivery requires approval, is denied, or fails dispatch",
    async () => {
      const db = server.deps.db;
      const privateSpec: ProcessSpec = {
        version: 2,
        name: "Private Lookup Reply",
        triggers: [{ kind: "desk" }],
        entry: "lookup",
        steps: [
          {
            id: "lookup",
            title: "Lookup",
            kind: "query_base",
            config: { baseId: "b_private" },
          },
          {
            id: "save_wiki",
            title: "Save",
            kind: "mutate_workspace",
            config: { target: "wiki_page", operation: "create", input: { title: "Audit", body: "X" } },
          },
          {
            id: "compose",
            title: "Compose",
            kind: "deterministic_code",
            config: { source: JSON.stringify({ msg: "Your status is active" }) },
          },
        ],
        edges: [
          { from: "lookup", to: "save_wiki" },
          { from: "save_wiki", to: "compose" },
        ],
        customerReturn: { kind: "reply", text: { fromStep: "compose", path: "msg" } },
      };

      const gated = await setupDeskRun(privateSpec, {});
      expect(await drive(makeCfg(), gated.runId)).toBe("succeeded");
      const [gatedRun] = await db.select().from(processRuns).where(eq(processRuns.id, gated.runId));
      const gatedRes = await executeDeskProcessCustomerReturn(server.deps, {
        intent: gated.intent,
        processRunId: gated.runId,
        output: gatedRun?.output,
      });
      expect(gatedRes).toMatchObject({
        kind: "reply",
        effect: { kind: "approval_required", reason: "rule_of_two" },
      });
      const [afterGated] = await db.select().from(processRuns).where(eq(processRuns.id, gated.runId));
      expect(afterGated?.status).toBe("succeeded");
      expect(afterGated?.output?.customerReturn).toEqual({ kind: "reply", text: "Your status is active" });
      expect(await listRunArtifacts(db, gated.world.workspaceId, gated.runId)).toHaveLength(1);

      const simpleReplySpec: ProcessSpec = {
        version: 2,
        name: "Simple Reply",
        triggers: [{ kind: "desk" }],
        entry: "compose",
        steps: [
          {
            id: "compose",
            title: "Compose",
            kind: "deterministic_code",
            config: { source: JSON.stringify({ msg: "Hello from process" }) },
          },
        ],
        edges: [],
        customerReturn: { kind: "reply", text: { fromStep: "compose", path: "msg" } },
      };

      const denied = await setupDeskRun(simpleReplySpec, {});
      expect(await drive(makeCfg(), denied.runId)).toBe("succeeded");
      await db
        .update(externalBridges)
        .set({ enabled: false })
        .where(eq(externalBridges.id, denied.world.bridgeId));
      const [deniedRun] = await db.select().from(processRuns).where(eq(processRuns.id, denied.runId));
      const deniedRes = await executeDeskProcessCustomerReturn(server.deps, {
        intent: denied.intent,
        processRunId: denied.runId,
        output: deniedRun?.output,
      });
      expect(deniedRes).toMatchObject({ kind: "reply", effect: { kind: "denied", reason: "bridge_paused" } });
      const [afterDenied] = await db.select().from(processRuns).where(eq(processRuns.id, denied.runId));
      expect(afterDenied?.status).toBe("succeeded");
      expect(afterDenied?.output?.customerReturn).toEqual({ kind: "reply", text: "Hello from process" });

      const brokenGateway = await setupDeskRun(simpleReplySpec, {});
      expect(await drive(makeCfg(), brokenGateway.runId)).toBe("succeeded");
      const [brokenRun] = await db.select().from(processRuns).where(eq(processRuns.id, brokenGateway.runId));
      await expect(
        executeDeskProcessCustomerReturn(
          server.deps,
          { intent: brokenGateway.intent, processRunId: brokenGateway.runId, output: brokenRun?.output },
          {
            dispatch: async () => {
              throw new Error("gateway 503");
            },
          },
        ),
      ).rejects.toThrow("gateway 503");
      const [afterGatewayFail] = await db
        .select()
        .from(processRuns)
        .where(eq(processRuns.id, brokenGateway.runId));
      expect(afterGatewayFail?.status).toBe("succeeded");
      expect(afterGatewayFail?.output?.customerReturn).toEqual({ kind: "reply", text: "Hello from process" });
    },
    SERVER_TEST_MS,
  );

  test(
    "handles customerReturn none and bound handoff through the authoritative process.run_completed event",
    async () => {
      const db = server.deps.db;
      const noneSpec: ProcessSpec = {
        version: 2,
        name: "Silent Desk",
        triggers: [{ kind: "desk" }],
        entry: "calc",
        steps: [{ id: "calc", title: "Calc", kind: "deterministic_code", config: { source: '{"ok":true}' } }],
        edges: [],
        customerReturn: { kind: "none", reason: "archived_request" },
      };
      const noneRun = await setupDeskRun(noneSpec, {});
      expect(await drive(makeCfg(), noneRun.runId)).toBe("succeeded");
      const noneEvt = await latestRunEvent(noneRun.world.workspaceId, noneRun.runId, "process.run_completed");
      expect(noneEvt?.payload.customerReturn).toEqual({ kind: "none", reason: "archived_request" });
      await handleDeskProcessRunTerminal(
        server.deps,
        toBusEvent(noneEvt as typeof domainEvents.$inferSelect),
      );
      expect(await noneRun.world.outbound(noneRun.cid)).toHaveLength(0);
      expect(await noneRun.world.events(DESK_PROCESS_CUSTOMER_RETURN_EVENT)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            subjectId: noneRun.cid,
            payload: expect.objectContaining({ outcome: "no_reply", reason: "archived_request" }),
          }),
        ]),
      );

      const handoffSpec: ProcessSpec = {
        version: 2,
        name: "Handoff Desk",
        triggers: [{ kind: "desk" }],
        entry: "triage",
        steps: [
          {
            id: "triage",
            title: "Triage",
            kind: "deterministic_code",
            config: { source: JSON.stringify({ why: "enterprise_contract" }) },
          },
        ],
        edges: [],
        customerReturn: {
          kind: "handoff",
          reason: { fromStep: "triage", path: "why" },
          summary: { fromInput: "note", default: "Needs specialist" },
        },
      };
      const handoffRun = await setupDeskRun(handoffSpec, { note: "VIP renewal" });
      expect(await drive(makeCfg(), handoffRun.runId)).toBe("succeeded");
      const [hRunRow] = await db.select().from(processRuns).where(eq(processRuns.id, handoffRun.runId));
      expect(hRunRow?.output?.customerReturn).toEqual({
        kind: "handoff",
        reason: "enterprise_contract",
        summary: "VIP renewal",
      });
      const hEvt = await latestRunEvent(
        handoffRun.world.workspaceId,
        handoffRun.runId,
        "process.run_completed",
      );
      expect(hEvt?.payload.customerReturn).toEqual({
        kind: "handoff",
        reason: "enterprise_contract",
        summary: "VIP renewal",
      });
      await handleDeskProcessRunTerminal(server.deps, toBusEvent(hEvt as typeof domainEvents.$inferSelect));
      expect(await handoffRun.world.outbound(handoffRun.cid)).toHaveLength(0);
      const decisions = await db
        .select()
        .from(decisionItems)
        .where(
          and(
            eq(decisionItems.workspaceId, handoffRun.world.workspaceId),
            eq(decisionItems.subjectId, handoffRun.cid),
          ),
        );
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({
        kind: "desk_handoff",
        status: "pending",
        summary: "VIP renewal",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "fails run with process.binding_error when customerReturn binding cannot resolve, emits run_failed, notifies Desk human, and keeps prior artifacts",
    async () => {
      const db = server.deps.db;
      const brokenSpec: ProcessSpec = {
        version: 2,
        name: "Broken Binding Return",
        triggers: [{ kind: "desk" }],
        entry: "write_wiki",
        steps: [
          {
            id: "write_wiki",
            title: "Write Wiki",
            kind: "mutate_workspace",
            config: { target: "wiki_page", operation: "create", input: { title: "Draft", body: "Text" } },
          },
          {
            id: "draft",
            title: "Draft",
            kind: "deterministic_code",
            config: { source: JSON.stringify({ otherField: "no reply field here" }) },
          },
        ],
        edges: [{ from: "write_wiki", to: "draft" }],
        customerReturn: { kind: "reply", text: { fromStep: "draft", path: "missingText" } },
      };

      const broken = await setupDeskRun(brokenSpec, {});
      expect(await drive(makeCfg(), broken.runId)).toBe("failed");

      const [run] = await db.select().from(processRuns).where(eq(processRuns.id, broken.runId));
      expect(run?.status).toBe("failed");
      expect(run?.errorCode).toBe("process.binding_error");
      expect(run?.output).not.toHaveProperty("customerReturn");
      expect(await listRunArtifacts(db, broken.world.workspaceId, broken.runId)).toHaveLength(1);

      expect(
        await latestRunEvent(broken.world.workspaceId, broken.runId, "process.run_completed"),
      ).toBeNull();
      const failedEvt = await latestRunEvent(broken.world.workspaceId, broken.runId, "process.run_failed");
      expect(failedEvt).not.toBeNull();

      await handleDeskProcessRunTerminal(
        server.deps,
        toBusEvent(failedEvt as typeof domainEvents.$inferSelect),
      );
      const [intent] = await db.select().from(deskIntents).where(eq(deskIntents.id, broken.intent.id));
      expect(intent?.status).toBe("failed");
      expect(intent?.errorCode).toBe("process.binding_error");
      const notices = await db
        .select()
        .from(notifications)
        .where(eq(notifications.workspaceId, broken.world.workspaceId));
      expect(notices.some((n) => n.source.conversationId === broken.cid)).toBe(true);
    },
    SERVER_TEST_MS,
  );
});

describe("R1 review regressions", () => {
  test(
    "propagates cumulative Flag A untrusted provenance onto process.run_completed and leaves clean manual runs trusted",
    async () => {
      const db = server.deps.db;
      const env = await seedActors();
      const cfg = makeCfg();

      const deskSpec: ProcessSpec = {
        version: 2,
        name: "Zero-artifact desk reply",
        triggers: [{ kind: "desk" }],
        entry: "draft",
        steps: [
          {
            id: "draft",
            title: "Draft",
            kind: "deterministic_code",
            config: { source: JSON.stringify({ msg: "ok" }) },
          },
        ],
        edges: [],
        deliverables: "none",
        customerReturn: { kind: "reply", text: { fromInput: "customerText" } },
      };
      const deskProc = await createAndPublish(db, env.me, env.sectorId, deskSpec);
      const deskRun = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: deskProc,
        trigger: "desk",
        input: { customerText: "Untrusted customer payload" },
      });
      expect(await drive(cfg, deskRun)).toBe("succeeded");
      expect(await listRunArtifacts(db, env.ws, deskRun)).toHaveLength(0);
      expect((await latestRunEvent(env.ws, deskRun, "process.run_completed"))?.untrusted).toBe(true);

      const manualSpec: ProcessSpec = {
        version: 2,
        name: "Clean manual run",
        triggers: [{ kind: "manual" }],
        entry: "calc",
        steps: [
          {
            id: "calc",
            title: "Calc",
            kind: "deterministic_code",
            config: { source: JSON.stringify({ ok: true }) },
          },
        ],
        edges: [],
      };
      const manualProc = await createAndPublish(db, env.me, env.sectorId, manualSpec);
      const manualRun = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: manualProc,
        trigger: "manual",
        input: {},
        startedBy: { type: "person", id: env.owner.id },
      });
      expect(await drive(cfg, manualRun)).toBe("succeeded");
      expect((await latestRunEvent(env.ws, manualRun, "process.run_completed"))?.untrusted).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "prevents artifact commits after delayed connector failure, canceled writeSuccess, and canceled settleWait",
    async () => {
      const db = server.deps.db;
      const env = await seedActors();
      const lateSpec: ProcessSpec = {
        version: 2,
        name: "Late connector",
        triggers: [{ kind: "manual" }],
        entry: "crm_late",
        steps: [
          {
            id: "crm_late",
            title: "CRM Late",
            kind: "connector_action",
            config: { service: "crm", action: "create_lead", effect: "K2", input: {} },
          },
        ],
        edges: [],
      };
      const lateProc = await createAndPublish(db, env.me, env.sectorId, lateSpec);
      const lateRun = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: lateProc,
        trigger: "manual",
        input: {},
        startedBy: { type: "person", id: env.owner.id },
      });
      const lateCfg = makeCfg({
        connector: {
          async execute() {
            await db
              .update(processRunSteps)
              .set({ status: "failed", output: { errorCode: "process.effect_unknown", retryable: false } })
              .where(and(eq(processRunSteps.runId, lateRun), eq(processRunSteps.stepId, "crm_late")));
            await db
              .update(processRuns)
              .set({ status: "failed", errorCode: "process.effect_unknown", finishedAt: clock })
              .where(eq(processRuns.id, lateRun));
            return { output: { externalId: "ext_late" } };
          },
        },
      });
      expect(await drive(lateCfg, lateRun)).toBe("failed");
      const [ek] = await db
        .select()
        .from(effectKeys)
        .where(eq(effectKeys.key, `process:${lateRun}:crm_late`));
      expect(ek?.status).toBe("done");
      const [lateStep] = await db
        .select()
        .from(processRunSteps)
        .where(and(eq(processRunSteps.runId, lateRun), eq(processRunSteps.stepId, "crm_late")));
      expect(lateStep?.status).toBe("failed");
      const [lateRunRow] = await db.select().from(processRuns).where(eq(processRuns.id, lateRun));
      expect(lateRunRow?.status).toBe("failed");
      expect(await listRunArtifacts(db, env.ws, lateRun)).toHaveLength(0);

      const waitSpec: ProcessSpec = {
        version: 2,
        name: "Canceled wait",
        triggers: [{ kind: "manual" }],
        entry: "ask",
        steps: [
          {
            id: "ask",
            title: "Ask",
            kind: "wait_decision",
            config: { question: "Go?", timeoutMs: 60_000 },
          },
        ],
        edges: [],
      };
      const waitProc = await createAndPublish(db, env.me, env.sectorId, waitSpec);
      const waitRun = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: waitProc,
        trigger: "manual",
        input: {},
        startedBy: { type: "person", id: env.owner.id },
      });
      const cfg = makeCfg();
      expect(await drive(cfg, waitRun)).toBe("waiting");
      const [waitDec] = await db
        .select()
        .from(decisionItems)
        .where(and(eq(decisionItems.workspaceId, env.ws), eq(decisionItems.processRunId, waitRun)));
      await db
        .update(decisionItems)
        .set({ status: "resolved", resolution: { choice: "approve", note: null } })
        .where(eq(decisionItems.id, waitDec?.id ?? ""));
      await db
        .update(processRuns)
        .set({ status: "canceled", finishedAt: clock })
        .where(eq(processRuns.id, waitRun));
      const [canceledRunRow] = await db.select().from(processRuns).where(eq(processRuns.id, waitRun));
      const [waitStepRow] = await db
        .select()
        .from(processRunSteps)
        .where(and(eq(processRunSteps.runId, waitRun), eq(processRunSteps.stepId, "ask")));
      if (!canceledRunRow || !waitStepRow) throw new Error("missing canceled wait rows");
      await settleWait(server.deps, cfg, canceledRunRow, waitSpec, waitStepRow);
      expect(await listRunArtifacts(db, env.ws, waitRun)).toHaveLength(0);
      expect(
        await db.transaction((tx) =>
          writeSuccess(tx, server.deps, canceledRunRow, waitStepRow, { output: {} }),
        ),
      ).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "excludes server-classified K0 connector declared as K2 and persists external-read untrusted provenance on initial execution and replay",
    async () => {
      const db = server.deps.db;
      const env = await seedActors();
      const spec: ProcessSpec = {
        version: 2,
        name: "Connector classification",
        triggers: [{ kind: "manual" }],
        entry: "misdeclared_read",
        steps: [
          {
            id: "misdeclared_read",
            title: "Lookup",
            kind: "connector_action",
            config: { service: "crm", action: "lookup", effect: "K2", input: {} },
          },
          {
            id: "write_tainted",
            title: "Write Tainted",
            kind: "connector_action",
            config: { service: "crm", action: "create_lead", effect: "K2", input: { name: "Bob" } },
          },
        ],
        edges: [{ from: "misdeclared_read", to: "write_tainted" }],
        deliverables: [{ key: "misdeclared_read", kind: "external", title: "Read Ext", required: true }],
      };
      const cfg = makeCfg({
        connector: {
          async execute(ctx) {
            if (ctx.action === "lookup") {
              return { output: { messageId: "read_1" } };
            }
            return { output: { externalId: "ext_r" }, risk: { readExternal: true, sources: ["crm"] } };
          },
        },
      });
      const proc = await createAndPublish(db, env.me, env.sectorId, spec);
      const runId = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: proc,
        trigger: "manual",
        input: {},
        startedBy: { type: "person", id: env.owner.id },
      });
      expect(await drive(cfg, runId)).toBe("succeeded");

      const first = await listRunArtifacts(db, env.ws, runId);
      expect(
        first.map((a) => ({ stepId: a.stepId, artifactId: a.artifactId, untrusted: a.untrusted })),
      ).toEqual([{ stepId: "write_tainted", artifactId: "ext_r", untrusted: true }]);

      const readOnlySpec: ProcessSpec = {
        ...spec,
        name: "Read only deliverable check",
        steps: [spec.steps[0] as ProcessStep],
        edges: [],
      };
      const readProc = await createAndPublish(db, env.me, env.sectorId, readOnlySpec);
      const readRun = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: readProc,
        trigger: "manual",
        input: {},
        startedBy: { type: "person", id: env.owner.id },
      });
      expect(await drive(cfg, readRun)).toBe("succeeded");
      expect(await listRunArtifacts(db, env.ws, readRun)).toHaveLength(0);
      const [readRunRow] = await db.select().from(processRuns).where(eq(processRuns.id, readRun));
      expect(readRunRow?.output?.deliverables).toMatchObject({
        complete: false,
        producedCount: 0,
        requiredCount: 1,
        missingRequired: ["misdeclared_read"],
      });

      const replaySpec: ProcessSpec = {
        version: 2,
        name: "Replay risk connector",
        triggers: [{ kind: "manual" }],
        entry: "write_tainted",
        steps: [spec.steps[1] as ProcessStep],
        edges: [],
      };
      const replayProc = await createAndPublish(db, env.me, env.sectorId, replaySpec);
      const replayRun = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: replayProc,
        trigger: "manual",
        input: {},
        startedBy: { type: "person", id: env.owner.id },
      });
      expect(await drive(cfg, replayRun)).toBe("succeeded");
      expect((await listRunArtifacts(db, env.ws, replayRun))[0]).toMatchObject({
        artifactId: "ext_r",
        untrusted: true,
      });
      await db
        .delete(processArtifacts)
        .where(and(eq(processArtifacts.workspaceId, env.ws), eq(processArtifacts.processRunId, replayRun)));
      await db
        .update(processRuns)
        .set({ status: "running", finishedAt: null })
        .where(eq(processRuns.id, replayRun));
      await db
        .update(processRunSteps)
        .set({ status: "pending", finishedAt: null })
        .where(and(eq(processRunSteps.runId, replayRun), eq(processRunSteps.stepId, "write_tainted")));
      expect(await stepExecute(server.deps, cfg, replayRun, "write_tainted", 1)).toBe("done");
      expect((await listRunArtifacts(db, env.ws, replayRun))[0]).toMatchObject({
        artifactId: "ext_r",
        untrusted: true,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "enforces destinationId for exact-key and fallback base_row deliverable matching",
    async () => {
      const mk = (id: string, stepId: string): ProcessArtifactRef => ({
        id,
        artifactId: `row_${id}`,
        artifactKind: "base_row",
        createdAt: clock.toISOString(),
        processRunId: "prun_1",
        sectorId: "sec_1",
        stepId,
        untrusted: false,
      });
      const details = new Map([
        ["row_exact", { output: { id: "row_1", baseId: "base_1", tableId: "tbl_1" } }],
        ["row_fallback", { output: { id: "row_2", baseId: "base_1", tableId: "tbl_1" } }],
        ["row_target", { output: { id: "row_3", baseId: "base_2", tableId: "tbl_2" } }],
      ]);

      const mismatched = summarizeDeliverables(
        {
          deliverables: [
            {
              key: "row_exact",
              kind: "base_row",
              title: "Target Base",
              destinationId: "base_2",
              required: true,
            },
          ],
        },
        [mk("a1", "row_exact"), mk("a2", "row_fallback")],
        details,
      );
      expect(mismatched).toMatchObject({
        complete: false,
        producedCount: 0,
        requiredCount: 1,
        missingRequired: ["row_exact"],
      });

      const matched = summarizeDeliverables(
        {
          deliverables: [
            {
              key: "row_exact",
              kind: "base_row",
              title: "Target Base",
              destinationId: "base_2",
              required: true,
            },
          ],
        },
        [mk("a1", "row_exact"), mk("a3", "row_target")],
        details,
      );
      expect(matched).toMatchObject({
        complete: true,
        producedCount: 1,
        requiredCount: 1,
        missingRequired: [],
      });
      expect(matched?.items[0]?.artifacts.map((a) => a.id)).toEqual(["a3"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "rejects oversized artifact IDs, records deterministic staged runner artifacts across replay, and truncates runCompletedEventExtras above 50",
    async () => {
      const db = server.deps.db;
      const env = await seedActors();
      const oversizedProc = await createAndPublish(db, env.me, env.sectorId, {
        version: 2,
        name: "Oversized ID",
        triggers: [{ kind: "manual" }],
        entry: "w",
        steps: [
          {
            id: "w",
            title: "Write",
            kind: "mutate_workspace",
            config: { target: "wiki_page", operation: "create", input: {} },
          },
        ],
        edges: [],
      });
      const oversizedRun = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: oversizedProc,
        trigger: "manual",
        input: {},
      });
      const [oversizedRow] = await db.select().from(processRuns).where(eq(processRuns.id, oversizedRun));
      if (!oversizedRow) throw new Error("missing run");
      await recordStepArtifacts(db, {
        run: oversizedRow,
        step: {
          id: "w",
          kind: "mutate_workspace",
          config: { target: "wiki_page", operation: "create", input: {} },
        },
        output: { pageId: "x".repeat(513) },
        untrusted: false,
        at: clock,
      });
      expect(await listRunArtifacts(db, env.ws, oversizedRun)).toHaveLength(0);

      const runnerId = `rnr_${newId("t").slice(-6).toLowerCase()}`;
      await db.insert(runners).values({
        id: runnerId,
        workspaceId: env.ws,
        name: "Runner",
        tokenHash: sha256Hex(runnerId),
        storeKey: `store_${runnerId}`,
        pairedByUserId: env.owner.id,
      });
      await db.insert(sectorGrants).values({
        id: newId("sgr"),
        workspaceId: env.ws,
        sectorId: env.sectorId,
        resourceKind: "runner",
        resourceId: runnerId,
        mode: "write",
      });
      const pin: StagingPin = {
        runnerId,
        folder: "/srv/app",
        stagingId: "staging-Ab12Cd",
        diffSha256: sha256Hex("+hello"),
        manifest: [
          {
            path: "a.txt",
            change: "added",
            baseSha256: null,
            stagedSha256: sha256Hex("hello"),
            size: 5,
          },
        ],
      };
      const runnerPort: RunnerPort = {
        async check() {
          return { name: "c", outcome: "passed", exitCode: 0, durationMs: 1 };
        },
        async stage() {
          return { pin, diff: "+hello", truncated: false };
        },
        async diff() {
          return { pin, diff: "+hello", truncated: false };
        },
        async promote() {
          return { status: "promoted", promoted: ["a.txt"], rolledBack: [], conflicts: [] };
        },
        async discard() {},
      };
      const stagedSpec: ProcessSpec = {
        version: 2,
        name: "Staged runner",
        triggers: [{ kind: "manual" }],
        entry: "edit",
        steps: [
          {
            id: "edit",
            title: "Edit",
            kind: "connector_action",
            config: {
              service: `runner:${runnerId}`,
              action: "write_files",
              effect: "K2",
              input: { folder: "/srv/app", files: [{ path: "a.txt", content: "hello" }] },
            },
          },
        ],
        edges: [],
      };
      const stagedCfg = makeCfg({ runner: runnerPort });
      const stagedProc = await createAndPublish(db, env.me, env.sectorId, stagedSpec);
      const stagedRun = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: stagedProc,
        trigger: "manual",
        input: {},
        startedBy: { type: "person", id: env.owner.id },
      });
      expect(await drive(stagedCfg, stagedRun)).toBe("waiting");
      const [sDec] = await db
        .select()
        .from(decisionItems)
        .where(and(eq(decisionItems.workspaceId, env.ws), eq(decisionItems.processRunId, stagedRun)));
      await db
        .update(decisionItems)
        .set({ status: "resolved", resolution: { choice: "approve", note: null } })
        .where(eq(decisionItems.id, sDec?.id ?? ""));
      expect(await drive(stagedCfg, stagedRun)).toBe("succeeded");
      const expectedArtifactId = `runner:${runnerId}:staging-Ab12Cd`;
      expect(
        (await listRunArtifacts(db, env.ws, stagedRun)).map((a) => [a.artifactKind, a.artifactId]),
      ).toEqual([["external", expectedArtifactId]]);
      await db
        .update(processRuns)
        .set({ status: "running", finishedAt: null })
        .where(eq(processRuns.id, stagedRun));
      await db
        .update(processRunSteps)
        .set({ status: "pending", finishedAt: null })
        .where(and(eq(processRunSteps.runId, stagedRun), eq(processRunSteps.stepId, "edit")));
      expect(await stepExecute(server.deps, stagedCfg, stagedRun, "edit", 1)).toBe("done");
      expect(
        (await listRunArtifacts(db, env.ws, stagedRun)).map((a) => [a.artifactKind, a.artifactId]),
      ).toEqual([["external", expectedArtifactId]]);

      const many = Array.from(
        { length: 55 },
        (_, i): ProcessArtifactRef => ({
          id: `part_${i}`,
          artifactId: `id_${i}`,
          artifactKind: "wiki_page",
          createdAt: clock.toISOString(),
          processRunId: "prun_1",
          sectorId: "sec_1",
          stepId: "s1",
          untrusted: false,
        }),
      );
      const extras = runCompletedEventExtras({ artifacts: many });
      expect((extras.artifacts as ProcessArtifactRef[]).length).toBe(50);
      expect(extras.artifactsCount).toBe(55);
    },
    SERVER_TEST_MS,
  );

  test(
    "retains untrusted completion provenance after non-plugin K0 grant removal and when extra.untrusted is false",
    async () => {
      const db = server.deps.db;
      const env = await seedActors();
      const spec: ProcessSpec = {
        version: 2,
        name: "Non-plugin K0 Read",
        triggers: [{ kind: "manual" }],
        entry: "read_ext",
        steps: [
          {
            id: "read_ext",
            title: "Read external",
            kind: "connector_action",
            config: { service: "crm", action: "lookup", effect: "K0", input: {} },
          },
        ],
        edges: [],
        customerReturn: { kind: "reply", text: { fromStep: "read_ext", path: "body" } },
      };
      const procId = await createAndPublish(db, env.me, env.sectorId, spec);
      const runId = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: procId,
        trigger: "manual",
        input: {},
        startedBy: { type: "person", id: env.owner.id },
      });
      const cfg = makeCfg({
        connector: {
          async execute() {
            return { output: { body: "External payload without explicit risk" } };
          },
        },
      });
      const a1 = await stepNext(server.deps, cfg, runId);
      expect(a1.type).toBe("exec");
      if (a1.type !== "exec") throw new Error("expected exec");
      expect(await stepExecute(server.deps, cfg, runId, a1.stepId, a1.attempt)).toBe("done");

      const cfgWithoutClassify: MotorConfig = { ...cfg, effects: undefined };
      const a2 = await stepNext(server.deps, cfgWithoutClassify, runId);
      expect(a2).toEqual({ type: "end", status: "succeeded" });
      const evt = await latestRunEvent(env.ws, runId, "process.run_completed");
      expect(evt?.untrusted).toBe(true);
      expect(evt?.payload.customerReturn).toEqual({
        kind: "reply",
        text: "External payload without explicit risk",
      });

      const directSpec: ProcessSpec = {
        version: 2,
        name: "Direct Finish",
        triggers: [{ kind: "manual" }],
        entry: "calc",
        steps: [{ id: "calc", title: "Calc", kind: "deterministic_code", config: { source: '{"ok":true}' } }],
        edges: [],
      };
      const directProc = await createAndPublish(db, env.me, env.sectorId, directSpec);
      const directRunId = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: directProc,
        trigger: "manual",
        input: {},
        startedBy: { type: "person", id: env.owner.id },
      });
      const [directRun] = await db.select().from(processRuns).where(eq(processRuns.id, directRunId));
      if (!directRun) throw new Error("missing direct run");
      await recordStepArtifacts(db, {
        run: directRun,
        step: { id: "s1", kind: "mutate_workspace", config: { target: "wiki_page", operation: "create" } },
        output: { pageId: "pg_untrusted" },
        untrusted: true,
        at: clock,
      });
      await finishRun(server.deps, directRun, "succeeded", {
        output: { steps: { calc: { ok: true } } },
        spec: directSpec,
        untrusted: false,
      });
      const directEvt = await latestRunEvent(env.ws, directRunId, "process.run_completed");
      expect(directEvt?.untrusted).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test("summarizeDeliverables allocates fallback artifacts using destination-aware bipartite matching", () => {
    const mk = (id: string, stepId: string): ProcessArtifactRef => ({
      id,
      artifactId: `row_${id}`,
      artifactKind: "base_row",
      createdAt: clock.toISOString(),
      processRunId: "prun_1",
      sectorId: "sec_1",
      stepId,
      untrusted: false,
    });
    const details = new Map([
      ["s_base1", { output: { id: "row_a1", baseId: "base_1" } }],
      ["s_base2", { output: { id: "row_a2", baseId: "base_2" } }],
    ]);
    const bothRequired = summarizeDeliverables(
      {
        deliverables: [
          { key: "any_row", kind: "base_row", title: "Any Row", required: true },
          {
            key: "target_row",
            kind: "base_row",
            title: "Base 1 Row",
            destinationId: "base_1",
            required: true,
          },
        ],
      },
      [mk("a1", "s_base1"), mk("a2", "s_base2")],
      details,
    );
    expect(bothRequired).toMatchObject({
      complete: true,
      producedCount: 2,
      requiredCount: 2,
      missingRequired: [],
    });
    expect(bothRequired?.items.find((i) => i.key === "target_row")?.artifacts.map((a) => a.id)).toEqual([
      "a1",
    ]);
    expect(bothRequired?.items.find((i) => i.key === "any_row")?.artifacts.map((a) => a.id)).toEqual(["a2"]);

    const requiredOverOptional = summarizeDeliverables(
      {
        deliverables: [
          { key: "opt_any", kind: "base_row", title: "Optional Any", required: false },
          {
            key: "req_base1",
            kind: "base_row",
            title: "Required Base 1",
            destinationId: "base_1",
            required: true,
          },
        ],
      },
      [mk("a1", "s_base1")],
      details,
    );
    expect(requiredOverOptional).toMatchObject({
      complete: true,
      producedCount: 1,
      requiredCount: 1,
      missingRequired: [],
    });
    expect(
      requiredOverOptional?.items.find((i) => i.key === "req_base1")?.artifacts.map((a) => a.id),
    ).toEqual(["a1"]);
  });

  test(
    "browserSignals delivers metadata-only process.run_updated for untrusted completions while dropping untrusted premise events and routine triggers",
    async () => {
      const db = server.deps.db;
      const env = await seedActors();
      const spec: ProcessSpec = {
        version: 2,
        name: "Desk Realtime",
        triggers: [{ kind: "desk" }],
        entry: "calc",
        steps: [
          { id: "calc", title: "Calc", kind: "deterministic_code", config: { source: '{"msg":"secret"}' } },
        ],
        edges: [],
        customerReturn: { kind: "reply", text: { fromStep: "calc", path: "msg" } },
      };
      const procId = await createAndPublish(db, env.me, env.sectorId, spec);
      const runId = await insertRun(db, {
        workspaceId: env.ws,
        sectorId: env.sectorId,
        processId: procId,
        trigger: "desk",
        input: {},
        startedBy: null,
      });
      expect(await drive(makeCfg(), runId)).toBe("succeeded");
      const evt = await latestRunEvent(env.ws, runId, "process.run_completed");
      expect(evt?.untrusted).toBe(true);
      const busEvent: BusEvent = {
        id: evt?.id ?? "",
        workspaceId: env.ws,
        sectorId: env.sectorId,
        type: "process.run_completed",
        subjectKind: "process_run",
        subjectId: runId,
        actor: null,
        untrusted: true,
        source: null,
        payload: {
          ...(evt?.payload ?? {}),
          processId: "spoofed_proc",
          status: "spoofed_status",
        },
        occurredAt: clock.toISOString(),
        attempt: 1,
        dedupeKey: evt?.dedupeKey ?? null,
      };
      const delivered: unknown[] = [];
      const signalDeps = {
        ...server.deps,
        hub: {
          toUser(_wsId: string, _userId: string, frame: unknown) {
            delivered.push(frame);
          },
          toWorkspace(_wsId: string, frame: unknown) {
            delivered.push(frame);
          },
        },
      } as unknown as AppDeps;
      const sub = browserSignals(signalDeps);
      expect(takes(sub, busEvent)).toBe(true);
      expect(
        takes(
          processEventWaits(null as never, () => db),
          busEvent,
        ),
      ).toBe(false);
      await sub.handle(busEvent);
      expect(delivered.length).toBeGreaterThan(0);
      for (const frame of delivered) {
        expect(frame).toEqual({
          type: "process.run_updated",
          processId: procId,
          runId,
          sectorId: env.sectorId,
          status: "succeeded",
        });
      }

      const beforePremise = delivered.length;
      await sub.handle({
        ...busEvent,
        type: "knowledge.premise_challenged",
        subjectKind: "knowledge_watcher",
        subjectId: "w_untrusted",
        payload: { watcherId: "w_untrusted", pageId: "pg_1" },
      });
      expect(delivered.length).toBe(beforePremise);
    },
    SERVER_TEST_MS,
  );
});
