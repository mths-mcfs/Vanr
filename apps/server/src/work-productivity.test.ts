// HTTP + DB + realtime integration tests for PR-6:
// - GET /my-work (buckets, archived/closed exclusion, private/sector ACL)
// - POST /issues/bulk (atomic batch updates, rollback on invisible/forbidden/invalid/subtasks, 100-ID cap,
//   D4 session cleanup, column auto-delegation rollback)
// - /work-templates CRUD + atomic apply (project & task templates, D1/D7 ACL, rollback on invalid target)
// - GET /calendar dueSlots interval overlap (startDate..dueDate, ACL isolation)
// - /issue-views project scoping, layout-only views without filter predicates, SQL ACL before LIMIT
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  BulkUpdateIssuesResult,
  CalendarRange,
  Issue,
  IssueChecklist,
  IssueView,
  MyWorkResponse,
  Project,
  ProjectStatus,
  WorkTemplate,
  WorkTemplateApplyResult,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../test/harness";
import { reinstatePrincipal, swapPrincipal } from "../test/principal";
import { memberOf, type Person, seedChannel, seedWorkspace } from "../test/seed";
import { HttpError } from "./http";
import type { RunningServer } from "./server";
import { bulkUpdateIssues } from "./work-queries";

const {
  boardColumns,
  channelMemberships,
  channels,
  issueSessions,
  issueViews,
  issues,
  messageDispatches,
  messages,
  projects,
  sectorMembers,
  sectors,
  workTemplates,
} = schema;

let server: RunningServer;
let owner: Person;
let ana: Person;
let caio: Person;
let bia: Person;
let workspaceId: string;
let generalId: string;
let secretChannelId: string;
let activeSectorId: string;
let archivedSectorId: string;
let wsProj: { project: Project; statuses: ProjectStatus[] };
let privProj: { project: Project; statuses: ProjectStatus[] };
let sectorProj: { project: Project; statuses: ProjectStatus[] };
let agentId: string;

const api = (p: Person, path: string, init?: RequestInit) =>
  p.browser.fetch(`/api/v1/workspaces/${workspaceId}${path}`, init);

const jsonInit = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

async function readJson<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

function statusOf(list: ProjectStatus[], stage: ProjectStatus["stage"]): ProjectStatus {
  return must(
    list.find((s) => s.stage === stage),
    `status ${stage}`,
  );
}

/** Captures all hub emissions during `fn` without touching socket networking. */
async function captureHubEvents(fn: () => Promise<void>) {
  const { hub } = server.deps;
  const events: { target: string; type: string; payload: Record<string, unknown> }[] = [];
  const origToWorkspace = hub.toWorkspace.bind(hub);
  const origToUser = hub.toUser.bind(hub);
  hub.toWorkspace = (wsId, event) => {
    events.push({
      target: `workspace:${wsId}`,
      type: event.type,
      payload: event as Record<string, unknown>,
    });
    return origToWorkspace(wsId, event);
  };
  hub.toUser = (wsId, uid, event) => {
    events.push({
      target: `user:${uid}`,
      type: event.type,
      payload: event as Record<string, unknown>,
    });
    return origToUser(wsId, uid, event);
  };
  try {
    await fn();
  } finally {
    hub.toWorkspace = origToWorkspace;
    hub.toUser = origToUser;
  }
  return events;
}

beforeAll(async () => {
  server = await startTestServer();
  owner = await signedIn(server, "Owner", "owner@pr6.test");
  const seeded = await seedWorkspace(server, owner, "PR6 Corp");
  workspaceId = seeded.workspaceId;
  generalId = seeded.general;
  ana = await memberOf(server, workspaceId, "Ana", "ana@pr6.test", "member");
  caio = await memberOf(server, workspaceId, "Caio", "caio@pr6.test", "member");
  bia = await memberOf(server, workspaceId, "Bia", "bia@pr6.test", "member");

  secretChannelId = await seedChannel(server, workspaceId, {
    name: "secret-ana-pr6",
    visibility: "private",
    members: [ana],
  });

  activeSectorId = newId("sec");
  archivedSectorId = newId("sec");
  await server.deps.db.insert(sectors).values([
    {
      id: activeSectorId,
      workspaceId,
      name: "Product",
      slug: "product",
      createdBy: owner.user.id,
    },
    {
      id: archivedSectorId,
      workspaceId,
      name: "Retired",
      slug: "retired",
      archivedAt: new Date("2026-01-01T00:00:00.000Z"),
      createdBy: owner.user.id,
    },
  ]);
  await server.deps.db.insert(sectorMembers).values([
    { workspaceId, sectorId: activeSectorId, userId: ana.user.id, role: "lead" },
    { workspaceId, sectorId: activeSectorId, userId: caio.user.id, role: "member" },
    { workspaceId, sectorId: archivedSectorId, userId: ana.user.id, role: "lead" },
  ]);

  wsProj = await readJson(
    await api(ana, "/projects", jsonInit("POST", { name: "Shared Board", visibility: "workspace" })),
  );
  privProj = await readJson(
    await api(ana, "/projects", jsonInit("POST", { name: "Private Vault", visibility: "private" })),
  );
  sectorProj = await readJson(
    await api(
      ana,
      "/projects",
      jsonInit("POST", { name: "Product Roadmap", sectorId: activeSectorId, visibility: "sector" }),
    ),
  );
  // Caio is a viewer on privProj; Bia is outside privProj and activeSectorId.
  const addCaio = await api(
    ana,
    `/projects/${privProj.project.id}/members`,
    jsonInit("POST", { userId: caio.user.id, role: "viewer" }),
  );
  expect(addCaio.status).toBe(201);

  const agt = await swapPrincipal(server.deps.db, {
    id: newId("agt"),
    workspaceId,
    name: "Scout",
    handle: "scout",
    model: "claude-haiku-5-5",
    ownerUserId: owner.user.id,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
  agentId = must(agt, "principal agent").id;
  await server.deps.db.insert(schema.channelMemberships).values({
    channelId: generalId,
    memberType: "agent",
    memberId: agentId,
  });
}, SERVER_TEST_MS);

afterAll(() => server.stop(), SERVER_TEST_MS);

describe("GET /my-work", () => {
  test(
    "buckets open assigned tasks into overdue, today, upcoming, and noDate while excluding closed, archived, archived-project, and hidden tasks",
    async () => {
      const archivedProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
        await api(ana, "/projects", jsonInit("POST", { name: "Old Project", visibility: "workspace" })),
      );
      const mkTask = async (who: Person, body: Record<string, unknown>) => {
        const res = await api(who, "/issues", jsonInit("POST", body));
        expect(res.status).toBe(201);
        return readJson<Issue>(res);
      };

      const overdue = await mkTask(ana, {
        title: "Overdue task",
        projectId: wsProj.project.id,
        assignee: { type: "person", id: ana.user.id },
        dueDate: "2026-11-05",
      });
      const dueToday = await mkTask(ana, {
        title: "Due today",
        projectId: wsProj.project.id,
        assignee: { type: "person", id: ana.user.id },
        dueDate: "2026-11-10",
      });
      const startedNoDue = await mkTask(ana, {
        title: "Started earlier without due date",
        projectId: wsProj.project.id,
        assignee: { type: "person", id: ana.user.id },
        startDate: "2026-11-08",
      });
      const upcoming = await mkTask(ana, {
        title: "Upcoming task",
        projectId: wsProj.project.id,
        assignee: { type: "person", id: ana.user.id },
        startDate: "2026-11-09",
        dueDate: "2026-11-15",
      });
      const upcomingStartOnly = await mkTask(ana, {
        title: "Starts next week",
        projectId: wsProj.project.id,
        assignee: { type: "person", id: ana.user.id },
        startDate: "2026-11-18",
      });
      const noDate = await mkTask(ana, {
        title: "No date task",
        projectId: privProj.project.id,
        assignee: { type: "person", id: ana.user.id },
      });
      // Closed (done & canceled) -> excluded.
      const doneTask = await mkTask(ana, {
        title: "Already done",
        projectId: wsProj.project.id,
        columnId: statusOf(wsProj.statuses, "done").id,
        assignee: { type: "person", id: ana.user.id },
        dueDate: "2026-11-05",
      });
      const canceledTask = await mkTask(ana, {
        title: "Canceled work",
        projectId: wsProj.project.id,
        columnId: statusOf(wsProj.statuses, "canceled").id,
        assignee: { type: "person", id: ana.user.id },
        dueDate: "2026-11-10",
      });
      // Archived task -> excluded.
      const archivedTask = await mkTask(ana, {
        title: "Archived work",
        projectId: wsProj.project.id,
        assignee: { type: "person", id: ana.user.id },
        dueDate: "2026-11-10",
      });
      expect(
        (await api(ana, `/issues/${archivedTask.id}`, jsonInit("PATCH", { archived: true }))).status,
      ).toBe(200);
      // Task inside an archived project -> excluded.
      const inArchivedProj = await mkTask(ana, {
        title: "In archived project",
        projectId: archivedProj.project.id,
        assignee: { type: "person", id: ana.user.id },
        dueDate: "2026-11-10",
      });
      expect(
        (await api(ana, `/projects/${archivedProj.project.id}`, jsonInit("PATCH", { archived: true })))
          .status,
      ).toBe(200);
      // Assigned to Bia in private project (Bia cannot see privProj!) -> excluded from Bia's my-work.
      const hiddenFromBia = await mkTask(ana, {
        title: "Secret task assigned to Bia",
        projectId: privProj.project.id,
        assignee: { type: "person", id: bia.user.id },
        dueDate: "2026-11-10",
      });
      // Assigned to Bia in sector project (Bia is not in activeSectorId!) -> excluded from Bia's my-work.
      const hiddenSectorForBia = await mkTask(ana, {
        title: "Sector task assigned to Bia",
        projectId: sectorProj.project.id,
        assignee: { type: "person", id: bia.user.id },
        dueDate: "2026-11-10",
      });
      // Assigned to Bia in workspace project -> visible in Bia's my-work.
      const visibleForBia = await mkTask(ana, {
        title: "Public task for Bia",
        projectId: wsProj.project.id,
        assignee: { type: "person", id: bia.user.id },
        dueDate: "2026-11-10",
      });

      // Invalid `today` query is rejected with 400.
      expect((await api(ana, "/my-work?today=2026-02-30")).status).toBe(400);
      expect((await api(ana, "/my-work?today=not-a-date")).status).toBe(400);

      const anaWork = await readJson<MyWorkResponse>(await api(ana, "/my-work?today=2026-11-10"));
      expect(anaWork.overdue.map((i) => i.id)).toContain(overdue.id);
      expect(anaWork.today.map((i) => i.id)).toEqual(expect.arrayContaining([dueToday.id, startedNoDue.id]));
      expect(anaWork.upcoming.map((i) => i.id)).toEqual(
        expect.arrayContaining([upcoming.id, upcomingStartOnly.id]),
      );
      expect(anaWork.noDate.map((i) => i.id)).toContain(noDate.id);

      const allAnaIds = [...anaWork.overdue, ...anaWork.today, ...anaWork.upcoming, ...anaWork.noDate].map(
        (i) => i.id,
      );
      expect(allAnaIds).not.toContain(doneTask.id);
      expect(allAnaIds).not.toContain(canceledTask.id);
      expect(allAnaIds).not.toContain(archivedTask.id);
      expect(allAnaIds).not.toContain(inArchivedProj.id);
      expect(allAnaIds).not.toContain(visibleForBia.id);

      // ACL isolation: Bia sees ONLY visibleForBia, never privProj or sectorProj tasks.
      const biaWork = await readJson<MyWorkResponse>(await api(bia, "/my-work?today=2026-11-10"));
      const allBiaIds = [...biaWork.overdue, ...biaWork.today, ...biaWork.upcoming, ...biaWork.noDate].map(
        (i) => i.id,
      );
      expect(allBiaIds).toEqual([visibleForBia.id]);
      expect(allBiaIds).not.toContain(hiddenFromBia.id);
      expect(allBiaIds).not.toContain(hiddenSectorForBia.id);
    },
    SERVER_TEST_MS,
  );
});

describe("POST /issues/bulk", () => {
  test(
    "updates fields atomically, enforces D4 session cleanup on private move, and rolls back completely with zero side effects on invisible/forbidden/invalid/subtask errors",
    async () => {
      const mkTask = async (who: Person, body: Record<string, unknown>) => {
        const res = await api(who, "/issues", jsonInit("POST", body));
        expect(res.status).toBe(201);
        return readJson<Issue>(res);
      };

      const t1 = await mkTask(ana, {
        title: "Bulk A",
        projectId: wsProj.project.id,
        priority: "low",
        labels: ["keep", "drop"],
      });
      const t2 = await mkTask(ana, {
        title: "Bulk B",
        projectId: wsProj.project.id,
        priority: "low",
        labels: ["keep"],
      });
      const hiddenPriv = await mkTask(ana, {
        title: "Hidden private task",
        projectId: privProj.project.id,
        priority: "low",
      });

      // 1. Atomic rollback when ONE ID is invisible (Bia passes [t1, hiddenPriv]):
      // 404, ZERO writes on t1, ZERO realtime events!
      const rollbackEvents = await captureHubEvents(async () => {
        const res = await api(
          bia,
          "/issues/bulk",
          jsonInit("POST", {
            issueIds: [t1.id, hiddenPriv.id],
            priority: "urgent",
            labelsAdd: ["should-not-stick"],
          }),
        );
        expect(res.status).toBe(404);
      });
      expect(rollbackEvents.filter((e) => e.type === "issue.updated")).toEqual([]);
      const [t1AfterRollback] = await server.deps.db.select().from(issues).where(eq(issues.id, t1.id));
      expect(t1AfterRollback?.priority).toBe("low");
      expect(t1AfterRollback?.labels).toEqual(["keep", "drop"]);

      // 2. Atomic rollback when Caio (viewer on privProj) includes hiddenPriv (403):
      const viewerRes = await api(
        caio,
        "/issues/bulk",
        jsonInit("POST", { issueIds: [t1.id, hiddenPriv.id], priority: "urgent" }),
      );
      expect(viewerRes.status).toBe(403);
      expect((await server.deps.db.select().from(issues).where(eq(issues.id, t1.id)))[0]?.priority).toBe(
        "low",
      );

      // 3. Atomic rollback on columnId belonging to another project (404):
      const wrongColRes = await api(
        ana,
        "/issues/bulk",
        jsonInit("POST", {
          issueIds: [t1.id, hiddenPriv.id],
          columnId: statusOf(wsProj.statuses, "in_progress").id,
        }),
      );
      expect(wrongColRes.status).toBe(404);
      expect((await server.deps.db.select().from(issues).where(eq(issues.id, t1.id)))[0]?.columnId).toBe(
        t1.columnId,
      );

      // 4. Atomic rollback on date range violation (400 issue.date_range):
      await api(ana, `/issues/${t2.id}`, jsonInit("PATCH", { dueDate: "2026-12-01" }));
      const badDateRes = await api(
        ana,
        "/issues/bulk",
        jsonInit("POST", {
          issueIds: [t1.id, t2.id],
          startDate: "2026-12-10",
        }),
      );
      expect(badDateRes.status).toBe(400);
      expect((await readJson<{ error: { code: string } }>(badDateRes)).error.code).toBe("issue.date_range");
      expect(
        (await server.deps.db.select().from(issues).where(eq(issues.id, t1.id)))[0]?.startDate,
      ).toBeNull();

      // 5. Atomic rollback when moving a parent that has subtasks across projects (409 issue.has_subtasks):
      const parent = await mkTask(ana, { title: "Parent", projectId: wsProj.project.id });
      await mkTask(ana, { title: "Child", parentId: parent.id });
      const hasSubRes = await api(
        ana,
        "/issues/bulk",
        jsonInit("POST", {
          issueIds: [t1.id, parent.id],
          projectId: privProj.project.id,
        }),
      );
      expect(hasSubRes.status).toBe(409);
      expect((await readJson<{ error: { code: string } }>(hasSubRes)).error.code).toBe("issue.has_subtasks");
      expect((await server.deps.db.select().from(issues).where(eq(issues.id, t1.id)))[0]?.projectId).toBe(
        wsProj.project.id,
      );

      // 6. Limit of 100 issueIds (101 rejected with 400):
      const tooMany = await api(
        ana,
        "/issues/bulk",
        jsonInit("POST", {
          issueIds: Array.from({ length: 101 }, (_, idx) => `iss_${idx}`),
          priority: "high",
        }),
      );
      expect(tooMany.status).toBe(400);

      // 7. Successful bulk update (status, priority, dates, assignee, labelsAdd/labelsRemove, dedupe):
      const doneCol = statusOf(wsProj.statuses, "done");
      const okEvents = await captureHubEvents(async () => {
        const res = await api(
          ana,
          "/issues/bulk",
          jsonInit("POST", {
            issueIds: [t1.id, t2.id, t1.id],
            columnId: doneCol.id,
            priority: "high",
            assigneeId: caio.user.id,
            startDate: "2026-11-01",
            dueDate: "2026-11-30",
            labelsAdd: ["shipped", "keep"],
            labelsRemove: ["drop"],
          }),
        );
        expect(res.status).toBe(200);
        const body = await readJson<BulkUpdateIssuesResult>(res);
        expect(body.updatedIds).toEqual([t1.id, t2.id]);
      });
      expect(okEvents.filter((e) => e.type === "issue.updated").length).toBeGreaterThanOrEqual(2);
      const [t1Done] = await server.deps.db.select().from(issues).where(eq(issues.id, t1.id));
      const [t2Done] = await server.deps.db.select().from(issues).where(eq(issues.id, t2.id));
      expect(t1Done).toMatchObject({
        columnId: doneCol.id,
        priority: "high",
        assignee: { type: "person", id: caio.user.id },
        startDate: "2026-11-01",
        dueDate: "2026-11-30",
        labels: ["keep", "shipped"],
      });
      expect(t1Done?.completedAt).not.toBeNull();
      expect(t2Done?.labels).toEqual(["keep", "shipped"]);

      // 8. Bulk project move into private project clears delegate and cancels open agent sessions (D4)
      // and bulk archive sets archivedAt:
      const delegated = await mkTask(ana, {
        title: "Delegated task",
        projectId: wsProj.project.id,
        delegate: { type: "agent", id: agentId },
      });
      const at = server.deps.now();
      const seededSessionId = newId("ises");
      await server.deps.db.insert(issueSessions).values({
        id: seededSessionId,
        workspaceId,
        issueId: delegated.id,
        agentId,
        state: "active",
        trigger: "assign",
        requestedBy: ana.user.id,
        createdAt: at,
        updatedAt: at,
      });
      const movePrivRes = await api(
        ana,
        "/issues/bulk",
        jsonInit("POST", {
          issueIds: [delegated.id],
          projectId: privProj.project.id,
          archived: true,
        }),
      );
      expect(movePrivRes.status).toBe(200);
      const [movedRow] = await server.deps.db.select().from(issues).where(eq(issues.id, delegated.id));
      expect(movedRow?.projectId).toBe(privProj.project.id);
      expect(movedRow?.delegate).toBeNull();
      expect(movedRow?.archivedAt).not.toBeNull();
      const sessionsAfter = await server.deps.db
        .select()
        .from(issueSessions)
        .where(eq(issueSessions.issueId, delegated.id));
      // S5: verify the seeded active session was canceled with `undelegated` and no open sessions remain
      // (a `create` session started by POST /issues may already have finished as `complete`).
      const seededAfter = sessionsAfter.find((s) => s.id === seededSessionId);
      expect(seededAfter).toMatchObject({ state: "canceled", reason: "undelegated" });
      expect(
        sessionsAfter.filter(
          (s) => s.state === "pending" || s.state === "active" || s.state === "awaiting_input",
        ),
      ).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "column auto-delegation in bulk rolls back with zero sessions when another ID in the batch fails",
    async () => {
      const autoProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
        await api(owner, "/projects", jsonInit("POST", { name: "Auto Bulk", visibility: "workspace" })),
      );
      const inProg = statusOf(autoProj.statuses, "in_progress");
      expect(
        (
          await api(
            owner,
            `/projects/${autoProj.project.id}/statuses/${inProg.id}`,
            jsonInit("PATCH", { agentId }),
          )
        ).status,
      ).toBe(200);

      const good = await readJson<Issue>(
        await api(
          owner,
          "/issues",
          jsonInit("POST", { title: "Auto target", projectId: autoProj.project.id }),
        ),
      );
      const secretTask = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", { title: "Secret channel task", channelId: secretChannelId }),
        ),
      );

      // Owner doesn't see ana's private channel -> 404 and ZERO sessions opened on `good`.
      const res = await api(
        owner,
        "/issues/bulk",
        jsonInit("POST", { issueIds: [good.id, secretTask.id], columnId: inProg.id }),
      );
      expect(res.status).toBe(404);
      const sessions = await server.deps.db
        .select()
        .from(issueSessions)
        .where(eq(issueSessions.issueId, good.id));
      expect(sessions).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "S1: bulk move into an agent column failing inside tx (issue.date_range) leaves zero DMs, memberships, or sessions",
    async () => {
      const freshAgent = await swapPrincipal(server.deps.db, {
        id: newId("agt"),
        workspaceId,
        name: "S1 Rollback Agent",
        handle: "s1-rollback-bot",
        model: "claude-haiku-5-5",
        ownerUserId: owner.user.id,
        appearance: { color: "teal", eyes: "dot", adornment: "none" },
      });
      try {
        const s1Proj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
          await api(owner, "/projects", jsonInit("POST", { name: "S1 Bulk DM", visibility: "workspace" })),
        );
        const todoCol = statusOf(s1Proj.statuses, "todo");
        const inProgCol = statusOf(s1Proj.statuses, "in_progress");
        expect(
          (
            await api(
              owner,
              `/projects/${s1Proj.project.id}/statuses/${inProgCol.id}`,
              jsonInit("PATCH", { agentId: freshAgent.id }),
            )
          ).status,
        ).toBe(200);

        const t1 = await readJson<Issue>(
          await api(owner, "/issues", jsonInit("POST", { title: "S1 task 1", projectId: s1Proj.project.id })),
        );
        const t2 = await readJson<Issue>(
          await api(owner, "/issues", jsonInit("POST", { title: "S1 task 2", projectId: s1Proj.project.id })),
        );
        const [firstId, secondId] = [t1.id, t2.id].sort();
        if (!firstId || !secondId) throw new Error("Expected two task IDs");

        // Mutate the second task's startDate right as the bulk transaction begins (after read-only planning
        // passed for both tasks) so the first task opens a DM inside tx and the second triggers rollback.
        let injected = false;
        const origDb = server.deps.db;
        const racingDb = new Proxy(origDb, {
          get(target, prop, receiver) {
            if (prop === "transaction") {
              return async (fn: Parameters<typeof origDb.transaction>[0]) => {
                if (!injected) {
                  injected = true;
                  await origDb.update(issues).set({ startDate: "2026-12-31" }).where(eq(issues.id, secondId));
                }
                return target.transaction(fn);
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });

        const err = await bulkUpdateIssues(
          { ...server.deps, db: racingDb },
          { workspaceId, userId: owner.user.id, role: "owner", handle: "owner" },
          { issueIds: [t1.id, t2.id], columnId: inProgCol.id, dueDate: "2026-11-01" },
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(HttpError);
        expect(err).toMatchObject({ status: 400, code: "issue.date_range" });

        const dms = await origDb
          .select()
          .from(channels)
          .where(and(eq(channels.workspaceId, workspaceId), eq(channels.kind, "dm")));
        expect(dms.some((ch) => ch.dmKey?.includes(`agent:${freshAgent.id}`))).toBe(false);
        const agentMemberships = await origDb
          .select()
          .from(channelMemberships)
          .where(
            and(eq(channelMemberships.memberType, "agent"), eq(channelMemberships.memberId, freshAgent.id)),
          );
        expect(agentMemberships).toEqual([]);
        const sessions = await origDb
          .select()
          .from(issueSessions)
          .where(inArray(issueSessions.issueId, [t1.id, t2.id]));
        expect(sessions).toEqual([]);
        const rows = await origDb
          .select()
          .from(issues)
          .where(inArray(issues.id, [t1.id, t2.id]));
        expect(rows.every((r) => r.columnId === todoCol.id)).toBe(true);
      } finally {
        await reinstatePrincipal(server.deps.db, agentId);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "S2: failed bulk move to global board and failed task template apply never lazily seed global board_columns",
    async () => {
      const { workspaceId: emptyWs } = await seedWorkspace(server, owner, "Empty Global Board");
      const emptyOutsider = await memberOf(
        server,
        emptyWs,
        "Empty Outsider",
        "empty-outsider@pr6.test",
        "member",
      );
      const emptyApi = (p: Person, path: string, init?: RequestInit) =>
        p.browser.fetch(`/api/v1/workspaces/${emptyWs}${path}`, init);
      const countGlobalCols = async () =>
        (
          await server.deps.db
            .select({ id: boardColumns.id })
            .from(boardColumns)
            .where(and(eq(boardColumns.workspaceId, emptyWs), isNull(boardColumns.projectId)))
        ).length;

      expect(await countGlobalCols()).toBe(0);

      const proj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
        await emptyApi(owner, "/projects", jsonInit("POST", { name: "Private Src", visibility: "private" })),
      );
      const task = await readJson<Issue>(
        await emptyApi(
          owner,
          "/issues",
          jsonInit("POST", { title: "Project task", projectId: proj.project.id }),
        ),
      );

      // 1. Bulk move to global board with nonexistent columnId -> 404 and global board_columns stays 0.
      const bulkMissing = await emptyApi(
        owner,
        "/issues/bulk",
        jsonInit("POST", { issueIds: [task.id], projectId: null, columnId: "col_missing_global" }),
      );
      expect(bulkMissing.status).toBe(404);
      expect(await countGlobalCols()).toBe(0);

      // 2. Task template apply failing on source ACL (bia cannot see private project template) -> 404, 0 columns.
      const { template: privTpl } = await readJson<{ template: WorkTemplate }>(
        await emptyApi(
          owner,
          "/work-templates",
          jsonInit("POST", {
            kind: "task",
            name: "Private task tpl",
            projectId: proj.project.id,
            payload: { task: { title: "From private template" } },
          }),
        ),
      );
      const applyAclFail = await emptyApi(
        emptyOutsider,
        `/work-templates/${privTpl.id}/apply`,
        jsonInit("POST", { projectId: null }),
      );
      expect(applyAclFail.status).toBe(404);
      expect(await countGlobalCols()).toBe(0);

      // 3. Task template apply failing on nonexistent global columnId -> 404, 0 columns.
      const applyBadCol = await emptyApi(
        owner,
        `/work-templates/${privTpl.id}/apply`,
        jsonInit("POST", { projectId: null, columnId: "col_missing_global" }),
      );
      expect(applyBadCol.status).toBe(404);
      expect(await countGlobalCols()).toBe(0);

      // 4. Valid apply to global board seeds the 5 default columns inside the transaction and succeeds.
      const applyOk = await emptyApi(
        owner,
        `/work-templates/${privTpl.id}/apply`,
        jsonInit("POST", { projectId: null }),
      );
      expect(applyOk.status).toBe(201);
      expect(await countGlobalCols()).toBe(5);
    },
    SERVER_TEST_MS,
  );

  test(
    "S4: post-commit deliverSession failure on the first item keeps 200, marks it error, and delivers the sibling",
    async () => {
      const s4Proj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
        await api(
          owner,
          "/projects",
          jsonInit("POST", { name: "S4 Delivery Isolation", visibility: "workspace" }),
        ),
      );
      const inProg = statusOf(s4Proj.statuses, "in_progress");
      expect(
        (
          await api(
            owner,
            `/projects/${s4Proj.project.id}/statuses/${inProg.id}`,
            jsonInit("PATCH", { agentId }),
          )
        ).status,
      ).toBe(200);

      const tA = await readJson<Issue>(
        await api(owner, "/issues", jsonInit("POST", { title: "S4 first", projectId: s4Proj.project.id })),
      );
      const tB = await readJson<Issue>(
        await api(owner, "/issues", jsonInit("POST", { title: "S4 second", projectId: s4Proj.project.id })),
      );
      const [firstId, secondId] = [tA.id, tB.id].sort();

      // Fail ONLY the first `messages` insert for `issue-work:*` during post-commit delivery.
      let failedFirst = false;
      const origDb = server.deps.db;
      const flakyDb = new Proxy(origDb, {
        get(target, prop, receiver) {
          if (prop === "insert") {
            return (table: unknown) => {
              const builder = target.insert(table as never);
              if (table !== messages || failedFirst) return builder;
              return new Proxy(builder, {
                get(bTarget, bProp, bReceiver) {
                  if (bProp === "values") {
                    return (vals: Record<string, unknown>) => {
                      if (
                        !failedFirst &&
                        typeof vals?.clientId === "string" &&
                        vals.clientId.startsWith("issue-work:")
                      ) {
                        failedFirst = true;
                        throw new Error("simulated message insert failure");
                      }
                      return bTarget.values(vals as never);
                    };
                  }
                  const bVal = Reflect.get(bTarget, bProp, bReceiver);
                  return typeof bVal === "function" ? bVal.bind(bTarget) : bVal;
                },
              });
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });

      let res: Response;
      server.deps.db = flakyDb;
      try {
        res = await api(
          owner,
          "/issues/bulk",
          jsonInit("POST", { issueIds: [tA.id, tB.id], columnId: inProg.id }),
        );
      } finally {
        server.deps.db = origDb;
      }

      expect(failedFirst).toBe(true);
      expect(res.status).toBe(200);
      const body = await readJson<BulkUpdateIssuesResult>(res);
      expect(body.updatedIds).toEqual([tA.id, tB.id]);

      const movedRows = await origDb
        .select()
        .from(issues)
        .where(inArray(issues.id, [tA.id, tB.id]));
      expect(movedRows.every((r) => r.columnId === inProg.id && r.delegate?.id === agentId)).toBe(true);

      const sessions = await origDb
        .select()
        .from(issueSessions)
        .where(inArray(issueSessions.issueId, [tA.id, tB.id]));
      const firstSess = sessions.find((s) => s.issueId === firstId);
      let secondSess = sessions.find((s) => s.issueId === secondId);
      expect(firstSess).toMatchObject({ state: "error", reason: "interrupted", messageId: null });
      const secondMessageId = must(secondSess?.messageId ?? undefined, "second session messageId");

      // S12: verify the second message was dispatched to the agent and wait with a bounded deadline for
      // background `admitIssueWork` to transition the second session to `active` or `complete` (never `error`).
      const dispatches = await origDb
        .select()
        .from(messageDispatches)
        .where(and(eq(messageDispatches.messageId, secondMessageId), eq(messageDispatches.agentId, agentId)));
      expect(dispatches.length).toBeGreaterThan(0);

      const deadline = Date.now() + 5_000;
      while (secondSess && secondSess.state === "pending" && Date.now() < deadline) {
        await Bun.sleep(25);
        const [fresh] = await origDb.select().from(issueSessions).where(eq(issueSessions.id, secondSess.id));
        secondSess = fresh;
      }
      expect(secondSess?.state).not.toBe("error");
      expect(secondSess?.state === "active" || secondSess?.state === "complete").toBe(true);
      const [firstAfterWait] = await origDb
        .select()
        .from(issueSessions)
        .where(eq(issueSessions.id, must(firstSess?.id, "first session id")));
      expect(firstAfterWait).toMatchObject({ state: "error", reason: "interrupted", messageId: null });
    },
    SERVER_TEST_MS,
  );
});

describe("/work-templates CRUD & atomic apply", () => {
  test(
    "enforces D7 & project ACL on CRUD, emits scoped realtime events, and hides private project templates",
    async () => {
      // Any workspace member creates a global template -> emits work_template.list_updated.
      let globalTpl!: WorkTemplate;
      const createEvents = await captureHubEvents(async () => {
        const res = await api(
          bia,
          "/work-templates",
          jsonInit("POST", {
            kind: "task",
            name: "Global Checklist Task",
            description: "Shared bug process",
            payload: {
              task: {
                title: "Triage bug",
                priority: "high",
                labels: ["bug"],
                subtasks: [{ title: "Repro" }],
                checklists: [{ title: "Steps", items: ["Logs", "Fix"] }],
              },
            },
          }),
        );
        expect(res.status).toBe(201);
        globalTpl = (await readJson<{ template: WorkTemplate }>(res)).template;
      });
      expect(createEvents).toContainEqual(
        expect.objectContaining({ target: `workspace:${workspaceId}`, type: "work_template.list_updated" }),
      );

      // D7: member (even author) cannot edit or delete global template (403); owner/admin can.
      expect(
        (await api(bia, `/work-templates/${globalTpl.id}`, jsonInit("PATCH", { name: "Nope" }))).status,
      ).toBe(403);
      expect((await api(bia, `/work-templates/${globalTpl.id}`, { method: "DELETE" })).status).toBe(403);
      const patchedGlobal = await api(
        owner,
        `/work-templates/${globalTpl.id}`,
        jsonInit("PATCH", { name: "Global Bug Triage" }),
      );
      expect(patchedGlobal.status).toBe(200);
      expect((await readJson<{ template: WorkTemplate }>(patchedGlobal)).template.name).toBe(
        "Global Bug Triage",
      );

      // Project-scoped template ACL: viewer (caio) -> 403, outsider (bia) -> 404, manager (ana) -> 201.
      const taskBody = {
        kind: "task",
        name: "Private Release Task",
        projectId: privProj.project.id,
        payload: { task: { title: "Cut release" } },
      };
      expect((await api(caio, "/work-templates", jsonInit("POST", taskBody))).status).toBe(403);
      expect((await api(bia, "/work-templates", jsonInit("POST", taskBody))).status).toBe(404);

      let privTpl!: WorkTemplate;
      const privEvents = await captureHubEvents(async () => {
        const res = await api(ana, "/work-templates", jsonInit("POST", taskBody));
        expect(res.status).toBe(201);
        privTpl = (await readJson<{ template: WorkTemplate }>(res)).template;
      });
      // Private project template emits audience-scoped project.updated (never toWorkspace, never to Bia).
      expect(privEvents.some((e) => e.target === `workspace:${workspaceId}`)).toBe(false);
      expect(privEvents.some((e) => e.target === `user:${bia.user.id}`)).toBe(false);
      expect(privEvents.some((e) => e.target === `user:${ana.user.id}` && e.type === "project.updated")).toBe(
        true,
      );

      // Listing: Bia sees only globalTpl, NOT privTpl; `?projectId=privProj` returns 404 for Bia.
      const biaList = await readJson<{ templates: WorkTemplate[] }>(await api(bia, "/work-templates"));
      expect(biaList.templates.map((t) => t.id)).toContain(globalTpl.id);
      expect(biaList.templates.map((t) => t.id)).not.toContain(privTpl.id);
      expect((await api(bia, `/work-templates?projectId=${privProj.project.id}`)).status).toBe(404);

      // Caio (viewer on privProj) sees privTpl in listing, gets 403 on PATCH/DELETE; Bia gets 404 on PATCH/DELETE.
      const caioList = await readJson<{ templates: WorkTemplate[] }>(
        await api(caio, `/work-templates?projectId=${privProj.project.id}&kind=task`),
      );
      expect(caioList.templates.map((t) => t.id)).toEqual(expect.arrayContaining([globalTpl.id, privTpl.id]));
      expect(
        (await api(caio, `/work-templates/${privTpl.id}`, jsonInit("PATCH", { name: "x" }))).status,
      ).toBe(403);
      expect((await api(caio, `/work-templates/${privTpl.id}`, { method: "DELETE" })).status).toBe(403);
      expect((await api(bia, `/work-templates/${privTpl.id}`, jsonInit("PATCH", { name: "x" }))).status).toBe(
        404,
      );
      expect((await api(bia, `/work-templates/${privTpl.id}`, { method: "DELETE" })).status).toBe(404);

      // Manager (ana) deletes privTpl; owner deletes globalTpl.
      expect((await api(ana, `/work-templates/${privTpl.id}`, { method: "DELETE" })).status).toBe(204);
      expect((await api(owner, `/work-templates/${globalTpl.id}`, { method: "DELETE" })).status).toBe(204);
    },
    SERVER_TEST_MS,
  );

  test(
    "atomically applies a project template (custom statuses, root tasks, subtasks, checklists) and a task template with full rollback on invalid destination",
    async () => {
      // 1. Project template with custom statuses, 2 tasks, 2 subtasks, 1 checklist with 2 items.
      const projTplRes = await api(
        ana,
        "/work-templates",
        jsonInit("POST", {
          kind: "project",
          name: "Launch Playbook",
          description: "Repeatable launch plan",
          payload: {
            color: "teal",
            defaultView: "board",
            statuses: [
              { name: "Backlog", stage: "todo", color: "ink" },
              { name: "Active", stage: "in_progress", color: "cobalt" },
              { name: "QA", stage: "reviewing", color: "amber" },
              { name: "Live", stage: "done", color: "moss" },
              { name: "Cut", stage: "canceled", color: "clay" },
            ],
            tasks: [
              {
                title: "Prepare launch",
                description: "Coordinate marketing and QA",
                priority: "high",
                statusName: "Active",
                labels: ["launch"],
                subtasks: [
                  { title: "Freeze copy", priority: "medium" },
                  { title: "Verify metrics", priority: "low" },
                ],
                checklists: [{ title: "Pre-flight", items: ["DNS ready", "Support briefed"] }],
              },
              {
                title: "Post-launch retro",
                statusName: "Backlog",
              },
            ],
          },
        }),
      );
      expect(projTplRes.status).toBe(201);
      const projTpl = (await readJson<{ template: WorkTemplate }>(projTplRes)).template;

      // Apply with archived sector -> 409 sector.archived and ZERO projects/tasks created.
      const beforeProjCount = (
        await server.deps.db.select().from(projects).where(eq(projects.workspaceId, workspaceId))
      ).length;
      const archivedSectorApply = await api(
        ana,
        `/work-templates/${projTpl.id}/apply`,
        jsonInit("POST", { name: "Should Fail", sectorId: archivedSectorId }),
      );
      expect(archivedSectorApply.status).toBe(409);
      expect(
        (await server.deps.db.select().from(projects).where(eq(projects.workspaceId, workspaceId))).length,
      ).toBe(beforeProjCount);

      // Apply into activeSectorId without explicit visibility -> D1 defaults to `sector`!
      const appliedProjRes = await api(
        ana,
        `/work-templates/${projTpl.id}/apply`,
        jsonInit("POST", { name: "Q2 Launch", sectorId: activeSectorId }),
      );
      expect(appliedProjRes.status).toBe(201);
      const appliedProj = await readJson<WorkTemplateApplyResult>(appliedProjRes);
      const newProjId = must(appliedProj.projectId, "applied projectId");

      const detail = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
        await api(ana, `/projects/${newProjId}`),
      );
      expect(detail.project).toMatchObject({
        name: "Q2 Launch",
        visibility: "sector",
        sectorId: activeSectorId,
        color: "teal",
        defaultView: "board",
      });
      expect(detail.statuses.map((s) => s.name)).toEqual(["Backlog", "Active", "QA", "Live", "Cut"]);

      const projIssues = (
        await readJson<{ issues: Issue[] }>(await api(ana, `/issues?projectId=${newProjId}`))
      ).issues;
      expect(projIssues).toHaveLength(4); // 2 root tasks + 2 subtasks
      const prep = must(
        projIssues.find((i) => i.title === "Prepare launch"),
        "Prepare launch task",
      );
      expect(prep.columnId).toBe(
        must(
          detail.statuses.find((s) => s.name === "Active"),
          "Active status",
        ).id,
      );
      expect(prep.labels).toEqual(["launch"]);
      expect(prep.subIssues.map((s) => s.title)).toEqual(["Freeze copy", "Verify metrics"]);
      const subtasks = projIssues.filter((i) => i.parent?.id === prep.id);
      expect(subtasks.every((s) => s.projectId === newProjId)).toBe(true);
      expect(subtasks.map((s) => s.subtaskPosition).sort()).toEqual([0, 1]);

      const checklists = (
        await readJson<{ checklists: IssueChecklist[] }>(await api(ana, `/issues/${prep.id}/checklists`))
      ).checklists;
      expect(checklists).toHaveLength(1);
      expect(checklists[0]?.title).toBe("Pre-flight");
      expect(checklists[0]?.items.map((x) => x.title)).toEqual(["DNS ready", "Support briefed"]);

      // 2. Task template apply + rollback on invalid columnId / invisible template.
      const taskTpl = (
        await readJson<{ template: WorkTemplate }>(
          await api(
            ana,
            "/work-templates",
            jsonInit("POST", {
              kind: "task",
              name: "Incident Runbook",
              projectId: privProj.project.id,
              payload: {
                task: {
                  title: "Investigate outage",
                  priority: "urgent",
                  labels: ["incident"],
                  subtasks: [{ title: "Collect logs" }, { title: "Write postmortem" }],
                  checklists: [{ title: "Comms", items: ["Update status page", "Notify leads"] }],
                },
              },
            }),
          ),
        )
      ).template;

      // Outsider Bia gets 404 trying to apply Ana's private project template.
      expect(
        (
          await api(
            bia,
            `/work-templates/${taskTpl.id}/apply`,
            jsonInit("POST", { projectId: wsProj.project.id }),
          )
        ).status,
      ).toBe(404);

      // Invalid columnId (column from another project) -> 404 and ZERO issues created!
      const beforeIssues = (
        await server.deps.db.select().from(issues).where(eq(issues.workspaceId, workspaceId))
      ).length;
      const badApplyEvents = await captureHubEvents(async () => {
        const badApply = await api(
          ana,
          `/work-templates/${taskTpl.id}/apply`,
          jsonInit("POST", {
            projectId: wsProj.project.id,
            columnId: statusOf(privProj.statuses, "todo").id,
          }),
        );
        expect(badApply.status).toBe(404);
      });
      expect(badApplyEvents.filter((e) => e.type === "issue.updated")).toEqual([]);
      expect(
        (await server.deps.db.select().from(issues).where(eq(issues.workspaceId, workspaceId))).length,
      ).toBe(beforeIssues);

      // Valid task template apply into wsProj:
      const okApply = await api(
        ana,
        `/work-templates/${taskTpl.id}/apply`,
        jsonInit("POST", {
          projectId: wsProj.project.id,
          columnId: statusOf(wsProj.statuses, "in_progress").id,
          name: "DB failover incident",
        }),
      );
      expect(okApply.status).toBe(201);
      const appliedIssueId = must((await readJson<WorkTemplateApplyResult>(okApply)).issueId, "issueId");
      const allWsIssues = (
        await readJson<{ issues: Issue[] }>(await api(ana, `/issues?projectId=${wsProj.project.id}`))
      ).issues;
      const rootTask = must(
        allWsIssues.find((i) => i.id === appliedIssueId),
        "applied root task",
      );
      expect(rootTask.title).toBe("DB failover incident");
      expect(rootTask.columnId).toBe(statusOf(wsProj.statuses, "in_progress").id);
      expect(rootTask.subIssues.map((s) => s.title)).toEqual(["Collect logs", "Write postmortem"]);
      const taskChecklists = (
        await readJson<{ checklists: IssueChecklist[] }>(
          await api(ana, `/issues/${appliedIssueId}/checklists`),
        )
      ).checklists;
      expect(taskChecklists[0]?.items.map((x) => x.title)).toEqual(["Update status page", "Notify leads"]);
    },
    SERVER_TEST_MS,
  );
});

describe("Calendar dueSlots interval overlap", () => {
  test(
    "returns tasks overlapping [from, to] by startDate..dueDate with startDate/projectId/priority and enforces ACL",
    async () => {
      const mkTask = async (body: Record<string, unknown>) => {
        const res = await api(ana, "/issues", jsonInit("POST", body));
        expect(res.status).toBe(201);
        return readJson<Issue>(res);
      };

      // Range under test: 2027-03-10 to 2027-03-16.
      const startsBeforeEndsInside = await mkTask({
        title: "Overlap left",
        projectId: wsProj.project.id,
        priority: "high",
        startDate: "2027-03-01",
        dueDate: "2027-03-12",
      });
      const startsInsideEndsAfter = await mkTask({
        title: "Overlap right",
        projectId: wsProj.project.id,
        priority: "medium",
        startDate: "2027-03-14",
        dueDate: "2027-03-25",
      });
      const spansEntireRange = await mkTask({
        title: "Spans all",
        projectId: wsProj.project.id,
        startDate: "2027-03-01",
        dueDate: "2027-03-30",
      });
      const privateOverlap = await mkTask({
        title: "Private span",
        projectId: privProj.project.id,
        startDate: "2027-03-05",
        dueDate: "2027-03-15",
      });
      const endsBeforeRange = await mkTask({
        title: "Too early",
        projectId: wsProj.project.id,
        startDate: "2027-03-01",
        dueDate: "2027-03-09",
      });
      const startsAfterRange = await mkTask({
        title: "Too late",
        projectId: wsProj.project.id,
        startDate: "2027-03-17",
        dueDate: "2027-03-20",
      });

      const q = "from=2027-03-10T00:00:00Z&to=2027-03-16T23:59:59Z";
      const anaCal = await readJson<CalendarRange>(await api(ana, `/calendar?${q}`));
      const anaIds = anaCal.dueItems.map((d) => d.issueId);
      expect(anaIds).toEqual(
        expect.arrayContaining([
          startsBeforeEndsInside.id,
          startsInsideEndsAfter.id,
          spansEntireRange.id,
          privateOverlap.id,
        ]),
      );
      expect(anaIds).not.toContain(endsBeforeRange.id);
      expect(anaIds).not.toContain(startsAfterRange.id);
      expect(anaCal.dueItems.find((d) => d.issueId === startsBeforeEndsInside.id)).toMatchObject({
        date: "2027-03-12",
        startDate: "2027-03-01",
        projectId: wsProj.project.id,
        priority: "high",
      });

      // Bia cannot see privateOverlap.
      const biaCal = await readJson<CalendarRange>(await api(bia, `/calendar?${q}`));
      const biaIds = biaCal.dueItems.map((d) => d.issueId);
      expect(biaIds).toEqual(
        expect.arrayContaining([startsBeforeEndsInside.id, startsInsideEndsAfter.id, spansEntireRange.id]),
      );
      expect(biaIds).not.toContain(privateOverlap.id);
    },
    SERVER_TEST_MS,
  );
});

describe("Project-scoped issue_views", () => {
  test(
    "supports layout-only views without filter predicates, enforces project ACL, and filters visible projects in SQL before LIMIT",
    async () => {
      // Layout-only view on wsProj without `filter` field:
      const createRes = await api(
        bia,
        "/issue-views",
        jsonInit("POST", {
          name: "Priority Board",
          projectId: wsProj.project.id,
          viewType: "board",
          groupBy: "priority",
          sortBy: [{ key: "dueDate", dir: "asc" }],
          columns: ["title", "priority", "assignee", "dueDate"],
          shared: true,
        }),
      );
      expect(createRes.status).toBe(201);
      const wsView = await readJson<IssueView>(createRes);
      expect(wsView).toMatchObject({
        name: "Priority Board",
        projectId: wsProj.project.id,
        filter: { match: "all", rules: [] },
        viewType: "board",
        groupBy: "priority",
        sortBy: [{ key: "dueDate", dir: "asc" }],
        columns: ["title", "priority", "assignee", "dueDate"],
        shared: true,
      });

      // Private project view ACL: viewer (caio) gets 403 on create; outsider (bia) gets 404.
      expect(
        (
          await api(
            caio,
            "/issue-views",
            jsonInit("POST", { name: "Viewer view", projectId: privProj.project.id, viewType: "list" }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await api(
            bia,
            "/issue-views",
            jsonInit("POST", { name: "Outsider view", projectId: privProj.project.id, viewType: "list" }),
          )
        ).status,
      ).toBe(404);
      expect((await api(bia, `/issue-views?projectId=${privProj.project.id}`)).status).toBe(404);

      const privView = await readJson<IssueView>(
        await api(
          ana,
          "/issue-views",
          jsonInit("POST", {
            name: "Private Timeline",
            projectId: privProj.project.id,
            viewType: "timeline",
            shared: true,
          }),
        ),
      );
      // Bia gets 404 on PATCH/DELETE of privView; Caio (viewer) gets 403.
      expect((await api(bia, `/issue-views/${privView.id}`, jsonInit("PATCH", { name: "x" }))).status).toBe(
        404,
      );
      expect((await api(bia, `/issue-views/${privView.id}`, { method: "DELETE" })).status).toBe(404);
      expect((await api(caio, `/issue-views/${privView.id}`, jsonInit("PATCH", { name: "x" }))).status).toBe(
        403,
      );
      expect((await api(caio, `/issue-views/${privView.id}`, { method: "DELETE" })).status).toBe(403);

      // Manager of wsProj (ana, creator of wsProj) can edit & delete Bia's shared wsProj view; Caio (editor, non-author) gets 403.
      expect(
        (await api(caio, `/issue-views/${wsView.id}`, jsonInit("PATCH", { groupBy: "status" }))).status,
      ).toBe(403);
      const mgrEdit = await api(ana, `/issue-views/${wsView.id}`, jsonInit("PATCH", { groupBy: "status" }));
      expect(mgrEdit.status).toBe(200);
      expect((await readJson<IssueView>(mgrEdit)).groupBy).toBe("status");

      // ACL BEFORE LIMIT proof: insert 205 newer views into privProj directly via DB.
      // Because GET /issue-views filters via visibleProjectsSql BEFORE LIMIT 200, Bia MUST still receive wsView!
      const futureBase = Date.now() + 60_000;
      await server.deps.db.insert(issueViews).values(
        Array.from({ length: 205 }, (_, i) => ({
          id: newId("iview"),
          workspaceId,
          projectId: privProj.project.id,
          name: `Hidden bulk view ${i}`,
          filter: { match: "all" as const, rules: [] },
          viewType: "list" as const,
          shared: true,
          createdBy: ana.user.id,
          createdAt: new Date(futureBase + i * 1000),
          updatedAt: new Date(futureBase + i * 1000),
        })),
      );

      const biaViews = (await readJson<{ views: IssueView[] }>(await api(bia, "/issue-views"))).views;
      expect(biaViews.map((v) => v.id)).toContain(wsView.id);
      expect(biaViews.some((v) => v.projectId === privProj.project.id)).toBe(false);

      // Filter by `?projectId=wsProj` returns wsView and excludes global views.
      const globalView = await readJson<IssueView>(
        await api(bia, "/issue-views", jsonInit("POST", { name: "All Tasks List", viewType: "list" })),
      );
      const onlyWsProj = (
        await readJson<{ views: IssueView[] }>(await api(bia, `/issue-views?projectId=${wsProj.project.id}`))
      ).views;
      expect(onlyWsProj.map((v) => v.id)).toEqual([wsView.id]);
      const onlyGlobal = (
        await readJson<{ views: IssueView[] }>(await api(bia, "/issue-views?projectId=none"))
      ).views;
      expect(onlyGlobal.map((v) => v.id)).toContain(globalView.id);
      expect(onlyGlobal.some((v) => v.projectId !== null)).toBe(false);

      // Clean up test bulk rows so subsequent tests stay lean.
      await server.deps.db
        .delete(issueViews)
        .where(and(eq(issueViews.workspaceId, workspaceId), eq(issueViews.projectId, privProj.project.id)));
      expect((await api(ana, `/issue-views/${wsView.id}`, { method: "DELETE" })).status).toBe(204);
      expect((await api(bia, `/issue-views/${globalView.id}`, { method: "DELETE" })).status).toBe(204);
    },
    SERVER_TEST_MS,
  );
});

describe("S6: project template stage coverage", () => {
  test(
    "rejects custom project statuses missing protected stages on create/update and defensively completes partial DB rows on apply",
    async () => {
      // 1. POST with only a `done` status is rejected with 400 (all 5 stages protected by projects.ts required).
      const badCreate = await api(
        owner,
        "/work-templates",
        jsonInit("POST", {
          kind: "project",
          name: "Incomplete Stages",
          payload: { statuses: [{ name: "Live", stage: "done" }] },
        }),
      );
      expect(badCreate.status).toBe(400);

      // 2. PATCH updating a valid project template to incomplete statuses is rejected and preserves payload.
      const { template: validTpl } = await readJson<{ template: WorkTemplate }>(
        await api(
          owner,
          "/work-templates",
          jsonInit("POST", {
            kind: "project",
            name: "Valid Project Tpl",
            payload: { defaultView: "list" },
          }),
        ),
      );
      const badPatch = await api(
        owner,
        `/work-templates/${validTpl.id}`,
        jsonInit("PATCH", {
          name: "Should Not Rename",
          payload: { statuses: [{ name: "Only Done", stage: "done" }] },
        }),
      );
      expect(badPatch.status).toBe(400);
      const listAfter = (await readJson<{ templates: WorkTemplate[] }>(await api(owner, "/work-templates")))
        .templates;
      expect(listAfter.find((t) => t.id === validTpl.id)?.name).toBe("Valid Project Tpl");

      // 3. Defensive fallback on apply: a partial DB row missing open stages still creates all 5 protected
      // stages so new tasks without an explicit columnId land in `todo` with `completedAt === null`.
      const legacyId = newId("wtpl");
      const now = server.deps.now();
      await server.deps.db.insert(workTemplates).values({
        id: legacyId,
        workspaceId,
        projectId: null,
        kind: "project",
        name: "Legacy Partial Statuses",
        description: null,
        payload: { statuses: [{ name: "Shipped", stage: "done", color: "moss" }] },
        createdBy: owner.user.id,
        createdAt: now,
        updatedAt: now,
      });
      const applyRes = await api(
        owner,
        `/work-templates/${legacyId}/apply`,
        jsonInit("POST", { name: "Completed Stages Project", visibility: "workspace" }),
      );
      expect(applyRes.status).toBe(201);
      const applied = await readJson<WorkTemplateApplyResult>(applyRes);
      const detail = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
        await api(owner, `/projects/${applied.projectId}`),
      );
      expect(detail.statuses.map((s) => s.stage)).toEqual([
        "todo",
        "in_progress",
        "reviewing",
        "done",
        "canceled",
      ]);
      expect(detail.statuses.find((s) => s.stage === "done")?.name).toBe("Shipped");

      const createdTask = await readJson<Issue>(
        await api(owner, "/issues", jsonInit("POST", { title: "Fresh task", projectId: applied.projectId })),
      );
      expect(createdTask.status).toBe("todo");
      expect(createdTask.completedAt).toBeNull();
    },
    SERVER_TEST_MS,
  );
});
