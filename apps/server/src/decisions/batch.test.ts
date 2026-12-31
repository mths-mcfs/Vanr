import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { DecisionItem, Role } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { swapPrincipal } from "../../test/principal";
import { memberOf, seedWorkspace } from "../../test/seed";
import type { AppDeps, AppEnv, WorkspaceMember } from "../context";
import { errorBody, HttpError } from "../http";
import { registerDecisions } from "../routes/decisions";
import type { RunningServer } from "../server";
import { type BatchResolveInput, type BatchResolveResult, batchResolveDecisions } from "./batch";
import { type DecisionInput, type DecisionRow, fromApproval } from "./projectors";
import { type DecisionPorts, enqueueDecision, resolveDecision } from "./service";

const { approvals, decisionItems } = schema;

let server: RunningServer;
let ws: string;
let sectorA: string;
let sectorB: string;
let agentId: string;
let app: Hono<AppEnv>;
let caller: WorkspaceMember;
const people: Record<"ana" | "bia" | "caio" | "dani", WorkspaceMember> = {} as never;
const waiting = new Set<string>();
const woken: string[] = [];

const unused = async (): Promise<never> => {
  throw new Error("a batch writes no wiki page and no precedent");
};
const ports: DecisionPorts = { wiki: { writePage: unused }, memory: { writePrecedent: unused } };

beforeAll(async () => {
  server = await startTestServer({
    runtime: (port) => ({
      ...port,
      awaitsApproval: (id) => waiting.has(id),
      resolveApproval: (id, outcome) => {
        woken.push(`${id}:${outcome.decision}`);
        return true;
      },
    }),
  });
  const ana = await signedIn(server, "Ana", "ana@batch.test");
  ({ workspaceId: ws } = await seedWorkspace(server, ana, "Ops"));
  people.ana = { workspaceId: ws, userId: ana.user.id, role: "owner", handle: "ana" };
  for (const [key, role] of [
    ["bia", "member"],
    ["caio", "member"],
    ["dani", "admin"],
  ] as ["bia" | "caio" | "dani", Role][]) {
    const person = await memberOf(server, ws, key, `${key}@batch.test`, role);
    people[key] = { workspaceId: ws, userId: person.user.id, role, handle: key };
  }
  const { db } = server.deps;
  sectorA = newId("sec");
  sectorB = newId("sec");
  await db.insert(schema.sectors).values([
    { id: sectorA, workspaceId: ws, name: "Finance", slug: "finance" },
    { id: sectorB, workspaceId: ws, name: "Sales", slug: "sales" },
  ]);
  await db.insert(schema.sectorMembers).values([
    { workspaceId: ws, sectorId: sectorA, userId: people.bia.userId, role: "lead" },
    { workspaceId: ws, sectorId: sectorA, userId: people.caio.userId, role: "member" },
  ]);
  agentId = newId("agt");
  await swapPrincipal(db, {
    id: agentId,
    workspaceId: ws,
    name: "Lia",
    handle: "lia",
    model: "claude-haiku-5-5",
    ownerUserId: people.ana.userId,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
  app = new Hono<AppEnv>();
  app.onError((err, c) =>
    err instanceof HttpError
      ? c.json(errorBody(err.code, err.message, err.params), err.status)
      : c.json(errorBody("internal", String(err)), 500),
  );
  app.use("*", async (c, next) => {
    c.set("deps", server.deps);
    c.set("member", caller);
    await next();
  });
  registerDecisions(app, ports);
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
});

async function gap(over: Partial<DecisionInput> = {}): Promise<DecisionRow> {
  const { row } = await enqueueDecision(server.deps.db, {
    workspaceId: ws,
    sectorId: sectorA,
    kind: "knowledge_gap",
    title: "Which discount applies?",
    dedupeKey: newId("dec"),
    ...over,
  });
  return row;
}

const ask = (payload: Record<string, unknown>) => gap({ kind: "process_ask", payload });

async function approvalItem(over: Partial<typeof approvals.$inferInsert> = {}) {
  const { db } = server.deps;
  const [approval] = await db
    .insert(approvals)
    .values({
      id: newId("apr"),
      workspaceId: ws,
      agentId,
      tool: "mail_send",
      scope: "mail",
      title: "Send the email",
      effect: "K2",
      payloadHash: "hash-seen",
      requesterUserId: people.ana.userId,
      expiresAt: new Date(Date.now() + 3_600_000),
      ...over,
    })
    .returning();
  if (!approval) throw new Error("no approval");
  waiting.add(approval.id);
  return (await enqueueDecision(db, fromApproval(approval))).row;
}

const inputFor = (rows: DecisionRow[], over: Partial<BatchResolveInput> = {}): BatchResolveInput => ({
  items: rows.map((row) => ({ id: row.id, updatedAt: row.updatedAt.toISOString() })),
  outcome: "resolved",
  choice: "10%",
  ...over,
});

const batch = (me: WorkspaceMember, input: BatchResolveInput, deps: AppDeps = server.deps) =>
  batchResolveDecisions(deps, ports, me, input);

const post = (me: WorkspaceMember, json: unknown) => {
  caller = me;
  return app.request(`/api/v1/workspaces/${ws}/decisions/batch-resolve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(json),
  });
};

async function rowOf(id: string): Promise<DecisionRow> {
  const [row] = await server.deps.db.select().from(decisionItems).where(eq(decisionItems.id, id));
  if (!row) throw new Error("no item");
  return row;
}

async function expectRefused(
  rows: DecisionRow[],
  code: string,
  over: Partial<BatchResolveInput> = {},
  me = people.dani,
) {
  const before = await Promise.all(rows.map((row) => rowOf(row.id)));
  await expect(batch(me, inputFor(rows, over))).rejects.toMatchObject({ status: 400, code });
  expect(await Promise.all(rows.map((row) => rowOf(row.id)))).toEqual(before);
}

const idsOf = (items: DecisionItem[]) => items.map((item) => item.id);
const codesOf = (out: BatchResolveResult) => Object.fromEntries(out.failed.map((f) => [f.id, f.code]));

function changedBeforeLock(change: () => Promise<unknown>): AppDeps {
  const db = new Proxy(server.deps.db, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "transaction") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: Parameters<typeof target.transaction>) => {
        await change();
        return target.transaction(...args);
      };
    },
  });
  return { ...server.deps, db };
}

describe("homogeneous batches", () => {
  test("a lead resolves gaps in id order and each one signals once", async () => {
    const rows = [await gap(), await gap(), await gap()];
    const published = new Map<string, unknown[]>();
    const stop = server.deps.hub.onPublish((topic, event) => {
      if (event.type === "decision.updated")
        published.set(topic, [...(published.get(topic) ?? []), event.decisionId]);
    });
    const out = await batch(people.bia, inputFor(rows.toReversed(), { choice: " 10% ", note: "Same rule" }));
    stop();
    const sorted = rows.map((row) => row.id).sort();
    expect(out.failed).toEqual([]);
    expect(idsOf(out.resolved)).toEqual(sorted);
    expect(published.size).toBeGreaterThan(0);
    for (const signaled of published.values()) expect(signaled).toEqual(sorted);
    for (const id of sorted)
      expect(await rowOf(id)).toMatchObject({
        status: "resolved",
        resolvedBy: people.bia.userId,
        resolution: { choice: "10%", note: "Same rule" },
      });
  });

  test("the route resolves questions whose options match in any order, and dismisses any options", async () => {
    const same = [await ask({ options: ["refund", "deny"] }), await ask({ options: ["deny", "refund"] })];
    const resolved = await post(people.bia, inputFor(same, { choice: "refund" }));
    expect(resolved.status).toBe(200);
    const out = (await resolved.json()) as BatchResolveResult;
    expect(out.failed).toEqual([]);
    expect(out.resolved.map((item) => item.status)).toEqual(["resolved", "resolved"]);

    const mixed = [await ask({ options: ["a"] }), await ask({ options: ["b"] })];
    const dismissed = await post(
      people.bia,
      inputFor(mixed, { outcome: "dismissed", choice: "dismiss", note: null }),
    );
    expect(dismissed.status).toBe(200);
    expect(((await dismissed.json()) as BatchResolveResult).resolved.map((item) => item.status)).toEqual([
      "dismissed",
      "dismissed",
    ]);
  });

  test("an admin crosses sectors", async () => {
    const out = await batch(people.dani, inputFor([await gap(), await gap({ sectorId: sectorB })]));
    expect(out.resolved).toHaveLength(2);
  });

  test("approvals are rejected together, and approved only when there is no payload hash", async () => {
    const hashed = [await approvalItem(), await approvalItem()];
    const rejected = await batch(people.ana, inputFor(hashed, { choice: "reject" }));
    expect(rejected.failed).toEqual([]);
    for (const row of hashed) expect(woken).toContain(`${row.approvalId}:rejected`);
    const plain = await approvalItem({ payloadHash: null });
    expect((await batch(people.ana, inputFor([plain], { choice: "approve" }))).resolved).toHaveLength(1);
    expect(woken).toContain(`${plain.approvalId}:approved`);
  });
});

describe("whole-batch refusals", () => {
  test("mixed kinds, sectors, incident groups and options", async () => {
    const mixes: [DecisionRow[], WorkspaceMember][] = [
      [[await gap(), await ask({ options: [] })], people.dani],
      [[await gap(), await gap({ sectorId: null })], people.bia],
      [[await gap(), await gap({ subjectKind: "process_failure_group", subjectId: "g" })], people.dani],
      [[await gap(), await gap({ subjectKind: "process_step", subjectId: "s" })], people.dani],
      [
        [
          await gap({ kind: "cross_sector_debate", subjectKind: "debate", subjectId: "d" }),
          await gap({ kind: "cross_sector_debate", subjectKind: "process_step", subjectId: "s" }),
        ],
        people.dani,
      ],
      [[await ask({ options: ["a", "b"] }), await ask({ options: ["a", "c"] })], people.dani],
      [[await ask({ options: ["a"] }), await ask({ options: ["a"], allowFreeText: true })], people.dani],
    ];
    for (const [rows, me] of mixes) await expectRefused(rows, "batch.heterogeneous", { choice: "a" }, me);
  });

  test("K3, read from the approval when there is one", async () => {
    for (const outcome of ["resolved", "dismissed"] as const)
      await expectRefused([await gap(), await gap({ effect: "K3" })], "batch.k3_forbidden", { outcome });
    const approval = await approvalItem({ effect: "K3", payloadHash: null });
    await server.deps.db.update(decisionItems).set({ effect: "K1" }).where(eq(decisionItems.id, approval.id));
    await expectRefused([await rowOf(approval.id)], "batch.k3_forbidden", { choice: "reject" }, people.ana);
  });

  test("personal browser interventions", async () => {
    const rows = [
      await gap({ subjectKind: "browser_intervention", subjectId: "bi_1" }),
      await gap({ payload: { browserIntervention: { id: "bi_2" } } }),
      await gap({ payload: { profileId: "prof_1" } }),
      await gap({ payload: { tool: "browser_click" } }),
    ];
    for (const row of rows)
      for (const outcome of ["resolved", "dismissed"] as const)
        await expectRefused([row], "batch.browser_intervention_forbidden", { outcome });
    const approval = await approvalItem({ tool: "browser_click", payloadHash: null });
    await server.deps.db.update(decisionItems).set({ payload: {} }).where(eq(decisionItems.id, approval.id));
    await expectRefused(
      [await rowOf(approval.id)],
      "batch.browser_intervention_forbidden",
      { choice: "reject" },
      people.ana,
    );
  });

  test("unknown effects are never answered in batch, only dismissed", async () => {
    for (const payload of [
      { errorCode: "process.effect_unknown" },
      { bulkRetryAllowed: false },
      { incidentGroup: { errorCode: "process.effect_unknown" } },
      { incidentGroup: { bulkRetryAllowed: false } },
    ]) {
      const row = await gap({ payload });
      await expectRefused([row], "batch.effect_unknown_forbidden", { choice: "retry" });
      await expectRefused([row], "batch.effect_unknown_forbidden", { choice: "dismiss" });
      const out = await batch(people.dani, inputFor([row], { outcome: "dismissed", choice: "retry_all" }));
      expect(out.resolved[0]).toMatchObject({ status: "dismissed", resolution: { choice: "dismiss" } });
    }
  });

  test("approving what carries a payload hash", async () => {
    await expectRefused(
      [await approvalItem()],
      "batch.approval_hash_required",
      { choice: " approve " },
      people.ana,
    );
    const desk = await gap({
      kind: "desk_handoff",
      subjectKind: "desk_conversation",
      subjectId: "conv_1",
      payload: { tool: "desk.send_message", payloadHash: "hash-seen" },
    });
    await expectRefused([desk], "batch.approval_hash_required", { choice: "approve" });
    const stepAsk = await gap({
      kind: "process_ask",
      subjectKind: "process_step",
      subjectId: "step_1",
      effect: "K2",
      payload: {
        options: ["approve", "reject"],
        allowFreeText: false,
        effect: "K2",
        payloadHash: "hash-step",
        tool: "mail.send",
      },
    });
    await expectRefused([stepAsk], "batch.approval_hash_required", { choice: "approve" });
  });

  test("duplicated ids, no items and more than fifty", async () => {
    const row = await gap();
    await expectRefused([row, row], "batch.duplicate_items");
    const item = { id: row.id, updatedAt: row.updatedAt.toISOString() };
    const tooMany = Array.from({ length: 51 }, (_, i) => ({ ...item, id: `dec_${i}` }));
    for (const items of [[], tooMany]) {
      await expect(batch(people.dani, inputFor([], { items }))).rejects.toMatchObject({ status: 400 });
      expect((await post(people.dani, inputFor([], { items }))).status).toBe(400);
    }
    const invalid = [
      { items: [{ ...item, updatedAt: "yesterday" }] },
      { items: [{ ...item, updatedAt: "" }] },
      { items: [{ ...item, payloadHash: "x" }] },
      { choice: "  " },
      { outcome: "expired" },
      { wiki: {} },
    ];
    for (const over of invalid)
      expect((await post(people.dani, { ...inputFor([row]), ...over })).status).toBe(400);
    const duplicated = await post(people.dani, inputFor([row, row]));
    expect(await duplicated.json()).toMatchObject({ error: { code: "batch.duplicate_items" } });
    expect((await rowOf(row.id)).status).toBe("pending");
  });
});

describe("item failures", () => {
  test("a stale item fails untouched while the others resolve", async () => {
    const rows = [await gap(), await gap(), await gap()];
    const stale = rows[1] as DecisionRow;
    const input = inputFor(rows);
    await server.deps.db
      .update(decisionItems)
      .set({ title: "Edited", updatedAt: new Date(stale.updatedAt.getTime() + 5_000) })
      .where(eq(decisionItems.id, stale.id));
    const out = await batch(people.bia, input);
    expect(codesOf(out)).toEqual({ [stale.id]: "stale" });
    expect(out.resolved).toHaveLength(2);
    expect(await rowOf(stale.id)).toMatchObject({ status: "pending", title: "Edited", resolution: null });
  });

  test("a stale approval stays pending and wakes nobody", async () => {
    const row = await approvalItem();
    const out = await batch(people.ana, {
      ...inputFor([row], { choice: "reject" }),
      items: [{ id: row.id, updatedAt: new Date(0).toISOString() }],
    });
    expect(codesOf(out)).toEqual({ [row.id]: "stale" });
    expect((await rowOf(row.id)).status).toBe("pending");
    const [approval] = await server.deps.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, row.approvalId as string));
    expect(approval?.status).toBe("pending");
    expect(woken).not.toContain(`${row.approvalId}:rejected`);
  });

  test("stale approval requests do not cancel or reconcile before checking updatedAt", async () => {
    const staleDate = new Date(0).toISOString();
    const gone = await approvalItem();
    waiting.delete(gone.approvalId as string);
    const goneOut = await batch(people.ana, {
      ...inputFor([gone], { choice: "reject" }),
      items: [{ id: gone.id, updatedAt: staleDate }],
    });
    expect(codesOf(goneOut)).toEqual({ [gone.id]: "stale" });
    expect((await rowOf(gone.id)).status).toBe("pending");
    const [goneApproval] = await server.deps.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, gone.approvalId as string));
    expect(goneApproval?.status).toBe("pending");

    const settled = await approvalItem();
    await server.deps.db
      .update(approvals)
      .set({ status: "rejected", deciderUserId: people.ana.userId, decidedAt: new Date() })
      .where(eq(approvals.id, settled.approvalId as string));
    const settledOut = await batch(people.ana, {
      ...inputFor([settled], { choice: "reject" }),
      items: [{ id: settled.id, updatedAt: staleDate }],
    });
    expect(codesOf(settledOut)).toEqual({ [settled.id]: "stale" });
    expect((await rowOf(settled.id)).status).toBe("pending");
  });

  test("each item keeps its own permission, and a hidden one looks missing", async () => {
    const own = await gap();
    expect(codesOf(await batch(people.caio, inputFor([own])))).toEqual({ [own.id]: "forbidden" });
    const hidden = await gap({ sectorId: sectorB, effect: "K3" });
    const missing = { ...own, id: "dec_missing" };
    const out = await batch(people.bia, inputFor([own, hidden, missing]));
    expect(idsOf(out.resolved)).toEqual([own.id]);
    const notFound = { code: "not_found", message: "Decision not found" };
    expect(out.failed).toHaveLength(2);
    expect(out.failed).toContainEqual({ id: hidden.id, ...notFound });
    expect(out.failed).toContainEqual({ id: missing.id, ...notFound });
    expect((await rowOf(hidden.id)).status).toBe("pending");
    expect(await batch(people.bia, inputFor([hidden]))).toEqual({
      resolved: [],
      failed: [{ id: hidden.id, ...notFound }],
    });
  });

  test("a lead of one sector does not resolve another sector they can see", async () => {
    const { db } = server.deps;
    const membership = {
      workspaceId: ws,
      sectorId: sectorB,
      userId: people.bia.userId,
      role: "member" as const,
    };
    await db.insert(schema.sectorMembers).values(membership);
    const other = await gap({ sectorId: sectorB });
    const out = await batch(people.bia, inputFor([other]));
    await db.delete(schema.sectorMembers).where(eq(schema.sectorMembers.sectorId, sectorB));
    expect(codesOf(out)).toEqual({ [other.id]: "forbidden" });
  });

  test("an item already decided is reported", async () => {
    const row = await gap();
    await resolveDecision(server.deps, ports, people.bia, row.id, {
      outcome: "resolved",
      choice: "5%",
      note: null,
    });
    expect(codesOf(await batch(people.bia, inputFor([row])))).toEqual({
      [row.id]: "decision.already_resolved",
    });
    expect((await rowOf(row.id)).resolution).toMatchObject({ choice: "5%" });
  });
});

describe("changes between the first read and the lock", () => {
  test("the locked row is checked again for every veto", async () => {
    const cases: [Partial<typeof decisionItems.$inferInsert>, string][] = [
      [{ effect: "K3" }, "batch.k3_forbidden"],
      [{ payload: { profileId: "prof_1" } }, "batch.browser_intervention_forbidden"],
      [{ payload: { bulkRetryAllowed: false } }, "batch.effect_unknown_forbidden"],
      [{ kind: "premise_challenged" }, "batch.heterogeneous"],
    ];
    for (const [change, code] of cases) {
      const row = await gap();
      const deps = changedBeforeLock(() =>
        server.deps.db.update(decisionItems).set(change).where(eq(decisionItems.id, row.id)),
      );
      expect(codesOf(await batch(people.bia, inputFor([row]), deps))).toEqual({ [row.id]: code });
      expect((await rowOf(row.id)).status).toBe("pending");
    }
  });

  test("the locked approval is what counts, not the one read before", async () => {
    const cases: [Partial<typeof approvals.$inferInsert>, string][] = [
      [{ effect: "K3" }, "batch.k3_forbidden"],
      [{ payloadHash: "hash-new" }, "batch.approval_hash_required"],
    ];
    for (const [change, code] of cases) {
      const row = await approvalItem({ payloadHash: null });
      const deps = changedBeforeLock(() =>
        server.deps.db
          .update(approvals)
          .set(change)
          .where(eq(approvals.id, row.approvalId as string)),
      );
      const out = await batch(people.ana, inputFor([row], { choice: "approve" }), deps);
      expect(codesOf(out)).toEqual({ [row.id]: code });
      expect((await rowOf(row.id)).status).toBe("pending");
      expect(woken).not.toContain(`${row.approvalId}:approved`);
    }
  });

  test("process_ask payloadHash added before the lock is refused", async () => {
    const row = await gap({
      kind: "process_ask",
      subjectKind: "process_step",
      subjectId: "step_race",
      effect: "K2",
      payload: { options: ["approve", "reject"], allowFreeText: false, tool: "mail.send" },
    });
    const deps = changedBeforeLock(() =>
      server.deps.db
        .update(decisionItems)
        .set({
          payload: {
            options: ["approve", "reject"],
            allowFreeText: false,
            tool: "mail.send",
            payloadHash: "hash-late",
          },
        })
        .where(eq(decisionItems.id, row.id)),
    );
    expect(codesOf(await batch(people.bia, inputFor([row], { choice: "approve" }), deps))).toEqual({
      [row.id]: "batch.approval_hash_required",
    });
    expect((await rowOf(row.id)).status).toBe("pending");
  });

  test("revoking lead role before the lock rejects the item inside the transaction", async () => {
    const row = await gap();
    const { db } = server.deps;
    const whereLead = and(
      eq(schema.sectorMembers.workspaceId, ws),
      eq(schema.sectorMembers.sectorId, sectorA),
      eq(schema.sectorMembers.userId, people.bia.userId),
    );
    const deps = changedBeforeLock(() =>
      db.update(schema.sectorMembers).set({ role: "member" }).where(whereLead),
    );
    const out = await batch(people.bia, inputFor([row]), deps);
    await db.update(schema.sectorMembers).set({ role: "lead" }).where(whereLead);
    expect(codesOf(out)).toEqual({ [row.id]: "forbidden" });
    expect((await rowOf(row.id)).status).toBe("pending");
  });
});
