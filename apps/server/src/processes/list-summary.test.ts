import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { Hono } from "hono";
import type { AppDeps, AppEnv } from "../context";
import { errorBody, HttpError } from "../http";
import { createWorkspace, joinWorkspace } from "../members";
import { registerProcesses } from "../routes/processes";
import { registerWorkspaceScope } from "../workspace-scope";
import { listProcesses, specHash } from "./service";

let opened: OpenDb;
let app: Hono<AppEnv>;
let queryCount = 0;

const ana = { id: "u_ana", name: "Ana" };
const lia = { id: "u_lia", name: "Lia" };
const bia = { id: "u_bia", name: "Bia" };
const rui = { id: "u_rui", name: "Rui" };
const caio = { id: "u_caio", name: "Caio" };

let ws = "";
let otherWs = "";
const secSales = "sec_sales";
const secOps = "sec_ops";
const secOther = "sec_other";

const NOW = new Date("2026-12-20T12:00:00.000Z");
const SEVEN_DAYS_MS = 7 * 86_400_000;
const atOffset = (ms: number) => new Date(NOW.getTime() + ms);

const makeSpec = (name: string, triggers: Record<string, unknown>[]) => ({
  version: 1,
  name,
  triggers,
  entry: "calc",
  steps: [{ id: "calc", title: "Calc", kind: "deterministic_code", config: { source: "{}" } }],
  edges: [],
});

async function call(user: { id: string }, path: string) {
  const res = await app.request(`/api/v1/workspaces/${path}`, {
    method: "GET",
    headers: { "x-user": user.id },
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Record<string, unknown> };
}

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  const { db } = opened;

  const client = (db as unknown as { $client?: { query?: (...args: unknown[]) => unknown } }).$client;
  if (client?.query) {
    const original = client.query.bind(client);
    client.query = (...args: unknown[]) => {
      queryCount++;
      return original(...args);
    };
  }

  await db
    .insert(schema.users)
    .values([ana, lia, bia, rui, caio].map((u) => ({ ...u, email: `${u.id}@example.com` })));
  ws = (await createWorkspace(db, { name: "Shop", context: "", user: ana })).workspaceId;
  otherWs = (await createWorkspace(db, { name: "Other", context: "", user: caio })).workspaceId;
  for (const u of [lia, bia, rui]) {
    await joinWorkspace(db, { workspaceId: ws, userId: u.id, name: u.name, role: "member" });
  }
  await db.insert(schema.sectors).values([
    { id: secSales, workspaceId: ws, name: "Sales", slug: "sales" },
    { id: secOps, workspaceId: ws, name: "Ops", slug: "ops" },
    { id: secOther, workspaceId: otherWs, name: "Other", slug: "other" },
  ]);
  await db.insert(schema.sectorMembers).values([
    { workspaceId: ws, sectorId: secSales, userId: lia.id, role: "lead" },
    { workspaceId: ws, sectorId: secSales, userId: bia.id, role: "member" },
  ]);

  const specV1 = makeSpec("Alpha", [{ kind: "manual" }]);
  const specV2 = makeSpec("Alpha", [{ kind: "manual" }, { kind: "event", event: "issue.created" }]);
  const specDryOnly = makeSpec("Beta", [{ kind: "routine" }]);
  const specPaused = makeSpec("Epsilon", [{ kind: "event", event: "order.paid" }]);
  const specOps = makeSpec("Gamma", [{ kind: "manual" }]);
  const specOther = makeSpec("Zeta", [{ kind: "manual" }]);

  await db.insert(schema.processes).values([
    {
      id: "prc_alpha",
      workspaceId: ws,
      sectorId: secSales,
      name: "Alpha",
      status: "active",
      version: 2,
      draftSpec: makeSpec("Alpha Draft", [{ kind: "routine" }]),
      createdBy: lia.id,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: "prc_beta",
      workspaceId: ws,
      sectorId: secSales,
      name: "Beta",
      status: "active",
      version: 1,
      draftSpec: null,
      createdBy: lia.id,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: "prc_draft",
      workspaceId: ws,
      sectorId: secSales,
      name: "Delta",
      status: "draft",
      version: null,
      draftSpec: makeSpec("Delta", [{ kind: "manual" }]),
      createdBy: lia.id,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: "prc_paused",
      workspaceId: ws,
      sectorId: secSales,
      name: "Epsilon",
      status: "paused",
      pausedReason: "Maintenance",
      version: 1,
      draftSpec: null,
      createdBy: lia.id,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: "prc_archived",
      workspaceId: ws,
      sectorId: secSales,
      name: "Omega",
      status: "archived",
      version: 1,
      draftSpec: null,
      createdBy: lia.id,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: "prc_ops",
      workspaceId: ws,
      sectorId: secOps,
      name: "Gamma",
      status: "active",
      version: 1,
      draftSpec: null,
      createdBy: ana.id,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: "prc_other_ws",
      workspaceId: otherWs,
      sectorId: secOther,
      name: "Zeta",
      status: "active",
      version: 1,
      draftSpec: null,
      createdBy: caio.id,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ]);

  await db.insert(schema.processVersions).values([
    {
      id: "prv_alpha_1",
      workspaceId: ws,
      processId: "prc_alpha",
      n: 1,
      spec: specV1,
      specHash: specHash(specV1),
      author: { type: "person", id: lia.id },
      createdAt: NOW,
    },
    {
      id: "prv_alpha_2",
      workspaceId: ws,
      processId: "prc_alpha",
      n: 2,
      spec: specV2,
      specHash: specHash(specV2),
      author: { type: "person", id: lia.id },
      createdAt: NOW,
    },
    {
      id: "prv_beta_1",
      workspaceId: ws,
      processId: "prc_beta",
      n: 1,
      spec: specDryOnly,
      specHash: specHash(specDryOnly),
      author: { type: "person", id: lia.id },
      createdAt: NOW,
    },
    {
      id: "prv_paused_1",
      workspaceId: ws,
      processId: "prc_paused",
      n: 1,
      spec: specPaused,
      specHash: specHash(specPaused),
      author: { type: "person", id: lia.id },
      createdAt: NOW,
    },
    {
      id: "prv_archived_1",
      workspaceId: ws,
      processId: "prc_archived",
      n: 1,
      spec: specV1,
      specHash: specHash(specV1),
      author: { type: "person", id: lia.id },
      createdAt: NOW,
    },
    {
      id: "prv_ops_1",
      workspaceId: ws,
      processId: "prc_ops",
      n: 1,
      spec: specOps,
      specHash: specHash(specOps),
      author: { type: "person", id: ana.id },
      createdAt: NOW,
    },
    {
      id: "prv_other_1",
      workspaceId: otherWs,
      processId: "prc_other_ws",
      n: 1,
      spec: specOther,
      specHash: specHash(specOther),
      author: { type: "person", id: caio.id },
      createdAt: NOW,
    },
  ]);

  const tieAt = atOffset(-60_000);
  await db.insert(schema.processRuns).values([
    {
      id: "run_alpha_dry_newest",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_alpha",
      version: 2,
      status: "succeeded",
      mode: "dry_run",
      trigger: "manual",
      createdAt: atOffset(-1_000),
      finishedAt: atOffset(-500),
    },
    {
      id: "run_alpha_dry_decision",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_alpha",
      version: 2,
      status: "waiting",
      mode: "dry_run",
      trigger: "manual",
      wait: { kind: "decision", decisionItemId: "dec_dry", stepId: "approve", until: null },
      createdAt: atOffset(-2_000),
    },
    {
      id: "run_alpha_dry_fail",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_alpha",
      version: 2,
      status: "failed",
      mode: "dry_run",
      trigger: "manual",
      createdAt: atOffset(-3_000),
      finishedAt: atOffset(-2_500),
    },
    {
      id: "run_alpha_tie_a",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_alpha",
      version: 2,
      status: "failed",
      mode: "live",
      trigger: "manual",
      createdAt: tieAt,
      finishedAt: null,
    },
    {
      id: "run_alpha_tie_b",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_alpha",
      version: 2,
      status: "succeeded",
      mode: "live",
      trigger: "manual",
      createdAt: tieAt,
      finishedAt: atOffset(-10_000),
    },
    {
      id: "run_alpha_fail_finished_in_window",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_alpha",
      version: 2,
      status: "failed",
      mode: "live",
      trigger: "manual",
      createdAt: atOffset(-SEVEN_DAYS_MS - 3_600_000),
      finishedAt: atOffset(-SEVEN_DAYS_MS + 1_000),
    },
    {
      id: "run_alpha_fail_exact_boundary",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_alpha",
      version: 2,
      status: "failed",
      mode: "live",
      trigger: "manual",
      createdAt: atOffset(-SEVEN_DAYS_MS),
      finishedAt: atOffset(-SEVEN_DAYS_MS),
    },
    {
      id: "run_alpha_fail_old",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_alpha",
      version: 2,
      status: "failed",
      mode: "live",
      trigger: "manual",
      createdAt: atOffset(-SEVEN_DAYS_MS - 10_000),
      finishedAt: atOffset(-SEVEN_DAYS_MS - 1),
    },
    {
      id: "run_alpha_wait_decision",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_alpha",
      version: 2,
      status: "waiting",
      mode: "live",
      trigger: "manual",
      wait: { kind: "decision", decisionItemId: "dec_1", stepId: "approve", until: null },
      createdAt: atOffset(-120_000),
    },
    {
      id: "run_alpha_wait_duration",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_alpha",
      version: 2,
      status: "waiting",
      mode: "live",
      trigger: "manual",
      wait: { kind: "duration", stepId: "sleep", until: atOffset(60_000).toISOString() },
      createdAt: atOffset(-180_000),
    },
    {
      id: "run_beta_dry_only",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_beta",
      version: 1,
      status: "failed",
      mode: "dry_run",
      trigger: "routine",
      createdAt: atOffset(-1_000),
      finishedAt: atOffset(-500),
    },
    {
      id: "run_paused_decision",
      workspaceId: ws,
      sectorId: secSales,
      processId: "prc_paused",
      version: 1,
      status: "waiting",
      mode: "live",
      trigger: "event",
      wait: { kind: "decision", decisionItemId: "dec_paused", stepId: "approve", until: null },
      createdAt: atOffset(-5_000),
    },
  ]);

  const deps = {
    db,
    now: () => NOW,
    hub: { toWorkspace() {}, toUser() {} },
  } as unknown as AppDeps;

  app = new Hono<AppEnv>();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json(errorBody(err.code, err.message, err.params), err.status);
    throw err;
  });
  app.use("*", async (c, next) => {
    const id = c.req.header("x-user") ?? null;
    c.set("deps", deps);
    c.set("user", id ? { id, name: id, email: `${id}@example.com`, image: null } : null);
    c.set("sessionId", null);
    c.set("member", null);
    await next();
  });
  registerWorkspaceScope(app);
  registerProcesses(app, { motor: () => null });
});

afterAll(async () => {
  await opened.close();
});

describe("GET /processes summary without N+1", () => {
  test("returns publishedTriggers and live-only lastRunSummary in a single SQL query", async () => {
    queryCount = 0;
    const entries = await listProcesses(
      opened.db,
      { workspaceId: ws, userId: lia.id, role: "member", handle: "lia" },
      { at: NOW },
    );
    expect(queryCount).toBe(1);
    expect(entries.map((e) => e.row.id)).toEqual(["prc_alpha", "prc_beta", "prc_draft", "prc_paused"]);

    queryCount = 0;
    const adminEntries = await listProcesses(
      opened.db,
      { workspaceId: ws, userId: ana.id, role: "owner", handle: "ana" },
      { at: NOW },
    );
    expect(queryCount).toBe(1);
    expect(adminEntries.map((e) => e.row.id)).toEqual([
      "prc_alpha",
      "prc_beta",
      "prc_draft",
      "prc_paused",
      "prc_ops",
    ]);

    const res = await call(lia, `${ws}/processes`);
    expect(res.status).toBe(200);
    const items = res.json.processes as Array<Record<string, unknown>>;
    const byId = new Map(items.map((p) => [p.id as string, p]));

    expect(byId.get("prc_alpha")).toMatchObject({
      draftSpec: makeSpec("Alpha Draft", [{ kind: "routine" }]),
      publishedTriggers: [{ kind: "manual" }, { kind: "event", event: "issue.created" }],
      lastRunSummary: {
        lastRun: {
          id: "run_alpha_tie_b",
          status: "succeeded",
          createdAt: atOffset(-60_000).toISOString(),
          finishedAt: atOffset(-10_000).toISOString(),
        },
        failedCount7d: 3,
        waitingCount: 2,
        waitingDecisionCount: 1,
      },
    });

    expect(byId.get("prc_beta")).toMatchObject({
      publishedTriggers: [{ kind: "routine" }],
      lastRunSummary: {
        lastRun: null,
        failedCount7d: 0,
        waitingCount: 0,
        waitingDecisionCount: 0,
      },
    });

    expect(byId.get("prc_draft")).toMatchObject({
      publishedTriggers: null,
      lastRunSummary: {
        lastRun: null,
        failedCount7d: 0,
        waitingCount: 0,
        waitingDecisionCount: 0,
      },
    });

    expect(byId.get("prc_paused")).toMatchObject({
      publishedTriggers: [{ kind: "event", event: "order.paid" }],
      lastRunSummary: {
        lastRun: {
          id: "run_paused_decision",
          status: "waiting",
          createdAt: atOffset(-5_000).toISOString(),
          finishedAt: null,
        },
        failedCount7d: 0,
        waitingCount: 1,
        waitingDecisionCount: 1,
      },
    });
  });

  test("preserves fail-closed authorization, workspace isolation, sectorId and archived filters", async () => {
    const memberRes = await call(bia, `${ws}/processes`);
    expect(memberRes.status).toBe(200);
    const memberItems = memberRes.json.processes as Array<Record<string, unknown>>;
    expect(memberItems.map((p) => p.id)).toEqual(["prc_alpha", "prc_beta", "prc_draft", "prc_paused"]);
    expect(memberItems[0]?.draftSpec).toBeNull();
    expect(memberItems[0]?.publishedTriggers).toEqual([
      { kind: "manual" },
      { kind: "event", event: "issue.created" },
    ]);

    const nonMemberRes = await call(rui, `${ws}/processes`);
    expect(nonMemberRes.status).toBe(200);
    expect(nonMemberRes.json.processes).toEqual([]);

    const otherWsRes = await call(caio, `${ws}/processes`);
    expect(otherWsRes.status).toBe(404);

    const ownOtherWs = await call(caio, `${otherWs}/processes`);
    expect((ownOtherWs.json.processes as Array<{ id: string }>).map((p) => p.id)).toEqual(["prc_other_ws"]);

    const archivedRes = await call(ana, `${ws}/processes?archived=1&sectorId=${secSales}`);
    expect((archivedRes.json.processes as Array<{ id: string }>).map((p) => p.id)).toEqual([
      "prc_alpha",
      "prc_beta",
      "prc_draft",
      "prc_paused",
      "prc_archived",
    ]);

    const opsOnly = await call(lia, `${ws}/processes?sectorId=${secOps}`);
    expect(opsOnly.json.processes).toEqual([]);

    const detail = await call(lia, `${ws}/processes/prc_alpha`);
    expect(detail.status).toBe(200);
    const single = detail.json.process as Record<string, unknown>;
    expect("lastRunSummary" in single).toBe(false);
    expect("publishedTriggers" in single).toBe(false);
  });
});
