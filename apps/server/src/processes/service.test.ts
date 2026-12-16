// Processes on PGlite through the routes: who reads and who changes (sector members, leads, admins, other
// workspaces), the draft only for those who change it, immutable versions with their hash, restore, the kill switch,
// archive versus delete, the drafter and the dry-run simulator writing nothing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SectorBudgetPort } from "@vanr/contract";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { AppDeps, AppEnv } from "../context";
import { errorBody, HttpError } from "../http";
import { createWorkspace, joinWorkspace } from "../members";
import { registerProcesses } from "../routes/processes";
import { registerWorkspaceScope } from "../workspace-scope";
import { ProcessMotor } from "./motor";
import { processAccess, publishProcess, specHash } from "./service";

let opened: OpenDb;
let app: Hono<AppEnv>;
let motor: ProcessMotor;
let connectorCalls = 0;
/** What the drafter's model was shown, call by call. */
const completerSaw: { context: unknown; caller: unknown }[] = [];

// Ana owns the workspace, Lia leads Sales, Bia is a member of Sales, Rui is in no sector, Caio owns another workspace.
const ana = { id: "u_ana", name: "Ana" };
const lia = { id: "u_lia", name: "Lia" };
const bia = { id: "u_bia", name: "Bia" };
const rui = { id: "u_rui", name: "Rui" };
const caio = { id: "u_caio", name: "Caio" };
let ws = "";
let other = "";
const sales = "sec_sales";

const budget: SectorBudgetPort = {
  status: async ({ sectorId }) => ({
    sectorId,
    limitUsd: null,
    paused: false,
    period: "2026-12",
    remainingUsd: null,
    reservedUsd: 0,
    spentUsd: 0,
  }),
  check: async (input) => ({ ok: true, status: await budget.status(input) }),
};

const spec = (steps: unknown[], edges: unknown[] = [], entry?: string) => ({
  version: 1,
  name: "Refund",
  triggers: [{ kind: "manual" }],
  ...(entry ? { entry } : {}),
  steps,
  edges,
});
const code = (id: string, source: unknown) => ({
  id,
  title: id,
  kind: "deterministic_code",
  config: { source: JSON.stringify(source) },
});

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  const { db } = opened;
  await db
    .insert(schema.users)
    .values([ana, lia, bia, rui, caio].map((u) => ({ ...u, email: `${u.id}@example.com` })));
  ws = (await createWorkspace(db, { name: "Shop", context: "", user: ana })).workspaceId;
  other = (await createWorkspace(db, { name: "Other", context: "", user: caio })).workspaceId;
  for (const u of [lia, bia, rui])
    await joinWorkspace(db, { workspaceId: ws, userId: u.id, name: u.name, role: "member" });
  await db.insert(schema.sectors).values({ id: sales, workspaceId: ws, name: "Sales", slug: "sales" });
  await db.insert(schema.sectors).values({ id: "sec_other", workspaceId: other, name: "X", slug: "x" });
  await db.insert(schema.sectorMembers).values([
    { workspaceId: ws, sectorId: sales, userId: lia.id, role: "lead" },
    { workspaceId: ws, sectorId: sales, userId: bia.id, role: "member" },
  ]);
  // The routes' id-only signals to the browsers go nowhere here.
  const deps = {
    db,
    now: () => new Date(),
    hub: { toWorkspace() {}, toUser() {} },
  } as unknown as AppDeps;
  motor = new ProcessMotor(() => deps, {
    budget,
    sweepEveryMs: 0,
    executors: {
      connector: {
        async execute() {
          connectorCalls++;
          return { output: { sent: true } };
        },
      },
    },
  });
  await motor.start();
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
  registerProcesses(app, {
    motor: () => motor,
    // A model that never answers with a spec: the rules draft, and the test reads what it was shown.
    completer: async ({ context, caller }) => {
      completerSaw.push({ context, caller });
      return "no spec here";
    },
  });
});
afterAll(async () => {
  await motor.stop();
  await opened.close();
});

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

async function newProcess(by = lia, steps: unknown[] = [code("calc", { total: "$.input.amount" })]) {
  const res = await call(by, "POST", `${ws}/processes`, {
    sectorId: sales,
    name: "Refund",
    spec: spec(steps, [], (steps[0] as { id: string }).id),
  });
  expect(res.status).toBe(201);
  return res.json.process as { id: string; draftSpec: unknown; status: string };
}

const counts = async () => {
  const one = async (t: string) =>
    Number(
      (
        (await opened.db.execute(sql.raw(`select count(*)::int as n from ${t}`))) as unknown as {
          rows: { n: number }[];
        }
      ).rows[0]?.n,
    );
  return {
    runs: await one("process_runs"),
    steps: await one("process_run_steps"),
    events: await one("domain_events"),
    keys: await one("effect_keys"),
    decisions: await one("decision_items"),
    versions: await one("process_versions"),
  };
};

describe("who may read and change processes", () => {
  test("the sector's lead creates; a member reads without the draft; others get 404 or 403", async () => {
    const p = await newProcess();
    expect(p.status).toBe("draft");
    expect(p.draftSpec).not.toBeNull();
    const asMember = await call(bia, "GET", `${ws}/processes/${p.id}`);
    expect(asMember.status).toBe(200);
    expect(asMember.json.process.draftSpec).toBeNull();
    expect((await call(bia, "PATCH", `${ws}/processes/${p.id}`, { name: "X" })).status).toBe(403);
    expect((await call(bia, "POST", `${ws}/processes/${p.id}/publish`, {})).status).toBe(403);
    expect((await call(bia, "POST", `${ws}/processes`, { sectorId: sales, name: "Y" })).status).toBe(403);
    // Outside the sector and outside the workspace: the process does not exist.
    expect((await call(rui, "GET", `${ws}/processes/${p.id}`)).status).toBe(404);
    expect((await call(caio, "GET", `${other}/processes/${p.id}`)).status).toBe(404);
    expect((await call(rui, "GET", `${ws}/processes`)).json.processes).toEqual([]);
    // The admin sees every sector's processes, draft included.
    const asAdmin = await call(ana, "GET", `${ws}/processes/${p.id}`);
    expect(asAdmin.json.process.draftSpec).not.toBeNull();
    const listed = await call(bia, "GET", `${ws}/processes?sectorId=${sales}`);
    expect(listed.json.processes.map((x: { id: string }) => x.id)).toContain(p.id);
  });

  test("a malformed spec is refused; an incomplete graph is kept as a draft with its issues", async () => {
    const bad = await call(lia, "POST", `${ws}/processes`, {
      sectorId: sales,
      name: "Bad",
      spec: { version: 2 },
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe("process.invalid_spec");
    const half = await call(lia, "POST", `${ws}/processes`, { sectorId: sales, name: "Half" });
    expect(half.status).toBe(201);
    expect(half.json.issues.map((i: { code: string }) => i.code)).toEqual(["empty"]);
    const pub = await call(lia, "POST", `${ws}/processes/${half.json.process.id}/publish`, {});
    expect(pub.status).toBe(400);
    expect(pub.json.error.params.issues[0].code).toBe("empty");
  });
});

describe("versions", () => {
  test("publish writes immutable versions with the canonical hash; restore publishes an old one again", async () => {
    const p = await newProcess();
    const v1 = await call(lia, "POST", `${ws}/processes/${p.id}/publish`, { note: "first" });
    expect(v1.status).toBe(201);
    expect(v1.json.version).toMatchObject({ n: 1, note: "first", restoredFrom: null });
    expect(v1.json.version.specHash).toBe(specHash(v1.json.version.spec));
    expect(v1.json.process).toMatchObject({ status: "active", version: 1, draftSpec: null });
    // Nothing new to publish.
    const again = await call(lia, "POST", `${ws}/processes/${p.id}/publish`, {});
    expect(again.json.error.code).toBe("process.no_draft");
    const edit = await call(lia, "PATCH", `${ws}/processes/${p.id}`, {
      draftSpec: spec([code("calc", { total: "$.input.amount", v: 2 })], [], "calc"),
    });
    expect(edit.status).toBe(200);
    const v2 = await call(lia, "POST", `${ws}/processes/${p.id}/publish`, {});
    expect(v2.json.version.n).toBe(2);
    expect(v2.json.version.specHash).not.toBe(v1.json.version.specHash);
    // The same spec as the published one, key order aside, is not a new version.
    await call(lia, "PATCH", `${ws}/processes/${p.id}`, { draftSpec: v2.json.version.spec });
    expect((await call(lia, "POST", `${ws}/processes/${p.id}/publish`, {})).json.error.code).toBe(
      "process.unchanged",
    );
    const restored = await call(lia, "POST", `${ws}/processes/${p.id}/versions/1/restore`, {});
    expect(restored.status).toBe(201);
    expect(restored.json.version).toMatchObject({
      n: 3,
      restoredFrom: 1,
      specHash: v1.json.version.specHash,
    });
    const versions = await call(bia, "GET", `${ws}/processes/${p.id}/versions`);
    expect(versions.json.versions.map((v: { n: number }) => v.n)).toEqual([3, 2, 1]);
    expect((await call(bia, "GET", `${ws}/processes/${p.id}/versions/2`)).json.version.n).toBe(2);
  });
});

describe("kill switch, archive and delete", () => {
  test("pause refuses launches; resume lets them run again", async () => {
    const p = await newProcess();
    await call(lia, "POST", `${ws}/processes/${p.id}/publish`, {});
    const paused = await call(lia, "POST", `${ws}/processes/${p.id}/pause`, { reason: "audit" });
    expect(paused.json.process).toMatchObject({ status: "paused", pausedReason: "audit" });
    const refused = await call(lia, "POST", `${ws}/processes/${p.id}/runs`, { input: { amount: 3 } });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe("process.process_paused");
    await call(lia, "POST", `${ws}/processes/${p.id}/resume`, {});
    const ok = await call(lia, "POST", `${ws}/processes/${p.id}/runs`, { input: { amount: 3 } });
    expect(ok.status).toBe(201);
    await motor.idle();
    const run = await call(bia, "GET", `${ws}/processes/${p.id}/runs/${ok.json.run.id}`);
    expect(run.json.run).toMatchObject({ status: "succeeded", version: 1 });
    expect(run.json.run.output.steps.calc).toEqual({ total: 3 });
    const steps = await call(bia, "GET", `${ws}/processes/${p.id}/runs/${ok.json.run.id}/steps`);
    expect(steps.json.steps.map((s: { stepId: string; status: string }) => [s.stepId, s.status])).toEqual([
      ["calc", "succeeded"],
    ]);
    const runs = await call(bia, "GET", `${ws}/processes/${p.id}/runs`);
    expect(runs.json.runs).toHaveLength(1);
  });

  test("a process with no runs deletes; one that ran answers 409 and archives instead", async () => {
    const fresh = await newProcess();
    expect((await call(lia, "DELETE", `${ws}/processes/${fresh.id}`)).status).toBe(204);
    expect((await call(lia, "GET", `${ws}/processes/${fresh.id}`)).status).toBe(404);

    const ran = await newProcess();
    await call(lia, "POST", `${ws}/processes/${ran.id}/publish`, {});
    await call(lia, "POST", `${ws}/processes/${ran.id}/runs`, { input: { amount: 1 } });
    await motor.idle();
    const del = await call(lia, "DELETE", `${ws}/processes/${ran.id}`);
    expect(del.status).toBe(409);
    expect(del.json.error.code).toBe("process.has_history");
    const archived = await call(lia, "POST", `${ws}/processes/${ran.id}/archive`, {});
    expect(archived.json.process.status).toBe("archived");
    expect((await call(lia, "PATCH", `${ws}/processes/${ran.id}`, { name: "Z" })).json.error.code).toBe(
      "process.archived",
    );
    expect((await call(lia, "POST", `${ws}/processes/${ran.id}/runs`, {})).status).toBe(404);
    expect(
      (await call(bia, "GET", `${ws}/processes`)).json.processes.map((x: { id: string }) => x.id),
    ).not.toContain(ran.id);
  });
});

describe("the drafter and the dry run", () => {
  test("the drafter answers a Portuguese description with a validated spec and writes nothing", async () => {
    const before = await counts();
    const res = await call(lia, "POST", `${ws}/processes/draft`, {
      sectorId: sales,
      description:
        "Quando um chamado chegar, consultar o histórico do cliente, pedir aprovação do gerente, esperar 2 dias e enviar e-mail ao cliente.",
    });
    expect(res.status).toBe(200);
    expect(res.json.source).toBe("rules");
    expect(res.json.spec.steps.map((s: { kind: string }) => s.kind)).toEqual([
      "agent_task",
      "wait_decision",
      "wait_duration",
      "connector_action",
    ]);
    expect(res.json.spec.triggers).toEqual([{ kind: "event", event: "issue.created" }]);
    expect(res.json.summary).toStartWith("Rascunho");
    expect(await counts()).toEqual(before);
    expect(
      (await call(bia, "POST", `${ws}/processes/draft`, { sectorId: sales, description: "algo aqui" }))
        .status,
    ).toBe(403);
  });

  test("simulate records what the run would write, with the gate's decision, and writes nothing", async () => {
    const p = await newProcess(lia, [
      code("calc", { total: "$.input.amount" }),
      {
        id: "notify",
        title: "Email the customer",
        kind: "connector_action",
        config: { service: "gmail", action: "send", effect: "K2" },
      },
      {
        id: "pay",
        title: "Refund the card",
        kind: "connector_action",
        config: { service: "stripe", action: "refund", effect: "K3" },
      },
      {
        id: "log",
        title: "Delete the ticket",
        kind: "mutate_workspace",
        config: { target: "issue", operation: "delete" },
      },
    ]);
    await call(lia, "PATCH", `${ws}/processes/${p.id}`, {
      draftSpec: spec(
        [
          code("calc", { total: "$.input.amount" }),
          {
            id: "notify",
            title: "Email the customer",
            kind: "connector_action",
            config: { service: "gmail", action: "send", effect: "K2" },
          },
          {
            id: "pay",
            title: "Refund the card",
            kind: "connector_action",
            config: { service: "stripe", action: "refund", effect: "K3" },
          },
          {
            id: "log",
            title: "Delete the ticket",
            kind: "mutate_workspace",
            config: { target: "issue", operation: "delete" },
          },
        ],
        [
          { from: "calc", to: "notify" },
          { from: "notify", to: "pay" },
          { from: "pay", to: "log" },
        ],
        "calc",
      ),
    });
    const before = await counts();
    const callsBefore = connectorCalls;
    const sim = await call(lia, "POST", `${ws}/processes/${p.id}/simulate`, {
      draft: true,
      input: { amount: 40 },
    });
    expect(sim.status).toBe(200);
    expect(sim.json.simulation.status).toBe("succeeded");
    // Sending is K3 on the server, whatever the spec declared.
    expect(sim.json.simulation.wouldDo).toEqual([
      { tool: "gmail.send", title: "Email the customer", effect: "K3", decision: "ask" },
      { tool: "stripe.refund", title: "Refund the card", effect: "K3", decision: "ask" },
      { tool: "workspace.issue.delete", title: "Delete the ticket", effect: "K3", decision: "ask" },
    ]);
    expect(await counts()).toEqual(before);
    expect(connectorCalls).toBe(callsBefore);

    // A dry run through the motor keeps only its own run record: no step rows, keys, decisions or calls.
    await call(lia, "POST", `${ws}/processes/${p.id}/publish`, {});
    const mid = await counts();
    const dry = await call(lia, "POST", `${ws}/processes/${p.id}/runs`, {
      mode: "dry_run",
      input: { amount: 40 },
    });
    expect(dry.status).toBe(201);
    await motor.idle();
    const run = (
      await opened.db.select().from(schema.processRuns).where(eq(schema.processRuns.id, dry.json.run.id))
    )[0];
    expect(run?.status).toBe("succeeded");
    expect(run?.wouldDo?.map((w) => w.decision)).toEqual(["ask", "ask", "ask"]);
    // Not even a run event: a routine never fires on a dry run.
    const after = await counts();
    expect({ ...after, runs: after.runs - 1 }).toEqual(mid);
    expect(connectorCalls).toBe(callsBefore);
  });
});

describe("Round 2: inputs, keys, roles and the drafter's context (A8, A10, A11, A12)", () => {
  test("an input past 64 KB answers 413 on launch and simulate", async () => {
    const p = await newProcess();
    await call(lia, "POST", `${ws}/processes/${p.id}/publish`, {});
    const big = { blob: "x".repeat(70_000) };
    const launch = await call(lia, "POST", `${ws}/processes/${p.id}/runs`, { input: big });
    expect(launch.status).toBe(413);
    expect(launch.json.error.code).toBe("process.input_too_large");
    expect((await call(bia, "POST", `${ws}/processes/${p.id}/simulate`, { input: big })).status).toBe(413);
  });

  test("a client's dedupeKey is namespaced by mode: a dry run's key never answers a live launch", async () => {
    const p = await newProcess();
    await call(lia, "POST", `${ws}/processes/${p.id}/publish`, {});
    const dry = await call(lia, "POST", `${ws}/processes/${p.id}/runs`, { mode: "dry_run", dedupeKey: "k1" });
    const live = await call(lia, "POST", `${ws}/processes/${p.id}/runs`, { dedupeKey: "k1" });
    expect(live.status).toBe(201);
    expect(live.json.duplicate).toBe(false);
    expect(live.json.run.id).not.toBe(dry.json.run.id);
    const [row] = await opened.db
      .select()
      .from(schema.processRuns)
      .where(eq(schema.processRuns.id, live.json.run.id));
    expect(row?.dedupeKey).toBe("http:live:k1");
    await motor.idle();
  });

  test("a lead removed after the request's check publishes and launches nothing", async () => {
    const p = await newProcess();
    await call(lia, "POST", `${ws}/processes/${p.id}/publish`, {});
    await call(lia, "PATCH", `${ws}/processes/${p.id}`, {
      draftSpec: spec([code("calc", { v: 2 })], [], "calc"),
    });
    const me = { workspaceId: ws, userId: lia.id, role: "member" as const, handle: "lia" };
    const access = await processAccess(opened.db, me, p.id);
    await opened.db
      .update(schema.sectorMembers)
      .set({ role: "member" })
      .where(eq(schema.sectorMembers.userId, lia.id));
    try {
      const err = await publishProcess(opened.db, access, { by: lia.id, note: null, at: new Date() }).catch(
        (e) => e,
      );
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(403);
      const launched = await motor
        .launch({
          workspaceId: ws,
          processId: p.id,
          input: {},
          trigger: "manual",
          startedBy: { type: "person", id: lia.id },
          authorize: { userId: lia.id },
        })
        .catch((e) => e);
      expect((launched as HttpError).status).toBe(403);
    } finally {
      await opened.db
        .update(schema.sectorMembers)
        .set({ role: "lead" })
        .where(eq(schema.sectorMembers.userId, lia.id));
    }
  });

  test("the drafter's model sees only official policies the caller reads, and who asks", async () => {
    const page = (id: string, extra: Record<string, unknown>) => {
      const docStatus = (extra.docStatus as "draft" | "official" | "archived" | undefined) ?? "official";
      return opened.db.insert(schema.knowledgePages).values({
        id,
        workspaceId: ws,
        slug: id,
        title: `Title ${id}`,
        docKind: "policy",
        docStatus,
        officialVersion: docStatus === "official" ? ((extra.version as number | undefined) ?? 1) : null,
        updatedBy: { type: "person", id: ana.id } as never,
        ...extra,
      });
    };
    await page("pg_sales", { sectorId: sales });
    await page("pg_global", { sectorId: null });
    await page("pg_draft", { sectorId: sales, docStatus: "draft" });
    await page("pg_secret", { sectorId: sales, access: { kind: "private", principals: ["user:u_ana"] } });
    completerSaw.length = 0;
    const res = await call(lia, "POST", `${ws}/processes/draft`, {
      sectorId: sales,
      description: "verificar a política",
    });
    expect(res.status).toBe(200);
    const seen = completerSaw[0] as { context: { policies: { id: string }[] }; caller: unknown };
    expect(seen.context.policies.map((p) => p.id).sort()).toEqual(["pg_global", "pg_sales"]);
    expect(JSON.stringify(seen.context)).not.toContain("pg_secret");
    expect(seen.caller).toEqual({ workspaceId: ws, sectorId: sales, actor: { type: "person", id: lia.id } });
  });
});
