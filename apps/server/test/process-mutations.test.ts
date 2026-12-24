// All 15 `mutate_workspace` target/operation pairs through the real motor on PGlite: happy paths, access
// refusals (cross-workspace, role/creator/scope, archived actor) and invalid Zod input.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { PropDef } from "@vanr/engine/props";
import { and, eq } from "drizzle-orm";
import { changeMemory } from "../src/agent-memory";
import type { ProcessMotor } from "../src/processes/motor";
import { mutationPort } from "../src/processes/mutations";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, seedWorkspace } from "./seed";
import { seedAgent } from "./tool-run";

const {
  boardColumns,
  calendarEntries,
  dbDatabases,
  decisionItems,
  dbRows,
  dbTables,
  domainEvents,
  files,
  googleCalendarConnections,
  googleCalendarPairs,
  issues,
  knowledgePages,
  memories,
  processes,
  processRuns,
  processRunSteps,
  processVersions,
  projects,
  sectors,
} = schema;

let server: RunningServer;
let motor: ProcessMotor;
let ana: Person;
let workspaceId: string;
let sectorId: string;
let n = 0;

beforeAll(async () => {
  server = await startTestServer();
  const m = server.deps.processes;
  if (!m) throw new Error("no process motor");
  motor = m as ProcessMotor;
  ana = await signedIn(server, "Ana", "ana@process-mutations.test");
  ({ workspaceId } = await seedWorkspace(server, ana));
  sectorId = newId("sec");
  await server.deps.db.insert(sectors).values({ id: sectorId, workspaceId, name: "Ops", slug: "ops" });
}, SERVER_TEST_MS);

afterAll(() => server.stop(), SERVER_TEST_MS);

const by = (person: Person = ana) => ({ type: "person" as const, id: person.user.id });

function mutationStep(
  target: "wiki_page" | "memory" | "issue" | "base_row" | "calendar_event",
  operation: "create" | "update" | "delete",
  input: Record<string, unknown>,
) {
  return { kind: "mutate_workspace", config: { target, operation, input } };
}

async function runStep(
  step: Record<string, unknown>,
  startedBy: { type: "person" | "agent"; id: string } = by(),
) {
  const { db } = server.deps;
  const processId = newId("proc");
  const id = `s${++n}`;
  await db
    .insert(processes)
    .values({ id: processId, workspaceId, sectorId, name: `P${n}`, status: "active", version: 1 });
  await db.insert(processVersions).values({
    id: newId("pver"),
    workspaceId,
    processId,
    n: 1,
    spec: {
      version: 1,
      name: `P${n}`,
      triggers: [{ kind: "manual" }],
      entry: id,
      steps: [{ id, title: id, ...step }],
      edges: [],
    },
    specHash: "0",
    author: by(),
  });
  const launched = await motor.launch({
    workspaceId,
    processId,
    input: {},
    startedBy,
    trigger: "manual",
  });
  if (!launched.ok) throw new Error(`launch: ${launched.reason}`);
  await motor.idle();
  for (let i = 0; i < 3; i++) {
    const [run] = await db.select().from(processRuns).where(eq(processRuns.id, launched.run.id));
    if (run?.status !== "waiting") break;
    const [pending] = await db
      .select()
      .from(decisionItems)
      .where(and(eq(decisionItems.processRunId, run.id), eq(decisionItems.status, "pending")));
    if (!pending) break;
    const res = await ana.browser.json(
      `/api/v1/workspaces/${workspaceId}/decisions/${pending.id}/resolve`,
      "POST",
      { choice: "approve" },
    );
    if (!res.ok) throw new Error(`decision: ${res.status} ${await res.text()}`);
    await motor.wake(run.id, "decision");
    await motor.idle();
  }
  const [run] = await db.select().from(processRuns).where(eq(processRuns.id, launched.run.id));
  const [stepRow] = await db.select().from(processRunSteps).where(eq(processRunSteps.runId, launched.run.id));
  return { run, step: stepRow };
}

async function baseWith(defs: PropDef[], owner: string | null = sectorId) {
  const { db } = server.deps;
  const id = newId("db");
  const tableId = newId("dbt");
  await db.insert(dbDatabases).values({ id, workspaceId, title: "Leads", sectorId: owner, createdBy: by() });
  await db.insert(dbTables).values({
    id: tableId,
    workspaceId,
    databaseId: id,
    name: "Leads",
    titlePropId: "p_name",
    defs,
  });
  return { id, tableId };
}

async function baseOf(owner: string | null = sectorId) {
  return baseWith(
    [
      { id: "p_name", name: "Name", type: "text" },
      { id: "p_amount", name: "Amount", type: "number" },
    ],
    owner,
  );
}

async function createWiki(input: Record<string, unknown> = { title: "Guide", body: "v1" }) {
  const { run, step } = await runStep(mutationStep("wiki_page", "create", input));
  expect(run?.status).toBe("succeeded");
  return String((step?.output as { pageId?: string } | undefined)?.pageId);
}

async function createMemory(input: Record<string, unknown> = {}) {
  const { run, step } = await runStep(
    mutationStep("memory", "create", { kind: "decision", text: "Use net 15", scope: "sector", ...input }),
  );
  expect(run?.status).toBe("succeeded");
  return String((step?.output as { memoryId?: string } | undefined)?.memoryId);
}

async function createIssue(input: Record<string, unknown> = {}) {
  const { run, step } = await runStep(mutationStep("issue", "create", { title: "Call ACME", ...input }));
  expect(run?.status).toBe("succeeded");
  return String((step?.output as { id?: string } | undefined)?.id);
}

async function createRow(baseId: string, input: Record<string, unknown> = {}) {
  const { run, step } = await runStep(
    mutationStep("base_row", "create", { baseId, props: { Name: "ACME", Amount: 10 }, ...input }),
  );
  expect(run?.status).toBe("succeeded");
  return String((step?.output as { id?: string } | undefined)?.id);
}

async function createEvent(input: Record<string, unknown> = {}) {
  const { run, step } = await runStep(
    mutationStep("calendar_event", "create", {
      title: "Sync",
      start: "2026-11-05T14:00:00.000Z",
      end: "2026-11-05T15:00:00.000Z",
      timezone: "UTC",
      ...input,
    }),
  );
  expect(run?.status).toBe("succeeded");
  return String((step?.output as { id?: string } | undefined)?.id);
}

describe("mutate_workspace: all 15 target/operation pairs", () => {
  test("wiki_page create, update and soft delete", async () => {
    const id = await createWiki();
    const created = (await server.deps.db.select().from(knowledgePages).where(eq(knowledgePages.id, id)))[0];
    expect(created).toMatchObject({ workspaceId, sectorId, title: "Guide", body: "v1" });

    const updated = await runStep(
      mutationStep("wiki_page", "update", { pageId: id, title: "Guide v2", body: "v2" }),
    );
    expect(updated.run?.status).toBe("succeeded");
    const afterUpdate = (
      await server.deps.db.select().from(knowledgePages).where(eq(knowledgePages.id, id))
    )[0];
    expect(afterUpdate).toMatchObject({ title: "Guide v2", body: "v2", version: 2 });

    const deleted = await runStep(mutationStep("wiki_page", "delete", { pageId: id }));
    expect(deleted.run?.status).toBe("succeeded");
    const afterDelete = (
      await server.deps.db.select().from(knowledgePages).where(eq(knowledgePages.id, id))
    )[0];
    expect(afterDelete?.deletedAt).toBeInstanceOf(Date);
    expect(afterDelete?.expungeAt).toBeInstanceOf(Date);
  });

  test("memory create, update and archive delete", async () => {
    const id = await createMemory({ text: "Net 15", path: "pricing/payment.md" });
    const created = (await server.deps.db.select().from(memories).where(eq(memories.id, id)))[0];
    expect(created).toMatchObject({ workspaceId, sectorId, scope: "sector", text: "Net 15" });

    const updated = await runStep(
      mutationStep("memory", "update", {
        memoryId: id,
        text: "Net 30",
        path: "pricing/terms.md",
      }),
    );
    expect(updated.run?.status).toBe("succeeded");
    const afterUpdate = (await server.deps.db.select().from(memories).where(eq(memories.id, id)))[0];
    expect(afterUpdate).toMatchObject({
      text: "Net 30",
      kind: "decision",
      path: "pricing/terms.md",
      archived: false,
    });

    const deleted = await runStep(mutationStep("memory", "delete", { memoryId: id }));
    expect(deleted.run?.status).toBe("succeeded");
    const afterDelete = (await server.deps.db.select().from(memories).where(eq(memories.id, id)))[0];
    expect(afterDelete?.archived).toBe(true);
  });

  test("issue create, update (fields/status) and archive delete", async () => {
    const id = await createIssue();
    const created = (await server.deps.db.select().from(issues).where(eq(issues.id, id)))[0];
    expect(created).toMatchObject({ workspaceId, title: "Call ACME", priority: "none" });

    const updated = await runStep(
      mutationStep("issue", "update", {
        issueId: id,
        title: "Call ACME twice",
        description: "Updated",
        priority: "high",
        status: "in_progress",
        labels: ["sales"],
      }),
    );
    expect(updated.run?.status).toBe("succeeded");
    const afterUpdate = (await server.deps.db.select().from(issues).where(eq(issues.id, id)))[0];
    expect(afterUpdate).toMatchObject({
      title: "Call ACME twice",
      description: "Updated",
      priority: "high",
      labels: ["sales"],
    });
    const [col] = await server.deps.db
      .select()
      .from(boardColumns)
      .where(eq(boardColumns.id, afterUpdate?.columnId ?? ""));
    expect(col?.stage).toBe("in_progress");

    const deleted = await runStep(mutationStep("issue", "delete", { issueId: id }));
    expect(deleted.run?.status).toBe("succeeded");
    const afterDelete = (await server.deps.db.select().from(issues).where(eq(issues.id, id)))[0];
    expect(afterDelete?.archivedAt).toBeInstanceOf(Date);
  });

  test("base_row create, update and delete", async () => {
    const base = await baseOf();
    const id = await createRow(base.id);
    const created = (await server.deps.db.select().from(dbRows).where(eq(dbRows.id, id)))[0];
    expect(created?.props).toEqual({ p_name: "ACME", p_amount: 10 });

    const updated = await runStep(
      mutationStep("base_row", "update", {
        baseId: base.id,
        rowId: id,
        props: { Name: "ACME Corp", Amount: 25 },
        body: "Updated body",
      }),
    );
    expect(updated.run?.status).toBe("succeeded");
    const afterUpdate = (await server.deps.db.select().from(dbRows).where(eq(dbRows.id, id)))[0];
    expect(afterUpdate).toMatchObject({
      props: { p_name: "ACME Corp", p_amount: 25 },
      body: "Updated body",
      version: 2,
    });

    const deleted = await runStep(mutationStep("base_row", "delete", { baseId: base.id, rowId: id }));
    expect(deleted.run?.status).toBe("succeeded");
    expect(
      await server.deps.db
        .select()
        .from(dbRows)
        .where(and(eq(dbRows.id, id), eq(dbRows.tableId, base.tableId))),
    ).toEqual([]);
  });

  test("calendar_event create, update and delete", async () => {
    const id = await createEvent();
    const created = (
      await server.deps.db.select().from(calendarEntries).where(eq(calendarEntries.id, id))
    )[0];
    expect(created).toMatchObject({
      workspaceId,
      title: "Sync",
      timezone: "UTC",
      createdBy: by(),
    });

    const updated = await runStep(
      mutationStep("calendar_event", "update", {
        eventId: id,
        title: "Sync moved",
        start: "2026-11-05T16:00:00.000Z",
        end: "2026-11-05T17:00:00.000Z",
      }),
    );
    expect(updated.run?.status).toBe("succeeded");
    const afterUpdate = (
      await server.deps.db.select().from(calendarEntries).where(eq(calendarEntries.id, id))
    )[0];
    expect(afterUpdate).toMatchObject({ title: "Sync moved" });
    expect(afterUpdate?.start.toISOString()).toBe("2026-11-05T16:00:00.000Z");

    const deleted = await runStep(mutationStep("calendar_event", "delete", { eventId: id }));
    expect(deleted.run?.status).toBe("succeeded");
    expect(await server.deps.db.select().from(calendarEntries).where(eq(calendarEntries.id, id))).toEqual([]);
  });
});

describe("mutate_workspace: fail-closed access", () => {
  test("cross-workspace targets fail and write nothing", async () => {
    const other = await signedIn(server, "Beto", "beto@process-mutations.test");
    const otherWs = await seedWorkspace(server, other, "Other");
    const otherSector = newId("sec");
    await server.deps.db
      .insert(sectors)
      .values({ id: otherSector, workspaceId: otherWs.workspaceId, name: "Other ops", slug: "other-ops" });
    const db = server.deps.db;

    const pageId = newId("wiki");
    await db.insert(knowledgePages).values({
      id: pageId,
      workspaceId: otherWs.workspaceId,
      slug: `other-${n}`,
      title: "Other",
      body: "Private",
      updatedBy: by(other),
    });
    const memoryId = newId("mem");
    await db.insert(memories).values({
      id: memoryId,
      workspaceId: otherWs.workspaceId,
      scope: "sector",
      sectorId: otherSector,
      text: "Other precedent",
      kind: "decision",
      source: "precedent",
    });
    const issueId = newId("iss");
    await db.insert(issues).values({
      id: issueId,
      workspaceId: otherWs.workspaceId,
      number: 1,
      title: "Other issue",
      columnId: "col_other",
      createdBy: by(other),
    });
    const otherBase = newId("db");
    const otherTable = newId("dbt");
    const otherRow = newId("dbr");
    await db.insert(dbDatabases).values({
      id: otherBase,
      workspaceId: otherWs.workspaceId,
      title: "Other base",
      sectorId: otherSector,
      createdBy: by(other),
    });
    await db.insert(dbTables).values({
      id: otherTable,
      workspaceId: otherWs.workspaceId,
      databaseId: otherBase,
      name: "Other",
      titlePropId: "p_name",
      defs: [{ id: "p_name", name: "Name", type: "text" }],
    });
    await db.insert(dbRows).values({
      id: otherRow,
      workspaceId: otherWs.workspaceId,
      tableId: otherTable,
      position: "a0",
      props: { p_name: "Secret" },
      createdBy: by(other),
      editedBy: by(other),
    });
    const eventId = newId("evt");
    await db.insert(calendarEntries).values({
      id: eventId,
      workspaceId: otherWs.workspaceId,
      title: "Other event",
      start: new Date("2026-11-06T10:00:00.000Z"),
      end: new Date("2026-11-06T11:00:00.000Z"),
      createdBy: by(other),
    });

    const cases = [
      ["wiki_page", "delete", { pageId }],
      ["wiki_page", "update", { pageId, title: "Hijack", body: "x" }],
      ["memory", "update", { memoryId, text: "Hijack" }],
      ["memory", "delete", { memoryId }],
      ["issue", "update", { issueId, title: "Hijack" }],
      ["issue", "delete", { issueId }],
      ["base_row", "update", { baseId: otherBase, rowId: otherRow, props: { Name: "Hijack" } }],
      ["base_row", "delete", { baseId: otherBase, rowId: otherRow }],
      ["calendar_event", "update", { eventId, title: "Hijack" }],
      ["calendar_event", "delete", { eventId }],
    ] as const;
    for (const [target, operation, input] of cases) {
      const { run } = await runStep(mutationStep(target, operation, input));
      expect(run?.status).toBe("failed");
    }
    expect((await db.select().from(knowledgePages).where(eq(knowledgePages.id, pageId)))[0]?.title).toBe(
      "Other",
    );
    expect((await db.select().from(memories).where(eq(memories.id, memoryId)))[0]).toMatchObject({
      text: "Other precedent",
      archived: false,
    });
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.archivedAt).toBeNull();
    expect((await db.select().from(dbRows).where(eq(dbRows.id, otherRow)))[0]?.props).toEqual({
      p_name: "Secret",
    });
    expect((await db.select().from(calendarEntries).where(eq(calendarEntries.id, eventId)))[0]?.title).toBe(
      "Other event",
    );
  });

  test("wiki delete: another member and a locked page are refused", async () => {
    const member = await memberOf(server, workspaceId, "Mia", `mia${++n}@process-mutations.test`, "member");
    const pageId = await createWiki({ title: "Owned", body: "x" });

    const byMember = await runStep(mutationStep("wiki_page", "delete", { pageId }), by(member));
    expect(byMember.run?.status).toBe("failed");
    expect(`${byMember.run?.errorCode} ${byMember.step?.error}`).toContain("process.mutation_forbidden");

    await server.deps.db.update(knowledgePages).set({ locked: true }).where(eq(knowledgePages.id, pageId));
    const locked = await runStep(mutationStep("wiki_page", "delete", { pageId }), by(member));
    expect(locked.run?.status).toBe("failed");
    expect(`${locked.run?.errorCode} ${locked.step?.error}`).toContain("page_locked");
    expect(
      (await server.deps.db.select().from(knowledgePages).where(eq(knowledgePages.id, pageId)))[0]?.deletedAt,
    ).toBeNull();
  });

  test("memory update/delete: a plain member cannot change sector precedents", async () => {
    const member = await memberOf(server, workspaceId, "Nina", `nina${++n}@process-mutations.test`, "member");
    await server.deps.db
      .insert(schema.sectorMembers)
      .values({ workspaceId, sectorId, userId: member.user.id, role: "member" });
    const id = await createMemory({ text: "Keep" });

    for (const [operation, input] of [
      ["update", { memoryId: id, text: "Changed" }],
      ["delete", { memoryId: id }],
    ] as const) {
      const { run } = await runStep(mutationStep("memory", operation, input), by(member));
      expect(run?.status).toBe("failed");
    }
    expect((await server.deps.db.select().from(memories).where(eq(memories.id, id)))[0]).toMatchObject({
      text: "Keep",
      archived: false,
    });
  });

  test("issue delete: another non-creator member is refused", async () => {
    const member = await memberOf(server, workspaceId, "Omar", `omar${++n}@process-mutations.test`, "member");
    const id = await createIssue({ title: "Owner's issue" });
    const { run } = await runStep(mutationStep("issue", "delete", { issueId: id }), by(member));
    expect(run?.status).toBe("failed");
    expect((await server.deps.db.select().from(issues).where(eq(issues.id, id)))[0]?.archivedAt).toBeNull();
  });

  test("base_row update/delete: a Base the sector cannot write, or a row of another table, is refused", async () => {
    const otherSector = newId("sec");
    await server.deps.db
      .insert(sectors)
      .values({ id: otherSector, workspaceId, name: "Other", slug: `other-${++n}` });
    const workspaceBase = await baseOf(null);
    const otherBase = await baseOf(otherSector);
    const insertRow = async (base: { id: string; tableId: string }) => {
      const id = newId("dbr");
      await server.deps.db.insert(dbRows).values({
        id,
        workspaceId,
        tableId: base.tableId,
        position: "a0",
        props: { p_name: "Secret", p_amount: 10 },
        createdBy: by(),
        editedBy: by(),
      });
      return id;
    };
    for (const base of [workspaceBase, otherBase]) {
      const row = await insertRow(base);
      for (const [operation, input] of [
        ["update", { baseId: base.id, rowId: row, props: { Name: "Nope" } }],
        ["delete", { baseId: base.id, rowId: row }],
      ] as const) {
        const { run } = await runStep(mutationStep("base_row", operation, input));
        expect(run?.status).toBe("failed");
        expect(`${run?.errorCode}`).toContain("process.base_not_writable");
      }
      expect((await server.deps.db.select().from(dbRows).where(eq(dbRows.id, row)))[0]?.props).toEqual({
        p_name: "Secret",
        p_amount: 10,
      });
    }
    const own = await baseOf();
    const otherOwn = await baseOf();
    const ownRow = await createRow(own.id);
    const wrong = await runStep(
      mutationStep("base_row", "update", {
        baseId: own.id,
        tableId: otherOwn.tableId,
        rowId: ownRow,
        props: { Name: "Nope" },
      }),
    );
    expect(wrong.run?.status).toBe("failed");
    expect((await server.deps.db.select().from(dbRows).where(eq(dbRows.id, ownRow)))[0]?.props).toEqual({
      p_name: "ACME",
      p_amount: 10,
    });
  });

  test("calendar_event update/delete: a member who neither created nor attends is refused", async () => {
    const member = await memberOf(server, workspaceId, "Pia", `pia${++n}@process-mutations.test`, "member");
    const id = await createEvent();
    for (const [operation, input] of [
      ["update", { eventId: id, title: "Hijack" }],
      ["delete", { eventId: id }],
    ] as const) {
      const { run } = await runStep(mutationStep("calendar_event", operation, input), by(member));
      expect(run?.status).toBe("failed");
    }
    expect(
      (await server.deps.db.select().from(calendarEntries).where(eq(calendarEntries.id, id)))[0]?.title,
    ).toBe("Sync");
  });

  test("an archived agent cannot update/delete issues, rows or events", async () => {
    const agent = await seedAgent(server, workspaceId, ana);
    const actor = { type: "agent" as const, id: agent.id };
    const issueId = await createIssue({ title: "Before archive" });
    const base = await baseOf();
    const rowId = await createRow(base.id);
    const eventId = await createEvent();
    await server.deps.db
      .update(schema.agents)
      .set({ archivedAt: new Date() })
      .where(eq(schema.agents.id, agent.id));

    for (const [target, operation, input] of [
      ["issue", "update", { issueId, title: "After archive" }],
      ["base_row", "update", { baseId: base.id, rowId, props: { Name: "After archive" } }],
      ["calendar_event", "update", { eventId, title: "After archive" }],
    ] as const) {
      const { run } = await runStep(mutationStep(target, operation, input), actor);
      expect(run?.status).toBe("failed");
    }
    expect((await server.deps.db.select().from(issues).where(eq(issues.id, issueId)))[0]?.title).toBe(
      "Before archive",
    );
    expect((await server.deps.db.select().from(dbRows).where(eq(dbRows.id, rowId)))[0]?.props).toEqual({
      p_name: "ACME",
      p_amount: 10,
    });
    expect(
      (await server.deps.db.select().from(calendarEntries).where(eq(calendarEntries.id, eventId)))[0]?.title,
    ).toBe("Sync");
  });
});

describe("mutate_workspace: post-review regressions", () => {
  test("base_row update recomputes formulas, rejects cross-workspace refs and touches the database", async () => {
    const base = await baseWith([
      { id: "p_name", name: "Name", type: "text" },
      { id: "p_amount", name: "Amount", type: "number" },
      { id: "p_double", name: "Double", type: "formula", formula: { expression: 'prop("Amount") * 2' } },
      { id: "p_owner", name: "Owner", type: "person" },
      { id: "p_file", name: "File", type: "file" },
    ]);
    const createdRun = await runStep(
      mutationStep("base_row", "create", {
        baseId: base.id,
        props: { Name: "ACME", Amount: 10, Owner: [{ type: "person", id: ana.user.id }] },
      }),
    );
    expect(createdRun.run?.status).toBe("succeeded");
    const rowId = String((createdRun.step?.output as { id?: string } | undefined)?.id);
    const before = (await server.deps.db.select().from(dbRows).where(eq(dbRows.id, rowId)))[0];
    expect(before?.computed).toMatchObject({ p_double: 20 });

    const updatedRun = await runStep(
      mutationStep("base_row", "update", { baseId: base.id, rowId, props: { Amount: 25 } }),
    );
    expect(updatedRun.run?.status).toBe("succeeded");
    const after = (await server.deps.db.select().from(dbRows).where(eq(dbRows.id, rowId)))[0];
    expect(after?.computed).toMatchObject({ p_double: 50 });
    expect(after?.props).toMatchObject({ p_name: "ACME", p_amount: 25 });
    const updatedEvents = (
      await server.deps.db.select().from(domainEvents).where(eq(domainEvents.subjectId, rowId))
    ).filter((e) => e.type === "base.row_updated");
    expect(updatedEvents.at(-1)?.payload).toMatchObject({
      props: ["p_amount"],
      processRunId: updatedRun.run?.id,
    });
    const [database] = await server.deps.db.select().from(dbDatabases).where(eq(dbDatabases.id, base.id));
    expect(database?.updatedAt.getTime()).toBeGreaterThanOrEqual(before?.editedAt?.getTime() ?? 0);

    const other = await signedIn(server, "Beto", `beto-${++n}@process-mutations.test`);
    const otherWs = await seedWorkspace(server, other, `Other ${n}`);
    const secretFile = newId("fil");
    await server.deps.db.insert(files).values({
      id: secretFile,
      workspaceId: otherWs.workspaceId,
      title: "Secret",
      kind: "file",
      createdBy: by(other),
      updatedBy: by(other),
    });
    for (const props of [{ Owner: [{ type: "person", id: other.user.id }] }, { File: [secretFile] }]) {
      const { run } = await runStep(mutationStep("base_row", "update", { baseId: base.id, rowId, props }));
      expect(run?.status).toBe("failed");
    }
    const unchanged = (await server.deps.db.select().from(dbRows).where(eq(dbRows.id, rowId)))[0];
    expect(unchanged?.props).toMatchObject({ p_name: "ACME", p_amount: 25 });
    expect(unchanged?.version).toBe(2);
  });

  test("memory update keeps kind immutable, refuses superseded/other-process memories and preserves textBefore on a no-op", async () => {
    const id = await createMemory({ text: "Net 15", scope: "sector" });
    const kindAttempt = await runStep(
      mutationStep("memory", "update", { memoryId: id, text: "Net 20", kind: "fact" }),
    );
    expect(kindAttempt.run?.status).toBe("failed");
    expect(`${kindAttempt.run?.errorCode} ${kindAttempt.step?.error}`).toContain("process.mutation_invalid");
    expect((await server.deps.db.select().from(memories).where(eq(memories.id, id)))[0]?.kind).toBe(
      "decision",
    );

    const successorId = await createMemory({ text: "Successor", scope: "sector" });
    await server.deps.db.update(memories).set({ supersededBy: successorId }).where(eq(memories.id, id));
    const superseded = await runStep(mutationStep("memory", "update", { memoryId: id, text: "Changed" }));
    expect(superseded.run?.status).toBe("failed");
    expect((await server.deps.db.select().from(memories).where(eq(memories.id, id)))[0]?.text).toBe("Net 15");

    const foreignProcessId = newId("proc");
    await server.deps.db.insert(processes).values({
      id: foreignProcessId,
      workspaceId,
      sectorId,
      name: `Other ${++n}`,
      status: "active",
      version: 1,
    });
    const foreignId = newId("mem");
    await server.deps.db.insert(memories).values({
      id: foreignId,
      workspaceId,
      scope: "process",
      sectorId,
      processId: foreignProcessId,
      text: "Other process secret",
      kind: "decision",
      source: "precedent",
    });
    const foreign = await runStep(mutationStep("memory", "update", { memoryId: foreignId, text: "Hijack" }));
    expect(foreign.run?.status).toBe("failed");
    expect((await server.deps.db.select().from(memories).where(eq(memories.id, foreignId)))[0]?.text).toBe(
      "Other process secret",
    );

    const noopId = await createMemory({ text: "Current", scope: "sector" });
    await server.deps.db
      .update(memories)
      .set({ textBefore: "Older", editorUserId: "usr_keep", verified: false })
      .where(eq(memories.id, noopId));
    const noop = await runStep(mutationStep("memory", "update", { memoryId: noopId, text: "Current" }));
    expect(noop.run?.status).toBe("succeeded");
    expect((await server.deps.db.select().from(memories).where(eq(memories.id, noopId)))[0]).toMatchObject({
      text: "Current",
      textBefore: "Older",
      editorUserId: "usr_keep",
      verified: false,
    });
  });

  test("changeMemory keeps verified on a same-text update", async () => {
    const id = await createMemory({ text: "Same text", scope: "sector" });
    await server.deps.db.update(memories).set({ verified: false }).where(eq(memories.id, id));
    const updated = await changeMemory(
      server.deps.db,
      server.deps.now(),
      id,
      { text: "Same text", verified: true },
      { op: "update", author: by(), reason: "same text" },
    );
    expect(updated.verified).toBe(true);
    expect((await server.deps.db.select().from(memories).where(eq(memories.id, id)))[0]?.verified).toBe(true);
  });

  test("a same-text update on a superseded precedent is refused while pinning it still works", async () => {
    const id = await createMemory({ text: "Net 15", scope: "sector" });
    const successorId = await createMemory({ text: "Successor", scope: "sector" });
    await server.deps.db.update(memories).set({ supersededBy: successorId }).where(eq(memories.id, id));
    const same = await runStep(mutationStep("memory", "update", { memoryId: id, text: "Net 15" }));
    expect(same.run?.status).toBe("failed");
    expect(`${same.run?.errorCode} ${same.step?.error}`).toContain("superseded");
    expect((await server.deps.db.select().from(memories).where(eq(memories.id, id)))[0]?.text).toBe("Net 15");
    const pinned = await changeMemory(
      server.deps.db,
      server.deps.now(),
      id,
      { pinned: true },
      { op: "update", author: by(), reason: "pin" },
    );
    expect(pinned.pinned).toBe(true);
  });

  test("issue update with status does not reveal a private project or its missing column", async () => {
    const member = await memberOf(
      server,
      workspaceId,
      "Nina",
      `nina-${++n}@process-mutations.test`,
      "member",
    );
    const projectId = newId("prj");
    await server.deps.db.insert(projects).values({
      id: projectId,
      workspaceId,
      name: "Private board",
      visibility: "private",
      createdBy: ana.user.id,
    });
    const issueId = newId("iss");
    await server.deps.db.insert(issues).values({
      id: issueId,
      workspaceId,
      number: 5000 + ++n,
      title: "Private task",
      columnId: "col_private",
      projectId,
      createdBy: by(),
    });
    const { run, step } = await runStep(
      mutationStep("issue", "update", { issueId, status: "done" }),
      by(member),
    );
    expect(run?.status).toBe("failed");
    const error = `${run?.errorCode} ${step?.error}`;
    expect(error).toContain("Issue not found");
    expect(error).not.toContain("The board has no");
    expect((await server.deps.db.select().from(issues).where(eq(issues.id, issueId)))[0]?.projectId).toBe(
      projectId,
    );
  });

  test("calendar_event update retimes and propagates a recurring series, checking sibling editors", async () => {
    const rootId = newId("evt");
    const siblingId = newId("evt");
    await server.deps.db.insert(calendarEntries).values([
      {
        id: rootId,
        workspaceId,
        title: "Weekly",
        start: new Date("2026-11-10T14:00:00.000Z"),
        end: new Date("2026-11-10T15:00:00.000Z"),
        timezone: "America/New_York",
        rule: { freq: "daily", timezone: "America/New_York", times: ["09:00"] },
        participants: [by()],
        createdBy: by(),
      },
      {
        id: siblingId,
        workspaceId,
        title: "Weekly",
        start: new Date("2026-11-17T14:00:00.000Z"),
        end: new Date("2026-11-17T15:00:00.000Z"),
        timezone: "America/New_York",
        rule: { freq: "daily", timezone: "America/New_York", times: ["10:00"] },
        participants: [by()],
        createdBy: by(),
        seriesId: rootId,
      },
    ]);
    const updated = await runStep(
      mutationStep("calendar_event", "update", {
        eventId: rootId,
        title: "Weekly renamed",
        timezone: "UTC",
        start: "2026-11-10T14:00:00.000Z",
      }),
    );
    expect(updated.run?.status).toBe("succeeded");
    const [root] = await server.deps.db.select().from(calendarEntries).where(eq(calendarEntries.id, rootId));
    const [sibling] = await server.deps.db
      .select()
      .from(calendarEntries)
      .where(eq(calendarEntries.id, siblingId));
    expect(root?.title).toBe("Weekly renamed");
    expect(root?.timezone).toBe("UTC");
    expect(root?.rule).toMatchObject({ freq: "daily", timezone: "UTC" });
    expect((root?.rule as { times?: string[] } | null)?.times).toBeUndefined();
    expect(sibling?.title).toBe("Weekly renamed");
    expect(sibling?.timezone).toBe("America/New_York");
    expect((sibling?.rule as { times?: string[] } | null)?.times).toEqual(["10:00"]);

    const editor = await memberOf(server, workspaceId, "Pia", `pia-${++n}@process-mutations.test`, "member");
    const stranger = await memberOf(
      server,
      workspaceId,
      "Bia",
      `bia-${++n}@process-mutations.test`,
      "member",
    );
    await server.deps.db
      .update(calendarEntries)
      .set({ createdBy: by(editor), participants: [by(editor)] })
      .where(eq(calendarEntries.id, rootId));
    await server.deps.db
      .update(calendarEntries)
      .set({ createdBy: by(stranger), participants: [] })
      .where(eq(calendarEntries.id, siblingId));
    const denied = await runStep(
      mutationStep("calendar_event", "update", { eventId: rootId, title: "Not allowed" }),
      by(editor),
    );
    expect(denied.run?.status).toBe("failed");
    expect(`${denied.run?.errorCode} ${denied.step?.error}`).toContain("forbidden");
    const [stillRoot] = await server.deps.db
      .select()
      .from(calendarEntries)
      .where(eq(calendarEntries.id, rootId));
    expect(stillRoot?.title).toBe("Weekly renamed");
  });

  test("calendar_event update rules a shared Google import here and freezes its pair (A39)", async () => {
    const peer = await memberOf(server, workspaceId, "Bia", `bia-${++n}@process-mutations.test`, "member");
    const connectionId = newId("gconn");
    await server.deps.db.insert(googleCalendarConnections).values({
      id: connectionId,
      workspaceId,
      userId: ana.user.id,
      email: `ana-${n}@gmail.test`,
      accessToken: "access",
      refreshToken: "refresh",
      tokenExpiresAt: new Date(Date.now() + 86_400_000),
    });
    const eventId = newId("evt");
    const start = new Date("2026-11-06T10:00:00.000Z");
    await server.deps.db.insert(calendarEntries).values({
      id: eventId,
      workspaceId,
      title: "From Google",
      start,
      end: new Date("2026-11-06T11:00:00.000Z"),
      timezone: "UTC",
      participants: [by(), { type: "person", id: peer.user.id }],
      createdBy: by(),
    });
    await server.deps.db.insert(googleCalendarPairs).values({
      connectionId,
      entryId: eventId,
      occurrence: "",
      googleId: `google-${eventId}`,
      origin: "google",
      hash: "h",
      start,
    });
    const { run } = await runStep(
      mutationStep("calendar_event", "update", { eventId, title: "Shared in Vanr" }),
    );
    expect(run?.status).toBe("succeeded");
    const [row] = await server.deps.db.select().from(calendarEntries).where(eq(calendarEntries.id, eventId));
    expect(row?.ruledHere).toBe(true);
    const [pair] = await server.deps.db
      .select()
      .from(googleCalendarPairs)
      .where(eq(googleCalendarPairs.entryId, eventId));
    expect(pair?.frozen).toBe(true);
  });

  test("processRunId is recorded on issue and calendar domain events", async () => {
    const issueId = await createIssue({ title: "Events" });
    const updatedIssue = await runStep(mutationStep("issue", "update", { issueId, title: "Events renamed" }));
    const deletedIssue = await runStep(mutationStep("issue", "delete", { issueId }));
    const issueEvents = await server.deps.db
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.subjectId, issueId));
    expect(
      issueEvents.some((e) => e.type === "issue.updated" && e.payload.processRunId === updatedIssue.run?.id),
    ).toBe(true);
    expect(
      issueEvents.some((e) => e.type === "issue.updated" && e.payload.processRunId === deletedIssue.run?.id),
    ).toBe(true);

    const created = await runStep(
      mutationStep("calendar_event", "create", {
        title: "Event run",
        start: "2026-11-05T14:00:00.000Z",
        end: "2026-11-05T15:00:00.000Z",
        timezone: "UTC",
      }),
    );
    const eventId = String((created.step?.output as { id?: string } | undefined)?.id);
    const updated = await runStep(
      mutationStep("calendar_event", "update", { eventId, title: "Event run 2" }),
    );
    const deleted = await runStep(mutationStep("calendar_event", "delete", { eventId }));
    const calendarEvents = await server.deps.db
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.subjectId, eventId));
    for (const [type, run] of [
      ["calendar.event_created", created.run],
      ["calendar.event_updated", updated.run],
      ["calendar.event_deleted", deleted.run],
    ] as const) {
      expect(calendarEvents.some((e) => e.type === type && e.payload.processRunId === run?.id)).toBe(true);
    }
  });

  test("parse rejects NUL bytes and broken surrogates as process.mutation_invalid", async () => {
    const port = mutationPort(() => server.deps);
    for (const text of ["bad\u0000text", "broken\ud800text"]) {
      await expect(
        server.deps.db.transaction((tx) =>
          port.apply(tx, {
            workspaceId,
            sectorId,
            processId: newId("proc"),
            runId: newId("prun"),
            version: 1,
            stepId: "s",
            attempt: 0,
            steps: {},
            trigger: "manual",
            actor: by(),
            untrusted: false,
            risk: { flags: [], reasons: [] },
            signal: new AbortController().signal,
            target: "memory",
            operation: "create",
            input: { kind: "decision", text, scope: "sector" },
            idempotencyKey: newId("key"),
          }),
        ),
      ).rejects.toMatchObject({ code: "process.mutation_invalid" });
    }
  });
});

describe("mutate_workspace: invalid Zod input", () => {
  const badInputs: [Parameters<typeof mutationStep>[0], Parameters<typeof mutationStep>[1]][] = [
    ["wiki_page", "create"],
    ["wiki_page", "update"],
    ["wiki_page", "delete"],
    ["memory", "create"],
    ["memory", "update"],
    ["memory", "delete"],
    ["issue", "create"],
    ["issue", "update"],
    ["issue", "delete"],
    ["base_row", "create"],
    ["base_row", "update"],
    ["base_row", "delete"],
    ["calendar_event", "create"],
    ["calendar_event", "update"],
    ["calendar_event", "delete"],
  ];

  test("every pair rejects an out-of-contract input with process.mutation_invalid", async () => {
    for (const [target, operation] of badInputs) {
      const { run, step } = await runStep(mutationStep(target, operation, { bogus: true }));
      expect(run?.status).toBe("failed");
      expect(`${run?.errorCode} ${step?.error}`).toContain("process.mutation_invalid");
    }
  });
});
