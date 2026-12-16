// Exhaustive SQL/JS parity tests for `work-access.ts`, the full "Siriema" cross-surface isolation probe
// (HTTP issues, calendar dueSlots/sessionSlots/ICS, Drive, search/palette/ask/cloud embeddings, realtime
// publishIssue, routines, process wait_event, notifications + deferred delivery after revocation) and
// legacy workspace `board_columns` isolation.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { Issue, RoutineTarget } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import type { Embedder } from "@vanr/engine/embeddings";
import { newId } from "@vanr/engine/ids";
import { PgSearchIndex } from "@vanr/engine/search-pg";
import { and, eq, inArray } from "drizzle-orm";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "../test/harness";
import { memberOf, type Person, principalIn, seedChannel, seedDm, seedWorkspace } from "../test/seed";
import { dueSlots, sessionSlots } from "./calendar-agenda";
import { createFeed, feedIcs } from "./calendar-ics";
import type { WorkspaceMember } from "./context";
import { canSeeFile, createFile, visibleFilesSql } from "./drive";
import { HttpError } from "./http";
import { columnsOf, publishColumns, publishIssue, STAGES } from "./issues";
import { countsFor, listNotifications, notify } from "./notifications";
import { drainDeliveries } from "./notify-delivery";
import { type ProcessMotor, processEventWaits } from "./processes/motor";
import { fireRoutineEvent, handleDomainEventForRoutines, registerFire, startRoutineRun } from "./routines";
import { dbAccess, reindex } from "./search-index";
import type { RunningServer } from "./server";
import {
  canDelegateToAgent,
  issueAudience,
  projectAccess,
  projectAudienceUserIds,
  requireProjectAccess,
  requireTaskAccess,
  resolveProjectAccess,
  seesIssue,
  visibleIssuesSql,
  visibleProjectsSql,
  type WorkViewer,
} from "./work-access";

const {
  projects,
  projectMembers,
  sectors,
  sectorMembers,
  boardColumns,
  issues,
  issueSessions,
  channelMemberships,
  files,
  routines,
  routineExecutions,
  notifications,
  notificationDeliveries,
  searchChunks,
  processes,
  processVersions,
  processRuns,
} = schema;

let server: RunningServer;
let owner: Person;
let admin: Person;
let ana: Person;
let caio: Person;
let duda: Person;
let bia: Person;
let outsider: Person;
let workspaceId: string;
let otherWorkspaceId: string;
let general: string;
let botId: string;

const person = (p: Person) => ({ type: "person" as const, id: p.user.id });
const viewer = (p: Person): WorkViewer => ({ workspaceId, userId: p.user.id });

const asMember = (p: Person, role: WorkspaceMember["role"]): WorkspaceMember => ({
  workspaceId,
  userId: p.user.id,
  role,
  handle: p.user.name.toLowerCase(),
});

const issueUpdatedEvent = (subjectId: string, payload: Record<string, unknown>) => ({
  id: newId("dev"),
  workspaceId,
  sectorId: null,
  type: "issue.updated",
  subjectKind: "issue",
  subjectId,
  actor: person(ana),
  source: null,
  untrusted: false,
  occurredAt: "2026-01-10T12:00:00.000Z",
  payload,
  attempt: 1,
  dedupeKey: null,
});

async function seedWaitingProcessRun(sectorId: string, name: string, by: Person): Promise<string> {
  const { db } = server.deps;
  const procId = newId("prc");
  const runId = newId("prun");
  await db.insert(processes).values({ id: procId, workspaceId, sectorId, name, createdBy: by.user.id });
  await db.insert(processVersions).values({
    id: newId("pver"),
    workspaceId,
    processId: procId,
    n: 1,
    spec: { version: 1 as const, entry: "w", steps: [], edges: [] },
    specHash: `hash_${name}`,
    author: person(by),
  });
  await db.insert(processRuns).values({
    id: runId,
    workspaceId,
    processId: procId,
    sectorId,
    version: 1,
    trigger: "manual",
    status: "waiting",
    wait: { kind: "event", eventType: "issue.updated", stepId: "w", until: null },
    startedBy: person(by),
    startedAt: new Date("2026-01-10T11:00:00Z"),
  });
  return runId;
}

const call = async (p: Person, ws: string, method: string, path: string, payload?: unknown) => {
  const res = await p.browser.json(`/api/v1/workspaces/${ws}${path}`, method, payload);
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: HTTP test assertions inspect the parsed JSON body directly
  const parsed: any = text ? JSON.parse(text) : null;
  return { status: res.status, body: parsed };
};

const expectHttp = async (work: Promise<unknown>, status: number) => {
  try {
    await work;
  } catch (err) {
    if (err instanceof HttpError) {
      expect(Number(err.status)).toBe(status);
      return err;
    }
    throw err;
  }
  throw new Error(`Expected HttpError(${status})`);
};

beforeAll(async () => {
  server = await startTestServer({ now: () => new Date("2026-01-10T12:00:00Z") });
  owner = await signedIn(server, "Owner", "owner@work-access.test");
  ({ workspaceId, general } = await seedWorkspace(server, owner, "WorkAccess"));
  admin = await memberOf(server, workspaceId, "Admin", "admin@work-access.test", "admin");
  ana = await memberOf(server, workspaceId, "Ana", "ana@work-access.test", "member");
  caio = await memberOf(server, workspaceId, "Caio", "caio@work-access.test", "member");
  duda = await memberOf(server, workspaceId, "Duda", "duda@work-access.test", "member");
  bia = await memberOf(server, workspaceId, "Bia", "bia@work-access.test", "member");
  outsider = await signedIn(server, "Outsider", "outsider@work-access.test");
  ({ workspaceId: otherWorkspaceId } = await seedWorkspace(server, outsider, "OtherWS"));
  botId = (await principalIn(server, workspaceId)).id;
}, SERVER_TEST_MS);

afterAll(() => server.stop(), SERVER_TEST_MS);

let seqCounter = 100;
const nextSeq = () => ++seqCounter;

async function seedProject(opts: {
  ws?: string;
  name: string;
  visibility: "workspace" | "sector" | "private";
  sectorId?: string | null;
  createdBy?: string | null;
  members?: { userId: string; role: "manager" | "editor" | "viewer" }[];
}) {
  const ws = opts.ws ?? workspaceId;
  const id = newId("prj");
  const [proj] = await server.deps.db
    .insert(projects)
    .values({
      id,
      workspaceId: ws,
      name: opts.name,
      visibility: opts.visibility,
      sectorId: opts.sectorId ?? null,
      createdBy: opts.createdBy ?? null,
    })
    .returning();
  if (!proj) throw new Error("project insert failed");
  if (opts.members?.length) {
    await server.deps.db
      .insert(projectMembers)
      .values(opts.members.map((m) => ({ workspaceId: ws, projectId: id, userId: m.userId, role: m.role })));
  }
  const cols = await server.deps.db
    .insert(boardColumns)
    .values([
      { id: newId("col"), workspaceId: ws, projectId: id, name: "Backlog", stage: "todo", position: 0 },
      { id: newId("col"), workspaceId: ws, projectId: id, name: "Doing", stage: "in_progress", position: 1 },
      { id: newId("col"), workspaceId: ws, projectId: id, name: "Shipped", stage: "done", position: 2 },
    ])
    .returning();
  const [todo, inProgress, done] = cols;
  if (!todo || !inProgress || !done) throw new Error("project columns insert failed");
  return { project: proj, todo, inProgress, done };
}

async function seedIssueRow(opts: {
  ws?: string;
  title: string;
  description?: string;
  projectId?: string | null;
  channelId?: string | null;
  columnId: string;
  createdBy?: Person;
  assignee?: Person | null;
  delegate?: { type: "agent"; id: string } | null;
  dueDate?: string | null;
  archivedAt?: Date | null;
}) {
  const ws = opts.ws ?? workspaceId;
  const [row] = await server.deps.db
    .insert(issues)
    .values({
      id: newId("iss"),
      workspaceId: ws,
      number: nextSeq(),
      title: opts.title,
      description: opts.description ?? "",
      columnId: opts.columnId,
      projectId: opts.projectId ?? null,
      channelId: opts.channelId ?? null,
      createdBy: person(opts.createdBy ?? ana),
      assignee: opts.assignee ? person(opts.assignee) : null,
      delegate: opts.delegate ?? null,
      dueDate: opts.dueDate ?? null,
      archivedAt: opts.archivedAt ?? null,
    })
    .returning();
  if (!row) throw new Error("issue insert failed");
  return row;
}

describe("work-access SQL vs JS parity and RBAC capabilities", () => {
  test(
    "SQL and JS agree across all project visibilities, roles (with/without viewer.role), agents and channels",
    async () => {
      const { db } = server.deps;
      const secId = newId("sec");
      await db.insert(sectors).values({ id: secId, workspaceId, name: "Produto", slug: "produto" });
      await db.insert(sectorMembers).values([
        { workspaceId, sectorId: secId, userId: ana.user.id, role: "lead" },
        { workspaceId, sectorId: secId, userId: caio.user.id, role: "member" },
      ]);

      const projWs = await seedProject({
        name: "Publico",
        visibility: "workspace",
        sectorId: secId,
        createdBy: ana.user.id,
      });
      const projSec = await seedProject({
        name: "SetorProduto",
        visibility: "sector",
        sectorId: secId,
        createdBy: ana.user.id,
      });
      const projSecNull = await seedProject({
        name: "SetorOrfao",
        visibility: "sector",
        sectorId: null,
        createdBy: ana.user.id,
      });
      const projPriv = await seedProject({
        name: "Privado",
        visibility: "private",
        createdBy: ana.user.id,
        members: [
          { userId: ana.user.id, role: "manager" },
          { userId: caio.user.id, role: "editor" },
          { userId: duda.user.id, role: "viewer" },
        ],
      });
      const otherProj = await seedProject({
        ws: otherWorkspaceId,
        name: "OutroWS",
        visibility: "workspace",
        createdBy: outsider.user.id,
      });

      const chPub = await seedChannel(server, workspaceId, {
        name: "aberta",
        visibility: "public",
        members: [ana],
      });
      const chPriv = await seedChannel(server, workspaceId, {
        name: "restrita",
        visibility: "private",
        members: [ana],
      });
      // Agent is member of chPub and chPriv, NOT of the DM between Ana and Caio.
      await db.insert(channelMemberships).values([
        { channelId: chPub, memberType: "agent", memberId: botId },
        { channelId: chPriv, memberType: "agent", memberId: botId },
      ]);
      const chDm = await seedDm(server, workspaceId, ana, caio);

      const wsCols = await columnsOf(db, workspaceId);
      const wsTodo = wsCols[0];
      if (!wsTodo) throw new Error("missing workspace column");
      const projectMatrix = [
        { projectId: null, columnId: wsTodo.id },
        { projectId: projWs.project.id, columnId: projWs.todo.id },
        { projectId: projSec.project.id, columnId: projSec.todo.id },
        { projectId: projSecNull.project.id, columnId: projSecNull.todo.id },
        { projectId: projPriv.project.id, columnId: projPriv.todo.id },
      ];
      const channelMatrix: (string | null)[] = [null, chPub, chPriv, chDm];
      const seededIssues = [];
      for (const p of projectMatrix) {
        for (const channelId of channelMatrix) {
          seededIssues.push(
            await seedIssueRow({
              title: `T_${p.projectId ?? "none"}_${channelId ?? "none"}`,
              projectId: p.projectId,
              channelId,
              columnId: p.columnId,
            }),
          );
        }
      }
      for (const p of [projSec, projSecNull, projPriv]) {
        const opts = { title: `D_${p.project.name}`, projectId: p.project.id, columnId: p.todo.id };
        seededIssues.push(await seedIssueRow({ ...opts, delegate: { type: "agent", id: botId } }));
      }
      const [secDel, secNullDel, privDel] = seededIssues.slice(-3);
      if (!secDel || !secNullDel || !privDel) throw new Error("missing delegated issues");
      const foreignIssue = await seedIssueRow({
        ws: otherWorkspaceId,
        title: "Foreign",
        projectId: otherProj.project.id,
        columnId: otherProj.todo.id,
        createdBy: outsider,
      });
      const allProjects = [
        projWs.project,
        projSec.project,
        projSecNull.project,
        projPriv.project,
        otherProj.project,
      ];
      const allIssues = [...seededIssues, foreignIssue];
      const allProjectIds = allProjects.map((p) => p.id);
      const allIssueIds = allIssues.map((i) => i.id);

      const viewers: WorkViewer[] = [
        { workspaceId, userId: owner.user.id, role: "owner" },
        { workspaceId, userId: owner.user.id }, // omitted role: SQL + JS must still detect owner via DB
        { workspaceId, userId: admin.user.id, role: "admin" },
        { workspaceId, userId: admin.user.id }, // omitted role: SQL + JS must still detect admin via DB
        { workspaceId, userId: ana.user.id },
        { workspaceId, userId: caio.user.id },
        { workspaceId, userId: duda.user.id },
        { workspaceId, userId: bia.user.id },
        { workspaceId, userId: outsider.user.id },
        { workspaceId, agentId: botId },
        { workspaceId, userId: ana.user.id, agentId: botId },
        { workspaceId, userId: bia.user.id, agentId: botId },
        { workspaceId },
      ];

      for (const v of viewers) {
        const sqlProjects = new Set(
          (
            await db
              .select({ id: projects.id })
              .from(projects)
              .where(and(inArray(projects.id, allProjectIds), visibleProjectsSql(v)))
          ).map((r) => r.id),
        );
        for (const p of allProjects) {
          const js = await resolveProjectAccess(db, v, p);
          expect(sqlProjects.has(p.id)).toBe(js.canView);
        }

        const sqlIssues = new Set(
          (
            await db
              .select({ id: issues.id })
              .from(issues)
              .where(and(inArray(issues.id, allIssueIds), visibleIssuesSql(v)))
          ).map((r) => r.id),
        );
        for (const iss of allIssues) {
          const js = await seesIssue(db, iss, v);
          expect(sqlIssues.has(iss.id)).toBe(js);
        }
      }

      // Specific policy assertions:
      // 1. Admin without `viewer.role` sees every project in ws, but NOT private channel / DM issues they're not in.
      const adminNoRole: WorkViewer = { workspaceId, userId: admin.user.id };
      expect((await projectAccess(db, adminNoRole, projPriv.project.id))?.canManageProject).toBe(true);
      expect((await projectAccess(db, adminNoRole, projSecNull.project.id))?.canManageProject).toBe(true);
      const privProjPrivChan = seededIssues.find(
        (i) => i.projectId === projPriv.project.id && i.channelId === chPriv,
      );
      const privProjDm = seededIssues.find(
        (i) => i.projectId === projPriv.project.id && i.channelId === chDm,
      );
      if (!privProjPrivChan || !privProjDm) throw new Error("missing seeded private channel issues");
      expect(await seesIssue(db, privProjPrivChan, adminNoRole)).toBe(false);
      expect(await seesIssue(db, privProjDm, adminNoRole)).toBe(false);

      // 2. Sector project respects sectorAccess().member explicitly; null sectorId fails closed to admins + creator.
      expect((await projectAccess(db, viewer(bia), projSec.project.id))?.canView).toBe(false);
      expect((await projectAccess(db, viewer(caio), projSec.project.id))?.canEditTask).toBe(true);
      expect((await projectAccess(db, viewer(caio), projSec.project.id))?.canManageProject).toBe(false);
      expect((await projectAccess(db, viewer(ana), projSec.project.id))?.canManageProject).toBe(true);
      expect((await projectAccess(db, viewer(caio), projSecNull.project.id))?.canView).toBe(false);
      expect((await projectAccess(db, viewer(ana), projSecNull.project.id))?.canManageProject).toBe(true);

      // 3. Private project capabilities & 404 vs 403 semantics on requireProjectAccess / requireTaskAccess / HTTP.
      const privIssue = seededIssues.find((i) => i.projectId === projPriv.project.id && i.channelId === null);
      if (!privIssue) throw new Error("missing private project issue");
      const dudaAccess = await requireProjectAccess(db, viewer(duda), projPriv.project.id, "view");
      expect(dudaAccess.canView).toBe(true);
      expect(dudaAccess.canEditTask).toBe(false);
      expect(dudaAccess.canDelegate).toBe(false);
      await expectHttp(requireProjectAccess(db, viewer(duda), projPriv.project.id, "edit_task"), 403);
      await expectHttp(requireTaskAccess(db, viewer(duda), privIssue.id, "edit"), 403);
      await expectHttp(requireTaskAccess(db, viewer(duda), privIssue.id, "comment"), 403);
      await expectHttp(requireProjectAccess(db, viewer(caio), projPriv.project.id, "manage"), 403);
      expect(
        (await requireProjectAccess(db, viewer(ana), projPriv.project.id, "manage")).canManageMembers,
      ).toBe(true);
      // Invisible project/task ALWAYS returns 404 (never 403), even for write actions.
      await expectHttp(requireProjectAccess(db, viewer(bia), projPriv.project.id, "manage"), 404);
      await expectHttp(requireTaskAccess(db, viewer(bia), privIssue.id, "edit"), 404);
      // HTTP mutations enforce 403 for viewer and 404 for outsider.
      expect(
        (await call(duda, workspaceId, "PATCH", `/issues/${privIssue.id}`, { title: "Denied" })).status,
      ).toBe(403);
      expect(
        (await call(bia, workspaceId, "PATCH", `/issues/${privIssue.id}`, { title: "Hidden" })).status,
      ).toBe(404);

      // 4. Audience parity with seesIssue across every workspace member.
      const wsUsers = [owner, admin, ana, caio, duda, bia];
      for (const iss of seededIssues) {
        const aud = await issueAudience(db, iss);
        for (const u of wsUsers) {
          const inAud = aud === "workspace" ? true : aud.includes(u.user.id);
          expect(inAud).toBe(await seesIssue(db, iss, { workspaceId, userId: u.user.id }));
        }
      }
      expect(await projectAudienceUserIds(db, workspaceId, projWs.project)).toBe("workspace");
      const privAud = await projectAudienceUserIds(db, workspaceId, projPriv.project);
      expect(privAud).toEqual([admin.user.id, ana.user.id, caio.user.id, duda.user.id, owner.user.id].sort());

      // 5. D4: delegation eligibility, delegated-only sector visibility, and immediate revocation.
      const del = (p: typeof projWs, u: Person) =>
        canDelegateToAgent(db, { workspaceId, projectId: p.project.id, channelId: null }, botId, u.user.id);
      const see = (iss: typeof secDel, u?: Person) =>
        seesIssue(db, iss, { workspaceId, agentId: botId, ...(u ? { userId: u.user.id } : {}) });
      const secPlain = seededIssues.find((i) => i.projectId === projSec.project.id && !i.channelId);
      if (!secPlain) throw new Error("missing undelegated sector issue");
      const okDel = [del(projWs, bia), del(projSec, caio)];
      const noDel = [del(projSec, bia), del(projSecNull, owner), del(projPriv, owner)];
      expect(await Promise.all(okDel)).toEqual([true, true]);
      expect(await Promise.all(noDel)).toEqual([false, false, false]);
      const delVis = [see(secDel), see(secDel, ana), see(secDel, bia)];
      const hidVis = [see(secPlain), see(secNullDel), see(privDel)];
      expect(await Promise.all(delVis)).toEqual([true, true, false]);
      expect(await Promise.all(hidVis)).toEqual([false, false, false]);
      await db.update(issues).set({ delegate: null }).where(eq(issues.id, secDel.id));
      expect(await see({ ...secDel, delegate: null })).toBe(false);
      const revSql = and(eq(issues.id, secDel.id), visibleIssuesSql({ workspaceId, agentId: botId }));
      expect(await db.select({ id: issues.id }).from(issues).where(revSql)).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});

describe("Siriema scenario: zero leakage across every legacy reader and emitter", () => {
  test(
    "Bia gets 404/empty across issues, calendar, ICS, Drive, search/palette/ask/cloud embeddings, realtime, routines, processes and revoked notifications",
    async () => {
      const { db } = server.deps;
      const secA = newId("sec");
      const secB = newId("sec");
      await db.insert(sectors).values([
        { id: secA, workspaceId, name: "CerradoA", slug: "cerrado-a" },
        { id: secB, workspaceId, name: "CerradoB", slug: "cerrado-b" },
      ]);
      await db
        .insert(sectorMembers)
        .values({ workspaceId, sectorId: secA, userId: ana.user.id, role: "lead" });

      const privProj = await seedProject({
        name: "Projeto Siriema",
        visibility: "private",
        createdBy: ana.user.id,
        members: [{ userId: ana.user.id, role: "manager" }],
      });
      const secProj = await seedProject({
        name: "Projeto Setor",
        visibility: "sector",
        sectorId: secA,
        createdBy: ana.user.id,
      });

      const siriema = await seedIssueRow({
        title: "Siriema secreta",
        description: "Operacao sigilosa siriema alpha",
        projectId: privProj.project.id,
        columnId: privProj.inProgress.id,
        createdBy: ana,
        assignee: ana,
        dueDate: "2026-01-15",
      });
      const siriemaDone = await seedIssueRow({
        title: "Siriema concluida",
        projectId: privProj.project.id,
        columnId: privProj.done.id,
        createdBy: ana,
        assignee: ana,
        dueDate: "2026-01-16",
      });
      const siriemaArchived = await seedIssueRow({
        title: "Siriema arquivada",
        projectId: privProj.project.id,
        columnId: privProj.inProgress.id,
        createdBy: ana,
        assignee: ana,
        dueDate: "2026-01-17",
        archivedAt: new Date("2026-01-09T00:00:00Z"),
      });
      const cerrado = await seedIssueRow({
        title: "Cerrado restrito",
        description: "Detalhes do setor A",
        projectId: secProj.project.id,
        columnId: secProj.inProgress.id,
        createdBy: ana,
        assignee: ana,
        dueDate: "2026-01-18",
      });

      // 1. GET /issues and GET /issues/seq/:seq (including project-column stage resolution!)
      const anaList = await call(ana, workspaceId, "GET", "/issues?q=Siriema");
      expect(anaList.status).toBe(200);
      const foundSiriema = (anaList.body.issues as Issue[]).find((i) => i.id === siriema.id);
      expect(foundSiriema?.status).toBe("in_progress"); // resolved from project column, not "todo"
      const biaList = await call(bia, workspaceId, "GET", "/issues?q=Siriema");
      expect(biaList.status).toBe(200);
      expect((biaList.body.issues as Issue[]).some((i) => i.id === siriema.id)).toBe(false);
      expect((await call(bia, workspaceId, "GET", `/issues/seq/${siriema.number}`)).status).toBe(404);
      expect((await call(bia, workspaceId, "GET", `/issues/seq/${cerrado.number}`)).status).toBe(404);
      expect((await call(ana, workspaceId, "GET", `/issues/seq/${siriema.number}`)).status).toBe(200);

      // 2. calendar-agenda (dueSlots + sessionSlots) and calendar-ics (feedIcs)
      const anaDue = await dueSlots(server.deps, asMember(ana, "member"), "2026-01-01", "2026-01-31");
      const anaDueIds = anaDue.map((d) => d.issueId);
      expect(anaDueIds).toContain(siriema.id);
      expect(anaDueIds).toContain(cerrado.id);
      expect(anaDueIds).not.toContain(siriemaDone.id);
      expect(anaDueIds).not.toContain(siriemaArchived.id);

      const biaDue = await dueSlots(server.deps, asMember(bia, "member"), "2026-01-01", "2026-01-31");
      const biaDueIds = biaDue.map((d) => d.issueId);
      expect(biaDueIds).not.toContain(siriema.id);
      expect(biaDueIds).not.toContain(cerrado.id);

      await db.insert(issueSessions).values([
        {
          id: newId("ises"),
          workspaceId,
          issueId: siriema.id,
          agentId: botId,
          state: "active",
          trigger: "assign",
          requestedBy: ana.user.id,
          createdAt: new Date("2026-01-10T10:00:00Z"),
          updatedAt: new Date("2026-01-10T10:00:00Z"),
        },
        {
          id: newId("ises"),
          workspaceId,
          issueId: siriemaArchived.id,
          agentId: botId,
          state: "active",
          trigger: "assign",
          requestedBy: ana.user.id,
          createdAt: new Date("2026-01-10T10:00:00Z"),
          updatedAt: new Date("2026-01-10T10:00:00Z"),
        },
      ]);
      const anaSessions = await sessionSlots(
        server.deps,
        asMember(ana, "member"),
        new Date("2026-01-10T00:00:00Z"),
        new Date("2026-01-11T00:00:00Z"),
      );
      expect(anaSessions.map((s) => s.issueId)).toContain(siriema.id);
      expect(anaSessions.map((s) => s.issueId)).not.toContain(siriemaArchived.id);
      const biaSessions = await sessionSlots(
        server.deps,
        asMember(bia, "member"),
        new Date("2026-01-10T00:00:00Z"),
        new Date("2026-01-11T00:00:00Z"),
      );
      expect(biaSessions.map((s) => s.issueId)).not.toContain(siriema.id);

      // Assign Bia on siriema temporarily to verify ICS still hides it once Bia is outside the project.
      await db
        .update(issues)
        .set({ assignee: person(bia) })
        .where(eq(issues.id, siriema.id));
      const anaFeed = await createFeed(server.deps, asMember(ana, "member"));
      const biaFeed = await createFeed(server.deps, asMember(bia, "member"));
      const tokenOf = (url?: string) => url?.match(/\/(ics_[^/.]+)\.ics$/)?.[1] ?? "";
      const anaIcs = (await feedIcs(server.deps, tokenOf(anaFeed.url))) ?? "";
      const biaIcs = (await feedIcs(server.deps, tokenOf(biaFeed.url))) ?? "";
      expect(anaIcs).toContain("Siriema secreta");
      expect(anaIcs).not.toContain("Siriema concluida");
      expect(anaIcs).not.toContain("Siriema arquivada");
      expect(biaIcs).not.toContain("Siriema");
      expect(biaIcs).not.toContain("Cerrado");

      // 3. Drive file with project_id
      const { row: privFile } = await createFile(server.deps, {
        workspaceId,
        title: "Relatorio Siriema",
        author: person(ana),
        projectId: privProj.project.id,
        content: { kind: "document", markdown: "Segredo siriema" },
      });
      expect(await canSeeFile(db, privFile, person(ana))).toBe(true);
      expect(await canSeeFile(db, privFile, person(bia))).toBe(false);
      expect(await canSeeFile(db, privFile, { type: "agent", id: botId })).toBe(false);
      const biaSqlFiles = await db
        .select({ id: files.id })
        .from(files)
        .where(and(eq(files.workspaceId, workspaceId), visibleFilesSql(person(bia), workspaceId)));
      expect(biaSqlFiles.map((f) => f.id)).not.toContain(privFile.id);
      expect((await call(bia, workspaceId, "GET", `/files/${privFile.id}`)).status).toBe(404);
      expect((await call(ana, workspaceId, "GET", `/files/${privFile.id}`)).status).toBe(200);

      // 4. Search, palette, /search/ask, reindex cleanup & cloud embedding guard
      await reindex(server.deps, { kind: "issue", id: siriema.id });
      const siriemaChunks = await db
        .select({ id: searchChunks.id })
        .from(searchChunks)
        .where(and(eq(searchChunks.sourceKind, "issue"), eq(searchChunks.sourceId, siriema.id)));
      expect(siriemaChunks).toEqual([]);

      // Simulate a previously workspace-visible issue that becomes restricted: reindex removes stale chunks.
      const movingProj = await seedProject({
        name: "Mutavel",
        visibility: "workspace",
        createdBy: ana.user.id,
        members: [{ userId: ana.user.id, role: "manager" }],
      });
      const movingIssue = await seedIssueRow({
        title: "Tucano sigiloso",
        description: "Texto unico tucano99",
        projectId: movingProj.project.id,
        columnId: movingProj.todo.id,
      });
      await reindex(server.deps, { kind: "issue", id: movingIssue.id });
      expect(
        (await call(bia, workspaceId, "GET", "/search?q=tucano99")).body.hits.some((h: { title: string }) =>
          h.title.includes("Tucano"),
        ),
      ).toBe(true);
      // Restrict project visibility WITHOUT reindexing yet: query-time ACL already blocks search, palette & /search/ask!
      await db.update(projects).set({ visibility: "private" }).where(eq(projects.id, movingProj.project.id));
      expect((await call(bia, workspaceId, "GET", "/search?q=tucano99")).body.hits).toEqual([]);
      expect((await call(bia, workspaceId, "GET", "/search/palette?q=tucano99")).body.hits).toEqual([]);
      const biaAsk = await call(bia, workspaceId, "POST", "/search/ask", { q: "tucano99" });
      expect(biaAsk.status).toBe(200);
      expect(biaAsk.body.sources).toEqual([]);
      // Cloud embedder must never mark or send restricted issue chunks for external embedding.
      let cloudEmbedCalls = 0;
      const cloudEmbedder: Embedder = {
        model: "voyage-4",
        isLocal: false,
        async embed(texts) {
          cloudEmbedCalls += texts.length;
          return { vectors: texts.map(() => new Array(1024).fill(0)), tokens: 1 };
        },
      };
      const cloudIdx = new PgSearchIndex(db, { access: dbAccess(db), embedder: cloudEmbedder });
      await cloudIdx.upsert({ kind: "issue", id: movingIssue.id }, [
        {
          workspaceId,
          ordinal: 0,
          title: "Tucano sigiloso",
          text: "Texto unico tucano99",
          scope: { kind: "workspace" },
          url: `/workspace/${workspaceId}/issues/${movingIssue.number}`,
          updatedAt: new Date().toISOString(),
        },
      ]);
      const [cloudRow] = await db
        .select({ embedState: searchChunks.embedState })
        .from(searchChunks)
        .where(and(eq(searchChunks.sourceKind, "issue"), eq(searchChunks.sourceId, movingIssue.id)));
      expect(cloudRow?.embedState).toBe("none");
      expect(cloudEmbedCalls).toBe(0);
      // Running reindex removes the stale chunk entirely.
      await reindex(server.deps, { kind: "issue", id: movingIssue.id });
      const afterReindex = await db
        .select({ id: searchChunks.id })
        .from(searchChunks)
        .where(and(eq(searchChunks.sourceKind, "issue"), eq(searchChunks.sourceId, movingIssue.id)));
      expect(afterReindex).toEqual([]);

      // 5. publishIssue: ZERO toWorkspace for restricted projects; toUser only for authorized audience
      const toWorkspaceSpy = spyOn(server.deps.hub, "toWorkspace");
      const toUserSpy = spyOn(server.deps.hub, "toUser");
      try {
        await publishIssue(server.deps, siriema.id);
        expect(toWorkspaceSpy).not.toHaveBeenCalled();
        const sentUsers = toUserSpy.mock.calls.map((c) => c[1]);
        expect(sentUsers).toContain(ana.user.id);
        expect(sentUsers).toContain(admin.user.id);
        expect(sentUsers).not.toContain(bia.user.id);
      } finally {
        toWorkspaceSpy.mockRestore();
        toUserSpy.mockRestore();
      }

      // 6. Routines (issue.created / issue.updated) and Process wait_event
      const mkRoutine = async (createdBy: Person, event: string, target: RoutineTarget) => {
        const id = newId("rtn");
        await db.insert(routines).values({
          id,
          workspaceId,
          name: `R_${event}`,
          prompt: "Check issue",
          agentId: botId,
          target,
          trigger: { kind: "event", event },
          createdBy: createdBy.user.id,
        });
        return id;
      };
      const biaDmCreated = await mkRoutine(bia, "issue.created", { kind: "dm" });
      const anaChanCreated = await mkRoutine(ana, "issue.created", { kind: "channel", channelId: general });
      const anaDmCreated = await mkRoutine(ana, "issue.created", { kind: "dm" });
      const biaDmUpdated = await mkRoutine(bia, "issue.updated", { kind: "dm" });
      const anaChanUpdated = await mkRoutine(ana, "issue.updated", { kind: "channel", channelId: general });

      await fireRoutineEvent(
        server.deps,
        {
          workspaceId,
          event: "issue.created",
          eventId: siriema.id,
          context: `Issue #${siriema.number}: ${siriema.title}`,
        },
        { deferStart: true },
      );
      await handleDomainEventForRoutines(
        server.deps,
        issueUpdatedEvent(siriema.id, { number: siriema.number, changes: ["title"] }),
        { deferStart: true },
      );
      const firedRoutines = new Set(
        (
          await db
            .select({ id: routineExecutions.routineId })
            .from(routineExecutions)
            .where(
              inArray(routineExecutions.routineId, [
                biaDmCreated,
                anaChanCreated,
                anaDmCreated,
                biaDmUpdated,
                anaChanUpdated,
              ]),
            )
        ).map((r) => r.id),
      );
      expect(firedRoutines.has(biaDmCreated)).toBe(false);
      expect(firedRoutines.has(anaChanCreated)).toBe(false);
      expect(firedRoutines.has(biaDmUpdated)).toBe(false);
      expect(firedRoutines.has(anaChanUpdated)).toBe(false);
      expect(firedRoutines.has(anaDmCreated)).toBe(true);

      // Revalidation on queued execution: if Ana loses access before execution starts, run fails private_context.
      const tempProj = await seedProject({
        name: "Revogavel",
        visibility: "private",
        createdBy: owner.user.id,
        members: [{ userId: ana.user.id, role: "editor" }],
      });
      const tempIssue = await seedIssueRow({
        title: "Temp segredo",
        projectId: tempProj.project.id,
        columnId: tempProj.todo.id,
      });
      const queuedReg = await registerFire(server.deps, anaDmCreated, {
        trigger: "event",
        key: `event:issue.created:${tempIssue.id}`,
        context: { text: "Temp segredo", issueId: tempIssue.id },
      });
      if (queuedReg.duplicate) throw new Error("unexpected duplicate");
      await db
        .delete(projectMembers)
        .where(
          and(eq(projectMembers.projectId, tempProj.project.id), eq(projectMembers.userId, ana.user.id)),
        );
      await startRoutineRun(server.deps, queuedReg.run);
      const [revalidated] = await db
        .select({ status: routineExecutions.status, reason: routineExecutions.reason })
        .from(routineExecutions)
        .where(eq(routineExecutions.id, queuedReg.run.id));
      expect(revalidated).toEqual({ status: "failed", reason: "private_context" });

      // Process wait_event: private project wakes nobody; sector project wakes ONLY its own sector!
      const wokeIds: string[] = [];
      const fakeMotor = {
        async wake(runId: string) {
          wokeIds.push(runId);
        },
      } as unknown as ProcessMotor;
      const runA = await seedWaitingProcessRun(secA, "pa", ana);
      await seedWaitingProcessRun(secB, "pb", owner);
      const waitSub = processEventWaits(fakeMotor, () => db);
      await waitSub.handle(issueUpdatedEvent(siriema.id, { changes: ["title"] }));
      expect(wokeIds).toEqual([]);
      await waitSub.handle(issueUpdatedEvent(cerrado.id, { changes: ["title"] }));
      expect(wokeIds).toEqual([runA]);

      // 7. Notifications and deferred delivery vanish immediately after revoking project_members!
      await db
        .insert(projectMembers)
        .values({ workspaceId, projectId: privProj.project.id, userId: bia.user.id, role: "viewer" });
      await notify(server.deps, {
        workspaceId,
        userId: bia.user.id,
        kind: "issue_discussion",
        groupKey: `issue_discussion:${siriema.id}`,
        actor: person(ana),
        source: { issueId: siriema.id, issueSeq: siriema.number, label: `#${siriema.number}` },
        latest: { title: siriema.title, text: "Comentario privado" },
      });
      await settle(server);
      const now = server.deps.now();
      const beforeRevoke = await listNotifications(db, {
        workspaceId,
        userId: bia.user.id,
        filter: "all",
        limit: 50,
        now,
      });
      expect(beforeRevoke.items.some((n) => n.source.issueId === siriema.id)).toBe(true);
      const countsBefore = await countsFor(db, workspaceId, bia.user.id, now);
      expect(countsBefore.unread).toBeGreaterThanOrEqual(1);

      // Schedule a deferred email delivery for Bia's notification, then revoke Bia before drainDeliveries runs.
      const [ntf] = await db
        .select({ id: notifications.id })
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, workspaceId),
            eq(notifications.userId, bia.user.id),
            eq(notifications.groupKey, `issue_discussion:${siriema.id}`),
          ),
        );
      if (!ntf) throw new Error("missing notification row");
      const deliveryId = newId("ndl");
      await db.insert(notificationDeliveries).values({
        id: deliveryId,
        workspaceId,
        userId: bia.user.id,
        notificationId: ntf.id,
        channel: "email",
        cause: "event",
        status: "pending",
        dueAt: new Date("2026-01-10T11:00:00Z"),
        createdAt: new Date("2026-01-10T11:00:00Z"),
      });

      await db
        .delete(projectMembers)
        .where(
          and(eq(projectMembers.projectId, privProj.project.id), eq(projectMembers.userId, bia.user.id)),
        );

      const afterRevoke = await listNotifications(db, {
        workspaceId,
        userId: bia.user.id,
        filter: "all",
        limit: 50,
        now,
      });
      expect(afterRevoke.items.some((n) => n.source.issueId === siriema.id)).toBe(false);
      const countsAfter = await countsFor(db, workspaceId, bia.user.id, now);
      expect(countsAfter.unread).toBe(countsBefore.unread - 1);

      const mailSpy = spyOn(server.deps.mailer, "send");
      try {
        await drainDeliveries(server.deps);
        const [delivery] = await db
          .select({ status: notificationDeliveries.status, note: notificationDeliveries.note })
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.id, deliveryId));
        expect(delivery).toEqual({ status: "skipped", note: "issue_access" });
        expect(mailSpy).not.toHaveBeenCalled();
      } finally {
        mailSpy.mockRestore();
      }

      // Clean up active routines created in this test so later tests don't see them.
      await db.update(routines).set({ active: false }).where(eq(routines.workspaceId, workspaceId));
    },
    SERVER_TEST_MS,
  );
});

describe("legacy board_columns isolation", () => {
  test(
    "columnsOf seeds the 5 workspace defaults even when a project column exists, and PATCH/DELETE reject project columns",
    async () => {
      const { db } = server.deps;
      const freshOwner = await signedIn(server, "ColOwner", "col-owner@work-access.test");
      const { workspaceId: ws } = await seedWorkspace(server, freshOwner, "ColsIsolated");
      const proj = await seedProject({
        ws,
        name: "SigiloProj",
        visibility: "private",
        createdBy: freshOwner.user.id,
        members: [{ userId: freshOwner.user.id, role: "manager" }],
      });
      const projColId = proj.inProgress.id;
      const projIssue = await seedIssueRow({
        ws,
        title: "Card no projeto",
        projectId: proj.project.id,
        columnId: projColId,
        createdBy: freshOwner,
      });

      // Even with 3 project columns already present, columnsOf seeds and returns the 5 workspace defaults.
      const wsCols = await columnsOf(db, ws);
      expect(wsCols).toHaveLength(STAGES.length);
      expect(wsCols.map((c) => c.stage)).toEqual([...STAGES]);
      expect(wsCols.every((c) => c.projectId === null)).toBe(true);

      // GET /issue-columns returns only workspace columns.
      const listed = await call(freshOwner, ws, "GET", "/issue-columns");
      expect(listed.status).toBe(200);
      expect((listed.body.columns as { id: string }[]).map((c) => c.id)).toEqual(wsCols.map((c) => c.id));

      // PATCH /issue-columns/:projectColId returns 404 and does not rename the project column.
      const patchRes = await call(freshOwner, ws, "PATCH", `/issue-columns/${projColId}`, {
        name: "Hacked",
      });
      expect(patchRes.status).toBe(404);
      const [stillProjCol] = await db.select().from(boardColumns).where(eq(boardColumns.id, projColId));
      expect(stillProjCol?.name).toBe("Doing");

      // DELETE /issue-columns/:projectColId returns 404 and keeps the column and its issue intact.
      const firstWsCol = wsCols[0];
      if (!firstWsCol) throw new Error("missing workspace column");
      const delProjRes = await call(
        freshOwner,
        ws,
        "DELETE",
        `/issue-columns/${projColId}?moveTo=${firstWsCol.id}`,
      );
      expect(delProjRes.status).toBe(404);
      const [stillIssue] = await db.select().from(issues).where(eq(issues.id, projIssue.id));
      expect(stillIssue?.columnId).toBe(projColId);

      // DELETE a second workspace column with moveTo pointing at a project column returns 400.
      const added = await call(freshOwner, ws, "POST", "/issue-columns", { name: "Extra", stage: "todo" });
      expect(added.status).toBe(200);
      const extraCol = (added.body.columns as { id: string; name: string }[]).find((c) => c.name === "Extra");
      if (!extraCol) throw new Error("missing extra column");
      const badMoveRes = await call(
        freshOwner,
        ws,
        "DELETE",
        `/issue-columns/${extraCol.id}?moveTo=${projColId}`,
      );
      expect(badMoveRes.status).toBe(400);

      // publishColumns filters out any project columns defensively.
      const wsSpy = spyOn(server.deps.hub, "toWorkspace");
      try {
        publishColumns(server.deps, ws, [...wsCols, proj.inProgress]);
        const sent = wsSpy.mock.calls[0]?.[1] as { columns?: { id: string }[] } | undefined;
        expect(sent?.columns?.map((c) => c.id)).not.toContain(projColId);
      } finally {
        wsSpy.mockRestore();
      }
    },
    SERVER_TEST_MS,
  );
});
