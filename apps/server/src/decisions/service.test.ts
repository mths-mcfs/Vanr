// The decision queue on PGlite: queueing with dedupe, the 0019 invariants it leans on, resolving with the wiki
// and memory writers in one transaction, the wake intent on both sides of the commit, who sees and who
// resolves, an approval's item resolved through the approval's path, and coverage. The races on a real
// Postgres are in test/decisions-lock.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ActorRef, DecisionItem, KnowledgeCoverage, Role } from "@vanr/contract";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { memberOf, seedWorkspace } from "../../test/seed";
import type { AppEnv, WorkspaceMember } from "../context";
import { isUniqueViolation } from "../db-errors";
import { errorBody, HttpError } from "../http";
import { registerDecisions } from "../routes/decisions";
import type { RunningServer } from "../server";
import { coverageFor } from "./coverage";
import {
  fromApproval,
  fromCrossSectorDebate,
  fromDeskHandoff,
  fromKnowledgeGap,
  fromPremiseChallenged,
  fromProcessAsk,
  fromWikiPromoteConflict,
} from "./projectors";
import {
  DECISION_RESOLVED,
  type DecisionPorts,
  enqueueDecision,
  listDecisions,
  type ResolveInput,
  resolveDecision,
} from "./service";

const { decisionItems, domainEvents, approvals } = schema;

let server: RunningServer;
let ws: string;
const people: Record<"ana" | "bia" | "caio" | "dani", WorkspaceMember> = {} as never;
let sectorId: string;
let otherSectorId: string;
const waiting = new Set<string>();
const woken: { id: string; decision: string; payloadHash?: string }[] = [];

beforeAll(async () => {
  server = await startTestServer({
    runtime: (port) => ({
      ...port,
      awaitsApproval: (id) => waiting.has(id),
      resolveApproval: (id, outcome) => {
        woken.push({
          id,
          decision: outcome.decision,
          ...(outcome.payloadHash ? { payloadHash: outcome.payloadHash } : {}),
        });
        return true;
      },
    }),
  });
  const ana = await signedIn(server, "Ana", "ana@decisions.test");
  ({ workspaceId: ws } = await seedWorkspace(server, ana, "Ops"));
  const as = async (key: "bia" | "caio" | "dani", role: Role) => {
    const p = await memberOf(server, ws, key, `${key}@decisions.test`, role);
    people[key] = { workspaceId: ws, userId: p.user.id, role, handle: key };
  };
  people.ana = { workspaceId: ws, userId: ana.user.id, role: "owner", handle: "ana" };
  await as("bia", "member");
  await as("caio", "member");
  await as("dani", "admin");
  const { db } = server.deps;
  sectorId = newId("sec");
  otherSectorId = newId("sec");
  await db.insert(schema.sectors).values([
    { id: sectorId, workspaceId: ws, name: "Finance", slug: "finance" },
    { id: otherSectorId, workspaceId: ws, name: "Sales", slug: "sales" },
  ]);
  await db.insert(schema.sectorMembers).values([
    { workspaceId: ws, sectorId, userId: people.bia.userId, role: "lead" },
    { workspaceId: ws, sectorId, userId: people.caio.userId, role: "member" },
  ]);
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
});

/** A process of `sector` with one run waiting on a step. */
async function processRun(sector = sectorId) {
  const { db } = server.deps;
  const processId = newId("prc");
  const runId = newId("prun");
  const author: ActorRef = { type: "person", id: people.ana.userId };
  await db.insert(schema.processes).values({
    id: processId,
    workspaceId: ws,
    sectorId: sector,
    name: "Refund",
    status: "active",
    version: 1,
  });
  await db
    .insert(schema.processVersions)
    .values({ id: newId("prv"), workspaceId: ws, processId, n: 1, spec: {}, specHash: "h", author });
  await db.insert(schema.processRuns).values({
    id: runId,
    workspaceId: ws,
    sectorId: sector,
    processId,
    version: 1,
    status: "waiting",
    trigger: "manual",
    workflowId: `proc:${runId}`,
  });
  return { processId, runId };
}

/** A process run with an ask step waiting on its queued item. */
async function askItem(stepId = "approve-refund") {
  const { db } = server.deps;
  const { processId, runId } = await processRun();
  const { row } = await enqueueDecision(
    db,
    fromProcessAsk({
      workspaceId: ws,
      sectorId,
      processRunId: runId,
      stepId,
      attempt: 1,
      question: "Refund?",
    }),
  );
  await db.insert(schema.processRunSteps).values({
    id: newId("pstep"),
    workspaceId: ws,
    runId,
    stepId,
    kind: "ask",
    status: "waiting",
    decisionItemId: row.id,
  });
  return { item: row, processId, runId };
}

/** Writers that write through the transaction they get (a test event each), and count what ran after commit. */
function recordingPorts(opts: { failMemory?: boolean; failAfterCommit?: boolean; watch?: string } = {}) {
  const afterCommits: string[] = [];
  const seenAtCommit: string[] = [];
  const ports: DecisionPorts = {
    wiki: {
      async writePage(tx, input) {
        await insertDomainEvent(tx, {
          workspaceId: input.workspaceId,
          sectorId: input.sectorId ?? null,
          type: "test.wiki_written",
          payload: { title: input.title, docKind: input.docKind ?? null },
        });
        return {
          value: { pageId: "page_rule", version: 1 },
          afterCommit: async () => {
            // After the commit the item reads as resolved from outside the transaction.
            if (opts.watch) seenAtCommit.push((await itemRow(opts.watch)).status);
            afterCommits.push("wiki");
            if (opts.failAfterCommit) throw new Error("search index down");
          },
        };
      },
    },
    memory: {
      async writePrecedent(tx, input) {
        if (opts.failMemory) throw new Error("memory store down");
        await insertDomainEvent(tx, {
          workspaceId: input.workspaceId,
          sectorId: input.sectorId,
          type: "test.precedent_written",
          payload: { text: input.text, processId: input.processId },
        });
        return { value: { memoryId: "mem_1" }, afterCommit: async () => void afterCommits.push("memory") };
      },
    },
  };
  return { ports, afterCommits, seenAtCommit };
}

const full = (): ResolveInput => ({
  outcome: "resolved",
  choice: "refund",
  note: "Refund under 100 always",
  wiki: { pageId: null, title: "Refund rule", body: "Refunds under 100 go through.", docKind: "policy" },
  precedent: { text: "Refunded 80 without a manager", kind: "decision", scope: "process" },
});

async function eventsOf(type: string, workspaceId = ws) {
  return server.deps.db
    .select()
    .from(domainEvents)
    .where(and(eq(domainEvents.workspaceId, workspaceId), eq(domainEvents.type, type)));
}

async function itemRow(id: string) {
  const [row] = await server.deps.db.select().from(decisionItems).where(eq(decisionItems.id, id));
  if (!row) throw new Error("no item");
  return row;
}

async function status(p: Promise<unknown>): Promise<number | string> {
  try {
    await p;
    return 200;
  } catch (err) {
    if (err instanceof HttpError) return `${err.status}:${err.code}`;
    throw err;
  }
}

describe("queueing", () => {
  test("one open item per key; once it is resolved the same key queues a new one", async () => {
    const { db } = server.deps;
    const gap = fromKnowledgeGap({
      workspaceId: ws,
      sectorId,
      gap: "gap_criterion",
      question: "Which discount applies to resellers?",
      subjectKind: "action",
      subjectId: "act_1",
    });
    const first = await enqueueDecision(db, gap);
    const again = await enqueueDecision(db, gap);
    expect(first.queued).toBe(true);
    expect(again).toMatchObject({ queued: false, row: { id: first.row.id } });
    const { ports } = recordingPorts();
    await resolveDecision(server.deps, ports, people.dani, first.row.id, {
      outcome: "resolved",
      choice: "10%",
      note: null,
    });
    const next = await enqueueDecision(db, gap);
    expect(next.queued).toBe(true);
    expect(next.row.id).not.toBe(first.row.id);
    // The index is partial on `pending`: a second pending row with the key is still refused.
    const dup = await db
      .insert(decisionItems)
      .values({
        id: newId("dec"),
        workspaceId: ws,
        kind: "knowledge_gap",
        title: "x",
        dedupeKey: gap.dedupeKey,
      })
      .then(
        () => "inserted",
        (err: unknown) => (isUniqueViolation(err) ? "unique" : String(err)),
      );
    expect(dup).toBe("unique");
  });

  test("an item of a process run is in the run's sector, and a step only links its own run's items", async () => {
    const { db } = server.deps;
    const { runId } = await processRun();
    const wrongSector = await enqueueDecision(
      db,
      fromProcessAsk({
        workspaceId: ws,
        sectorId: otherSectorId,
        processRunId: runId,
        stepId: "s",
        attempt: 1,
        question: "?",
      }),
    ).then(
      () => "queued",
      (err: unknown) => String((err as { cause?: { message?: string } }).cause?.message ?? err),
    );
    expect(wrongSector).toContain("decision_items_process_run_sector_fk");
    const other = await askItem("other");
    const stepLink = await db
      .insert(schema.processRunSteps)
      .values({
        id: newId("pstep"),
        workspaceId: ws,
        runId,
        stepId: "s",
        kind: "ask",
        decisionItemId: other.item.id,
      })
      .then(
        () => "linked",
        (err: unknown) => String((err as { cause?: { message?: string } }).cause?.message ?? err),
      );
    expect(stepLink).toContain("process_run_steps_decision_tenant_fk");
  });

  test("every producer's item fits the table", async () => {
    const { db } = server.deps;
    const inputs = [
      fromWikiPromoteConflict({
        workspaceId: ws,
        sectorId,
        pageId: "pg_1",
        pageTitle: "Pricing",
        version: 3,
        conflicts: [{ pageId: "pg_2", title: "Old pricing", reason: "contradicts" }],
      }),
      fromCrossSectorDebate({
        workspaceId: ws,
        sectorId,
        debateId: "deb_1",
        question: "Ship the discount?",
        synthesis: "Sales yes, Finance no",
        objection: "Margin",
        sectors: [sectorId, otherSectorId],
        effect: "K2",
      }),
      fromPremiseChallenged({
        workspaceId: ws,
        sectorId,
        watcherId: "kw_1",
        pageId: "pg_1",
        title: "Stock is not 40",
        observed: "Base says 12",
        eventId: "evt_1",
      }),
      fromDeskHandoff({
        workspaceId: ws,
        sectorId: null,
        bridgeId: "br_1",
        conversationId: "cv_1",
        reason: "Asked for a human",
        title: "Maria on WhatsApp",
      }),
    ];
    const kinds = [];
    for (const input of inputs) kinds.push((await enqueueDecision(db, input)).row.kind);
    expect(kinds).toEqual([
      "wiki_promote_conflict",
      "cross_sector_debate",
      "premise_challenged",
      "desk_handoff",
    ]);
  });
});

describe("resolving", () => {
  test("the wiki page, the precedent, the item and the wake intent commit together; after-commit work runs after", async () => {
    const { item, processId, runId } = await askItem();
    const { ports, afterCommits, seenAtCommit } = recordingPorts({ watch: item.id });
    const out = await resolveDecision(server.deps, ports, people.bia, item.id, full());
    expect(out).toMatchObject({
      status: "resolved",
      resolvedBy: people.bia.userId,
      resolution: { choice: "refund", wikiPageId: "page_rule", precedentId: "mem_1" },
    });
    expect(afterCommits).toEqual(["wiki", "memory"]);
    expect(seenAtCommit).toEqual(["resolved"]);
    const precedents = (await eventsOf("test.precedent_written")).filter(
      (e) => e.payload.processId === processId,
    );
    expect(precedents).toHaveLength(1);
    const [wake] = (await eventsOf(DECISION_RESOLVED)).filter((e) => e.subjectId === item.id);
    expect(wake).toMatchObject({
      status: "pending",
      sectorId,
      dedupeKey: `decision_resolved:${item.id}`,
      payload: {
        decisionItemId: item.id,
        kind: "process_ask",
        status: "resolved",
        choice: "refund",
        processRunId: runId,
        workflowId: `proc:${runId}`,
        stepId: "approve-refund",
        attempt: 1,
      },
    });
  });

  test("a second resolution gets 409 and writes nothing", async () => {
    const { item } = await askItem();
    const first = recordingPorts();
    await resolveDecision(server.deps, first.ports, people.bia, item.id, full());
    const second = recordingPorts();
    expect(await status(resolveDecision(server.deps, second.ports, people.dani, item.id, full()))).toBe(
      "409:decision.already_resolved",
    );
    expect(second.afterCommits).toEqual([]);
    expect((await eventsOf(DECISION_RESOLVED)).filter((e) => e.subjectId === item.id)).toHaveLength(1);
    expect((await itemRow(item.id)).resolvedBy).toBe(people.bia.userId);
  });

  test("a failure inside the transaction leaves the item pending, with no page, precedent or wake intent", async () => {
    const { item } = await askItem();
    const wikiBefore = (await eventsOf("test.wiki_written")).length;
    const { ports, afterCommits } = recordingPorts({ failMemory: true });
    await expect(resolveDecision(server.deps, ports, people.bia, item.id, full())).rejects.toThrow(
      "memory store down",
    );
    expect(afterCommits).toEqual([]);
    expect((await itemRow(item.id)).status).toBe("pending");
    expect(await eventsOf("test.wiki_written")).toHaveLength(wikiBefore);
    expect((await eventsOf(DECISION_RESOLVED)).filter((e) => e.subjectId === item.id)).toHaveLength(0);
  });

  test("a crash after the commit, before the relay: the wake intent is durable and a retry records no second", async () => {
    const { item } = await askItem();
    const { ports, afterCommits } = recordingPorts({ failAfterCommit: true });
    // The after-commit failure is logged; the committed decision stands.
    const out = await resolveDecision(server.deps, ports, people.bia, item.id, full());
    expect(out.status).toBe("resolved");
    expect(afterCommits).toEqual(["wiki", "memory"]);
    const retry = recordingPorts();
    expect(await status(resolveDecision(server.deps, retry.ports, people.bia, item.id, full()))).toBe(
      "409:decision.already_resolved",
    );
    const wakes = (await eventsOf(DECISION_RESOLVED)).filter((e) => e.subjectId === item.id);
    expect(wakes.map((e) => e.status)).toEqual(["pending"]);
  });

  test("dismissing closes the item, writes nothing else and still wakes the run", async () => {
    const { item } = await askItem();
    const { ports, afterCommits } = recordingPorts();
    const out = await resolveDecision(server.deps, ports, people.bia, item.id, {
      outcome: "dismissed",
      choice: "dismiss",
      note: "no longer applies",
    });
    expect(out.status).toBe("dismissed");
    expect(afterCommits).toEqual([]);
    const [wake] = (await eventsOf(DECISION_RESOLVED)).filter((e) => e.subjectId === item.id);
    expect(wake?.payload).toMatchObject({ status: "dismissed", choice: "dismiss" });
    const again = await askItem("again");
    expect(
      await status(
        resolveDecision(server.deps, ports, people.bia, again.item.id, { ...full(), outcome: "dismissed" }),
      ),
    ).toBe("400:invalid_request");
  });

  test("an item outside a process run queues no wake intent; a precedent needs a sector", async () => {
    const { db } = server.deps;
    const { row } = await enqueueDecision(
      db,
      fromDeskHandoff({
        workspaceId: ws,
        sectorId: null,
        bridgeId: "b",
        conversationId: "c-nowake",
        reason: "",
        title: "T",
      }),
    );
    const { ports } = recordingPorts();
    expect(
      await status(
        resolveDecision(server.deps, ports, people.dani, row.id, {
          ...full(),
          wiki: undefined,
          precedent: { text: "x", kind: "fact", scope: "sector" },
        }),
      ),
    ).toBe("400:invalid_request");
    await resolveDecision(server.deps, ports, people.dani, row.id, {
      outcome: "resolved",
      choice: "took it",
      note: null,
    });
    expect((await eventsOf(DECISION_RESOLVED)).filter((e) => e.subjectId === row.id)).toHaveLength(0);
  });
});

describe("who sees and who resolves", () => {
  test("sector items: members see, leads and admins resolve; others neither", async () => {
    const { db } = server.deps;
    const { item } = await askItem();
    const { row: elsewhere } = await enqueueDecision(
      db,
      fromKnowledgeGap({
        workspaceId: ws,
        sectorId: otherSectorId,
        gap: "gap_evidence",
        question: "Q",
        subjectKind: "s",
        subjectId: "acl",
      }),
    );
    const ids = async (me: WorkspaceMember) =>
      (await listDecisions(db, me, { status: "open" })).map((d) => d.id);
    expect(await ids(people.caio)).toContain(item.id);
    expect(await ids(people.caio)).not.toContain(elsewhere.id);
    expect(await ids(people.dani)).toContain(elsewhere.id);
    const { ports } = recordingPorts();
    const minimal: ResolveInput = { outcome: "resolved", choice: "ok", note: null };
    expect(await status(resolveDecision(server.deps, ports, people.caio, item.id, minimal))).toBe(
      "403:forbidden",
    );
    expect(await status(resolveDecision(server.deps, ports, people.bia, elsewhere.id, minimal))).toBe(
      "404:not_found",
    );
    expect(await status(resolveDecision(server.deps, ports, people.dani, elsewhere.id, minimal))).toBe(200);
  });

  test("an item with no sector: every member sees it, only admins resolve it", async () => {
    const { db } = server.deps;
    const { row } = await enqueueDecision(
      db,
      fromDeskHandoff({
        workspaceId: ws,
        sectorId: null,
        bridgeId: "b",
        conversationId: "c-acl",
        reason: "",
        title: "T",
      }),
    );
    expect((await listDecisions(db, people.caio)).map((d) => d.id)).toContain(row.id);
    const { ports } = recordingPorts();
    const minimal: ResolveInput = { outcome: "resolved", choice: "ok", note: null };
    expect(await status(resolveDecision(server.deps, ports, people.bia, row.id, minimal))).toBe(
      "403:forbidden",
    );
    expect(await status(resolveDecision(server.deps, ports, people.dani, row.id, minimal))).toBe(200);
  });

  test("another workspace's item is not found", async () => {
    const zoe = await signedIn(server, "Zoe", "zoe@decisions.test");
    const { workspaceId: other } = await seedWorkspace(server, zoe, "Elsewhere");
    const { row } = await enqueueDecision(
      server.deps.db,
      fromDeskHandoff({
        workspaceId: other,
        sectorId: null,
        bridgeId: "b",
        conversationId: "c",
        reason: "",
        title: "T",
      }),
    );
    const { ports } = recordingPorts();
    expect(
      await status(
        resolveDecision(server.deps, ports, people.ana, row.id, {
          outcome: "resolved",
          choice: "x",
          note: null,
        }),
      ),
    ).toBe("404:not_found");
    expect((await listDecisions(server.deps.db, people.ana)).map((d) => d.id)).not.toContain(row.id);
  });
});

describe("an approval's item", () => {
  async function approvalItem(owner: WorkspaceMember, withRun = false) {
    const { db } = server.deps;
    const agentId = newId("agt");
    await db.insert(schema.agents).values({
      id: agentId,
      workspaceId: ws,
      name: "Lia",
      handle: `lia${agentId.slice(-6)}`,
      model: "claude-haiku-5-5",
      ownerUserId: owner.userId,
      appearance: { color: "blue", eyes: "dot", adornment: "none" },
    });
    const [approval] = await db
      .insert(approvals)
      .values({
        id: newId("apr"),
        workspaceId: ws,
        agentId,
        tool: "mail_send",
        scope: "mail",
        title: "Send the refund email",
        effect: "K3",
        payloadHash: "hash-seen",
        sectorId: withRun ? sectorId : null,
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning();
    if (!approval) throw new Error("no approval");
    const run = withRun ? await processRun() : null;
    const { row } = await enqueueDecision(db, fromApproval(approval, run?.runId ?? null));
    waiting.add(approval.id);
    return { approval, item: row };
  }

  test("only the agent's owner decides, only the effect they saw, and the waiting run is woken", async () => {
    const { approval, item } = await approvalItem(people.bia, true);
    const { ports } = recordingPorts();
    const approve = (me: WorkspaceMember, payloadHash?: string) =>
      resolveDecision(server.deps, ports, me, item.id, {
        outcome: "resolved",
        choice: "approve",
        note: null,
        ...(payloadHash ? { payloadHash } : {}),
      });
    // A workspace admin is not the owner, who is still a member.
    expect(await status(approve(people.dani, "hash-seen"))).toBe("403:forbidden");
    expect(await status(approve(people.bia, "another"))).toBe("409:approval.changed");
    const out = await approve(people.bia, "hash-seen");
    expect(out).toMatchObject({ status: "resolved", resolution: { choice: "approve" } });
    const [row] = await server.deps.db.select().from(approvals).where(eq(approvals.id, approval.id));
    expect(row).toMatchObject({ status: "approved", deciderUserId: people.bia.userId });
    expect(woken.filter((w) => w.id === approval.id)).toEqual([
      { id: approval.id, decision: "approved", payloadHash: "hash-seen" },
    ]);
    expect((await eventsOf(DECISION_RESOLVED)).filter((e) => e.subjectId === item.id)).toHaveLength(1);
    expect(await status(approve(people.bia, "hash-seen"))).toBe("409:decision.already_resolved");
  });

  test("decided on its own card first: the queue shows it resolved and a decision here gets 409", async () => {
    const { approval, item } = await approvalItem(people.ana);
    await server.deps.db
      .update(approvals)
      .set({ status: "rejected", decidedAt: new Date(), deciderUserId: people.ana.userId })
      .where(eq(approvals.id, approval.id));
    const listed = (await listDecisions(server.deps.db, people.ana, { status: "closed" })).find(
      (d) => d.id === item.id,
    );
    expect(listed?.status).toBe("resolved");
    const { ports } = recordingPorts();
    expect(
      await status(
        resolveDecision(server.deps, ports, people.ana, item.id, {
          outcome: "resolved",
          choice: "approve",
          note: null,
          payloadHash: "hash-seen",
        }),
      ),
    ).toBe("409:decision.already_resolved");
    expect(await itemRow(item.id)).toMatchObject({ status: "resolved", resolution: { choice: "reject" } });
  });

  test("the run already ended: the approval and its item close as canceled", async () => {
    const { approval, item } = await approvalItem(people.ana);
    waiting.delete(approval.id);
    const { ports } = recordingPorts();
    expect(
      await status(
        resolveDecision(server.deps, ports, people.ana, item.id, {
          outcome: "resolved",
          choice: "reject",
          note: null,
        }),
      ),
    ).toBe("409:approval.gone");
    expect((await itemRow(item.id)).status).toBe("canceled");
  });

  test("no wiki page or precedent rides on an approval", async () => {
    const { item } = await approvalItem(people.ana);
    const { ports } = recordingPorts();
    expect(
      await status(
        resolveDecision(server.deps, ports, people.ana, item.id, { ...full(), choice: "approve" }),
      ),
    ).toBe("400:invalid_request");
  });
});

describe("coverage", () => {
  test("counts the gate's calls and the gaps of the window, per sector and per workspace only", async () => {
    const zoe = await signedIn(server, "Zed", "zed@decisions.test");
    const { workspaceId: fresh } = await seedWorkspace(server, zoe, "Coverage");
    const { workspaceId: stranger } = await seedWorkspace(server, zoe, "Stranger");
    const { db } = server.deps;
    const sec = newId("sec");
    await db.insert(schema.sectors).values({ id: sec, workspaceId: fresh, name: "Ops", slug: "ops" });
    const at = new Date("2026-12-07T12:00:00Z");
    const daysAgo = (d: number) => new Date(at.getTime() - d * 86_400_000);
    const gate = (
      workspaceId: string,
      decision: "allow" | "ask" | "deny",
      createdAt: Date,
      sector: string | null,
    ) => ({
      id: newId("gd"),
      workspaceId,
      agentId: "agt_x",
      tool: "t",
      effect: "K1" as const,
      decision,
      sectorId: sector,
      createdAt,
    });
    await db
      .insert(schema.gateDecisions)
      .values([
        gate(fresh, "allow", daysAgo(1), sec),
        gate(fresh, "allow", daysAgo(2), sec),
        gate(fresh, "deny", daysAgo(3), sec),
        gate(fresh, "ask", daysAgo(10), sec),
        gate(fresh, "allow", daysAgo(40), sec),
        gate(fresh, "allow", daysAgo(1), null),
        gate(stranger, "allow", daysAgo(1), null),
      ]);
    const gap = (subjectId: string, createdAt: Date) => ({
      id: newId("dec"),
      workspaceId: fresh,
      sectorId: sec,
      kind: "knowledge_gap" as const,
      title: "gap",
      createdAt,
      subjectId,
    });
    await db.insert(decisionItems).values([gap("g1", daysAgo(5)), gap("g2", daysAgo(20))]);
    const port = coverageFor(db);
    const of = (sectorId: string | null, window: "7d" | "30d"): Promise<KnowledgeCoverage> =>
      port.coverage({ workspaceId: fresh, sectorId, window, at });
    expect(await of(sec, "7d")).toEqual({
      automatic: 2,
      blocked: 1,
      gaps: 1,
      sectorId: sec,
      total: 4,
      window: "7d",
    });
    expect(await of(sec, "30d")).toEqual({
      automatic: 2,
      blocked: 2,
      gaps: 2,
      sectorId: sec,
      total: 6,
      window: "30d",
    });
    expect(await of(null, "7d")).toEqual({
      automatic: 3,
      blocked: 1,
      gaps: 1,
      sectorId: null,
      total: 5,
      window: "7d",
    });
  });
});

describe("routes", () => {
  let app: Hono<AppEnv>;
  let as: WorkspaceMember;
  beforeAll(() => {
    // The routes as the server mounts them, behind a stand-in for the session and workspace middleware.
    app = new Hono<AppEnv>();
    app.onError((err, c) =>
      err instanceof HttpError
        ? c.json(errorBody(err.code, err.message, err.params), err.status)
        : c.json(errorBody("internal", String(err)), 500),
    );
    app.use("*", async (c, next) => {
      c.set("deps", server.deps);
      c.set("member", as);
      await next();
    });
    registerDecisions(app, recordingPorts().ports);
  });
  const call = (me: WorkspaceMember, path: string, json?: unknown) => {
    as = me;
    return app.request(`/api/v1/workspaces/${ws}${path}`, {
      method: json === undefined ? "GET" : "POST",
      ...(json === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(json) }),
    });
  };

  test("list, read, resolve and dismiss", async () => {
    const { item } = await askItem();
    const listed: { decisions: DecisionItem[] } = await body(
      await call(people.caio, "/decisions?status=open"),
    );
    expect(listed.decisions.map((d) => d.id)).toContain(item.id);
    expect((await call(people.caio, `/decisions/${item.id}`)).status).toBe(200);
    expect((await call(people.bia, `/decisions/${item.id}/resolve`, { choice: "ok", extra: 1 })).status).toBe(
      400,
    );
    expect((await call(people.caio, `/decisions/${item.id}/resolve`, { choice: "ok" })).status).toBe(403);
    const resolved = await call(people.bia, `/decisions/${item.id}/resolve`, {
      choice: "refund",
      precedent: { text: "Refunded", scope: "process" },
    });
    expect(resolved.status).toBe(200);
    expect(await body(resolved)).toMatchObject({ status: "resolved", resolution: { precedentId: "mem_1" } });
    expect((await call(people.bia, `/decisions/${item.id}/dismiss`, {})).status).toBe(409);
    const { item: other } = await askItem("dismissed");
    const dismissed = await call(people.bia, `/decisions/${other.id}/dismiss`, { note: "dup" });
    expect(await body(dismissed)).toMatchObject({ status: "dismissed", resolution: { note: "dup" } });
  });

  test("coverage: a sector's members and usage viewers only", async () => {
    expect((await call(people.caio, `/decisions/coverage?sectorId=${sectorId}&window=30d`)).status).toBe(200);
    expect((await call(people.caio, `/decisions/coverage?sectorId=${otherSectorId}`)).status).toBe(403);
    expect((await call(people.caio, "/decisions/coverage")).status).toBe(403);
    const all = await call(people.dani, "/decisions/coverage");
    expect(await body(all)).toMatchObject({ sectorId: null, window: "7d" });
  });
});
