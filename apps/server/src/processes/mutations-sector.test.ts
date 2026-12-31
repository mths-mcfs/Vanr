import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { gate, RiskTracker } from "@vanr/core/effects";
import type { PropDef, Props } from "@vanr/core/props";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { memberOf, type Person, seedWorkspace } from "../../test/seed";
import { seedAgent, toolRun } from "../../test/tool-run";
import type { RunningServer } from "../server";
import type { ProcessMotor, StepContext } from "./motor";
import { mutationPort } from "./mutations";

const {
  calendarEntries,
  channels,
  dbDatabases,
  dbRows,
  dbTables,
  domainEvents,
  files,
  issues,
  knowledgePages,
  members,
  memories,
  pageRevisions,
  processes,
  processRuns,
  processRunSteps,
  processVersions,
  projects,
  sectorGrants,
  sectorMembers,
  sectors,
} = schema;

let server: RunningServer;
let motor: ProcessMotor;
let admin: Person;
let workspaceId: string;
let general: string;
let sectorA: string;
let sectorB: string;
let sectorBChannelId: string;
let sectorBMember: Person;
let readerAgent: Awaited<ReturnType<typeof seedAgent>>;
let seq = 0;

beforeAll(async () => {
  server = await startTestServer();
  const m = server.deps.processes;
  if (!m) throw new Error("no process motor");
  motor = m as ProcessMotor;
  admin = await signedIn(server, "Admin", "admin@mutations-sector.test");
  ({ workspaceId, general } = await seedWorkspace(server, admin, "Sector Mutate WS"));
  sectorA = newId("sec");
  sectorB = newId("sec");
  await server.deps.db.insert(sectors).values([
    { id: sectorA, workspaceId, name: "Support", slug: "support" },
    { id: sectorB, workspaceId, name: "Finance", slug: "finance" },
  ]);
  sectorBMember = await memberOf(server, workspaceId, "Bruno", "bruno@mutations-sector.test", "member");
  await server.deps.db.insert(sectorMembers).values({
    workspaceId,
    sectorId: sectorB,
    userId: sectorBMember.user.id,
    role: "member",
  });
  sectorBChannelId = newId("chn");
  await server.deps.db.insert(channels).values({
    id: sectorBChannelId,
    workspaceId,
    name: "finance-room",
    kind: "channel",
    visibility: "public",
    sectorId: sectorB,
  });
  readerAgent = await seedAgent(server, workspaceId, admin, { channels: [general, sectorBChannelId] });
}, SERVER_TEST_MS);

afterAll(() => server.stop(), SERVER_TEST_MS);

const by = (person: Person = admin) => ({ type: "person" as const, id: person.user.id });

async function seedPublishedProcess(
  opts: {
    sectorId?: string;
    author?: { type: "person" | "agent"; id: string };
    status?: "draft" | "active" | "paused" | "archived";
    version?: number | null;
    versionRowN?: number | null;
    step?: Record<string, unknown>;
  } = {},
) {
  const { db } = server.deps;
  const processId = newId("proc");
  const sid = opts.sectorId ?? sectorA;
  const stepId = `s${++seq}`;
  const version = opts.version === undefined ? 1 : opts.version;
  await db.insert(processes).values({
    id: processId,
    workspaceId,
    sectorId: sid,
    name: `Proc ${seq}`,
    status: opts.status ?? "active",
    version,
  });
  const versionRowN = opts.versionRowN === undefined ? (version ?? 1) : opts.versionRowN;
  if (versionRowN !== null) {
    await db.insert(processVersions).values({
      id: newId("pver"),
      workspaceId,
      processId,
      n: versionRowN,
      spec: {
        version: 2,
        name: `Proc ${seq}`,
        triggers: [{ kind: "desk" }, { kind: "manual" }],
        entry: stepId,
        steps: [
          {
            id: stepId,
            title: stepId,
            ...(opts.step ?? {
              kind: "mutate_workspace",
              config: { target: "wiki_page", operation: "create", input: { title: "T", body: "B" } },
            }),
          },
        ],
        edges: [],
        deliverables: "none",
        customerReturn: { kind: "none", reason: "internal mutation" },
      },
      specHash: "0",
      author: opts.author ?? by(),
    });
  }
  return { processId, stepId };
}

async function runDeskMutation(
  target: "wiki_page" | "memory" | "issue" | "base_row" | "calendar_event",
  operation: "create" | "update" | "delete",
  input: Record<string, unknown>,
  opts: {
    sectorId?: string;
    author?: { type: "person" | "agent"; id: string };
    trigger?: "desk" | "manual";
    startedBy?: { type: "person" | "agent"; id: string } | null;
    untrusted?: boolean;
  } = {},
) {
  const { db } = server.deps;
  const { processId } = await seedPublishedProcess({
    sectorId: opts.sectorId ?? sectorA,
    author: opts.author ?? by(),
    step: { kind: "mutate_workspace", config: { target, operation, input } },
  });
  const trigger = opts.trigger ?? "desk";
  const launched = await motor.launch({
    workspaceId,
    processId,
    input: {},
    startedBy: opts.startedBy === undefined ? null : opts.startedBy,
    trigger,
    ...(opts.untrusted !== undefined ? { untrusted: opts.untrusted } : {}),
  });
  if (!launched.ok) throw new Error(`launch failed: ${launched.reason}`);
  await motor.idle();
  const [run] = await db.select().from(processRuns).where(eq(processRuns.id, launched.run.id));
  const [step] = await db.select().from(processRunSteps).where(eq(processRunSteps.runId, launched.run.id));
  return { processId, run, step };
}

async function applyDirect(
  overrides: Partial<StepContext> & {
    target: string;
    operation: string;
    input: Record<string, unknown>;
  },
) {
  const port = mutationPort(() => server.deps);
  const res = await server.deps.db.transaction((tx) =>
    port.apply(tx, {
      workspaceId,
      sectorId: sectorA,
      processId: overrides.processId ?? newId("proc"),
      runId: overrides.runId ?? newId("prun"),
      version: overrides.version ?? 1,
      stepId: overrides.stepId ?? "s1",
      attempt: 1,
      steps: {},
      trigger: overrides.trigger ?? "desk",
      actor: overrides.actor === undefined ? null : overrides.actor,
      untrusted: overrides.untrusted ?? true,
      risk: overrides.risk ?? { flags: ["A"], reasons: [{ flag: "A", source: "desk" }] },
      signal: new AbortController().signal,
      idempotencyKey: newId("ikey"),
      ...overrides,
    }),
  );
  await res.afterCommit?.();
  return res;
}

async function seedBase(
  opts: {
    owner?: string | null;
    pageId?: string | null;
    sourceFileId?: string | null;
    defs?: PropDef[];
  } = {},
) {
  const { db } = server.deps;
  const id = newId("dbs");
  const tableId = newId("dbt");
  await db.insert(dbDatabases).values({
    id,
    workspaceId,
    title: `Base ${++seq}`,
    sectorId: opts.owner === undefined ? sectorA : opts.owner,
    pageId: opts.pageId ?? null,
    sourceFileId: opts.sourceFileId ?? null,
    createdBy: by(),
  });
  await db.insert(dbTables).values({
    id: tableId,
    workspaceId,
    databaseId: id,
    name: `Table ${seq}`,
    titlePropId: "p_name",
    defs: opts.defs ?? [
      { id: "p_name", name: "Name", type: "text" },
      { id: "p_note", name: "Note", type: "text" },
    ],
  });
  return { id, tableId };
}

async function seedRow(tableId: string, props: Props, untrusted = false) {
  const id = newId("dbr");
  await server.deps.db.insert(dbRows).values({
    id,
    workspaceId,
    tableId,
    position: `a${++seq}`,
    props,
    untrusted,
    createdBy: by(),
    editedBy: by(),
  });
  return id;
}

describe("SectorServiceActor & strict untrusted propagation (G3-4)", () => {
  test(
    "desk run (actor: null, untrusted: true) creates and updates sector wiki draft with attribution and raises Flag A on cross-sector reads",
    async () => {
      const { db } = server.deps;
      const created = await runDeskMutation("wiki_page", "create", {
        title: `Desk Intake ${++seq}`,
        body: "ExternalCustomerToken7741 requested refund",
      });
      expect(created.run?.status).toBe("succeeded");
      const pageId = String((created.step?.output as { pageId?: string } | undefined)?.pageId);
      const [page1] = await db.select().from(knowledgePages).where(eq(knowledgePages.id, pageId));
      expect(page1).toMatchObject({
        workspaceId,
        sectorId: sectorA,
        docStatus: "draft",
        officialVersion: null,
        untrusted: true,
        updatedBy: by(),
      });
      expect(page1?.untrustedReason).toContain(`process:${created.processId}:${created.run?.id}:`);
      expect(page1?.untrustedReason).toContain("desk");

      const [rev1] = await db
        .select()
        .from(pageRevisions)
        .where(and(eq(pageRevisions.pageId, pageId), eq(pageRevisions.version, 1)));
      expect(rev1?.author).toEqual(by());
      expect(rev1?.note).toContain(`sector:${sectorA}`);
      expect(rev1?.note).toContain(`process:${created.processId}@v1`);
      expect(rev1?.note).toContain(`publishedBy:${admin.user.id}`);

      const wikiEvents1 = await db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, pageId), eq(domainEvents.type, "wiki.page_updated")));
      expect(wikiEvents1.at(-1)?.untrusted).toBe(true);

      const updated = await runDeskMutation("wiki_page", "update", {
        pageId,
        title: page1?.title ?? "Desk Intake",
        body: "ExternalCustomerToken7741 updated details",
      });
      expect(updated.run?.status).toBe("succeeded");
      const [page2] = await db.select().from(knowledgePages).where(eq(knowledgePages.id, pageId));
      expect(page2).toMatchObject({
        version: 2,
        docStatus: "draft",
        officialVersion: null,
        untrusted: true,
      });
      const [rev2] = await db
        .select()
        .from(pageRevisions)
        .where(and(eq(pageRevisions.pageId, pageId), eq(pageRevisions.version, 2)));
      expect(rev2?.note).toContain(`process:${updated.processId}@v1`);
      expect(rev2?.note).toContain(`publishedBy:${admin.user.id}`);

      const { processId: trustedProcId } = await seedPublishedProcess({ sectorId: sectorA });
      await applyDirect({
        processId: trustedProcId,
        actor: null,
        trigger: "event",
        untrusted: false,
        risk: { flags: [], reasons: [] },
        target: "wiki_page",
        operation: "update",
        input: { pageId, title: page2?.title ?? "Desk Intake", body: "Follow-up note" },
      });
      const [page3] = await db.select().from(knowledgePages).where(eq(knowledgePages.id, pageId));
      expect(page3?.untrusted).toBe(true);

      const sectorBRun = await toolRun(server, {
        workspaceId,
        agent: readerAgent,
        channelId: sectorBChannelId,
        asker: sectorBMember,
      });
      const risk = new RiskTracker();
      const readOut = await sectorBRun.call("open_wiki_page", { slug: page3?.slug ?? "" }, { risk });
      expect(readOut.isError).toBe(false);
      expect(readOut.content).toContain("untrusted");
      expect(risk.flags.has("A")).toBe(true);
      expect(risk.reasons.some((r) => r.source.startsWith(`wiki:${page3?.slug}`))).toBe(true);

      const decision = gate(risk, {
        tool: "send_mail",
        effect: "K2",
        destination: { kind: "external", allowed: false, target: "external@vendor.test" },
        input: {},
        preview: { title: "Send mail" },
      });
      expect(decision.kind).toBe("deny");
    },
    SERVER_TEST_MS,
  );

  test(
    "desk run (actor: null, untrusted: true) creates and updates Base rows (own sector and write-granted sector) and raises Flag A on cross-sector query_base",
    async () => {
      const { db } = server.deps;
      const ownBase = await seedBase({ owner: sectorA });
      const grantedBase = await seedBase({ owner: sectorB });
      await db.insert(sectorGrants).values([
        {
          id: newId("sgr"),
          workspaceId,
          sectorId: sectorB,
          resourceKind: "database",
          resourceId: ownBase.id,
          mode: "read",
          createdBy: admin.user.id,
        },
        {
          id: newId("sgr"),
          workspaceId,
          sectorId: sectorA,
          resourceKind: "database",
          resourceId: grantedBase.id,
          mode: "write",
          createdBy: admin.user.id,
        },
      ]);

      for (const base of [ownBase, grantedBase]) {
        const created = await runDeskMutation("base_row", "create", {
          baseId: base.id,
          props: { Name: `Lead-${++seq}`, Note: "from desk" },
        });
        expect(created.run?.status).toBe("succeeded");
        const rowId = String((created.step?.output as { id?: string } | undefined)?.id);
        const [row1] = await db.select().from(dbRows).where(eq(dbRows.id, rowId));
        expect(row1).toMatchObject({
          untrusted: true,
          createdBy: by(),
          editedBy: by(),
        });
        const evCreate = await db
          .select()
          .from(domainEvents)
          .where(and(eq(domainEvents.subjectId, rowId), eq(domainEvents.type, "base.row_created")));
        expect(evCreate.at(-1)?.untrusted).toBe(true);
        expect(evCreate.at(-1)?.payload).toMatchObject({ processRunId: created.run?.id });

        const updated = await runDeskMutation("base_row", "update", {
          baseId: base.id,
          rowId,
          props: { Note: "desk follow-up" },
        });
        expect(updated.run?.status).toBe("succeeded");
        const [row2] = await db.select().from(dbRows).where(eq(dbRows.id, rowId));
        expect(row2).toMatchObject({ untrusted: true, version: 2 });
        const evUpdate = await db
          .select()
          .from(domainEvents)
          .where(and(eq(domainEvents.subjectId, rowId), eq(domainEvents.type, "base.row_updated")));
        expect(evUpdate.at(-1)?.untrusted).toBe(true);
        expect(evUpdate.at(-1)?.payload).toMatchObject({ processRunId: updated.run?.id });

        const { processId: trustedProcId } = await seedPublishedProcess({ sectorId: sectorA });
        await applyDirect({
          processId: trustedProcId,
          actor: null,
          trigger: "event",
          untrusted: false,
          risk: { flags: [], reasons: [] },
          target: "base_row",
          operation: "update",
          input: { baseId: base.id, rowId, props: { Note: "trusted follow-up" } },
        });
        const [row3] = await db.select().from(dbRows).where(eq(dbRows.id, rowId));
        expect(row3?.untrusted).toBe(true);
      }

      const sectorBRun = await toolRun(server, {
        workspaceId,
        agent: readerAgent,
        channelId: sectorBChannelId,
        asker: sectorBMember,
      });
      const grantedRisk = new RiskTracker();
      const grantedOut = await sectorBRun.call("query_base", { base: grantedBase.id }, { risk: grantedRisk });
      expect(grantedOut.isError).toBe(false);
      expect(grantedRisk.flags.has("A")).toBe(true);
      expect(grantedRisk.reasons.some((r) => r.source === `base:${grantedBase.id}`)).toBe(true);

      const sectorBAdminRun = await toolRun(server, {
        workspaceId,
        agent: readerAgent,
        channelId: sectorBChannelId,
        asker: admin,
      });
      const ownRisk = new RiskTracker();
      const ownOut = await sectorBAdminRun.call("query_base", { base: ownBase.id }, { risk: ownRisk });
      expect(ownOut.isError).toBe(false);
      expect(ownRisk.flags.has("A")).toBe(true);
      expect(ownRisk.reasons.some((r) => r.source === `base:${ownBase.id}`)).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "SectorServiceActor denies delete on all targets and denies memory, issue, and calendar_event",
    async () => {
      const { db } = server.deps;
      const { processId } = await seedPublishedProcess({ sectorId: sectorA });
      const ownBase = await seedBase({ owner: sectorA });
      const rowId = await seedRow(ownBase.tableId, { p_name: "Keep" });
      const pageId = newId("wiki");
      await db.insert(knowledgePages).values({
        id: pageId,
        workspaceId,
        slug: `keep-${++seq}`,
        title: "Keep",
        body: "Keep",
        sectorId: sectorA,
        docStatus: "draft",
        updatedBy: by(),
      });
      const memoryId = newId("mem");
      await db.insert(memories).values({
        id: memoryId,
        workspaceId,
        scope: "sector",
        sectorId: sectorA,
        text: "Keep memory",
        kind: "decision",
        source: "precedent",
      });
      const issueId = newId("iss");
      await db.insert(issues).values({
        id: issueId,
        workspaceId,
        number: 9000 + ++seq,
        title: "Keep issue",
        columnId: "col_1",
        createdBy: by(),
      });
      const eventId = newId("evt");
      await db.insert(calendarEntries).values({
        id: eventId,
        workspaceId,
        title: "Keep event",
        start: new Date("2026-12-01T10:00:00.000Z"),
        end: new Date("2026-12-01T11:00:00.000Z"),
        createdBy: by(),
      });

      const deniedCases: {
        label: string;
        target: string;
        operation: string;
        input: Record<string, unknown>;
      }[] = [
        { label: "delete wiki_page", target: "wiki_page", operation: "delete", input: { pageId } },
        {
          label: "delete base_row",
          target: "base_row",
          operation: "delete",
          input: { baseId: ownBase.id, rowId },
        },
        { label: "delete memory", target: "memory", operation: "delete", input: { memoryId } },
        { label: "delete issue", target: "issue", operation: "delete", input: { issueId } },
        { label: "delete calendar_event", target: "calendar_event", operation: "delete", input: { eventId } },
        {
          label: "create memory",
          target: "memory",
          operation: "create",
          input: { kind: "decision", text: "No", scope: "sector" },
        },
        {
          label: "update memory",
          target: "memory",
          operation: "update",
          input: { memoryId, text: "Changed" },
        },
        { label: "create issue", target: "issue", operation: "create", input: { title: "No" } },
        { label: "update issue", target: "issue", operation: "update", input: { issueId, title: "Changed" } },
        {
          label: "create calendar_event",
          target: "calendar_event",
          operation: "create",
          input: {
            title: "No",
            start: "2026-12-01T10:00:00.000Z",
            end: "2026-12-01T11:00:00.000Z",
            timezone: "UTC",
          },
        },
        {
          label: "update calendar_event",
          target: "calendar_event",
          operation: "update",
          input: { eventId, title: "Changed" },
        },
      ];

      for (const c of deniedCases) {
        await expect(
          applyDirect({
            processId,
            actor: null,
            target: c.target,
            operation: c.operation,
            input: c.input,
          }),
        ).rejects.toMatchObject({ code: "process.sector_actor_denied" });
      }

      expect(
        (await db.select().from(knowledgePages).where(eq(knowledgePages.id, pageId)))[0]?.deletedAt,
      ).toBeNull();
      expect((await db.select().from(dbRows).where(eq(dbRows.id, rowId))).length).toBe(1);
      expect((await db.select().from(memories).where(eq(memories.id, memoryId)))[0]).toMatchObject({
        text: "Keep memory",
        archived: false,
      });
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]).toMatchObject({
        title: "Keep issue",
        archivedAt: null,
      });
      expect((await db.select().from(calendarEntries).where(eq(calendarEntries.id, eventId)))[0]?.title).toBe(
        "Keep event",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "SectorServiceActor enforces wiki page scope, draft-only status, lock, access, and propose-only guards",
    async () => {
      const { db } = server.deps;
      const { processId } = await seedPublishedProcess({ sectorId: sectorA });

      const makePage = async (patch: Partial<typeof knowledgePages.$inferInsert>) => {
        const id = newId("wiki");
        await db.insert(knowledgePages).values({
          id,
          workspaceId,
          slug: `guard-${++seq}`,
          title: `Guard ${seq}`,
          body: "Original",
          version: 1,
          sectorId: sectorA,
          docStatus: "draft",
          updatedBy: by(),
          ...patch,
        });
        return id;
      };

      const officialId = await makePage({ docStatus: "official", officialVersion: 1 });
      const divergedId = await makePage({ docStatus: "draft", version: 2, officialVersion: 1 });
      const archivedId = await makePage({ docStatus: "archived" });
      const lockedId = await makePage({ locked: true });
      const proposeId = await makePage({ agentEdits: "propose" });
      const restrictedId = await makePage({
        access: { kind: "private", principals: [`user:${admin.user.id}`] },
      });
      const otherSectorId = await makePage({ sectorId: sectorB });
      const workspaceWideId = await makePage({ sectorId: null });
      const deletedId = await makePage({ deletedAt: new Date() });

      const deniedIds: { label: string; pageId: string; expectedCode: string }[] = [
        { label: "official", pageId: officialId, expectedCode: "process.sector_actor_denied" },
        { label: "diverged official", pageId: divergedId, expectedCode: "process.sector_actor_denied" },
        { label: "archived", pageId: archivedId, expectedCode: "process.sector_actor_denied" },
        {
          label: "locked (even when publisher is admin)",
          pageId: lockedId,
          expectedCode: "process.sector_actor_denied",
        },
        { label: "propose-only", pageId: proposeId, expectedCode: "process.sector_actor_denied" },
        { label: "restricted access", pageId: restrictedId, expectedCode: "process.sector_actor_denied" },
        { label: "other sector", pageId: otherSectorId, expectedCode: "process.sector_actor_denied" },
        {
          label: "workspace-wide (null sectorId)",
          pageId: workspaceWideId,
          expectedCode: "process.sector_actor_denied",
        },
        { label: "soft-deleted", pageId: deletedId, expectedCode: "process.mutation_not_found" },
      ];

      for (const item of deniedIds) {
        await expect(
          applyDirect({
            processId,
            actor: null,
            target: "wiki_page",
            operation: "update",
            input: { pageId: item.pageId, title: "Tampered", body: "Tampered" },
          }),
        ).rejects.toMatchObject({ code: item.expectedCode });
        const [still] = await db.select().from(knowledgePages).where(eq(knowledgePages.id, item.pageId));
        expect(still?.body).toBe("Original");
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "baseWritable enforces unified bases/access.ts guards (grants, host page visibility, private sourceFile, archived owner sector)",
    async () => {
      const { db } = server.deps;
      const { processId } = await seedPublishedProcess({ sectorId: sectorA });

      const ungrantedOtherBase = await seedBase({ owner: sectorB });
      const readOnlyOtherBase = await seedBase({ owner: sectorB });
      const revokedOtherBase = await seedBase({ owner: sectorB });
      const workspaceWideBase = await seedBase({ owner: null });

      const privateHostPage = newId("wiki");
      const deletedHostPage = newId("wiki");
      await db.insert(knowledgePages).values([
        {
          id: privateHostPage,
          workspaceId,
          slug: `priv-host-${++seq}`,
          title: "Private Host",
          body: "Secret",
          sectorId: sectorA,
          access: { kind: "private", principals: [`user:${admin.user.id}`] },
          updatedBy: by(),
        },
        {
          id: deletedHostPage,
          workspaceId,
          slug: `del-host-${++seq}`,
          title: "Deleted Host",
          body: "Gone",
          sectorId: sectorA,
          deletedAt: new Date(),
          updatedBy: by(),
        },
      ]);
      const privatePageBase = await seedBase({ owner: sectorA, pageId: privateHostPage });
      const deletedPageBase = await seedBase({ owner: sectorA, pageId: deletedHostPage });

      const privateChannelId = newId("chn");
      await db.insert(channels).values({
        id: privateChannelId,
        workspaceId,
        name: `priv-ch-${++seq}`,
        kind: "channel",
        visibility: "private",
      });
      const privateFileId = newId("fil");
      await db.insert(files).values({
        id: privateFileId,
        workspaceId,
        title: "Secret CSV",
        kind: "file",
        channelId: privateChannelId,
        createdBy: by(),
        updatedBy: by(),
      });
      const privateFileBase = await seedBase({ owner: sectorA, sourceFileId: privateFileId });

      const privateProjectId = newId("prj");
      await db.insert(projects).values({
        id: privateProjectId,
        workspaceId,
        name: `PrivProj ${++seq}`,
        visibility: "private",
        createdBy: admin.user.id,
      });
      const privateProjFileId = newId("fil");
      await db.insert(files).values({
        id: privateProjFileId,
        workspaceId,
        title: "Secret Project CSV",
        kind: "file",
        projectId: privateProjectId,
        createdBy: by(),
        updatedBy: by(),
      });
      const privateProjFileBase = await seedBase({ owner: sectorA, sourceFileId: privateProjFileId });

      const archivedOwnerSector = newId("sec");
      await db.insert(sectors).values({
        id: archivedOwnerSector,
        workspaceId,
        name: "Archived",
        slug: `arch-${++seq}`,
        archivedAt: new Date(),
      });
      const archivedOwnerBase = await seedBase({ owner: archivedOwnerSector });

      await db.insert(sectorGrants).values([
        {
          id: newId("sgr"),
          workspaceId,
          sectorId: sectorA,
          resourceKind: "database",
          resourceId: readOnlyOtherBase.id,
          mode: "read",
          createdBy: admin.user.id,
        },
        {
          id: newId("sgr"),
          workspaceId,
          sectorId: sectorA,
          resourceKind: "database",
          resourceId: revokedOtherBase.id,
          mode: "write",
          revokedAt: new Date(),
          createdBy: admin.user.id,
        },
        {
          id: newId("sgr"),
          workspaceId,
          sectorId: sectorA,
          resourceKind: "database",
          resourceId: archivedOwnerBase.id,
          mode: "write",
          createdBy: admin.user.id,
        },
      ]);

      const blockedBases = [
        ungrantedOtherBase,
        readOnlyOtherBase,
        revokedOtherBase,
        workspaceWideBase,
        privatePageBase,
        deletedPageBase,
        privateFileBase,
        privateProjFileBase,
        archivedOwnerBase,
      ];

      for (const base of blockedBases) {
        const existingRowId = await seedRow(base.tableId, { p_name: "Existing" });
        await expect(
          applyDirect({
            processId,
            actor: null,
            target: "base_row",
            operation: "create",
            input: { baseId: base.id, props: { Name: "Blocked" } },
          }),
        ).rejects.toMatchObject({ code: "process.base_not_writable" });
        await expect(
          applyDirect({
            processId,
            actor: null,
            target: "base_row",
            operation: "update",
            input: { baseId: base.id, rowId: existingRowId, props: { Name: "Blocked" } },
          }),
        ).rejects.toMatchObject({ code: "process.base_not_writable" });
        const [still] = await db.select().from(dbRows).where(eq(dbRows.id, existingRowId));
        expect(still?.props).toEqual({ p_name: "Existing" });
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "SectorServiceActor fails closed on stopped sector, inactive process, missing/agent publisher, or revoked publisher authority, and allows active sector lead",
    async () => {
      const { db } = server.deps;
      const pausedSector = newId("sec");
      const archivedSector = newId("sec");
      await db.insert(sectors).values([
        { id: pausedSector, workspaceId, name: "Paused", slug: `paused-${++seq}`, status: "paused" },
        {
          id: archivedSector,
          workspaceId,
          name: "Archived2",
          slug: `arch2-${++seq}`,
          archivedAt: new Date(),
        },
      ]);
      const { processId: pausedSecProc } = await seedPublishedProcess({ sectorId: pausedSector });
      const { processId: archivedSecProc } = await seedPublishedProcess({ sectorId: archivedSector });
      const { processId: pausedProc } = await seedPublishedProcess({ sectorId: sectorA, status: "paused" });
      const { processId: archivedProc } = await seedPublishedProcess({
        sectorId: sectorA,
        status: "archived",
      });
      const { processId: draftProc } = await seedPublishedProcess({ sectorId: sectorA, status: "draft" });
      const { processId: nullVerProc } = await seedPublishedProcess({
        sectorId: sectorA,
        status: "active",
        version: null,
        versionRowN: 1,
      });
      const { processId: missingVerProc } = await seedPublishedProcess({
        sectorId: sectorA,
        version: 1,
        versionRowN: null,
      });
      const { processId: agentPubProc } = await seedPublishedProcess({
        sectorId: sectorA,
        author: { type: "agent", id: readerAgent.id },
      });

      const formerMember = await memberOf(
        server,
        workspaceId,
        "Former",
        `former-${++seq}@mutations-sector.test`,
        "admin",
      );
      const { processId: formerPubProc } = await seedPublishedProcess({
        sectorId: sectorA,
        author: by(formerMember),
      });
      await db
        .delete(members)
        .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, formerMember.user.id)));

      const demotedLead = await memberOf(
        server,
        workspaceId,
        "Demoted",
        `demoted-${++seq}@mutations-sector.test`,
        "member",
      );
      await db.insert(sectorMembers).values({
        workspaceId,
        sectorId: sectorA,
        userId: demotedLead.user.id,
        role: "member",
      });
      const { processId: demotedPubProc } = await seedPublishedProcess({
        sectorId: sectorA,
        author: by(demotedLead),
      });

      const failCases: { label: string; sectorId: string; processId: string }[] = [
        { label: "missing sector", sectorId: newId("sec"), processId: pausedProc },
        { label: "paused sector", sectorId: pausedSector, processId: pausedSecProc },
        { label: "archived sector", sectorId: archivedSector, processId: archivedSecProc },
        { label: "draft process", sectorId: sectorA, processId: draftProc },
        { label: "null published version", sectorId: sectorA, processId: nullVerProc },
        { label: "paused process", sectorId: sectorA, processId: pausedProc },
        { label: "archived process", sectorId: sectorA, processId: archivedProc },
        { label: "missing pinned version", sectorId: sectorA, processId: missingVerProc },
        { label: "agent publisher", sectorId: sectorA, processId: agentPubProc },
        { label: "removed workspace publisher", sectorId: sectorA, processId: formerPubProc },
        { label: "non-lead sector publisher", sectorId: sectorA, processId: demotedPubProc },
      ];

      for (const c of failCases) {
        await expect(
          applyDirect({
            sectorId: c.sectorId,
            processId: c.processId,
            actor: null,
            target: "wiki_page",
            operation: "create",
            input: { title: `Denied ${c.label}`, body: "Should fail" },
          }),
        ).rejects.toMatchObject({ code: "process.sector_actor_denied" });
      }

      const activeLead = await memberOf(
        server,
        workspaceId,
        "Lead",
        `lead-${++seq}@mutations-sector.test`,
        "member",
      );
      await db.insert(sectorMembers).values({
        workspaceId,
        sectorId: sectorA,
        userId: activeLead.user.id,
        role: "lead",
      });
      const { processId: leadProc } = await seedPublishedProcess({
        sectorId: sectorA,
        author: by(activeLead),
      });
      const res = await applyDirect({
        sectorId: sectorA,
        processId: leadProc,
        actor: null,
        target: "wiki_page",
        operation: "create",
        input: { title: `Lead Published ${++seq}`, body: "Allowed draft" },
      });
      const pageId = String(res.output.pageId);
      const [saved] = await db.select().from(knowledgePages).where(eq(knowledgePages.id, pageId));
      expect(saved).toMatchObject({
        sectorId: sectorA,
        docStatus: "draft",
        untrusted: true,
        updatedBy: by(activeLead),
      });

      await db.insert(processVersions).values({
        id: newId("pver"),
        workspaceId,
        processId: leadProc,
        n: 2,
        spec: {
          version: 2,
          name: "Republished",
          triggers: [{ kind: "desk" }],
          entry: "s1",
          steps: [
            {
              id: "s1",
              title: "s1",
              kind: "mutate_workspace",
              config: { target: "wiki_page", operation: "create", input: { title: "T", body: "B" } },
            },
          ],
          edges: [],
          deliverables: "none",
          customerReturn: { kind: "none", reason: "internal" },
        },
        specHash: "1",
        author: by(admin),
      });
      await db.update(processes).set({ version: 2 }).where(eq(processes.id, leadProc));

      const pinnedV1Ok = await applyDirect({
        sectorId: sectorA,
        processId: leadProc,
        version: 1,
        actor: null,
        target: "wiki_page",
        operation: "create",
        input: { title: `Pinned V1 ${++seq}`, body: "Uses v1 publisher" },
      });
      const [pinnedV1Page] = await db
        .select()
        .from(knowledgePages)
        .where(eq(knowledgePages.id, String(pinnedV1Ok.output.pageId)));
      expect(pinnedV1Page?.updatedBy).toEqual(by(activeLead));

      await db
        .update(sectorMembers)
        .set({ role: "member" })
        .where(
          and(
            eq(sectorMembers.workspaceId, workspaceId),
            eq(sectorMembers.sectorId, sectorA),
            eq(sectorMembers.userId, activeLead.user.id),
          ),
        );
      await expect(
        applyDirect({
          sectorId: sectorA,
          processId: leadProc,
          version: 1,
          actor: null,
          target: "wiki_page",
          operation: "create",
          input: { title: "Pinned V1 After Demotion", body: "Should fail" },
        }),
      ).rejects.toMatchObject({ code: "process.sector_actor_denied" });
    },
    SERVER_TEST_MS,
  );

  test(
    "human actor in untrusted: true run still propagates untrusted to Wiki and Base writes and never launders data",
    async () => {
      const { db } = server.deps;
      const { processId } = await seedPublishedProcess({ sectorId: sectorA });
      const ownBase = await seedBase({ owner: sectorA });

      const longSource = `email:${"x".repeat(600)}`;
      const createdWiki = await applyDirect({
        processId,
        actor: by(),
        trigger: "desk",
        untrusted: true,
        risk: {
          flags: ["A"],
          reasons: [
            { flag: "A", source: "email:inbox/42" },
            { flag: "A", source: longSource },
          ],
        },
        target: "wiki_page",
        operation: "create",
        input: { title: `Human Untrusted ${++seq}`, body: "From external email" },
      });
      const wikiId = String(createdWiki.output.pageId);
      const [wikiRow] = await db.select().from(knowledgePages).where(eq(knowledgePages.id, wikiId));
      expect(wikiRow?.untrusted).toBe(true);
      expect(wikiRow?.untrustedReason).toContain("email:inbox/42");
      expect((wikiRow?.untrustedReason ?? "").length).toBeLessThanOrEqual(500);
      const [wikiEv] = await db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, wikiId), eq(domainEvents.type, "wiki.page_updated")));
      expect(wikiEv?.untrusted).toBe(true);

      const trustedWikiToDeleteId = newId("wiki");
      await db.insert(knowledgePages).values({
        id: trustedWikiToDeleteId,
        workspaceId,
        slug: `trusted-del-wiki-${++seq}`,
        title: "Keep From Untrusted Delete",
        body: "Trusted body",
        sectorId: sectorA,
        docStatus: "draft",
        untrusted: false,
        updatedBy: by(),
      });
      await expect(
        applyDirect({
          processId,
          actor: by(),
          trigger: "desk",
          untrusted: true,
          target: "wiki_page",
          operation: "delete",
          input: { pageId: trustedWikiToDeleteId },
        }),
      ).rejects.toMatchObject({ code: "process.untrusted_delete_denied" });
      const [keptWiki] = await db
        .select()
        .from(knowledgePages)
        .where(eq(knowledgePages.id, trustedWikiToDeleteId));
      expect(keptWiki?.deletedAt).toBeNull();
      expect(keptWiki?.untrusted).toBe(false);

      const trustedWikiId = newId("wiki");
      await db.insert(knowledgePages).values({
        id: trustedWikiId,
        workspaceId,
        slug: `trusted-wiki-${++seq}`,
        title: "Trusted Wiki",
        body: "Trusted body",
        sectorId: sectorA,
        docStatus: "draft",
        untrusted: false,
        updatedBy: by(),
      });
      await applyDirect({
        processId,
        actor: by(),
        trigger: "desk",
        untrusted: true,
        risk: { flags: ["A"], reasons: [{ flag: "A", source: "desk" }] },
        target: "wiki_page",
        operation: "update",
        input: { pageId: trustedWikiId, title: "Trusted Wiki", body: "Tainted update" },
      });
      const [taintedWiki] = await db
        .select()
        .from(knowledgePages)
        .where(eq(knowledgePages.id, trustedWikiId));
      expect(taintedWiki?.untrusted).toBe(true);

      const createdRow = await applyDirect({
        processId,
        actor: by(),
        trigger: "desk",
        untrusted: true,
        target: "base_row",
        operation: "create",
        input: { baseId: ownBase.id, props: { Name: "Human Untrusted Row" } },
      });
      const newRowId = String(createdRow.output.id);
      const [row1] = await db.select().from(dbRows).where(eq(dbRows.id, newRowId));
      expect(row1?.untrusted).toBe(true);
      const [rowCreateEv] = await db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, newRowId), eq(domainEvents.type, "base.row_created")));
      expect(rowCreateEv?.untrusted).toBe(true);

      const trustedRowId = await seedRow(ownBase.tableId, { p_name: "Initially Trusted" }, false);
      await applyDirect({
        processId,
        actor: by(),
        trigger: "desk",
        untrusted: true,
        target: "base_row",
        operation: "update",
        input: { baseId: ownBase.id, rowId: trustedRowId, props: { Note: "Tainted edit" } },
      });
      const [taintedRow] = await db.select().from(dbRows).where(eq(dbRows.id, trustedRowId));
      expect(taintedRow?.untrusted).toBe(true);
      const [rowUpdateEv] = await db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, trustedRowId), eq(domainEvents.type, "base.row_updated")));
      expect(rowUpdateEv?.untrusted).toBe(true);

      const trustedDeleteRowId = await seedRow(ownBase.tableId, { p_name: "Trusted To Delete" }, false);
      await applyDirect({
        processId,
        actor: by(),
        trigger: "desk",
        untrusted: true,
        target: "base_row",
        operation: "delete",
        input: { baseId: ownBase.id, rowId: trustedDeleteRowId },
      });
      const [rowDeleteEv] = await db
        .select()
        .from(domainEvents)
        .where(
          and(eq(domainEvents.subjectId, trustedDeleteRowId), eq(domainEvents.type, "base.row_deleted")),
        );
      expect(rowDeleteEv?.untrusted).toBe(true);

      const agentActor = { type: "agent" as const, id: readerAgent.id };
      const agentCreatedRow = await applyDirect({
        processId,
        actor: agentActor,
        trigger: "desk",
        untrusted: true,
        target: "base_row",
        operation: "create",
        input: { baseId: ownBase.id, props: { Name: "Agent Untrusted Row" } },
      });
      const agentRowId = String(agentCreatedRow.output.id);
      const [agentRow1] = await db.select().from(dbRows).where(eq(dbRows.id, agentRowId));
      expect(agentRow1?.untrusted).toBe(true);
      const [agentCreateEv] = await db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, agentRowId), eq(domainEvents.type, "base.row_created")));
      expect(agentCreateEv?.untrusted).toBe(true);

      const agentTrustedRowId = await seedRow(ownBase.tableId, { p_name: "Agent Initially Trusted" }, false);
      await applyDirect({
        processId,
        actor: agentActor,
        trigger: "desk",
        untrusted: true,
        target: "base_row",
        operation: "update",
        input: { baseId: ownBase.id, rowId: agentTrustedRowId, props: { Note: "Agent tainted edit" } },
      });
      const [agentRow2] = await db.select().from(dbRows).where(eq(dbRows.id, agentTrustedRowId));
      expect(agentRow2?.untrusted).toBe(true);
      const [agentUpdateEv] = await db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, agentTrustedRowId), eq(domainEvents.type, "base.row_updated")));
      expect(agentUpdateEv?.untrusted).toBe(true);

      const generalRun = await toolRun(server, {
        workspaceId,
        agent: readerAgent,
        channelId: general,
        asker: admin,
      });
      const risk = new RiskTracker();
      const out = await generalRun.call("open_wiki_page", { slug: wikiRow?.slug ?? "" }, { risk });
      expect(out.isError).toBe(false);
      expect(risk.flags.has("A")).toBe(true);
    },
    SERVER_TEST_MS,
  );
});
