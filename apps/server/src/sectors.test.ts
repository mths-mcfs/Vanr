// Sectors on PGlite: the routes (who may do what, tenant isolation), the kill switch, delete versus archive, the
// credential precedence (sector > agent > workspace) and the sector's budget in the ledger.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { BudgetScope, ModelCall } from "@vanr/engine/usage";
import { CONTRACT_PRICES } from "@vanr/engine/usage-contract";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { AppDeps, AppEnv } from "./context";
import { errorBody, HttpError } from "./http";
import { createWorkspace, joinWorkspace } from "./members";
import { registerSectors } from "./routes/sectors";
import { sectorBudget, sectorCredentials } from "./sectors";
import { postgresLedger } from "./usage-ledger";
import { registerWorkspaceScope } from "./workspace-scope";

const at = new Date("2026-12-07T12:00:00Z");
let opened: OpenDb;
let app: Hono<AppEnv>;
let ledger: ReturnType<typeof postgresLedger>;

// Ana owns the workspace, Bia is a member, Caio owns another workspace.
const ana = { id: "u_ana", name: "Ana" };
const bia = { id: "u_bia", name: "Bia" };
const caio = { id: "u_caio", name: "Caio" };
let ws = "";
let other = "";

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  const { db } = opened;
  await db.insert(schema.users).values([ana, bia, caio].map((u) => ({ ...u, email: `${u.id}@example.com` })));
  ws = (await createWorkspace(db, { name: "Shop", context: "", user: ana })).workspaceId;
  other = (await createWorkspace(db, { name: "Other", context: "", user: caio })).workspaceId;
  await joinWorkspace(db, { workspaceId: ws, userId: bia.id, name: bia.name, role: "member" });
  ledger = postgresLedger(db, CONTRACT_PRICES);
  const deps = { db, now: () => at, ledger } as unknown as AppDeps;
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
  registerSectors(app);
});
afterAll(() => opened.close());

async function call(user: { id: string }, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api/v1/workspaces/${path}`, {
    method,
    headers: { "x-user": user.id, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: test reads loose JSON replies
  return { status: res.status, json: (text ? JSON.parse(text) : null) as any };
}

async function sector(name: string, extra: Record<string, unknown> = {}) {
  const res = await call(ana, "POST", `${ws}/sectors`, { name, ...extra });
  expect(res.status).toBe(201);
  return res.json.sector as { id: string; slug: string };
}

async function agent(workspaceId: string, handle: string) {
  const id = newId("agt");
  await opened.db.insert(schema.agents).values({
    id,
    workspaceId,
    name: handle,
    handle,
    model: "m",
    ownerUserId: workspaceId === ws ? ana.id : caio.id,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
  return id;
}

let connections = 0;
async function connection(workspaceId: string, label: string, agentId: string | null = null) {
  const id = newId("con");
  await opened.db.insert(schema.connections).values({
    id,
    workspaceId,
    connector: "linear",
    label,
    authKind: "none",
    agentId,
    // One millisecond apart: inside a tier the oldest account comes first.
    createdAt: new Date(at.getTime() + ++connections),
  });
  return id;
}

describe("sectors: routes and access", () => {
  test("an admin creates a sector; the slug comes from the name and is unique among live sectors", async () => {
    const s = await sector("Vendas Óticas", { budgetPerMonthUsd: 50 });
    expect(s.slug).toBe("vendas-oticas");
    const again = await call(ana, "POST", `${ws}/sectors`, { name: "Other", slug: "vendas-oticas" });
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe("sector.slug_taken");
    const bad = await call(ana, "POST", `${ws}/sectors`, { name: "X", slug: "Not A Slug" });
    expect(bad.json.error.code).toBe("sector.bad_slug");
    const negative = await call(ana, "POST", `${ws}/sectors`, { name: "Y", budgetPerMonthUsd: -1 });
    expect(negative.status).toBe(400);
  });

  test("a plain member reads but cannot create; another workspace's sector does not exist for them", async () => {
    expect((await call(bia, "POST", `${ws}/sectors`, { name: "Mine" })).status).toBe(403);
    const s = await sector("Support");
    const list = await call(bia, "GET", `${ws}/sectors`);
    expect(list.status).toBe(200);
    expect(list.json.sectors.some((x: { id: string }) => x.id === s.id)).toBe(true);
    // Caio is not a member of Ana's workspace, and his own workspace does not hold the sector.
    expect((await call(caio, "GET", `${ws}/sectors/${s.id}`)).status).toBe(404);
    expect((await call(caio, "GET", `${other}/sectors/${s.id}`)).status).toBe(404);
    expect((await call(caio, "POST", `${other}/sectors/${s.id}/pause`, {})).status).toBe(404);
  });

  test("a lead renames and pauses; only an admin sets the budget and the policy", async () => {
    const s = await sector("Finance");
    expect((await call(bia, "PATCH", `${ws}/sectors/${s.id}`, { name: "Fin" })).status).toBe(403);
    expect((await call(ana, "PUT", `${ws}/sectors/${s.id}/members/${bia.id}`, { role: "lead" })).status).toBe(
      200,
    );
    const renamed = await call(bia, "PATCH", `${ws}/sectors/${s.id}`, { name: "Fin" });
    expect(renamed.json.sector.name).toBe("Fin");
    expect((await call(bia, "PATCH", `${ws}/sectors/${s.id}`, { budgetPerMonthUsd: 99 })).status).toBe(403);
    expect(
      (await call(bia, "PATCH", `${ws}/sectors/${s.id}`, { policy: { requireSandbox: true } })).status,
    ).toBe(403);
    const set = await call(ana, "PATCH", `${ws}/sectors/${s.id}`, {
      budgetPerMonthUsd: 12.5,
      policy: { requireSandbox: true, secretAllowlist: ["GH_TOKEN"] },
    });
    expect(set.json.sector).toMatchObject({
      budgetPerMonthUsd: 12.5,
      policy: { requireSandbox: true, secretAllowlist: ["GH_TOKEN"] },
    });
    // The lead sees the month's budget; a plain member doesn't.
    expect((await call(bia, "GET", `${ws}/sectors/${s.id}/budget`)).json.budget).toMatchObject({
      limitUsd: 12.5,
      spentUsd: 0,
      period: "2026-12",
    });
    await call(ana, "PUT", `${ws}/sectors/${s.id}/members/${bia.id}`, { role: "member" });
    expect((await call(bia, "GET", `${ws}/sectors/${s.id}/budget`)).status).toBe(403);
  });

  test("the kill switch: pause keeps the first reason, the budget check refuses, resume clears it", async () => {
    const s = await sector("Ops", { budgetPerMonthUsd: 100 });
    const paused = await call(ana, "POST", `${ws}/sectors/${s.id}/pause`, { reason: "incident" });
    expect(paused.json.sector).toMatchObject({ status: "paused", pausedReason: "incident" });
    const again = await call(ana, "POST", `${ws}/sectors/${s.id}/pause`, { reason: "second" });
    expect(again.json.sector.pausedReason).toBe("incident");
    const budget = sectorBudget(opened.db, ledger);
    const check = await budget.check({ workspaceId: ws, sectorId: s.id, estimateUsd: 1, at });
    expect(check).toMatchObject({ ok: false, reason: "paused" });
    const resumed = await call(ana, "POST", `${ws}/sectors/${s.id}/resume`, {});
    expect(resumed.json.sector).toMatchObject({ status: "active", pausedAt: null, pausedReason: null });
    expect((await budget.check({ workspaceId: ws, sectorId: s.id, estimateUsd: 1, at })).ok).toBe(true);
  });

  test("members: only people of the sector's workspace join", async () => {
    const s = await sector("People");
    expect(
      (await call(ana, "PUT", `${ws}/sectors/${s.id}/members/${caio.id}`, { role: "member" })).status,
    ).toBe(404);
    await call(ana, "PUT", `${ws}/sectors/${s.id}/members/${bia.id}`, { role: "member" });
    const list = await call(bia, "GET", `${ws}/sectors/${s.id}/members`);
    expect(list.json.members.map((m: { userId: string }) => m.userId)).toEqual([bia.id]);
    expect((await call(ana, "DELETE", `${ws}/sectors/${s.id}/members/${bia.id}`)).status).toBe(204);
    expect((await call(ana, "DELETE", `${ws}/sectors/${s.id}/members/${bia.id}`)).status).toBe(404);
  });

  test("grants: a workspace resource only, once while active, revoked by an admin", async () => {
    const s = await sector("Grants");
    const theirs = await connection(other, "Other's Linear");
    const lia = await agent(ws, "lia-grants");
    const own = await connection(ws, "Lia's Linear", lia);
    const shared = await connection(ws, "Shop Linear");
    const grant = (resourceKind: string, resourceId: string, user = ana) =>
      call(user, "POST", `${ws}/sectors/${s.id}/grants`, { resourceKind, resourceId });
    expect((await grant("connection", theirs)).status).toBe(404);
    // An agent's own account stays the agent's.
    expect((await grant("connection", own)).status).toBe(404);
    expect((await grant("connection", shared, bia)).status).toBe(403);
    const made = await grant("connection", shared);
    expect(made.status).toBe(201);
    expect(made.json.grant).toMatchObject({ resourceKind: "connection", mode: "use", revokedAt: null });
    expect((await grant("connection", shared)).json.error.code).toBe("sector.grant_exists");
    expect((await grant("agent", lia)).status).toBe(201);
    expect((await grant("runner_folder", "rn_missing:/srv")).status).toBe(404);
    const revoked = await call(ana, "DELETE", `${ws}/sectors/${s.id}/grants/${made.json.grant.id}`);
    expect(revoked.json.grant.revokedAt).toBe(at.toISOString());
    const live = await call(bia, "GET", `${ws}/sectors/${s.id}/grants`);
    expect(live.json.grants.map((g: { resourceId: string }) => g.resourceId)).toEqual([lia]);
    expect((await call(bia, "GET", `${ws}/sectors/${s.id}/grants?revoked=1`)).json.grants).toHaveLength(2);
    // Granted again after the revoke.
    expect((await grant("connection", shared)).status).toBe(201);
  });
});

describe("sectors: delete versus archive", () => {
  test("a sector with no history deletes; a desk bridge keeps its workspace and loses only the sector", async () => {
    const s = await sector("Short lived");
    const bridgeId = newId("brg");
    await opened.db.insert(schema.externalBridges).values({
      id: bridgeId,
      workspaceId: ws,
      platform: "email",
      provider: "email_imap",
      label: "Inbox",
      sealedSecrets: "x",
      webhookSecretHash: "x",
      sectorId: s.id,
    });
    await call(ana, "PUT", `${ws}/sectors/${s.id}/members/${bia.id}`, { role: "lead" });
    expect((await call(bia, "DELETE", `${ws}/sectors/${s.id}`)).status).toBe(403);
    expect((await call(ana, "DELETE", `${ws}/sectors/${s.id}`)).status).toBe(204);
    const [bridge] = await opened.db
      .select()
      .from(schema.externalBridges)
      .where(eq(schema.externalBridges.id, bridgeId));
    expect(bridge).toMatchObject({ workspaceId: ws, sectorId: null });
    const members = await opened.db
      .select()
      .from(schema.sectorMembers)
      .where(eq(schema.sectorMembers.sectorId, s.id));
    expect(members).toEqual([]);
    expect((await call(ana, "GET", `${ws}/sectors/${s.id}`)).status).toBe(404);
  });

  test("a sector with spend in the ledger answers 409 on delete and archives instead", async () => {
    const s = await sector("Has history");
    await ledger.record(modelCall({ sectorId: s.id, usd: 1 }), []);
    const del = await call(ana, "DELETE", `${ws}/sectors/${s.id}`);
    expect(del.status).toBe(409);
    expect(del.json.error.code).toBe("sector.has_history");
    const archived = await call(ana, "POST", `${ws}/sectors/${s.id}/archive`, {});
    expect(archived.json.sector.archivedAt).toBe(at.toISOString());
    expect((await call(ana, "POST", `${ws}/sectors/${s.id}/archive`, {})).status).toBe(200);
    const list = await call(ana, "GET", `${ws}/sectors`);
    expect(list.json.sectors.some((x: { id: string }) => x.id === s.id)).toBe(false);
    const all = await call(ana, "GET", `${ws}/sectors?archived=1`);
    expect(all.json.sectors.some((x: { id: string }) => x.id === s.id)).toBe(true);
    // An archived sector takes no edit, and its slug is free again.
    expect((await call(ana, "PATCH", `${ws}/sectors/${s.id}`, { name: "Back" })).json.error.code).toBe(
      "sector.archived",
    );
    expect((await call(ana, "POST", `${ws}/sectors/${s.id}/pause`, {})).status).toBe(409);
    expect((await call(ana, "POST", `${ws}/sectors`, { name: "Has history" })).status).toBe(201);
    expect((await call(ana, "DELETE", `${ws}/sectors/${s.id}`)).status).toBe(409);
  });
});

describe("sectors: credentials by precedence", () => {
  test("sector > agent > workspace in a sector's work; agent > workspace without a sector", async () => {
    const s = await sector("Credentials");
    const lia = await agent(ws, "lia-creds");
    const plain = await connection(ws, "Shop Linear");
    const own = await connection(ws, "Lia's Linear", lia);
    const sales = await connection(ws, "Sales Linear");
    await connection(ws, "Rui's Linear", await agent(ws, "rui-creds"));
    for (const [resourceKind, resourceId] of [
      ["agent", lia],
      ["connection", sales],
    ])
      await call(ana, "POST", `${ws}/sectors/${s.id}/grants`, { resourceKind, resourceId });
    const port = sectorCredentials(opened.db);
    const tiers = async (sectorId: string | null, agentId: string | null) =>
      (await port.candidates({ workspaceId: ws, sectorId, agentId, service: "linear" })).map(
        (c) => `${c.owner}:${c.id}`,
      );
    // Other workspace credentials of the same service may exist from earlier tests: compare only these three.
    const mine = (list: string[]) => list.filter((x) => [plain, own, sales].some((id) => x.endsWith(id)));
    expect(mine(await tiers(s.id, lia))).toEqual([`sector:${sales}`, `agent:${own}`, `workspace:${plain}`]);
    expect((await tiers(s.id, lia))[0]).toBe(`sector:${sales}`);
    expect((await tiers(null, lia))[0]).toBe(`agent:${own}`);
    expect(mine(await tiers(null, lia))).toEqual([
      `agent:${own}`,
      `workspace:${plain}`,
      `workspace:${sales}`,
    ]);
    // Strict: another workspace, an agent the sector wasn't granted, a paused sector.
    expect(
      await port.candidates({ workspaceId: other, sectorId: s.id, agentId: lia, service: "linear" }),
    ).toEqual([]);
    expect(await tiers(s.id, await agent(ws, "outsider"))).toEqual([]);
    expect(await tiers(s.id, await agent(other, "foreign"))).toEqual([]);
  });

  test("a revoked sector grant or a paused sector fails a queued continuation's revalidation", async () => {
    const s = await sector("Revocation");
    const lia = await agent(ws, "lia-revoke");
    const sales = await connection(ws, "Revocation Linear");
    await call(ana, "POST", `${ws}/sectors/${s.id}/grants`, { resourceKind: "agent", resourceId: lia });
    const grant = await call(ana, "POST", `${ws}/sectors/${s.id}/grants`, {
      resourceKind: "connection",
      resourceId: sales,
    });
    const port = sectorCredentials(opened.db);
    const who = { workspaceId: ws, sectorId: s.id, agentId: lia };
    const [picked] = await port.candidates({ ...who, service: "linear" });
    if (!picked) throw new Error("no credential");
    expect(picked).toMatchObject({ id: sales, owner: "sector", kind: "connection" });
    expect(await port.revalidate({ ...who, credential: picked })).toBe(true);

    await call(ana, "POST", `${ws}/sectors/${s.id}/pause`, {});
    expect(await port.revalidate({ ...who, credential: picked })).toBe(false);
    await call(ana, "POST", `${ws}/sectors/${s.id}/resume`, {});
    expect(await port.revalidate({ ...who, credential: picked })).toBe(true);

    await call(ana, "DELETE", `${ws}/sectors/${s.id}/grants/${grant.json.grant.id}`);
    expect(await port.revalidate({ ...who, credential: picked })).toBe(false);
    // The account is still there as a workspace account, but no longer the sector's.
    const after = await port.candidates({ ...who, service: "linear" });
    expect(after.find((c) => c.id === sales)?.owner).toBe("workspace");
  });
});

function modelCall(input: { sectorId: string | null; usd: number; when?: Date }): ModelCall {
  return {
    workspaceId: ws,
    agentId: null,
    userId: ana.id,
    runId: null,
    sectorId: input.sectorId,
    source: "chat",
    model: "m",
    usage: { inputTokens: input.usd * 1_000_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
    at: input.when ?? at,
  };
}

describe("sectors: the budget in the ledger", () => {
  test("a call carrying the sector stores it on its ledger line", async () => {
    const s = await sector("Line owner");
    await ledger.record(modelCall({ sectorId: s.id, usd: 2 }), []);
    const rows = await opened.db
      .select({ sectorId: schema.usageLines.sectorId, cost: schema.usageLines.costMicros })
      .from(schema.usageLines)
      .where(and(eq(schema.usageLines.workspaceId, ws), eq(schema.usageLines.sectorId, s.id)));
    expect(rows).toEqual([{ sectorId: s.id, cost: 2_000_000 }]);
  });

  test("the sector's month cap: reserve refuses past it, settle and the status add up", async () => {
    const s = await sector("Capped", { budgetPerMonthUsd: 10 });
    // Spend carried before the counter existed seeds it; last month's doesn't count.
    await ledger.record(modelCall({ sectorId: s.id, usd: 3 }), []);
    await ledger.record(modelCall({ sectorId: s.id, usd: 5, when: new Date("2026-11-20T00:00:00Z") }), []);
    const scope: BudgetScope = { kind: "sector", id: s.id, limitUsd: 10, period: "month" };
    const first = await ledger.reserve({ workspaceId: ws, scopes: [scope], estimateUsd: 6, at });
    if (!first.ok) throw new Error("first reservation refused");
    const budget = sectorBudget(opened.db, ledger);
    expect(await budget.status({ workspaceId: ws, sectorId: s.id, at })).toEqual({
      limitUsd: 10,
      paused: false,
      period: "2026-12",
      remainingUsd: 1,
      reservedUsd: 6,
      sectorId: s.id,
      spentUsd: 3,
    });
    expect(await budget.check({ workspaceId: ws, sectorId: s.id, estimateUsd: 2, at })).toMatchObject({
      ok: false,
      reason: "budget",
    });
    const second = await ledger.reserve({ workspaceId: ws, scopes: [scope], estimateUsd: 2, at });
    expect(second).toMatchObject({ ok: false, spentUsd: 3, reservedUsd: 6, limitUsd: 10 });
    await ledger.settle(first.reservation, modelCall({ sectorId: s.id, usd: 4 }));
    expect(await ledger.spent(scope, at)).toBe(7);
    expect((await budget.status({ workspaceId: ws, sectorId: s.id, at })).remainingUsd).toBe(3);
    expect(await budget.check({ workspaceId: ws, sectorId: s.id, estimateUsd: 2, at })).toMatchObject({
      ok: true,
    });
  });

  test("a sector without a cap reports no limit and never refuses on budget", async () => {
    const s = await sector("Uncapped");
    const budget = sectorBudget(opened.db, ledger);
    expect(await budget.check({ workspaceId: ws, sectorId: s.id, estimateUsd: 9_000, at })).toMatchObject({
      ok: true,
      status: { limitUsd: null, remainingUsd: null },
    });
    await expect(budget.status({ workspaceId: other, sectorId: s.id, at })).rejects.toThrow(
      "Sector not found",
    );
  });
});
