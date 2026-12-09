// Sectors on PGlite: the routes (who may do what, tenant isolation, who sees money), the kill switch, delete
// versus archive, writes racing an archive, the credential precedence (sector > agent > workspace) and the
// sector's budget in the ledger.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { DEFAULT_MODEL, MODELS } from "@vanr/engine/models/catalog";
import type { BudgetScope, ModelCall } from "@vanr/engine/usage";
import { CONTRACT_PRICES } from "@vanr/engine/usage-contract";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { wrapQuery } from "../test/lock-double";
import { swapPrincipal } from "../test/principal";
import type { AppDeps, AppEnv } from "./context";
import { errorBody, HttpError } from "./http";
import { createWorkspace, joinWorkspace } from "./members";
import { registerSectors } from "./routes/sectors";
import {
  archiveSector,
  grantToSector,
  pauseSector,
  resumeSector,
  sectorAccess,
  sectorBudget,
  sectorCredentials,
  setSectorMember,
  updateSector,
} from "./sectors";
import { estimateMicros, postgresLedger } from "./usage-ledger";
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
const recheckedUsers: { workspaceId: string; userId: string }[] = [];
/** What the routes told the workspace's browsers. */
const signals: { workspaceId: string; event: { type: string; [k: string]: unknown } }[] = [];

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  const { db } = opened;
  await db.insert(schema.users).values([ana, bia, caio].map((u) => ({ ...u, email: `${u.id}@example.com` })));
  ws = (await createWorkspace(db, { name: "Shop", context: "", user: ana })).workspaceId;
  other = (await createWorkspace(db, { name: "Other", context: "", user: caio })).workspaceId;
  await joinWorkspace(db, { workspaceId: ws, userId: bia.id, name: bia.name, role: "member" });
  ledger = postgresLedger(db, CONTRACT_PRICES);
  const wikiLive = {
    recheckUser: async (workspaceId: string, userId: string) => {
      recheckedUsers.push({ workspaceId, userId });
    },
  };
  const hub = {
    toWorkspace: (workspaceId: string, event: { type: string }) => signals.push({ workspaceId, event }),
  };
  const deps = { db, now: () => at, ledger, wikiLive, hub } as unknown as AppDeps;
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
  await swapPrincipal(opened.db, {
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
async function connection(
  workspaceId: string,
  label: string,
  agentId: string | null = null,
  extra: { connector?: string; status?: "active" | "reauth_required" } = {},
) {
  const id = newId("con");
  await opened.db.insert(schema.connections).values({
    id,
    workspaceId,
    connector: "linear",
    label,
    authKind: "none",
    agentId,
    ...extra,
    // One millisecond apart: inside a tier the oldest account comes first.
    createdAt: new Date(at.getTime() + ++connections),
  });
  return id;
}

/** The workspace grants the agent a connection (`agent_grants`), as the connectors page does. */
async function grantAgent(agentId: string, connectionId: string) {
  await opened.db
    .insert(schema.agentGrants)
    .values({ agentId, workspaceId: ws, connectionId, scope: "connector:*" });
}

const admin = () => ({ workspaceId: ws, userId: ana.id, role: "owner" as const, handle: "ana" });

describe("sectors: routes and access", () => {
  test("an admin creates a sector; the slug comes from the name and is unique among live sectors", async () => {
    const s = await sector("Vendas Óticas", { budgetPerMonthUsd: 50 });
    expect(s.slug).toBe("vendas-oticas");
    // The workspace's browsers hear of it by id only, and read the sector again over HTTP.
    expect(signals.at(-1)).toEqual({ workspaceId: ws, event: { type: "sector.updated", sectorId: s.id } });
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
    expect((await call(ana, "GET", `${ws}/sectors/${s.id}/budget`)).json.budget).toMatchObject({
      limitUsd: 12.5,
      spentUsd: 0,
      period: "2026-12",
    });
  });

  test("money is for view_usage: a lead or member reads the cap as null and can't open the budget", async () => {
    const s = await sector("Money", { budgetPerMonthUsd: 40 });
    await call(ana, "PUT", `${ws}/sectors/${s.id}/members/${bia.id}`, { role: "lead" });
    const cap = (res: { json: { sector: { budgetPerMonthUsd: number | null } } }) =>
      res.json.sector.budgetPerMonthUsd;
    expect(cap(await call(ana, "GET", `${ws}/sectors/${s.id}`))).toBe(40);
    expect(cap(await call(bia, "GET", `${ws}/sectors/${s.id}`))).toBeNull();
    expect(cap(await call(bia, "PATCH", `${ws}/sectors/${s.id}`, { name: "Money 2" }))).toBeNull();
    expect(cap(await call(bia, "POST", `${ws}/sectors/${s.id}/pause`, {}))).toBeNull();
    const list = await call(bia, "GET", `${ws}/sectors`);
    expect(list.json.sectors.find((x: { id: string }) => x.id === s.id).budgetPerMonthUsd).toBeNull();
    expect((await call(bia, "GET", `${ws}/sectors/${s.id}/budget`)).status).toBe(403);
  });

  test("the kill switch: pause keeps the first reason, the budget check refuses, resume clears it", async () => {
    const s = await sector("Ops", { budgetPerMonthUsd: 100 });
    const paused = await call(ana, "POST", `${ws}/sectors/${s.id}/pause`, { reason: "incident" });
    expect(paused.json.sector).toMatchObject({ status: "paused", pausedReason: "incident" });
    const again = await call(ana, "POST", `${ws}/sectors/${s.id}/pause`, { reason: "second" });
    expect(again.json.sector.pausedReason).toBe("incident");
    const budget = sectorBudget(opened.db);
    const check = await budget.check({ workspaceId: ws, sectorId: s.id, estimateUsd: 1, at });
    expect(check).toMatchObject({ ok: false, reason: "paused" });
    const resumed = await call(ana, "POST", `${ws}/sectors/${s.id}/resume`, {});
    expect(resumed.json.sector).toMatchObject({ status: "active", pausedAt: null, pausedReason: null });
    expect((await budget.check({ workspaceId: ws, sectorId: s.id, estimateUsd: 1, at })).ok).toBe(true);
  });

  test("members: only people of the sector's workspace join", async () => {
    const s = await sector("People");
    recheckedUsers.length = 0;
    expect(
      (await call(ana, "PUT", `${ws}/sectors/${s.id}/members/${caio.id}`, { role: "member" })).status,
    ).toBe(404);
    expect(recheckedUsers).toEqual([]);
    // Non-members of the sector cannot read its members or grants (C0-D5).
    expect((await call(bia, "GET", `${ws}/sectors/${s.id}/members`)).status).toBe(403);
    expect((await call(ana, "GET", `${ws}/sectors/${s.id}/members`)).status).toBe(200);
    await call(ana, "PUT", `${ws}/sectors/${s.id}/members/${bia.id}`, { role: "member" });
    expect(recheckedUsers).toEqual([{ workspaceId: ws, userId: bia.id }]);
    const list = await call(bia, "GET", `${ws}/sectors/${s.id}/members`);
    expect(list.status).toBe(200);
    expect(list.json.members.map((m: { userId: string }) => m.userId)).toEqual([bia.id]);
    expect((await call(ana, "DELETE", `${ws}/sectors/${s.id}/members/${bia.id}`)).status).toBe(204);
    expect(recheckedUsers).toEqual([
      { workspaceId: ws, userId: bia.id },
      { workspaceId: ws, userId: bia.id },
    ]);
    expect((await call(ana, "DELETE", `${ws}/sectors/${s.id}/members/${bia.id}`)).status).toBe(404);
    expect(recheckedUsers).toHaveLength(2);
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
    // Non-members cannot read a sector's grants; admins and sector members can (C0-D5).
    expect((await call(bia, "GET", `${ws}/sectors/${s.id}/grants`)).status).toBe(403);
    expect((await call(ana, "GET", `${ws}/sectors/${s.id}/grants`)).status).toBe(200);
    await call(ana, "PUT", `${ws}/sectors/${s.id}/members/${bia.id}`, { role: "member" });
    const live = await call(bia, "GET", `${ws}/sectors/${s.id}/grants`);
    expect(live.status).toBe(200);
    expect(live.json.grants.map((g: { resourceId: string }) => g.resourceId)).toEqual([lia]);
    expect((await call(bia, "GET", `${ws}/sectors/${s.id}/grants?revoked=1`)).json.grants).toHaveLength(2);
    // Granted again after the revoke.
    expect((await grant("connection", shared)).status).toBe(201);
  });
});

describe("sectors: the execution profile and grant limits (S3)", () => {
  const credential = async (workspaceId: string) => {
    const id = newId("cred");
    await opened.db.insert(schema.credentials).values({
      id,
      workspaceId,
      label: "Key",
      provider: "anthropic",
      secret: "sealed",
      keyPreview: "sk-…1234",
    });
    return id;
  };
  const runner = async (workspaceId: string) => {
    const id = newId("rn");
    await opened.db
      .insert(schema.runners)
      .values({ id, workspaceId, name: "Box", tokenHash: id, storeKey: "k", pairedByUserId: ana.id });
    return id;
  };
  const dataSource = async (workspaceId: string) => {
    const id = newId("ds");
    await opened.db.insert(schema.dataSources).values({
      id,
      workspaceId,
      label: "Warehouse",
      provider: "postgres",
      host: "db.example.com",
      database: "dw",
      username: "ro",
      secret: "sealed",
    });
    return id;
  };

  test("a lead sets the model; only an admin sets the credential and runner, each live and granted for use", async () => {
    const s = await sector("Profiles");
    const path = `${ws}/sectors/${s.id}`;
    const patch = (user: { id: string }, executionProfile: unknown) =>
      call(user, "PATCH", path, { executionProfile });
    const other = MODELS.find((m) => m.id !== DEFAULT_MODEL)?.id ?? DEFAULT_MODEL;
    // No harness fields, no unknown model.
    expect((await patch(ana, { harnessKind: "claude_code" })).status).toBe(400);
    expect((await patch(ana, { harnessModel: "x" })).status).toBe(400);
    expect((await patch(ana, { model: "no-such-model" })).status).toBe(400);
    await call(ana, "PUT", `${path}/members/${bia.id}`, { role: "lead" });
    const set = await patch(bia, { model: DEFAULT_MODEL, effort: "low", maxTokens: 2000 });
    expect(set.status).toBe(200);
    expect(set.json.sector.executionProfile).toEqual({
      model: DEFAULT_MODEL,
      effort: "low",
      maxTokens: 2000,
    });

    const cred = await credential(ws);
    const rn = await runner(ws);
    expect((await patch(bia, { credentialId: cred })).status).toBe(403);
    expect((await patch(bia, { runnerId: null })).status).toBe(403);
    // Not granted, or granted only to read: refused (fail closed).
    expect((await patch(ana, { credentialId: cred })).json.error.code).toBe("sector.not_granted");
    const read = await call(ana, "POST", `${path}/grants`, {
      resourceKind: "credential",
      resourceId: cred,
      mode: "read",
    });
    expect((await patch(ana, { credentialId: cred })).json.error.code).toBe("sector.not_granted");
    await call(ana, "DELETE", `${path}/grants/${read.json.grant.id}`);
    await call(ana, "POST", `${path}/grants`, { resourceKind: "credential", resourceId: cred });
    expect((await patch(ana, { runnerId: rn })).json.error.code).toBe("sector.not_granted");
    await call(ana, "POST", `${path}/grants`, { resourceKind: "runner", resourceId: rn });
    const both = await patch(ana, { model: DEFAULT_MODEL, credentialId: cred, runnerId: rn });
    expect(both.status).toBe(200);
    expect(both.json.sector.executionProfile).toEqual({
      model: DEFAULT_MODEL,
      credentialId: cred,
      runnerId: rn,
    });
    // The lead's model change keeps the admin's credential and runner.
    const kept = await patch(bia, { model: other });
    expect(kept.json.sector.executionProfile).toEqual({ model: other, credentialId: cred, runnerId: rn });

    // A revoked key with a live grant is refused; a revoked grant too.
    await opened.db.update(schema.credentials).set({ revokedAt: at }).where(eq(schema.credentials.id, cred));
    expect((await patch(ana, { credentialId: cred })).json.error.code).toBe("sector.not_granted");
    const grants = (await call(ana, "GET", `${path}/grants`)).json.grants as {
      id: string;
      resourceId: string;
    }[];
    const runnerGrant = grants.find((g) => g.resourceId === rn);
    await call(ana, "DELETE", `${path}/grants/${runnerGrant?.id}`);
    expect((await patch(ana, { runnerId: rn })).json.error.code).toBe("sector.not_granted");
    // A removed runner is neither granted nor set (R4).
    const gone = await runner(ws);
    await call(ana, "POST", `${path}/grants`, { resourceKind: "runner", resourceId: gone });
    await opened.db.update(schema.runners).set({ removedAt: at }).where(eq(schema.runners.id, gone));
    expect((await patch(ana, { runnerId: gone })).json.error.code).toBe("sector.not_granted");
    const removed = await runner(ws);
    await opened.db.update(schema.runners).set({ removedAt: at }).where(eq(schema.runners.id, removed));
    expect(
      (await call(ana, "POST", `${path}/grants`, { resourceKind: "runner", resourceId: removed })).status,
    ).toBe(404);
    // Null clears.
    const cleared = await patch(ana, { credentialId: null, runnerId: null });
    expect(cleared.json.sector.executionProfile).toEqual({});

    // A new sector holds no grants: it starts with a model but no credential.
    const fresh = await call(ana, "POST", `${ws}/sectors`, {
      name: "Fresh",
      executionProfile: { credentialId: cred },
    });
    expect(fresh.json.error.code).toBe("sector.not_granted");
    const modelOnly = await call(ana, "POST", `${ws}/sectors`, {
      name: "Fresh",
      executionProfile: { model: other },
    });
    expect(modelOnly.status).toBe(201);
    expect(modelOnly.json.sector.executionProfile).toEqual({ model: other });
  });

  test("a data source is granted with limits; an admin edits the limits of a live grant only", async () => {
    const s = await sector("Data");
    const path = `${ws}/sectors/${s.id}`;
    const theirs = await dataSource(other);
    const mine = await dataSource(ws);
    const grant = (resourceId: string, policy?: unknown) =>
      call(ana, "POST", `${path}/grants`, { resourceKind: "data_source", resourceId, mode: "read", policy });
    expect((await grant(theirs)).status).toBe(404);
    expect((await grant("ds_missing")).status).toBe(404);
    expect((await grant(mine, ["not", "an", "object"])).status).toBe(400);
    const made = await grant(mine, { maxRows: 100 });
    expect(made.status).toBe(201);
    expect(made.json.grant).toMatchObject({
      resourceKind: "data_source",
      mode: "read",
      policy: { maxRows: 100 },
    });
    const id = made.json.grant.id as string;
    expect((await call(bia, "PATCH", `${path}/grants/${id}`, { policy: { maxRows: 1 } })).status).toBe(403);
    const edited = await call(ana, "PATCH", `${path}/grants/${id}`, { policy: { maxRows: 5 } });
    expect(edited.json.grant.policy).toEqual({ maxRows: 5 });
    expect((await call(ana, "GET", `${path}/grants`)).json.grants[0].policy).toEqual({ maxRows: 5 });
    await call(ana, "DELETE", `${path}/grants/${id}`);
    expect((await call(ana, "PATCH", `${path}/grants/${id}`, { policy: {} })).status).toBe(404);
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

  test("a sector with processes, a draft included, answers 409 on delete", async () => {
    const s = await sector("Has processes");
    await opened.db
      .insert(schema.processes)
      .values({ id: newId("prc"), workspaceId: ws, sectorId: s.id, name: "Draft" });
    const del = await call(ana, "DELETE", `${ws}/sectors/${s.id}`);
    expect(del.status).toBe(409);
    expect(del.json.error.code).toBe("sector.has_history");
  });

  test("a model call in flight blocks delete (409 sector.in_use) until it ends", async () => {
    const s = await sector("In flight", { budgetPerMonthUsd: 10 });
    const scope: BudgetScope = { kind: "sector", id: s.id, limitUsd: 10, period: "month" };
    const held = await ledger.reserve({ workspaceId: ws, scopes: [scope], estimateUsd: 6, at });
    if (!held.ok) throw new Error("refused");
    const del = await call(ana, "DELETE", `${ws}/sectors/${s.id}`);
    expect(del.json.error.code).toBe("sector.in_use");
    // The call still records under its sector.
    await ledger.settle(held.reservation, modelCall({ sectorId: null, usd: 1 }));
    expect((await call(ana, "DELETE", `${ws}/sectors/${s.id}`)).json.error.code).toBe("sector.has_history");
    // A reservation for a sector that isn't there reserves nothing.
    const fresh = await sector("Gone");
    expect((await call(ana, "DELETE", `${ws}/sectors/${fresh.id}`)).status).toBe(204);
    await expect(
      ledger.reserve({ workspaceId: ws, scopes: [{ ...scope, id: fresh.id }], estimateUsd: 1, at }),
    ).rejects.toThrow("no sector");
  });
});

describe("sectors: a write that read the sector before an archive committed", () => {
  test("edit, pause, resume, member and grant all answer 409 and change nothing", async () => {
    const s = await sector("Racing", { budgetPerMonthUsd: 10 });
    const stale = await sectorAccess(opened.db, admin(), s.id);
    const paused = await sectorAccess(opened.db, admin(), (await sector("Racing paused")).id);
    await pauseSector(opened.db, paused, { by: ana.id, reason: "hold", at });
    const stalePaused = await sectorAccess(opened.db, admin(), paused.sector.id);
    for (const a of [stale, stalePaused])
      await archiveSector(opened.db, await sectorAccess(opened.db, admin(), a.sector.id), at);
    const linear = await connection(ws, "Racing Linear");
    const attempts: (() => Promise<unknown>)[] = [
      () => updateSector(opened.db, stale, { name: "Renamed", budgetPerMonthUsd: 99 }, at),
      () => pauseSector(opened.db, stale, { by: ana.id, reason: "late", at }),
      () => resumeSector(opened.db, stalePaused, at),
      () => setSectorMember(opened.db, stale, { userId: bia.id, role: "lead", at }),
      () =>
        grantToSector(opened.db, stale, {
          resourceKind: "connection",
          resourceId: linear,
          mode: "use",
          by: ana.id,
          at,
        }),
    ];
    for (const attempt of attempts)
      await expect(attempt()).rejects.toMatchObject({ code: "sector.archived" });
    const [row] = await opened.db.select().from(schema.sectors).where(eq(schema.sectors.id, s.id));
    expect(row).toMatchObject({
      name: "Racing",
      budgetPerMonthUsd: 10,
      status: "active",
      pausedReason: null,
    });
    const [still] = await opened.db
      .select()
      .from(schema.sectors)
      .where(eq(schema.sectors.id, paused.sector.id));
    expect(still).toMatchObject({ status: "paused", pausedReason: "hold" });
    const sideRows = [
      ...(await opened.db.select().from(schema.sectorMembers).where(eq(schema.sectorMembers.sectorId, s.id))),
      ...(await opened.db.select().from(schema.sectorGrants).where(eq(schema.sectorGrants.sectorId, s.id))),
    ];
    expect(sideRows).toEqual([]);
  });
});

describe("sectors: credentials by precedence", () => {
  test("sector > agent > workspace in a sector's work; agent > workspace without a sector", async () => {
    const s = await sector("Credentials");
    const lia = await agent(ws, "lia-creds");
    const plain = await connection(ws, "Shop Linear");
    await grantAgent(lia, plain);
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
    // The sector's account; without a sector, the workspace account granted to Lia.
    expect(await tiers(s.id, lia)).toEqual([`sector:${sales}`]);
    expect(await tiers(null, lia)).toEqual([`workspace:${plain}`]);
    // Her own account comes in under the sector's and over the workspace's.
    const own = await connection(ws, "Lia's Linear", lia);
    expect(await tiers(s.id, lia)).toEqual([`sector:${sales}`]);
    expect(await tiers(null, lia)).toEqual([`agent:${own}`]);
    // Strict: another workspace, an agent the sector wasn't granted, an agent of another workspace.
    expect(
      await port.candidates({ workspaceId: other, sectorId: s.id, agentId: lia, service: "linear" }),
    ).toEqual([]);
    expect(await tiers(s.id, await agent(ws, "outsider"))).toEqual([]);
    expect(await tiers(s.id, await agent(other, "foreign"))).toEqual([]);
    // A sector run with no agent acts only with the sector's account.
    expect(await tiers(s.id, null)).toEqual([`sector:${sales}`]);
  });

  test("within a sector's grants, use/write accounts rank ahead of an older read account (A16)", async () => {
    const s = await sector("Two accounts");
    const lia = await agent(ws, "lia-two");
    const olderRead = await connection(ws, "Older Read Linear", null, { connector: "linear" });
    const newerWrite = await connection(ws, "Newer Write Linear", null, { connector: "linear" });
    await connection(ws, "Lia Own Linear", lia, { connector: "linear" });
    await call(ana, "POST", `${ws}/sectors/${s.id}/grants`, { resourceKind: "agent", resourceId: lia });
    const readGrant = await call(ana, "POST", `${ws}/sectors/${s.id}/grants`, {
      resourceKind: "connection",
      resourceId: olderRead,
      mode: "read",
    });
    const port = sectorCredentials(opened.db);
    // Sole sector read grant still takes precedence over the agent's own account.
    expect(
      await port.candidates({ workspaceId: ws, sectorId: s.id, agentId: lia, service: "linear" }),
    ).toEqual([expect.objectContaining({ id: olderRead, owner: "sector", mode: "read" })]);
    // Adding a newer write grant ranks it ahead of the older read grant for both chat and processes.
    const writeGrant = await call(ana, "POST", `${ws}/sectors/${s.id}/grants`, {
      resourceKind: "connection",
      resourceId: newerWrite,
      mode: "write",
    });
    const both = await port.candidates({ workspaceId: ws, sectorId: s.id, agentId: lia, service: "linear" });
    expect(both.map((c) => `${c.id}:${c.mode}`)).toEqual([`${newerWrite}:write`, `${olderRead}:read`]);
    const procBoth = await port.candidates({
      workspaceId: ws,
      sectorId: s.id,
      agentId: null,
      service: "linear",
    });
    expect(procBoth.map((c) => `${c.id}:${c.mode}`)).toEqual([`${newerWrite}:write`, `${olderRead}:read`]);
    // Revoking write falls back cleanly to the read account.
    await call(ana, "DELETE", `${ws}/sectors/${s.id}/grants/${writeGrant.json.grant.id}`);
    expect(readGrant.status).toBe(201);
    const readOnly = await port.candidates({
      workspaceId: ws,
      sectorId: s.id,
      agentId: lia,
      service: "linear",
    });
    expect(readOnly.map((c) => `${c.id}:${c.mode}`)).toEqual([`${olderRead}:read`]);
  });

  test("an own account that needs a new sign-in hides the workspace's: no silent switch of identity", async () => {
    const lia = await agent(ws, "lia-reauth");
    const shop = await connection(ws, "Reauth shop", null, { connector: "notion" });
    await grantAgent(lia, shop);
    const port = sectorCredentials(opened.db);
    const notion = { workspaceId: ws, sectorId: null, agentId: lia, service: "notion" };
    expect((await port.candidates(notion)).map((c) => c.id)).toEqual([shop]);
    await connection(ws, "Lia's Notion", lia, { connector: "notion", status: "reauth_required" });
    expect(await port.candidates(notion)).toEqual([]);
    expect(
      await port.revalidate({
        ...notion,
        credential: { id: shop, kind: "connection", label: "", owner: "workspace", service: "notion" },
      }),
    ).toBe(false);
  });

  test("a workspace account acts only when granted to the agent; the wiki's sync account never", async () => {
    const lia = await agent(ws, "lia-grant");
    const github = await connection(ws, "Shop GitHub", null, { connector: "github" });
    const wiki = await connection(ws, "Wiki sync", null, { connector: "wiki_git" });
    await grantAgent(lia, wiki);
    const port = sectorCredentials(opened.db);
    const who = { workspaceId: ws, sectorId: null, agentId: lia };
    expect(await port.candidates({ ...who, service: "github" })).toEqual([]);
    expect(await port.candidates({ ...who, service: "wiki_git" })).toEqual([]);
    await grantAgent(lia, github);
    const [picked] = await port.candidates({ ...who, service: "github" });
    if (!picked) throw new Error("no credential");
    expect(picked).toMatchObject({ id: github, owner: "workspace" });
    expect(await port.revalidate({ ...who, credential: picked })).toBe(true);
    await opened.db
      .delete(schema.agentGrants)
      .where(and(eq(schema.agentGrants.agentId, lia), eq(schema.agentGrants.connectionId, github)));
    expect(await port.revalidate({ ...who, credential: picked })).toBe(false);
    // Nor can a sector be granted the wiki's account.
    const s = await sector("Wiki grant");
    const res = await call(ana, "POST", `${ws}/sectors/${s.id}/grants`, {
      resourceKind: "connection",
      resourceId: wiki,
    });
    expect(res.status).toBe(404);
  });

  test("a revoked sector grant or a paused sector fails a queued continuation's revalidation", async () => {
    const s = await sector("Revocation");
    const lia = await agent(ws, "lia-revoke");
    const sales = await connection(ws, "Revocation Linear", null, { connector: "asana" });
    await grantAgent(lia, sales);
    await call(ana, "POST", `${ws}/sectors/${s.id}/grants`, { resourceKind: "agent", resourceId: lia });
    const grant = await call(ana, "POST", `${ws}/sectors/${s.id}/grants`, {
      resourceKind: "connection",
      resourceId: sales,
    });
    const port = sectorCredentials(opened.db);
    const who = { workspaceId: ws, sectorId: s.id, agentId: lia };
    const [picked] = await port.candidates({ ...who, service: "asana" });
    if (!picked) throw new Error("no credential");
    expect(picked).toMatchObject({ id: sales, owner: "sector", kind: "connection" });
    expect(await port.revalidate({ ...who, credential: picked })).toBe(true);

    await call(ana, "POST", `${ws}/sectors/${s.id}/pause`, {});
    expect(await port.revalidate({ ...who, credential: picked })).toBe(false);
    await call(ana, "POST", `${ws}/sectors/${s.id}/resume`, {});
    expect(await port.revalidate({ ...who, credential: picked })).toBe(true);

    await call(ana, "DELETE", `${ws}/sectors/${s.id}/grants/${grant.json.grant.id}`);
    expect(await port.revalidate({ ...who, credential: picked })).toBe(false);
    // The account is still there, granted to Lia, but as the workspace's, not the sector's.
    const after = await port.candidates({ ...who, service: "asana" });
    expect(after.map((c) => `${c.owner}:${c.id}`)).toEqual([`workspace:${sales}`]);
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
    // Spend that carried the sector counts whatever scopes it went through; last month's doesn't.
    await ledger.record(modelCall({ sectorId: s.id, usd: 3 }), []);
    await ledger.record(modelCall({ sectorId: s.id, usd: 5, when: new Date("2026-11-20T00:00:00Z") }), []);
    const scope: BudgetScope = { kind: "sector", id: s.id, limitUsd: 10, period: "month" };
    const first = await ledger.reserve({ workspaceId: ws, scopes: [scope], estimateUsd: 6, at });
    if (!first.ok) throw new Error("first reservation refused");
    const budget = sectorBudget(opened.db);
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

  test("cap on, off, spend, on again: the spend made with the cap off still counts", async () => {
    const s = await sector("Toggled", { budgetPerMonthUsd: 10 });
    const scope: BudgetScope = { kind: "sector", id: s.id, limitUsd: 10, period: "month" };
    await ledger.record(modelCall({ sectorId: s.id, usd: 4 }), [scope]);
    await call(ana, "PATCH", `${ws}/sectors/${s.id}`, { budgetPerMonthUsd: null });
    await ledger.record(modelCall({ sectorId: s.id, usd: 5 }), []);
    await call(ana, "PATCH", `${ws}/sectors/${s.id}`, { budgetPerMonthUsd: 10 });
    const status = await sectorBudget(opened.db).status({ workspaceId: ws, sectorId: s.id, at });
    expect(status).toMatchObject({ spentUsd: 9, remainingUsd: 1 });
    expect(await ledger.reserve({ workspaceId: ws, scopes: [scope], estimateUsd: 6, at })).toMatchObject({
      ok: false,
      spentUsd: 9,
    });
  });

  test("a call that names two sectors is a bug, refused before it writes", async () => {
    const [a, b] = [await sector("One"), await sector("Two")];
    const scope: BudgetScope = { kind: "sector", id: b.id, limitUsd: 10, period: "month" };
    await expect(ledger.record(modelCall({ sectorId: a.id, usd: 1 }), [scope])).rejects.toThrow("one sector");
  });

  test("the check compares whole micros: $0.10 spent + $0.20 fits a $0.30 cap, as reserve agrees", async () => {
    const s = await sector("Cents", { budgetPerMonthUsd: 0.3 });
    await ledger.record(modelCall({ sectorId: s.id, usd: 0.1 }), []);
    const check = await sectorBudget(opened.db).check({
      workspaceId: ws,
      sectorId: s.id,
      estimateUsd: 0.2,
      at,
    });
    expect(check).toMatchObject({ ok: true, status: { spentUsd: 0.1, remainingUsd: 0.2 } });
    const scope: BudgetScope = { kind: "sector", id: s.id, limitUsd: 0.3, period: "month" };
    expect((await ledger.reserve({ workspaceId: ws, scopes: [scope], estimateUsd: 0.2, at })).ok).toBe(true);
    expect(
      (await sectorBudget(opened.db).check({ workspaceId: ws, sectorId: s.id, estimateUsd: 0.000001, at }))
        .ok,
    ).toBe(false);
  });

  test("the check reads spend and holds in one snapshot: a settle right after the read can't hide both", async () => {
    const s = await sector("Snapshot", { budgetPerMonthUsd: 10 });
    const scope: BudgetScope = { kind: "sector", id: s.id, limitUsd: 10, period: "month" };
    const held = await ledger.reserve({ workspaceId: ws, scopes: [scope], estimateUsd: 10, at });
    if (!held.ok) throw new Error("refused");
    // The settle lands right after the check's first read of the ledger.
    let settled = false;
    const db = new Proxy(opened.db, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "select") return typeof value === "function" ? value.bind(target) : value;
        return (...args: unknown[]) =>
          wrapQuery(value.apply(target, args), async (q) => {
            if (settled || !q.toSQL().sql.includes("usage_")) return;
            settled = true;
            await ledger.settle(held.reservation, modelCall({ sectorId: s.id, usd: 10 }));
          });
      },
    });
    const check = await sectorBudget(db).check({ workspaceId: ws, sectorId: s.id, estimateUsd: 10, at });
    expect(settled).toBe(true);
    expect(check).toMatchObject({ ok: false, reason: "budget" });
    expect(check.status.spentUsd + check.status.reservedUsd).toBe(10);
  });

  test("an exact decimal fit passes check and reserve; only a real fraction of a micro rounds up", async () => {
    expect([4.03, 9999.99, 0.0000001, 4.0300001].map(estimateMicros)).toEqual([
      4_030_000, 9_999_990_000, 1, 4_030_001,
    ]);
    const s = await sector("Exact", { budgetPerMonthUsd: 4.03 });
    const check = await sectorBudget(opened.db).check({
      workspaceId: ws,
      sectorId: s.id,
      estimateUsd: 4.03,
      at,
    });
    expect(check.ok).toBe(true);
    expect(
      (await ledger.reserve({ workspaceId: ws, scopes: [], sectorId: s.id, estimateUsd: 4.03, at })).ok,
    ).toBe(true);
  });

  test("an uncapped sector's call in flight blocks delete, and counts once a cap is set", async () => {
    const s = await sector("Uncapped in flight");
    const held = await ledger.reserve({ workspaceId: ws, scopes: [], sectorId: s.id, estimateUsd: 6, at });
    if (!held.ok) throw new Error("refused");
    expect((await call(ana, "DELETE", `${ws}/sectors/${s.id}`)).json.error.code).toBe("sector.in_use");
    await call(ana, "PATCH", `${ws}/sectors/${s.id}`, { budgetPerMonthUsd: 10 });
    expect(
      await ledger.reserve({ workspaceId: ws, scopes: [], sectorId: s.id, estimateUsd: 6, at }),
    ).toMatchObject({
      ok: false,
      reservedUsd: 6,
      limitUsd: 10,
    });
    // The line carries the reservation's sector even when the call doesn't name it.
    await ledger.settle(held.reservation, modelCall({ sectorId: null, usd: 2 }));
    expect(await sectorBudget(opened.db).status({ workspaceId: ws, sectorId: s.id, at })).toMatchObject({
      spentUsd: 2,
      reservedUsd: 0,
    });
  });

  test("a sector without a cap reports no limit and never refuses on budget", async () => {
    const s = await sector("Uncapped");
    const budget = sectorBudget(opened.db);
    expect(await budget.check({ workspaceId: ws, sectorId: s.id, estimateUsd: 9_000, at })).toMatchObject({
      ok: true,
      status: { limitUsd: null, remainingUsd: null },
    });
    await expect(budget.status({ workspaceId: other, sectorId: s.id, at })).rejects.toThrow(
      "Sector not found",
    );
  });
});
