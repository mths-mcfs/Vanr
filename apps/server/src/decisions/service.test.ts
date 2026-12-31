import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ActorRef, DecisionItem, KnowledgeCoverage, Role } from "@vanr/contract";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { swapPrincipal } from "../../test/principal";
import { memberOf, seedChannel, seedWorkspace } from "../../test/seed";
import type { AppEnv, WorkspaceMember } from "../context";
import { isUniqueViolation } from "../db-errors";
import { errorBody, HttpError } from "../http";
import { registerDecisions } from "../routes/decisions";
import type { RunningServer } from "../server";
import { wikiTxWriter } from "../wiki/official";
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
  getDecision,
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
let openBaseId: string;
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
  openBaseId = newId("dbs");
  await db.insert(schema.dbDatabases).values({
    id: openBaseId,
    workspaceId: ws,
    title: "Open Base",
    kind: "database",
    createdBy: { type: "person", id: people.ana.userId },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
});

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

async function approvalItem(
  owner: WorkspaceMember,
  withRun = false,
  more: { sector?: string; channelId?: string } = {},
) {
  const { db } = server.deps;
  const agentId = newId("agt");
  await swapPrincipal(db, {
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
      requesterUserId: owner.userId,
      sectorId: more.sector ?? (withRun ? sectorId : null),
      channelId: more.channelId ?? null,
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    .returning();
  if (!approval) throw new Error("no approval");
  const run = withRun ? await processRun(more.sector) : null;
  const { row } = await enqueueDecision(db, fromApproval(approval, run?.runId ?? null));
  waiting.add(approval.id);
  return { approval, item: row };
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

  test("S2: a knowledge gap queues one item per waiting run, and a retry of one run finds its own", async () => {
    const { db } = server.deps;
    const a = await processRun();
    const b = await processRun();
    const gap = (processRunId: string) =>
      fromKnowledgeGap({
        workspaceId: ws,
        sectorId,
        processRunId,
        gap: "gap_evidence",
        question: "Is it in stock?",
        subjectKind: "process_step",
        subjectId: "check-stock",
      });
    const first = await enqueueDecision(db, gap(a.runId));
    const second = await enqueueDecision(db, gap(b.runId));
    const retry = await enqueueDecision(db, gap(a.runId));
    expect([first.queued, second.queued, retry.queued]).toEqual([true, true, false]);
    expect([first.row.processRunId, second.row.processRunId]).toEqual([a.runId, b.runId]);
    expect(retry.row.id).toBe(first.row.id);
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
        databaseId: openBaseId,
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
    expect(wake?.payload).toMatchObject({ status: "dismissed", outcome: "dismissed", choice: null });
    const again = await askItem("again");
    expect(
      await status(
        resolveDecision(server.deps, ports, people.bia, again.item.id, { ...full(), outcome: "dismissed" }),
      ),
    ).toBe("400:invalid_request");
  });

  test("D6: a question with options takes one of them, unless it also allows a free answer", async () => {
    const { db } = server.deps;
    const ask = async (allowFreeText: boolean) => {
      const { runId } = await processRun();
      const question = { question: "Which carrier?", options: ["DHL", "UPS"], allowFreeText };
      const input = {
        workspaceId: ws,
        sectorId,
        processRunId: runId,
        stepId: "pick",
        attempt: 1,
        ...question,
      };
      return (await enqueueDecision(db, fromProcessAsk(input))).row;
    };
    const strict = await ask(false);
    const free = await ask(true);
    const padded = await ask(false);
    const { ports } = recordingPorts();
    const answer = (id: string, choice: string) =>
      resolveDecision(server.deps, ports, people.bia, id, { outcome: "resolved", choice, note: null });
    expect(await status(answer(strict.id, "FedEx"))).toBe("400:invalid_request");
    expect(await status(answer(strict.id, "UPS"))).toBe(200);
    expect(await status(answer(free.id, "FedEx"))).toBe(200);
    expect((await answer(padded.id, " UPS ")).resolution?.choice).toBe("UPS");
    const [wake] = (await eventsOf(DECISION_RESOLVED)).filter((e) => e.subjectId === padded.id);
    expect(wake?.payload).toMatchObject({ choice: "UPS" });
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
      (await listDecisions(db, me, { status: "open" })).decisions.map((d) => d.id);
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
    expect((await listDecisions(db, people.caio)).decisions.map((d) => d.id)).toContain(row.id);
    const { ports } = recordingPorts();
    const minimal: ResolveInput = { outcome: "resolved", choice: "ok", note: null };
    expect(await status(resolveDecision(server.deps, ports, people.bia, row.id, minimal))).toBe(
      "403:forbidden",
    );
    expect(await status(resolveDecision(server.deps, ports, people.dani, row.id, minimal))).toBe(200);
  });

  test("S4: an item about a wiki page follows the page's readers; a conflict on a page they don't read drops out", async () => {
    const { db } = server.deps;
    const page = async (title: string, access: unknown) => {
      const id = newId("pg");
      const updatedBy = { type: "person" as const, id: people.ana.userId };
      await db
        .insert(schema.knowledgePages)
        .values({ id, workspaceId: ws, slug: id, title, updatedBy, access: access as never });
      return id;
    };
    const secret = await page("Salaries", { kind: "private", principals: [`user:${people.ana.userId}`] });
    const open = await page("Pricing", null);
    const premise = fromPremiseChallenged({
      workspaceId: ws,
      sectorId: null,
      watcherId: "kw",
      pageId: secret,
      databaseId: openBaseId,
      title: "Premise",
      observed: "x",
      eventId: newId("evt"),
    });
    const conflict = fromWikiPromoteConflict({
      workspaceId: ws,
      sectorId: null,
      pageId: open,
      pageTitle: "Pricing",
      version: 1,
      conflicts: [
        { pageId: secret, title: "Salaries", reason: "says 10" },
        { pageId: open, title: "Pricing", reason: "itself" },
      ],
    });
    const onSecret = (await enqueueDecision(db, premise)).row;
    const onOpen = (await enqueueDecision(db, conflict)).row;
    const seen = async (me: WorkspaceMember) =>
      (await listDecisions(db, me)).decisions.filter((d) => d.id === onSecret.id || d.id === onOpen.id);
    const caio = await seen(people.caio);
    expect(caio.map((d) => d.id)).toEqual([onOpen.id]);
    expect(caio[0]?.payload.conflicts).toEqual([{ pageId: open, title: "Pricing", reason: "itself" }]);
    expect(caio[0]?.summary).toBe("");
    expect((await seen(people.ana)).map((d) => d.id).sort()).toEqual([onOpen.id, onSecret.id].sort());
    expect(await status(getDecision(db, people.caio, onSecret.id))).toBe("404:not_found");
  });

  test("S11: a page in the trash leaves the queue: as an item's subject or host page, and from a conflict list", async () => {
    const { db } = server.deps;
    const page = async (title: string) => {
      const id = newId("pg");
      const updatedBy = { type: "person" as const, id: people.ana.userId };
      await db.insert(schema.knowledgePages).values({ id, workspaceId: ws, slug: id, title, updatedBy });
      return id;
    };
    const trash = (id: string) =>
      db.update(schema.knowledgePages).set({ deletedAt: new Date() }).where(eq(schema.knowledgePages.id, id));
    const subject = await page("Refunds");
    const host = await page("Deals board");
    const watched = await page("Margins");
    const promoted = await page("Discounts");
    const rival = await page("Old discounts");
    const kept = await page("Sale rules");
    const onSubject = (
      await enqueueDecision(
        db,
        fromWikiPromoteConflict({
          workspaceId: ws,
          sectorId: null,
          pageId: subject,
          pageTitle: "Refunds",
          version: 1,
          conflicts: [],
        }),
      )
    ).row;
    const onHost = (
      await enqueueDecision(
        db,
        fromPremiseChallenged({
          workspaceId: ws,
          sectorId: null,
          watcherId: "kw",
          pageId: watched,
          databaseId: openBaseId,
          hostPageId: host,
          title: "Premise",
          observed: "x",
          eventId: newId("evt"),
        }),
      )
    ).row;
    const withRival = (
      await enqueueDecision(
        db,
        fromWikiPromoteConflict({
          workspaceId: ws,
          sectorId: null,
          pageId: promoted,
          pageTitle: "Discounts",
          version: 1,
          conflicts: [
            { pageId: rival, title: "Old discounts", reason: "says 5%" },
            { pageId: kept, title: "Sale rules", reason: "says 20%" },
          ],
        }),
      )
    ).row;
    const ids = [onSubject.id, onHost.id, withRival.id];
    const seen = async (me: WorkspaceMember) =>
      (await listDecisions(db, me)).decisions.filter((d) => ids.includes(d.id));
    expect((await seen(people.caio)).length).toBe(3);

    await trash(subject);
    await trash(host);
    await trash(rival);
    for (const me of [people.caio, people.ana]) {
      const left = await seen(me);
      expect(left.map((d) => d.id)).toEqual([withRival.id]);
      expect(left[0]?.payload.conflicts).toEqual([{ pageId: kept, title: "Sale rules", reason: "says 20%" }]);
      expect(await status(getDecision(db, me, onSubject.id))).toBe("404:not_found");
      expect(await status(getDecision(db, me, onHost.id))).toBe("404:not_found");
      expect((await getDecision(db, me, withRival.id)).payload.conflicts).toEqual([
        { pageId: kept, title: "Sale rules", reason: "says 20%" },
      ]);
    }
  });

  test("S6: the limit counts only what the viewer sees, and the cursor reaches the oldest item", async () => {
    const { db } = server.deps;
    const lane = newId("sec");
    await db.insert(schema.sectors).values({ id: lane, workspaceId: ws, name: "Lane", slug: lane });
    await db
      .insert(schema.sectorMembers)
      .values({ workspaceId: ws, sectorId: lane, userId: people.caio.userId });
    const base = Date.now() - 86_400_000;
    const rows = (n: number, sector: string, from: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: newId("dec"),
        workspaceId: ws,
        sectorId: sector,
        kind: "knowledge_gap" as const,
        title: `gap ${from + i}`,
        createdAt: new Date(base + from + i),
      }));
    const mine = [...rows(1, lane, 0), ...rows(180, lane, 121)];
    const hidden = rows(120, otherSectorId, 1);
    await db.insert(decisionItems).values([...mine, ...hidden]);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listDecisions(db, people.caio, {
        status: "open",
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...page.decisions.map((d) => d.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toContain(mine[0]?.id ?? "oldest");
    expect(seen.filter((id) => mine.some((m) => m.id === id))).toHaveLength(181);
    expect(seen.some((id) => hidden.some((h) => h.id === id))).toBe(false);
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
    expect((await listDecisions(server.deps.db, people.ana)).decisions.map((d) => d.id)).not.toContain(
      row.id,
    );
  });
});

describe("an approval's item", () => {
  test("only whoever asked decides, only the effect they saw, and the waiting run is woken", async () => {
    const { approval, item } = await approvalItem(people.bia, true);
    const { ports } = recordingPorts();
    const approve = (me: WorkspaceMember, payloadHash?: string) =>
      resolveDecision(server.deps, ports, me, item.id, {
        outcome: "resolved",
        choice: "approve",
        note: null,
        ...(payloadHash ? { payloadHash } : {}),
      });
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
    const listed = (await listDecisions(server.deps.db, people.ana, { status: "closed" })).decisions.find(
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

  test("S7: the queue shows the approval as it is now, after an edit changed its effect and text", async () => {
    const { approval, item } = await approvalItem(people.ana);
    await server.deps.db
      .update(approvals)
      .set({ effect: "K1", detail: "Updated", title: "Send the edited email" })
      .where(eq(approvals.id, approval.id));
    expect(await getDecision(server.deps.db, people.ana, item.id)).toMatchObject({
      effect: "K1",
      summary: "Updated",
      title: "Send the edited email",
    });
  });

  test("D3: an approval's reader outside its sector does not see the sector or the run", async () => {
    const hidden = await approvalItem(people.ana, true, { sector: otherSectorId });
    expect(await status(getDecision(server.deps.db, people.caio, hidden.item.id))).toBe("404:not_found");
    const [workspace] = await server.deps.db
      .select({ general: schema.workspaces.defaultChannelId })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, ws));
    const { item } = await approvalItem(people.ana, true, {
      sector: otherSectorId,
      channelId: workspace?.general ?? "",
    });
    expect(await getDecision(server.deps.db, people.caio, item.id)).toMatchObject({
      sectorId: null,
      processRunId: null,
    });
    expect(await getDecision(server.deps.db, people.ana, item.id)).toMatchObject({ sectorId: otherSectorId });
    const bySector = async (me: WorkspaceMember) =>
      (await listDecisions(server.deps.db, me, { sectorId: otherSectorId })).decisions.map((d) => d.id);
    expect(await bySector(people.caio)).not.toContain(item.id);
    expect(await bySector(people.ana)).toContain(item.id);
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
    const yan = await memberOf(server, fresh, "Yan", "yan@decisions.test");
    const secret = await seedChannel(server, fresh, {
      name: "secret",
      visibility: "private",
      members: [yan],
    });
    const kit = newId("agt");
    const appearance = { color: "blue", eyes: "dot", adornment: "none" } as const;
    await swapPrincipal(db, {
      id: kit,
      workspaceId: fresh,
      name: "Kit",
      handle: "kit",
      model: "claude-haiku-5-5",
      ownerUserId: yan.user.id,
      appearance,
    });
    const apr = newId("apr");
    await db.insert(approvals).values({
      id: apr,
      workspaceId: fresh,
      agentId: kit,
      tool: "t",
      scope: "s",
      title: "t",
      channelId: secret,
      expiresAt: at,
    });
    await db
      .insert(schema.gateDecisions)
      .values({ ...gate(fresh, "allow", daysAgo(1), null), approvalId: apr });
    const forYan = await coverageFor(db, { workspaceId: fresh, userId: yan.user.id }).coverage({
      workspaceId: fresh,
      sectorId: null,
      window: "7d",
      at,
    });
    expect(forYan.automatic).toBe(4);
    const port = coverageFor(db, { workspaceId: fresh, userId: zoe.user.id });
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
  const mount = (ports: DecisionPorts) => {
    const mounted = new Hono<AppEnv>();
    mounted.onError((err, c) =>
      err instanceof HttpError
        ? c.json(errorBody(err.code, err.message, err.params), err.status)
        : c.json(errorBody("internal", String(err)), 500),
    );
    mounted.use("*", async (c, next) => {
      c.set("deps", server.deps);
      c.set("member", as);
      await next();
    });
    registerDecisions(mounted, ports);
    return mounted;
  };
  beforeAll(() => {
    app = mount(recordingPorts().ports);
  });
  const call = (me: WorkspaceMember, path: string, json?: unknown, on = app) => {
    as = me;
    return on.request(`/api/v1/workspaces/${ws}${path}`, {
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

  test("A1/S9: a gap answered with a wiki edit binds to the immutable page id and resists slug reuse", async () => {
    const real = mount({ wiki: wikiTxWriter(server.deps), memory: recordingPorts().ports.memory });
    const { db } = server.deps;
    const slug = "press-checklist";
    const pageId = newId("pg");
    await db.insert(schema.knowledgePages).values({
      id: pageId,
      workspaceId: ws,
      slug,
      title: "Press checklist",
      body: "Old text",
      sectorId,
      updatedBy: { type: "person", id: people.ana.userId },
    });
    const gap = async (subjectId: string) =>
      (
        await enqueueDecision(
          db,
          fromKnowledgeGap({
            workspaceId: ws,
            sectorId,
            gap: "gap_criterion",
            question: "Who signs the press run?",
            subjectKind: "test",
            subjectId,
          }),
        )
      ).row.id;
    const edit = (ref: string, version: number, text: string) => ({
      choice: "The lead signs it",
      wiki: { pageId: ref, title: "Press checklist", body: text, docKind: "doc", version },
    });
    const page = async (id = pageId) => {
      const [row] = await db.select().from(schema.knowledgePages).where(eq(schema.knowledgePages.id, id));
      return row;
    };

    const stale = await gap(newId("subj"));
    const refused = await call(
      people.bia,
      `/decisions/${stale}/resolve`,
      edit(pageId, 7, "Stale text"),
      real,
    );
    expect(refused.status).toBe(409);
    expect((await itemRow(stale)).status).toBe("pending");
    expect(await page()).toMatchObject({ body: "Old text", version: 1 });

    const open = await gap(newId("subj"));
    const resolved = await call(
      people.bia,
      `/decisions/${open}/resolve`,
      edit(pageId, 1, "The lead signs it"),
      real,
    );
    expect(resolved.status).toBe(200);
    expect(await body(resolved)).toMatchObject({ status: "resolved", resolution: { wikiPageId: pageId } });
    expect(await page()).toMatchObject({ body: "The lead signs it", version: 2, sectorId });

    await db
      .update(schema.knowledgePages)
      .set({
        slug: `${slug}-restricted`,
        access: { kind: "private", principals: [`user:${people.ana.userId}`] } as never,
      })
      .where(eq(schema.knowledgePages.id, pageId));
    const replacementId = newId("pg");
    await db.insert(schema.knowledgePages).values({
      id: replacementId,
      workspaceId: ws,
      slug,
      title: "New press checklist",
      body: "Fresh page at reused slug",
      version: 2,
      sectorId,
      updatedBy: { type: "person", id: people.ana.userId },
    });

    const bySlug = await gap(newId("subj"));
    expect(
      (await call(people.bia, `/decisions/${bySlug}/resolve`, edit(slug, 2, "Overwrite via slug"), real))
        .status,
    ).toBe(404);
    expect((await itemRow(bySlug)).status).toBe("pending");
    expect(await page(replacementId)).toMatchObject({ body: "Fresh page at reused slug", version: 2 });

    const byRestrictedId = await gap(newId("subj"));
    expect(
      (
        await call(
          people.bia,
          `/decisions/${byRestrictedId}/resolve`,
          edit(pageId, 2, "Overwrite restricted"),
          real,
        )
      ).status,
    ).toBe(404);
    expect((await itemRow(byRestrictedId)).status).toBe("pending");
    expect(await page(pageId)).toMatchObject({ body: "The lead signs it", version: 2 });
    expect(await page(replacementId)).toMatchObject({ body: "Fresh page at reused slug", version: 2 });
  });

  test("S4: resolving or dismissing a promotion conflict answers without the pages the caller does not read", async () => {
    const page = async (access: unknown) => {
      const id = newId("pg");
      const updatedBy = { type: "person" as const, id: people.ana.userId };
      await server.deps.db
        .insert(schema.knowledgePages)
        .values({ id, workspaceId: ws, slug: id, title: id, updatedBy, access: access as never });
      return id;
    };
    const secret = await page({ kind: "private", principals: [`user:${people.ana.userId}`] });
    const open = await page(null);
    const queue = async (version: number) =>
      (
        await enqueueDecision(
          server.deps.db,
          fromWikiPromoteConflict({
            workspaceId: ws,
            sectorId: null,
            pageId: open,
            pageTitle: "Open",
            version,
            conflicts: [{ pageId: secret, title: "Salaries", reason: "says 10" }],
          }),
        )
      ).row.id;
    const resolved = await call(people.dani, `/decisions/${await queue(1)}/resolve`, { choice: "promote" });
    const dismissed = await call(people.dani, `/decisions/${await queue(2)}/dismiss`, {});
    expect([resolved.status, dismissed.status]).toEqual([200, 200]);
    expect((await body(resolved)).payload.conflicts).toEqual([]);
    expect((await body(dismissed)).payload.conflicts).toEqual([]);
  });

  test("S9: a process question's options are trimmed when queued, so the route takes each one", async () => {
    const { runId } = await processRun();
    const ask = (options: string[], stepId: string) =>
      fromProcessAsk({
        workspaceId: ws,
        sectorId,
        processRunId: runId,
        stepId,
        attempt: 1,
        question: "Carrier?",
        options,
      });
    const { row } = await enqueueDecision(server.deps.db, ask([" UPS "], "carrier"));
    expect(row.payload.options).toEqual(["UPS"]);
    expect((await call(people.bia, `/decisions/${row.id}/resolve`, { choice: " UPS " })).status).toBe(200);
    expect(() => ask(["  "], "blank")).toThrow("1 to 200 characters");
    expect(() => ask(["x".repeat(201)], "long")).toThrow("1 to 200 characters");
  });

  test("coverage: a sector's members and usage viewers only", async () => {
    expect((await call(people.caio, `/decisions/coverage?sectorId=${sectorId}&window=30d`)).status).toBe(200);
    expect((await call(people.caio, `/decisions/coverage?sectorId=${otherSectorId}`)).status).toBe(403);
    expect((await call(people.caio, "/decisions/coverage")).status).toBe(403);
    const all = await call(people.dani, "/decisions/coverage");
    expect(await body(all)).toMatchObject({ sectorId: null, window: "7d" });
  });
});

describe("a process step's gap or objection (S1, S2, G2)", () => {
  const stepGap = async () => {
    const { processId, runId } = await processRun();
    return (
      await enqueueDecision(
        server.deps.db,
        fromKnowledgeGap({
          workspaceId: ws,
          sectorId,
          processRunId: runId,
          processId,
          gap: "gap_criterion",
          question: "CI: no policy decides this",
          subjectKind: "process_step",
          subjectId: "ci",
          attempt: 1,
        }),
      )
    ).row;
  };
  const stepDebate = async (sectors: string[], sector = sectorId) => {
    const { processId, runId } = await processRun(sector);
    return (
      await enqueueDecision(
        server.deps.db,
        fromCrossSectorDebate({
          subjectKind: "process_step",
          workspaceId: ws,
          sectorId: sector,
          processRunId: runId,
          processId,
          stepId: "deb",
          attempt: 1,
          question: "Ship the discount?",
          synthesis: "",
          objection: "Margin",
          sectors,
        }),
      )
    ).row;
  };
  const answer = (choice: string): ResolveInput => ({ outcome: "resolved", choice, note: null });

  test("takes approve or reject only, never free text", async () => {
    const { ports } = recordingPorts();
    for (const item of [await stepGap(), await stepDebate([sectorId])]) {
      expect(await status(resolveDecision(server.deps, ports, people.bia, item.id, answer("ship it")))).toBe(
        "400:invalid_request",
      );
      expect(await status(resolveDecision(server.deps, ports, people.bia, item.id, answer("approve")))).toBe(
        200,
      );
    }
  });

  test("only a new policy approved for a step's gap is written official (S8)", async () => {
    const { db } = server.deps;
    const ports: DecisionPorts = { ...recordingPorts().ports, wiki: wikiTxWriter(server.deps) };
    const page = async (id: string | null | undefined) =>
      (
        await db
          .select()
          .from(schema.knowledgePages)
          .where(eq(schema.knowledgePages.id, id ?? ""))
      )[0];
    const policy = (pageId: string | null = null) => ({
      pageId,
      title: `Refunds abroad ${newId("t")}`,
      body: "Refunds abroad need a manager.",
      docKind: "policy" as const,
    });
    const statusAfter = async (item: { id: string }, choice: string, pageId: string | null = null) =>
      (
        await page(
          (
            await resolveDecision(server.deps, ports, people.bia, item.id, {
              ...answer(choice),
              wiki: policy(pageId),
            })
          ).resolution?.wikiPageId,
        )
      )?.docStatus;
    expect(await statusAfter(await stepGap(), "approve")).toBe("official");
    expect(await statusAfter(await stepGap(), "reject")).toBe("draft");
    const chat = (
      await enqueueDecision(
        db,
        fromKnowledgeGap({
          workspaceId: ws,
          sectorId,
          gap: "gap_criterion",
          question: "Q",
          subjectKind: "agent_call",
          subjectId: newId("run"),
        }),
      )
    ).row;
    expect(await statusAfter(chat, "approve")).toBe("draft");
    const archived = newId("wiki");
    await db.insert(schema.knowledgePages).values({
      id: archived,
      workspaceId: ws,
      sectorId,
      slug: archived,
      title: "Old refunds",
      body: "Old rule.",
      updatedBy: { type: "person", id: people.ana.userId },
      docKind: "policy",
      docStatus: "archived",
    });
    expect(await statusAfter(await stepGap(), "approve", archived)).toBe("archived");
  });

  test("a debate naming another sector stays with the calling sector; only an admin settles it (S9, D1)", async () => {
    const { db } = server.deps;
    const ids = async (me: WorkspaceMember) =>
      (await listDecisions(db, me, { status: "open" })).decisions.map((d) => d.id);
    const elsewhere = await stepDebate([otherSectorId, sectorId], otherSectorId);
    expect(await ids(people.caio)).not.toContain(elsewhere.id);
    expect(await status(getDecision(db, people.caio, elsewhere.id))).toBe("404:not_found");
    const item = await stepDebate([sectorId, otherSectorId]);
    expect(await ids(people.bia)).toContain(item.id);
    const { ports } = recordingPorts();
    expect(await status(resolveDecision(server.deps, ports, people.bia, item.id, answer("approve")))).toBe(
      "403:forbidden",
    );
    expect(await ids(people.dani)).toContain(item.id);
    expect(await status(resolveDecision(server.deps, ports, people.dani, item.id, answer("approve")))).toBe(
      200,
    );
  });
});

describe("ordering and urgency filters", () => {
  const routesApp = () => {
    const app = new Hono<AppEnv>();
    app.onError((err, c) =>
      err instanceof HttpError
        ? c.json(errorBody(err.code, err.message, err.params), err.status)
        : c.json(errorBody("internal", String(err)), 500),
    );
    app.use("*", async (c, next) => {
      c.set("deps", server.deps);
      c.set("member", people.caio);
      await next();
    });
    registerDecisions(app, recordingPorts().ports);
    return app;
  };

  test("default order is newest-first; oldest-first reverses order and paginates with keyset cursor in both directions", async () => {
    const { db } = server.deps;
    const lane = newId("sec");
    const hiddenLane = newId("sec");
    await db.insert(schema.sectors).values([
      { id: lane, workspaceId: ws, name: "OrderLane", slug: lane },
      { id: hiddenLane, workspaceId: ws, name: "HiddenLane", slug: hiddenLane },
    ]);
    await db
      .insert(schema.sectorMembers)
      .values({ workspaceId: ws, sectorId: lane, userId: people.caio.userId });

    const t0 = new Date("2026-01-01T10:00:00.000Z");
    const t1 = new Date("2026-01-01T11:00:00.000Z");
    const t2 = new Date("2026-01-01T12:00:00.000Z");
    const t3 = new Date("2026-01-01T13:00:00.000Z");
    const visibleRows = [
      { id: `dec_${lane}_a`, createdAt: t0 },
      { id: `dec_${lane}_b`, createdAt: t1 },
      { id: `dec_${lane}_c`, createdAt: t1 },
      { id: `dec_${lane}_d`, createdAt: t2 },
      { id: `dec_${lane}_e`, createdAt: t3 },
    ];
    const hiddenRows = [
      { id: `dec_${hiddenLane}_1`, createdAt: new Date("2026-01-01T10:30:00.000Z") },
      { id: `dec_${hiddenLane}_2`, createdAt: new Date("2026-01-01T11:30:00.000Z") },
    ];
    await db.insert(decisionItems).values([
      ...visibleRows.map((r) => ({
        id: r.id,
        workspaceId: ws,
        sectorId: lane,
        kind: "knowledge_gap" as const,
        title: r.id,
        createdAt: r.createdAt,
      })),
      ...hiddenRows.map((r) => ({
        id: r.id,
        workspaceId: ws,
        sectorId: hiddenLane,
        kind: "knowledge_gap" as const,
        title: r.id,
        createdAt: r.createdAt,
      })),
    ]);

    const expectedOldest = visibleRows.map((r) => r.id);
    const expectedNewest = [...expectedOldest].reverse();

    const defaultIds = (
      await listDecisions(db, people.caio, { sectorId: lane, status: "open" })
    ).decisions.map((d) => d.id);
    expect(defaultIds).toEqual(expectedNewest);

    const paginate = async (order: "oldest" | "newest") => {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await listDecisions(db, people.caio, {
          sectorId: lane,
          status: "open",
          order,
          limit: 2,
          ...(cursor ? { cursor } : {}),
        });
        seen.push(...page.decisions.map((d) => d.id));
        cursor = page.nextCursor ?? undefined;
        pages += 1;
      } while (cursor);
      return { seen, pages };
    };

    const oldest = await paginate("oldest");
    expect(oldest.seen).toEqual(expectedOldest);
    expect(oldest.pages).toBe(3);

    const newest = await paginate("newest");
    expect(newest.seen).toEqual(expectedNewest);
    expect(newest.pages).toBe(3);
  });

  test("urgent filter returns overdue, due within 24h, and pending approvals while enforcing visibleSql", async () => {
    const { db } = server.deps;
    const lane = newId("sec");
    const secretLane = newId("sec");
    await db.insert(schema.sectors).values([
      { id: lane, workspaceId: ws, name: "UrgentLane", slug: lane },
      { id: secretLane, workspaceId: ws, name: "SecretUrgentLane", slug: secretLane },
    ]);
    await db
      .insert(schema.sectorMembers)
      .values({ workspaceId: ws, sectorId: lane, userId: people.caio.userId });

    const now = new Date("2026-06-15T12:00:00.000Z");
    const hour = 3_600_000;
    const overdueId = newId("dec");
    const boundaryId = newId("dec");
    const soonId = newId("dec");
    const laterId = newId("dec");
    const noDueId = newId("dec");
    const hiddenUrgentId = newId("dec");

    await db.insert(decisionItems).values([
      {
        id: overdueId,
        workspaceId: ws,
        sectorId: lane,
        kind: "process_ask",
        title: "Overdue",
        dueAt: new Date(now.getTime() - hour),
      },
      {
        id: soonId,
        workspaceId: ws,
        sectorId: lane,
        kind: "process_ask",
        title: "Due soon",
        dueAt: new Date(now.getTime() + 6 * hour),
      },
      {
        id: boundaryId,
        workspaceId: ws,
        sectorId: lane,
        kind: "process_ask",
        title: "Exact 24h boundary",
        dueAt: new Date(now.getTime() + 24 * hour),
      },
      {
        id: laterId,
        workspaceId: ws,
        sectorId: lane,
        kind: "process_ask",
        title: "Due later",
        dueAt: new Date(now.getTime() + 24 * hour + 1000),
      },
      {
        id: noDueId,
        workspaceId: ws,
        sectorId: lane,
        kind: "knowledge_gap",
        title: "No deadline",
        dueAt: null,
      },
      {
        id: hiddenUrgentId,
        workspaceId: ws,
        sectorId: secretLane,
        kind: "process_ask",
        title: "Hidden urgent",
        dueAt: new Date(now.getTime() - hour),
      },
    ]);

    const { item: approvalRow } = await approvalItem(people.caio, false, { sector: lane });
    await db
      .update(decisionItems)
      .set({ dueAt: new Date(now.getTime() + 72 * hour) })
      .where(eq(decisionItems.id, approvalRow.id));

    const urgentLaneIds = (
      await listDecisions(db, people.caio, { sectorId: lane, status: "open", urgent: true, now })
    ).decisions.map((d) => d.id);
    expect(urgentLaneIds.sort()).toEqual([overdueId, soonId, boundaryId, approvalRow.id].sort());
    expect(urgentLaneIds).not.toContain(laterId);
    expect(urgentLaneIds).not.toContain(noDueId);

    const allUrgentCaio = (
      await listDecisions(db, people.caio, { status: "open", urgent: true, now })
    ).decisions.map((d) => d.id);
    expect(allUrgentCaio).not.toContain(hiddenUrgentId);

    const allUrgentAdmin = (
      await listDecisions(db, people.dani, { status: "open", urgent: true, now })
    ).decisions.map((d) => d.id);
    expect(allUrgentAdmin).toContain(hiddenUrgentId);
  });

  test("HTTP route parses order and urgent query params and rejects invalid values fail-closed", async () => {
    const app = routesApp();
    const okOrder = await app.request(`/api/v1/workspaces/${ws}/decisions?order=oldest&urgent=1`);
    expect(okOrder.status).toBe(200);
    const okTrue = await app.request(`/api/v1/workspaces/${ws}/decisions?order=newest&urgent=true`);
    expect(okTrue.status).toBe(200);
    const badOrder = await app.request(`/api/v1/workspaces/${ws}/decisions?order=random`);
    expect(badOrder.status).toBe(400);
    const badUrgent = await app.request(`/api/v1/workspaces/${ws}/decisions?urgent=yes`);
    expect(badUrgent.status).toBe(400);
    const badUrgentZero = await app.request(`/api/v1/workspaces/${ws}/decisions?urgent=0`);
    expect(badUrgentZero.status).toBe(400);
    const badCursor = await app.request(`/api/v1/workspaces/${ws}/decisions?order=oldest&cursor=bad`);
    expect(badCursor.status).toBe(400);
  });
});
