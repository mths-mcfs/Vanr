// HTTP + DB integration tests for PR-4: updateIssueTx transactional core, human task fields,
// subtask mandatory scope inheritance, invisible `after` anchor, blocker/debate/session hardening,
// named checklists/items, and structured work tags.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  Issue,
  IssueActivity,
  IssueChecklist,
  IssueChecklistItem,
  Project,
  ProjectStatus,
  WorkTag,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../test/harness";
import { sqlText, wrapQuery } from "../test/lock-double";
import { swapPrincipal } from "../test/principal";
import { memberOf, type Person, seedChannel, seedWorkspace } from "../test/seed";
import { createFile } from "./drive";
import { columnsOf, issueById, seesIssue, updateIssueTx } from "./issues";
import type { RunningServer } from "./server";

const { issues, sectors, sectorMembers, issueSessions, issueTimeline } = schema;

let server: RunningServer;
let owner: Person;
let ana: Person;
let caio: Person;
let bia: Person;
let workspaceId: string;
let generalId: string;
let secretChannelId: string;
let mixedPrivateChannelId: string;
let activeSectorId: string;
let archivedSectorId: string;
let wsProj: { project: Project; statuses: ProjectStatus[] };
let privProj: { project: Project; statuses: ProjectStatus[] };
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

beforeAll(async () => {
  server = await startTestServer();
  owner = await signedIn(server, "Owner", "owner@pr4.test");
  const seeded = await seedWorkspace(server, owner, "PR4 Corp");
  workspaceId = seeded.workspaceId;
  generalId = seeded.general;
  ana = await memberOf(server, workspaceId, "Ana", "ana@pr4.test", "member");
  caio = await memberOf(server, workspaceId, "Caio", "caio@pr4.test", "member");
  bia = await memberOf(server, workspaceId, "Bia", "bia@pr4.test", "member");

  secretChannelId = await seedChannel(server, workspaceId, {
    name: "secret-ana",
    visibility: "private",
    members: [ana],
  });
  mixedPrivateChannelId = await seedChannel(server, workspaceId, {
    name: "mixed-priv",
    visibility: "private",
    members: [ana, bia],
  });

  activeSectorId = newId("sec");
  archivedSectorId = newId("sec");
  await server.deps.db.insert(sectors).values([
    {
      id: activeSectorId,
      workspaceId,
      name: "Engineering",
      slug: "engineering",
      createdBy: owner.user.id,
    },
    {
      id: archivedSectorId,
      workspaceId,
      name: "Legacy",
      slug: "legacy",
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
    await api(ana, "/projects", jsonInit("POST", { name: "Public Launch", visibility: "workspace" })),
  );
  privProj = await readJson(
    await api(ana, "/projects", jsonInit("POST", { name: "Secret Roadmap", visibility: "private" })),
  );
  // Caio is a viewer on privProj; Bia is not a member at all.
  const addCaio = await api(
    ana,
    `/projects/${privProj.project.id}/members`,
    jsonInit("POST", { userId: caio.user.id, role: "viewer" }),
  );
  expect(addCaio.status).toBe(201);

  agentId = newId("agt");
  await swapPrincipal(server.deps.db, {
    id: agentId,
    workspaceId,
    name: "Helper",
    handle: "helper",
    role: "assistant",
    instructions: "",
    model: "claude-haiku-5-5",
    ownerUserId: owner.user.id,
    appearance: { color: "cobalt", eyes: "round", adornment: "none" },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
}, SERVER_TEST_MS);

describe("updateIssueTx and human task fields", () => {
  test("validates startDate <= dueDate, delegatedSectorId, fileIds visibility, completedAt, archived, and project column remapping", async () => {
    const { row: publicFile } = await createFile(server.deps, {
      workspaceId,
      title: "Launch plan",
      content: { kind: "document", markdown: "public" },
      author: { type: "person", id: ana.user.id },
    });
    const { row: secretFile } = await createFile(server.deps, {
      workspaceId,
      title: "Secret budget",
      channelId: secretChannelId,
      content: { kind: "document", markdown: "classified" },
      author: { type: "person", id: ana.user.id },
    });

    // startDate > dueDate rejected on create with 400 issue.date_range
    const badRange = await api(
      ana,
      "/issues",
      jsonInit("POST", {
        title: "Bad dates",
        projectId: wsProj.project.id,
        startDate: "2026-12-10",
        dueDate: "2026-12-05",
      }),
    );
    expect(badRange.status).toBe(400);
    expect(await readJson(badRange)).toMatchObject({ error: { code: "issue.date_range" } });

    // Non-member of sector cannot set delegatedSectorId -> 404
    const badSector = await api(
      bia,
      "/issues",
      jsonInit("POST", { title: "Snooping sector", delegatedSectorId: activeSectorId }),
    );
    expect(badSector.status).toBe(404);

    // Archived sector -> 409 sector.archived
    const archSector = await api(
      ana,
      "/issues",
      jsonInit("POST", { title: "Archived sector", delegatedSectorId: archivedSectorId }),
    );
    expect(archSector.status).toBe(409);
    expect(await readJson(archSector)).toMatchObject({ error: { code: "sector.archived" } });

    // Bia cannot attach secretFile -> 404
    const secretAttach = await api(
      bia,
      "/issues",
      jsonInit("POST", { title: "Leak file", fileIds: [secretFile.id] }),
    );
    expect(secretAttach.status).toBe(404);

    // S4: attaching a channel-scoped file when creating a task outside that channel is rejected -> 400
    const wsDone = statusOf(wsProj.statuses, "done");
    const wsInProgress = statusOf(wsProj.statuses, "in_progress");
    const crossScopeCreate = await api(
      ana,
      "/issues",
      jsonInit("POST", {
        title: "Ship v1",
        projectId: wsProj.project.id,
        columnId: wsDone.id,
        fileIds: [publicFile.id, secretFile.id],
      }),
    );
    expect(crossScopeCreate.status).toBe(400);

    // Create in wsProj's done status with all human fields + publicFile, then seed secretFile as a
    // historical attachment on the task to verify read-side ACL filtering in Issue.files.
    const createRes = await api(
      ana,
      "/issues",
      jsonInit("POST", {
        title: "Ship v1",
        projectId: wsProj.project.id,
        columnId: wsDone.id,
        startDate: "2026-12-01",
        dueDate: "2026-12-15",
        subtaskPosition: 10,
        delegatedSectorId: activeSectorId,
        fileIds: [publicFile.id],
      }),
    );
    expect(createRes.status).toBe(201);
    const created = await readJson<Issue>(createRes);
    expect(created.projectId).toBe(wsProj.project.id);
    expect(created.startDate).toBe("2026-12-01");
    expect(created.dueDate).toBe("2026-12-15");
    expect(created.subtaskPosition).toBe(10);
    expect(created.delegatedSectorId).toBe(activeSectorId);
    expect(created.completedAt).toBeTruthy();
    expect(created.archivedAt).toBeNull();
    expect(created.files).toEqual([publicFile.id]);

    await server.deps.db
      .update(issues)
      .set({ fileIds: [publicFile.id, secretFile.id] })
      .where(eq(issues.id, created.id));

    const anaRead = await api(ana, `/issues/seq/${created.number}`);
    expect(anaRead.status).toBe(200);
    expect((await readJson<Issue>(anaRead)).files).toEqual([publicFile.id, secretFile.id]);

    // Bia sees the workspace task, but secretFile is filtered out of Issue.files
    const biaRead = await api(bia, `/issues/seq/${created.number}`);
    expect(biaRead.status).toBe(200);
    const biaIssue = await readJson<Issue>(biaRead);
    expect(biaIssue.files).toEqual([publicFile.id]);

    // PATCH cross-field date range check (moving dueDate before existing startDate) -> 400
    const badPatchDate = await api(
      ana,
      `/issues/${created.id}`,
      jsonInit("PATCH", { dueDate: "2026-11-30" }),
    );
    expect(badPatchDate.status).toBe(400);
    expect(await readJson(badPatchDate)).toMatchObject({ error: { code: "issue.date_range" } });

    // Leaving done clears completedAt
    const reopenRes = await api(
      ana,
      `/issues/${created.id}`,
      jsonInit("PATCH", { columnId: wsInProgress.id }),
    );
    expect(reopenRes.status).toBe(200);
    const reopened = await readJson<Issue>(reopenRes);
    expect(reopened.status).toBe("in_progress");
    expect(reopened.completedAt).toBeNull();

    // Explicit mismatched columnId when switching project -> 404
    const badMoveCol = await api(
      ana,
      `/issues/${created.id}`,
      jsonInit("PATCH", { projectId: privProj.project.id, columnId: wsInProgress.id }),
    );
    expect(badMoveCol.status).toBe(404);

    // Moving projectId without columnId auto-remaps to same stage in destination project
    const privInProgress = statusOf(privProj.statuses, "in_progress");
    const privDone = statusOf(privProj.statuses, "done");
    const movedRes = await api(
      ana,
      `/issues/${created.id}`,
      jsonInit("PATCH", { projectId: privProj.project.id }),
    );
    expect(movedRes.status).toBe(200);
    const moved = await readJson<Issue>(movedRes);
    expect(moved.projectId).toBe(privProj.project.id);
    expect(moved.columnId).toBe(privInProgress.id);
    expect(moved.completedAt).toBeNull();

    // Bia immediately loses access (404); Caio (viewer) can read (200) but cannot edit (403)
    expect((await api(bia, `/issues/seq/${created.number}`)).status).toBe(404);
    expect((await api(caio, `/issues/seq/${created.number}`)).status).toBe(200);
    expect((await api(caio, `/issues/${created.id}`, jsonInit("PATCH", { title: "Edit" }))).status).toBe(403);
    expect(
      (await api(caio, "/issues", jsonInit("POST", { title: "Create", projectId: privProj.project.id })))
        .status,
    ).toBe(403);

    // Entering done via PATCH sets completedAt; archiving excludes from default GET /issues
    const doneAgain = await readJson<Issue>(
      await api(ana, `/issues/${created.id}`, jsonInit("PATCH", { columnId: privDone.id })),
    );
    expect(doneAgain.completedAt).toBeTruthy();

    const archived = await readJson<Issue>(
      await api(ana, `/issues/${created.id}`, jsonInit("PATCH", { archived: true })),
    );
    expect(archived.archivedAt).toBeTruthy();

    const defaultList = await readJson<{ issues: Issue[] }>(
      await api(ana, `/issues?projectId=${privProj.project.id}`),
    );
    expect(defaultList.issues.some((i) => i.id === created.id)).toBe(false);

    const withArchived = await readJson<{ issues: Issue[] }>(
      await api(ana, `/issues?projectId=${privProj.project.id}&includeArchived=true`),
    );
    expect(withArchived.issues.some((i) => i.id === created.id)).toBe(true);

    // Bia querying private projectId gets an empty list (no leak)
    const biaList = await readJson<{ issues: Issue[] }>(
      await api(bia, `/issues?projectId=${privProj.project.id}&includeArchived=true`),
    );
    expect(biaList.issues).toEqual([]);

    // Restore from archive and verify pagination + projectId=none
    const restored = await readJson<Issue>(
      await api(ana, `/issues/${created.id}`, jsonInit("PATCH", { archived: false })),
    );
    expect(restored.archivedAt).toBeNull();

    const noProj1 = await readJson<Issue>(await api(ana, "/issues", jsonInit("POST", { title: "Loose A" })));
    const noProj2 = await readJson<Issue>(await api(ana, "/issues", jsonInit("POST", { title: "Loose B" })));
    const noneList = await readJson<{ issues: Issue[] }>(await api(ana, "/issues?projectId=none"));
    expect(noneList.issues.map((i) => i.id)).toContain(noProj1.id);
    expect(noneList.issues.map((i) => i.id)).toContain(noProj2.id);
    expect(noneList.issues.every((i) => i.projectId === null)).toBe(true);

    const page = await readJson<{ issues: Issue[] }>(
      await api(ana, "/issues?projectId=none&limit=1&offset=1"),
    );
    expect(page.issues).toHaveLength(1);
    expect(page.issues[0]?.id).toBe(noneList.issues[1]?.id);
  });

  test("updateIssueTx rolls back changes and suppresses post-commit effects when within throws", async () => {
    const created = await readJson<Issue>(
      await api(ana, "/issues", jsonInit("POST", { title: "Atomic title" })),
    );
    const row = await issueById(server.deps.db, workspaceId, created.id);
    const events: string[] = [];
    const off = server.deps.hub.onPublish((_target, event) => {
      if (event.type === "issue.updated") events.push(event.type);
    });
    let caught: Error | null = null;
    try {
      await server.deps.db.transaction(async (tx) => {
        const res = await updateIssueTx(
          server.deps,
          tx,
          row,
          { title: "Rolled back title" },
          { type: "person", id: ana.user.id },
          {
            viewer: { workspaceId, userId: ana.user.id },
            within: async () => {
              throw new Error("boom");
            },
          },
        );
        await res.afterCommit();
      });
    } catch (err) {
      caught = err instanceof Error ? err : new Error(String(err));
    } finally {
      off();
    }
    expect(caught?.message).toBe("boom");
    expect(events).toEqual([]);
    const after = await issueById(server.deps.db, workspaceId, created.id);
    expect(after.title).toBe("Atomic title");
  });
});

describe("Subtask scope inheritance, reparenting, and subIssues ordering", () => {
  test("subtasks auto-inherit parent projectId/channelId, reject mismatched scope, and sort by subtaskPosition", async () => {
    const parentRes = await api(
      ana,
      "/issues",
      jsonInit("POST", {
        title: "Private parent",
        projectId: privProj.project.id,
        channelId: secretChannelId,
      }),
    );
    expect(parentRes.status).toBe(201);
    const parent = await readJson<Issue>(parentRes);

    // Omitting projectId and channelId inherits both from parent
    const childARes = await api(
      ana,
      "/issues",
      jsonInit("POST", { title: "Sub A", parentId: parent.id, subtaskPosition: 20 }),
    );
    expect(childARes.status).toBe(201);
    const childA = await readJson<Issue>(childARes);
    expect(childA.projectId).toBe(privProj.project.id);
    expect(childA.channelId).toBe(secretChannelId);

    // Bia cannot see the inherited subtask -> 404
    expect((await api(bia, `/issues/seq/${childA.number}`)).status).toBe(404);
    const biaAll = await readJson<{ issues: Issue[] }>(await api(bia, "/issues"));
    expect(biaAll.issues.some((i) => i.id === childA.id)).toBe(false);

    // Explicit wider/mismatched projectId or channelId -> 400 issue.parent_scope
    const badProj = await api(
      ana,
      "/issues",
      jsonInit("POST", { title: "Escape project", parentId: parent.id, projectId: null }),
    );
    expect(badProj.status).toBe(400);
    expect(await readJson(badProj)).toMatchObject({ error: { code: "issue.parent_scope" } });

    const badChan = await api(
      ana,
      "/issues",
      jsonInit("POST", {
        title: "Escape channel",
        parentId: parent.id,
        projectId: privProj.project.id,
        channelId: generalId,
      }),
    );
    expect(badChan.status).toBe(400);
    expect(await readJson(badChan)).toMatchObject({ error: { code: "issue.parent_scope" } });

    // Create two more subtasks to verify ordering: pos 5, pos 20, pos null
    const childNull = await readJson<Issue>(
      await api(ana, "/issues", jsonInit("POST", { title: "Sub Null", parentId: parent.id })),
    );
    const childFirst = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", { title: "Sub First", parentId: parent.id, subtaskPosition: 5 }),
      ),
    );
    const refreshedParent = await readJson<Issue>(await api(ana, `/issues/seq/${parent.number}`));
    expect(refreshedParent.subIssues.map((s) => s.id)).toEqual([childFirst.id, childA.id, childNull.id]);

    // Reparenting a wsProj issue under a privProj parent -> 400 issue.parent_scope
    const wsTask = await readJson<Issue>(
      await api(ana, "/issues", jsonInit("POST", { title: "WS Task", projectId: wsProj.project.id })),
    );
    const reparentRes = await api(ana, `/issues/${wsTask.id}`, jsonInit("PATCH", { parentId: parent.id }));
    expect(reparentRes.status).toBe(400);
    expect(await readJson(reparentRes)).toMatchObject({ error: { code: "issue.parent_scope" } });

    // Moving parent to another project while it still has subtasks -> 409 issue.has_subtasks
    const moveParent = await api(
      ana,
      `/issues/${parent.id}`,
      jsonInit("PATCH", { projectId: wsProj.project.id }),
    );
    expect(moveParent.status).toBe(409);
    expect(await readJson(moveParent)).toMatchObject({ error: { code: "issue.has_subtasks" } });
  });
});

describe("Invisible after anchor, blocker masking, debates, and D4 sessions", () => {
  test("invisible `after` anchor returns the same 404 as a nonexistent issue", async () => {
    const wsCols = await columnsOf(server.deps.db, workspaceId);
    const todoCol = must(
      wsCols.find((c) => c.stage === "todo"),
      "ws todo",
    );
    const pubTask = await readJson<Issue>(
      await api(ana, "/issues", jsonInit("POST", { title: "Public board card", columnId: todoCol.id })),
    );
    const hiddenAnchor = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", {
          title: "Secret board card",
          columnId: todoCol.id,
          channelId: secretChannelId,
        }),
      ),
    );

    const invisibleRes = await api(
      bia,
      `/issues/${pubTask.id}`,
      jsonInit("PATCH", { after: hiddenAnchor.id }),
    );
    const missingRes = await api(
      bia,
      `/issues/${pubTask.id}`,
      jsonInit("PATCH", { after: "iss_does_not_exist" }),
    );
    expect(invisibleRes.status).toBe(404);
    expect(missingRes.status).toBe(404);
    expect(await invisibleRes.text()).toBe(await missingRes.text());

    // Ana can reorder right after hiddenAnchor
    const okRes = await api(ana, `/issues/${pubTask.id}`, jsonInit("PATCH", { after: hiddenAnchor.id }));
    expect(okRes.status).toBe(200);
  });

  test("masks cross-project blockers, blocks wider debates on restricted tasks, and enforces D4 agent sessions", async () => {
    const pubTask = await readJson<Issue>(
      await api(ana, "/issues", jsonInit("POST", { title: "Public target" })),
    );
    const privTask = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", { title: "Private blocker", projectId: privProj.project.id }),
      ),
    );

    // Cross-project blocker logs neutral text without leaking privTask's number
    const blockRes = await api(
      ana,
      `/issues/${pubTask.id}/blocked-by`,
      jsonInit("POST", { issueId: privTask.id }),
    );
    expect(blockRes.status).toBe(200);
    const activity = await readJson<{ activity: IssueActivity[] }>(
      await api(bia, `/issues/${pubTask.id}/activity`),
    );
    const blockEntry = activity.activity.find((a) => a.event === "blocked_by");
    expect(blockEntry?.text).toBe("marked as blocked by a private issue");
    expect(blockEntry?.text).not.toContain(`#${privTask.number}`);

    // Bia does not see privTask in pubTask.blockedBy
    const biaPub = await readJson<Issue>(await api(bia, `/issues/seq/${pubTask.number}`));
    expect(biaPub.blockedBy).toEqual([]);

    // Debate over privTask with no channel, public channel, or mixed private channel (includes Bia) -> 403
    const baseDebate = {
      title: "Discuss secret",
      goal: "What should we do?",
      sourceIssueId: privTask.id,
      agentIds: [agentId],
    };
    for (const channelId of [undefined, generalId, mixedPrivateChannelId]) {
      const res = await api(
        ana,
        "/debates",
        jsonInit("POST", { ...baseDebate, ...(channelId ? { channelId } : {}) }),
      );
      expect(res.status).toBe(403);
      expect(await readJson(res)).toMatchObject({ error: { code: "debate.issue_scope" } });
    }

    // Debate inside secretChannel (only Ana, who is in privProj) is allowed and derived issue inherits privProj
    const okDebateRes = await api(
      ana,
      "/debates",
      jsonInit("POST", { ...baseDebate, channelId: secretChannelId }),
    );
    expect(okDebateRes.status).toBe(201);
    const okDebate = await readJson<{ id: string }>(okDebateRes);
    const derivedRes = await api(
      ana,
      `/debates/${okDebate.id}/issues`,
      jsonInit("POST", { items: [{ title: "Follow-up from secret debate", description: "" }] }),
    );
    expect(derivedRes.status).toBe(201);
    const derivedBody = await readJson<{ issues: { id: string; number: number; title: string }[] }>(
      derivedRes,
    );
    const derivedRef = must(derivedBody.issues[0], "derived issue");
    const derivedFull = await readJson<Issue>(await api(ana, `/issues/seq/${derivedRef.number}`));
    expect(derivedFull.projectId).toBe(privProj.project.id);
    expect((await api(bia, `/issues/seq/${derivedRef.number}`)).status).toBe(404);

    // D4: delegating agent to private-project issue is refused with 403 on create, PATCH, and ask-agent
    const createDeleg = await api(
      owner,
      "/issues",
      jsonInit("POST", {
        title: "No agent in private",
        projectId: privProj.project.id,
        delegate: { type: "agent", id: agentId },
      }),
    );
    expect(createDeleg.status).toBe(403);

    const askPriv = await api(owner, `/issues/${privTask.id}/ask-agent`, jsonInit("POST", { agentId }));
    expect(askPriv.status).toBe(403);

    // Moving a delegated workspace task into a private project clears delegate and cancels its open session
    const wsDelegated = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", {
          title: "Delegated then privatized",
          projectId: wsProj.project.id,
          delegate: { type: "agent", id: agentId },
        }),
      ),
    );
    expect(wsDelegated.delegate?.id).toBe(agentId);
    const movedPriv = await readJson<Issue>(
      await api(owner, `/issues/${wsDelegated.id}`, jsonInit("PATCH", { projectId: privProj.project.id })),
    );
    expect(movedPriv.projectId).toBe(privProj.project.id);
    expect(movedPriv.delegate).toBeNull();
    const sessions = await server.deps.db
      .select()
      .from(issueSessions)
      .where(eq(issueSessions.issueId, wsDelegated.id));
    expect(sessions.every((s) => s.state !== "pending" && s.state !== "active")).toBe(true);
  });
});

describe("Named checklists and items CRUD + ACL + realtime", () => {
  test("creates, orders, edits, deletes checklists/items, emits issue.updated, and enforces ACL", async () => {
    const task = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", { title: "Release checklist", projectId: privProj.project.id }),
      ),
    );

    const events: { target: string; type: string }[] = [];
    const off = server.deps.hub.onPublish((target, event) => {
      if (event.type === "issue.updated") events.push({ target, type: event.type });
    });

    const cl1Res = await api(
      ana,
      `/issues/${task.id}/checklists`,
      jsonInit("POST", { title: "QA", position: 10 }),
    );
    expect(cl1Res.status).toBe(201);
    const { checklist: cl1 } = await readJson<{ checklist: IssueChecklist }>(cl1Res);
    expect(cl1.id.startsWith("ichk_")).toBe(true);

    const cl2Res = await api(
      ana,
      `/issues/${task.id}/checklists`,
      jsonInit("POST", { title: "Pre-flight", position: 2 }),
    );
    expect(cl2Res.status).toBe(201);
    const { checklist: cl2 } = await readJson<{ checklist: IssueChecklist }>(cl2Res);

    // Items on cl2 with position ordering, assigneeId & dueDate validation
    const badAssignee = await api(
      ana,
      `/issues/${task.id}/checklists/${cl2.id}/items`,
      jsonInit("POST", { title: "Bad person", assigneeId: "usr_nope" }),
    );
    expect(badAssignee.status).toBe(404);

    const badDate = await api(
      ana,
      `/issues/${task.id}/checklists/${cl2.id}/items`,
      jsonInit("POST", { title: "Bad date", dueDate: "not-a-date" }),
    );
    expect(badDate.status).toBe(400);

    const itBRes = await api(
      ana,
      `/issues/${task.id}/checklists/${cl2.id}/items`,
      jsonInit("POST", { title: "Check logs", position: 5, assigneeId: ana.user.id, dueDate: "2026-12-20" }),
    );
    expect(itBRes.status).toBe(201);
    const { item: itB } = await readJson<{ item: IssueChecklistItem }>(itBRes);
    expect(itB.id.startsWith("ichki_")).toBe(true);

    const itARes = await api(
      ana,
      `/issues/${task.id}/checklists/${cl2.id}/items`,
      jsonInit("POST", { title: "Run smoke test", position: 1 }),
    );
    const { item: itA } = await readJson<{ item: IssueChecklistItem }>(itARes);

    // Patch item and checklist
    const toggleRes = await api(
      ana,
      `/issues/${task.id}/checklists/${cl2.id}/items/${itA.id}`,
      jsonInit("PATCH", { done: true, title: "Smoke test passed" }),
    );
    expect(toggleRes.status).toBe(200);
    expect((await readJson<{ item: IssueChecklistItem }>(toggleRes)).item.done).toBe(true);

    const renameCl = await api(
      ana,
      `/issues/${task.id}/checklists/${cl1.id}`,
      jsonInit("PATCH", { title: "Post-release QA" }),
    );
    expect(renameCl.status).toBe(200);

    // GET orders checklists by position ASC and items by position ASC
    const listed = await readJson<{ checklists: IssueChecklist[] }>(
      await api(ana, `/issues/${task.id}/checklists`),
    );
    expect(listed.checklists.map((c) => c.title)).toEqual(["Pre-flight", "Post-release QA"]);
    expect(listed.checklists[0]?.items.map((i) => i.title)).toEqual(["Smoke test passed", "Check logs"]);

    // ACL: Bia (outsider) -> 404 everywhere; Caio (viewer) -> 200 GET, 403 write
    expect((await api(bia, `/issues/${task.id}/checklists`)).status).toBe(404);
    expect(
      (await api(bia, `/issues/${task.id}/checklists`, jsonInit("POST", { title: "Nope" }))).status,
    ).toBe(404);
    expect((await api(caio, `/issues/${task.id}/checklists`)).status).toBe(200);
    expect(
      (await api(caio, `/issues/${task.id}/checklists`, jsonInit("POST", { title: "Nope" }))).status,
    ).toBe(403);
    expect(
      (
        await api(
          caio,
          `/issues/${task.id}/checklists/${cl2.id}/items/${itA.id}`,
          jsonInit("PATCH", { done: false }),
        )
      ).status,
    ).toBe(403);

    // Delete item and checklist
    expect(
      (await api(ana, `/issues/${task.id}/checklists/${cl2.id}/items/${itB.id}`, { method: "DELETE" }))
        .status,
    ).toBe(204);
    expect((await api(ana, `/issues/${task.id}/checklists/${cl1.id}`, { method: "DELETE" })).status).toBe(
      204,
    );
    off();

    // Private project task emits issue.updated via user-scoped realtime, never workspace broadcast
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((e) => e.target.startsWith("workspace:"))).toBe(false);
    expect(events.some((e) => e.target === `user:${workspaceId}:${ana.user.id}`)).toBe(true);
  });
});

describe("Structured work tags CRUD + ACL + uniqueness", () => {
  test("creates, filters by visibility, prevents case-insensitive duplicates, and enforces delete ACL", async () => {
    const wsTagRes = await api(ana, "/work-tags", jsonInit("POST", { name: "Urgent", color: "rose" }));
    expect(wsTagRes.status).toBe(201);
    const { tag: wsTag } = await readJson<{ tag: WorkTag }>(wsTagRes);
    expect(wsTag.id.startsWith("wtag_")).toBe(true);
    expect(wsTag.projectId).toBeNull();

    // Case-insensitive duplicate in workspace scope -> 409
    const dupWs = await api(ana, "/work-tags", jsonInit("POST", { name: "  urgent  ", color: "amber" }));
    expect(dupWs.status).toBe(409);
    expect(await readJson(dupWs)).toMatchObject({ error: { code: "work_tag.duplicate" } });

    // Same name allowed inside a project, but duplicate inside same project -> 409
    const privTagRes = await api(
      ana,
      "/work-tags",
      jsonInit("POST", { name: "Board Only", color: "violet", projectId: privProj.project.id }),
    );
    expect(privTagRes.status).toBe(201);
    const { tag: privTag } = await readJson<{ tag: WorkTag }>(privTagRes);

    const dupPriv = await api(
      ana,
      "/work-tags",
      jsonInit("POST", { name: "board only", projectId: privProj.project.id }),
    );
    expect(dupPriv.status).toBe(409);

    // Viewer (Caio) -> 403; Outsider (Bia) -> 404
    expect(
      (await api(caio, "/work-tags", jsonInit("POST", { name: "ViewerTag", projectId: privProj.project.id })))
        .status,
    ).toBe(403);
    expect(
      (
        await api(
          bia,
          "/work-tags",
          jsonInit("POST", { name: "OutsiderTag", projectId: privProj.project.id }),
        )
      ).status,
    ).toBe(404);

    // GET /work-tags without projectId filters out invisible project tags
    const anaAll = await readJson<{ tags: WorkTag[] }>(await api(ana, "/work-tags"));
    expect(anaAll.tags.map((t) => t.id)).toContain(wsTag.id);
    expect(anaAll.tags.map((t) => t.id)).toContain(privTag.id);

    const biaAll = await readJson<{ tags: WorkTag[] }>(await api(bia, "/work-tags"));
    expect(biaAll.tags.map((t) => t.id)).toContain(wsTag.id);
    expect(biaAll.tags.map((t) => t.id)).not.toContain(privTag.id);

    // GET /work-tags?projectId= returns workspace + that project for viewer/member, 404 for outsider
    const caioPriv = await readJson<{ tags: WorkTag[] }>(
      await api(caio, `/work-tags?projectId=${privProj.project.id}`),
    );
    expect(caioPriv.tags.map((t) => t.id)).toEqual(expect.arrayContaining([wsTag.id, privTag.id]));
    expect((await api(bia, `/work-tags?projectId=${privProj.project.id}`)).status).toBe(404);

    // DELETE: outsider -> 404, viewer -> 403, manager -> 204; workspace tag: member -> 403, owner -> 204
    expect((await api(bia, `/work-tags/${privTag.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await api(caio, `/work-tags/${privTag.id}`, { method: "DELETE" })).status).toBe(403);
    expect((await api(ana, `/work-tags/${privTag.id}`, { method: "DELETE" })).status).toBe(204);

    expect((await api(ana, `/work-tags/${wsTag.id}`, { method: "DELETE" })).status).toBe(403);
    expect((await api(owner, `/work-tags/${wsTag.id}`, { method: "DELETE" })).status).toBe(204);
  });

  test("S8: global work tag create and delete emit work_tag.list_updated to the workspace", async () => {
    const events: { target: string; type: string }[] = [];
    const off = server.deps.hub.onPublish((target, event) => {
      if (event.type === "work_tag.list_updated") events.push({ target, type: event.type });
    });
    const createdRes = await api(ana, "/work-tags", jsonInit("POST", { name: "Global RT", color: "teal" }));
    expect(createdRes.status).toBe(201);
    const { tag } = await readJson<{ tag: WorkTag }>(createdRes);
    const delRes = await api(owner, `/work-tags/${tag.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(204);
    off();
    expect(events).toEqual([
      { target: `workspace:${workspaceId}`, type: "work_tag.list_updated" },
      { target: `workspace:${workspaceId}`, type: "work_tag.list_updated" },
    ]);
  });
});

describe("Round 1 review hardening (S2-S7)", () => {
  test("S2: activity revalidates blocked_by and unblocked_by references after a task leaves a private project", async () => {
    const taskA = await readJson<Issue>(
      await api(ana, "/issues", jsonInit("POST", { title: "Priv A", projectId: privProj.project.id })),
    );
    const taskB = await readJson<Issue>(
      await api(ana, "/issues", jsonInit("POST", { title: "Priv B", projectId: privProj.project.id })),
    );
    expect(
      (await api(ana, `/issues/${taskA.id}/blocked-by`, jsonInit("POST", { issueId: taskB.id }))).status,
    ).toBe(200);
    expect((await api(ana, `/issues/${taskA.id}/blocked-by/${taskB.id}`, { method: "DELETE" })).status).toBe(
      200,
    );
    // Re-add blocker and move only A out to workspace project.
    expect(
      (await api(ana, `/issues/${taskA.id}/blocked-by`, jsonInit("POST", { issueId: taskB.id }))).status,
    ).toBe(200);
    expect(
      (await api(ana, `/issues/${taskA.id}`, jsonInit("PATCH", { projectId: wsProj.project.id }))).status,
    ).toBe(200);

    const biaIssue = await readJson<Issue>(await api(bia, `/issues/seq/${taskA.number}`));
    expect(biaIssue.blockedBy).toEqual([]);
    const biaAct = await readJson<{ activity: IssueActivity[] }>(
      await api(bia, `/issues/${taskA.id}/activity`),
    );
    const biaBlockerEvents = biaAct.activity.filter(
      (e) => e.event === "blocked_by" || e.event === "unblocked_by",
    );
    expect(biaBlockerEvents).toHaveLength(3);
    for (const ev of biaBlockerEvents) {
      expect(ev.text).not.toContain(`#${taskB.number}`);
      expect(ev.textVars).toBeNull();
      expect(ev.text).toBe(
        ev.event === "blocked_by"
          ? "marked as blocked by a private issue"
          : "no longer blocked by a private issue",
      );
    }
    // Ana still sees taskB and gets the real number.
    const anaAct = await readJson<{ activity: IssueActivity[] }>(
      await api(ana, `/issues/${taskA.id}/activity`),
    );
    const anaBlocked = anaAct.activity.find((e) => e.event === "blocked_by");
    expect(anaBlocked?.text).toContain(`#${taskB.number}`);
    expect(anaBlocked?.textVars).toEqual({ number: taskB.number });
  });

  test("S3: moving a task cancels active mention sessions incompatible with private and sector D4 scope", async () => {
    const secProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(
        ana,
        "/projects",
        jsonInit("POST", { name: "Sector D4", sectorId: activeSectorId, visibility: "sector" }),
      ),
    );
    const secondAgentId = newId("agt");
    await server.deps.db.insert(schema.agents).values({
      id: secondAgentId,
      workspaceId,
      name: "Second",
      handle: "second",
      role: "assistant",
      instructions: "",
      model: "claude-haiku-5-5",
      ownerUserId: owner.user.id,
      archivedAt: new Date("2026-01-01T00:00:00.000Z"),
      appearance: { color: "teal", eyes: "round", adornment: "none" },
    });

    const at = server.deps.now();
    // Case 1: active mention session with delegate === null moved into private project -> canceled.
    const mentionOnly = await readJson<Issue>(
      await api(owner, "/issues", jsonInit("POST", { title: "Mention only", projectId: wsProj.project.id })),
    );
    await server.deps.db.insert(issueSessions).values({
      id: newId("ises"),
      workspaceId,
      issueId: mentionOnly.id,
      agentId,
      state: "active",
      trigger: "mention",
      requestedBy: owner.user.id,
      createdAt: at,
      updatedAt: at,
    });
    expect(
      (await api(owner, `/issues/${mentionOnly.id}`, jsonInit("PATCH", { projectId: privProj.project.id })))
        .status,
    ).toBe(200);
    const privSessions = await server.deps.db
      .select()
      .from(issueSessions)
      .where(eq(issueSessions.issueId, mentionOnly.id));
    expect(privSessions.map((s) => s.state)).toEqual(["canceled"]);

    // Case 2: active mention session with delegate === null moved into sector project -> canceled.
    const mentionForSector = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", { title: "Mention sector", projectId: wsProj.project.id }),
      ),
    );
    await server.deps.db.insert(issueSessions).values({
      id: newId("ises"),
      workspaceId,
      issueId: mentionForSector.id,
      agentId,
      state: "active",
      trigger: "mention",
      requestedBy: owner.user.id,
      createdAt: at,
      updatedAt: at,
    });
    expect(
      (
        await api(
          owner,
          `/issues/${mentionForSector.id}`,
          jsonInit("PATCH", { projectId: secProj.project.id }),
        )
      ).status,
    ).toBe(200);
    const secOnlyMention = await server.deps.db
      .select()
      .from(issueSessions)
      .where(eq(issueSessions.issueId, mentionForSector.id));
    expect(secOnlyMention.map((s) => s.state)).toEqual(["canceled"]);

    // Case 3: delegated to agentId + mention session for secondAgentId moved into sector -> keeps agentId, cancels secondAgentId.
    const mixedTask = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", {
          title: "Delegated plus mention",
          projectId: wsProj.project.id,
          delegate: { type: "agent", id: agentId },
        }),
      ),
    );
    const keptId = newId("ises");
    const droppedId = newId("ises");
    await server.deps.db.insert(issueSessions).values([
      {
        id: keptId,
        workspaceId,
        issueId: mixedTask.id,
        agentId,
        state: "active",
        trigger: "assign",
        requestedBy: owner.user.id,
        createdAt: at,
        updatedAt: at,
      },
      {
        id: droppedId,
        workspaceId,
        issueId: mixedTask.id,
        agentId: secondAgentId,
        state: "active",
        trigger: "mention",
        requestedBy: owner.user.id,
        createdAt: at,
        updatedAt: at,
      },
    ]);
    expect(
      (await api(owner, `/issues/${mixedTask.id}`, jsonInit("PATCH", { projectId: secProj.project.id })))
        .status,
    ).toBe(200);
    const afterMixed = await server.deps.db
      .select()
      .from(issueSessions)
      .where(eq(issueSessions.issueId, mixedTask.id));
    expect(afterMixed.find((s) => s.id === keptId)?.state).toBe("active");
    expect(afterMixed.find((s) => s.id === droppedId)?.state).toBe("canceled");
  });

  test("S4: restricting project visibility to private or sector enforces D4 on existing tasks and sessions", async () => {
    const pPriv = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(
        owner,
        "/projects",
        jsonInit("POST", { name: "Will become private", visibility: "workspace" }),
      ),
    );
    const task = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", {
          title: "Delegated before private",
          projectId: pPriv.project.id,
          delegate: { type: "agent", id: agentId },
        }),
      ),
    );
    const activeId = newId("ises");
    const at = server.deps.now();
    await server.deps.db.insert(issueSessions).values({
      id: activeId,
      workspaceId,
      issueId: task.id,
      agentId,
      state: "active",
      trigger: "assign",
      requestedBy: owner.user.id,
      createdAt: at,
      updatedAt: at,
    });
    expect(
      (await api(owner, `/projects/${pPriv.project.id}`, jsonInit("PATCH", { visibility: "private" })))
        .status,
    ).toBe(200);
    const reloaded = await readJson<Issue>(await api(owner, `/issues/seq/${task.number}`));
    expect(reloaded.delegate).toBeNull();
    const privSess = await server.deps.db.select().from(issueSessions).where(eq(issueSessions.id, activeId));
    expect(privSess[0]?.state).toBe("canceled");

    // Workspace -> sector cancels non-delegated mention sessions.
    const pSec = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(
        owner,
        "/projects",
        jsonInit("POST", { name: "Will become sector", sectorId: activeSectorId, visibility: "workspace" }),
      ),
    );
    const secTask = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", { title: "Mention before sector", projectId: pSec.project.id }),
      ),
    );
    const mentionId = newId("ises");
    await server.deps.db.insert(issueSessions).values({
      id: mentionId,
      workspaceId,
      issueId: secTask.id,
      agentId,
      state: "active",
      trigger: "mention",
      requestedBy: owner.user.id,
      createdAt: at,
      updatedAt: at,
    });
    expect(
      (
        await api(
          owner,
          `/projects/${pSec.project.id}`,
          jsonInit("PATCH", { visibility: "sector", sectorId: activeSectorId }),
        )
      ).status,
    ).toBe(200);
    const secSess = await server.deps.db.select().from(issueSessions).where(eq(issueSessions.id, mentionId));
    expect(secSess[0]?.state).toBe("canceled");
  });

  test("S5: triage and criteria/check return 403 on private and non-delegated sector tasks without calling the model", async () => {
    const privTask = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", {
          title: "Secret AI guard",
          projectId: privProj.project.id,
          criteria: ["Passes check"],
        }),
      ),
    );
    const critId = must(privTask.criteria[0], "criterion").id;
    expect(
      (
        await api(
          owner,
          `/issues/${privTask.id}/criteria/${critId}/evidence`,
          jsonInit("PUT", { evidence: [{ kind: "test", text: "ok" }] }),
        )
      ).status,
    ).toBe(200);

    const secProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(
        owner,
        "/projects",
        jsonInit("POST", { name: "Sector AI guard", sectorId: activeSectorId, visibility: "sector" }),
      ),
    );
    const secTask = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", {
          title: "Undelegated sector AI",
          projectId: secProj.project.id,
          criteria: ["Check me"],
        }),
      ),
    );

    let modelCalls = 0;
    const origComplete = server.deps.runtime.complete;
    server.deps.runtime.complete = async (input) => {
      modelCalls += 1;
      return origComplete(input);
    };
    try {
      expect((await api(owner, `/issues/${privTask.id}/triage`, jsonInit("POST", { agentId }))).status).toBe(
        403,
      );
      expect(
        (await api(owner, `/issues/${privTask.id}/criteria/check`, jsonInit("POST", { agentId }))).status,
      ).toBe(403);
      expect((await api(owner, `/issues/${secTask.id}/triage`, jsonInit("POST", { agentId }))).status).toBe(
        403,
      );
      expect(
        (await api(owner, `/issues/${secTask.id}/criteria/check`, jsonInit("POST", { agentId }))).status,
      ).toBe(403);
    } finally {
      server.deps.runtime.complete = origComplete;
    }
    expect(modelCalls).toBe(0);
    const afterPriv = await readJson<Issue>(await api(owner, `/issues/seq/${privTask.number}`));
    expect(afterPriv.triage).toBeNull();
    expect(afterPriv.criteria[0]?.check).toBeUndefined();
  });

  test("S6: parent with channelId null rejects child with private channel on POST and PATCH, and debate conversion drops incompatible parent", async () => {
    const openParent = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", { title: "No-channel parent", projectId: wsProj.project.id }),
      ),
    );
    expect(openParent.channelId).toBeNull();

    // POST with parentId + mismatched private channel -> 400 issue.parent_scope
    const badCreate = await api(
      ana,
      "/issues",
      jsonInit("POST", {
        title: "Mismatched child",
        parentId: openParent.id,
        projectId: wsProj.project.id,
        channelId: secretChannelId,
      }),
    );
    expect(badCreate.status).toBe(400);
    expect(await readJson(badCreate)).toMatchObject({ error: { code: "issue.parent_scope" } });

    // PATCH reparenting a private-channel task under a channelId: null parent -> 400 issue.parent_scope
    const chanTask = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", {
          title: "Private channel task",
          projectId: wsProj.project.id,
          channelId: secretChannelId,
        }),
      ),
    );
    const badPatch = await api(ana, `/issues/${chanTask.id}`, jsonInit("PATCH", { parentId: openParent.id }));
    expect(badPatch.status).toBe(400);
    expect(await readJson(badPatch)).toMatchObject({ error: { code: "issue.parent_scope" } });

    // Debate in secretChannel opened from openParent (channelId: null) converts keeping secretChannel & projectId without parentId
    const debRes = await api(
      ana,
      "/debates",
      jsonInit("POST", {
        title: "Private debate on open task",
        goal: "Plan next steps",
        sourceIssueId: openParent.id,
        channelId: secretChannelId,
        agentIds: [agentId],
      }),
    );
    expect(debRes.status).toBe(201);
    const deb = await readJson<{ id: string }>(debRes);
    const derivedRes = await api(
      ana,
      `/debates/${deb.id}/issues`,
      jsonInit("POST", { items: [{ title: "Channel-scoped action", description: "" }] }),
    );
    expect(derivedRes.status).toBe(201);
    const derivedList = await readJson<{ issues: { id: string; number: number }[] }>(derivedRes);
    const derived = await readJson<Issue>(
      await api(ana, `/issues/seq/${must(derivedList.issues[0], "derived").number}`),
    );
    expect(derived.channelId).toBe(secretChannelId);
    expect(derived.projectId).toBe(wsProj.project.id);
    expect(derived.parent).toBeNull();
  });

  test("S7: moving projectId without explicit columnId triggers the remapped status's column agent", async () => {
    const destProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(
        owner,
        "/projects",
        jsonInit("POST", { name: "Auto-delegate dest", visibility: "workspace" }),
      ),
    );
    const destTodo = statusOf(destProj.statuses, "todo");
    expect(
      (
        await api(
          owner,
          `/projects/${destProj.project.id}/statuses/${destTodo.id}`,
          jsonInit("PATCH", { agentId }),
        )
      ).status,
    ).toBe(200);

    const task = await readJson<Issue>(
      await api(owner, "/issues", jsonInit("POST", { title: "Move to auto column" })),
    );
    const movedRes = await api(
      owner,
      `/issues/${task.id}`,
      jsonInit("PATCH", { projectId: destProj.project.id }),
    );
    expect(movedRes.status).toBe(200);
    const moved = await readJson<Issue>(movedRes);
    expect(moved.columnId).toBe(destTodo.id);
    expect(moved.delegate).toEqual({ type: "agent", id: agentId });
    const sessions = await server.deps.db
      .select()
      .from(issueSessions)
      .where(eq(issueSessions.issueId, task.id));
    expect(sessions.some((s) => s.agentId === agentId && s.trigger === "column")).toBe(true);
  });
});

describe("Round 2 review hardening (S15, S16, S19)", () => {
  test("S15: triage and criteria/check revalidate live scope before runtime.complete and under lock on write", async () => {
    const origComplete = server.deps.runtime.complete;
    const origDb = server.deps.db;
    let modelCalls = 0;

    // 1a. Triage: task moves to private project during labels query (before runtime.complete) -> 403, 0 model calls.
    const triageBeforeTask = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", { title: "Race before triage model", projectId: wsProj.project.id }),
      ),
    );
    let movedOnLabels = false;
    server.deps.runtime.complete = async () => {
      modelCalls += 1;
      return {
        ok: true,
        text: JSON.stringify({ triage: { priority: "high", reason: "Should not run" } }),
        runId: newId("run"),
      };
    };
    server.deps.db = new Proxy(origDb, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "execute") return typeof value === "function" ? value.bind(target) : value;
        return async (query: unknown, ...rest: unknown[]) => {
          const text = sqlText(query);
          const result = await (value as (...a: unknown[]) => Promise<unknown>).call(target, query, ...rest);
          if (!movedOnLabels && text.includes("jsonb_array_elements_text")) {
            movedOnLabels = true;
            server.deps.db = origDb;
            await api(
              ana,
              `/issues/${triageBeforeTask.id}`,
              jsonInit("PATCH", { projectId: privProj.project.id }),
            );
          }
          return result;
        };
      },
    });
    try {
      const res = await api(ana, `/issues/${triageBeforeTask.id}/triage`, jsonInit("POST", { agentId }));
      expect(res.status).toBe(403);
      expect(movedOnLabels).toBe(true);
      expect(modelCalls).toBe(0);
      const [row] = await origDb
        .select()
        .from(schema.issues)
        .where(eq(schema.issues.id, triageBeforeTask.id));
      expect(row?.triage).toBeNull();
    } finally {
      server.deps.db = origDb;
      server.deps.runtime.complete = origComplete;
    }

    // 1b. Criteria check: task moves to private project while loading screenshot (before runtime.complete) -> 403, 0 model calls.
    const { row: imgFile } = await createFile(server.deps, {
      workspaceId,
      title: "Proof",
      content: { kind: "document", markdown: "proof" },
      author: { type: "person", id: ana.user.id },
    });
    const critBeforeTask = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", {
          title: "Race before criteria model",
          projectId: wsProj.project.id,
          criteria: ["Ship cleanly"],
        }),
      ),
    );
    const critBeforeId = must(critBeforeTask.criteria[0], "criterion").id;
    expect(
      (
        await api(
          ana,
          `/issues/${critBeforeTask.id}/criteria/${critBeforeId}/evidence`,
          jsonInit("PUT", { evidence: [{ kind: "image", text: "Shot", fileId: imgFile.id }] }),
        )
      ).status,
    ).toBe(200);
    let movedOnScreenshot = false;
    modelCalls = 0;
    server.deps.runtime.complete = async () => {
      modelCalls += 1;
      return {
        ok: true,
        text: JSON.stringify({ checks: [{ id: critBeforeId, passes: true, reason: "Should not run" }] }),
        runId: newId("run"),
      };
    };
    server.deps.db = new Proxy(origDb, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "select") return typeof value === "function" ? value.bind(target) : value;
        return (...args: unknown[]) =>
          wrapQuery((value as (...a: unknown[]) => unknown).apply(target, args), async (query) => {
            if (!movedOnScreenshot && query?.toSQL?.().sql?.includes('from "file_versions"')) {
              movedOnScreenshot = true;
              server.deps.db = origDb;
              await api(
                ana,
                `/issues/${critBeforeTask.id}`,
                jsonInit("PATCH", { projectId: privProj.project.id }),
              );
            }
          });
      },
    });
    try {
      const res = await api(
        ana,
        `/issues/${critBeforeTask.id}/criteria/check`,
        jsonInit("POST", { agentId }),
      );
      expect(res.status).toBe(403);
      expect(movedOnScreenshot).toBe(true);
      expect(modelCalls).toBe(0);
      const events = await origDb
        .select()
        .from(issueTimeline)
        .where(eq(issueTimeline.issueId, critBeforeTask.id));
      expect(events.some((e) => e.event === "criteria_checked")).toBe(false);
    } finally {
      server.deps.db = origDb;
      server.deps.runtime.complete = origComplete;
    }

    // 2. Both triage and criteria/check: task moves to private project DURING runtime.complete -> 403, nothing saved, no criteria_checked.
    const triageDuring = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", { title: "Move during triage", projectId: wsProj.project.id }),
      ),
    );
    const critDuring = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", {
          title: "Move during criteria",
          projectId: wsProj.project.id,
          criteria: ["Passes tests"],
        }),
      ),
    );
    const critDuringId = must(critDuring.criteria[0], "criterion").id;
    expect(
      (
        await api(
          ana,
          `/issues/${critDuring.id}/criteria/${critDuringId}/evidence`,
          jsonInit("PUT", { evidence: [{ kind: "test", text: "all green" }] }),
        )
      ).status,
    ).toBe(200);
    server.deps.runtime.complete = async (req) => {
      if (req.what?.startsWith("triage")) {
        await api(ana, `/issues/${triageDuring.id}`, jsonInit("PATCH", { projectId: privProj.project.id }));
        return {
          ok: true,
          text: JSON.stringify({ triage: { priority: "urgent", reason: "Must be discarded" } }),
          runId: newId("run"),
        };
      }
      await api(ana, `/issues/${critDuring.id}`, jsonInit("PATCH", { projectId: privProj.project.id }));
      return {
        ok: true,
        text: JSON.stringify({ checks: [{ id: critDuringId, passes: true, reason: "Must be discarded" }] }),
        runId: newId("run"),
      };
    };
    try {
      const triageRes = await api(ana, `/issues/${triageDuring.id}/triage`, jsonInit("POST", { agentId }));
      expect(triageRes.status).toBe(403);
      const [triageRow] = await origDb
        .select()
        .from(schema.issues)
        .where(eq(schema.issues.id, triageDuring.id));
      expect(triageRow?.triage).toBeNull();

      const critRes = await api(
        ana,
        `/issues/${critDuring.id}/criteria/check`,
        jsonInit("POST", { agentId }),
      );
      expect(critRes.status).toBe(403);
      const [critRow] = await origDb.select().from(schema.issues).where(eq(schema.issues.id, critDuring.id));
      expect(critRow?.criteria[0]?.done).toBe(false);
      expect(critRow?.criteria[0]?.check).toBeUndefined();
      const events = await origDb
        .select()
        .from(issueTimeline)
        .where(eq(issueTimeline.issueId, critDuring.id));
      expect(events.some((e) => e.event === "criteria_checked")).toBe(false);
    } finally {
      server.deps.runtime.complete = origComplete;
    }
  });

  test("S16: legacy agent assignee with delegate null cancels mention sessions on sector move and project restriction", async () => {
    const secProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(
        owner,
        "/projects",
        jsonInit("POST", { name: "Sector S16 dest", sectorId: activeSectorId, visibility: "sector" }),
      ),
    );
    const at = server.deps.now();

    // Case 1: task with legacy assignee={type:"agent"} + delegate=null + active mention session -> moved into sector project.
    const movedTask = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", { title: "Legacy agent moved to sector", projectId: wsProj.project.id }),
      ),
    );
    await server.deps.db
      .update(schema.issues)
      .set({ assignee: { type: "agent", id: agentId }, delegate: null })
      .where(eq(schema.issues.id, movedTask.id));
    await server.deps.db.insert(issueSessions).values({
      id: newId("ises"),
      workspaceId,
      issueId: movedTask.id,
      agentId,
      state: "active",
      trigger: "mention",
      requestedBy: owner.user.id,
      createdAt: at,
      updatedAt: at,
    });
    expect(
      (await api(owner, `/issues/${movedTask.id}`, jsonInit("PATCH", { projectId: secProj.project.id })))
        .status,
    ).toBe(200);
    const [movedRow] = await server.deps.db
      .select()
      .from(schema.issues)
      .where(eq(schema.issues.id, movedTask.id));
    expect(movedRow?.delegate).toBeNull();
    expect(movedRow?.assignee).toBeNull();
    expect(await seesIssue(server.deps.db, must(movedRow, "movedRow"), { workspaceId, agentId })).toBe(false);
    const movedSessions = await server.deps.db
      .select()
      .from(issueSessions)
      .where(eq(issueSessions.issueId, movedTask.id));
    expect(movedSessions.map((s) => s.state)).toEqual(["canceled"]);

    // Case 2: workspace project restricted to sector with legacy agent assignee + delegate=null + active mention session.
    const restrictingProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(
        owner,
        "/projects",
        jsonInit("POST", {
          name: "Sector S16 restrict",
          sectorId: activeSectorId,
          visibility: "workspace",
        }),
      ),
    );
    const restrictedTask = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", {
          title: "Legacy agent in restricted project",
          projectId: restrictingProj.project.id,
        }),
      ),
    );
    await server.deps.db
      .update(schema.issues)
      .set({ assignee: { type: "agent", id: agentId }, delegate: null })
      .where(eq(schema.issues.id, restrictedTask.id));
    await server.deps.db.insert(issueSessions).values({
      id: newId("ises"),
      workspaceId,
      issueId: restrictedTask.id,
      agentId,
      state: "active",
      trigger: "mention",
      requestedBy: owner.user.id,
      createdAt: at,
      updatedAt: at,
    });
    expect(
      (
        await api(
          owner,
          `/projects/${restrictingProj.project.id}`,
          jsonInit("PATCH", { visibility: "sector", sectorId: activeSectorId }),
        )
      ).status,
    ).toBe(200);
    const [restrictedRow] = await server.deps.db
      .select()
      .from(schema.issues)
      .where(eq(schema.issues.id, restrictedTask.id));
    expect(restrictedRow?.delegate).toBeNull();
    expect(restrictedRow?.assignee).toBeNull();
    expect(
      await seesIssue(server.deps.db, must(restrictedRow, "restrictedRow"), { workspaceId, agentId }),
    ).toBe(false);
    const restrictedSessions = await server.deps.db
      .select()
      .from(issueSessions)
      .where(eq(issueSessions.issueId, restrictedTask.id));
    expect(restrictedSessions.map((s) => s.state)).toEqual(["canceled"]);
  });

  test("S19: PATCH { projectId } re-plans column auto-delegation when destination status agent changes before lock", async () => {
    const destProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(owner, "/projects", jsonInit("POST", { name: "S19 race dest", visibility: "workspace" })),
    );
    const destTodo = statusOf(destProj.statuses, "todo");
    const origDb = server.deps.db;

    const pauseBeforeFirstUpdateIssueTx = (onPaused: () => Promise<void>) => {
      let intercepted = false;
      server.deps.db = new Proxy(origDb, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
          return async (fn: unknown, ...rest: unknown[]) => {
            if (!intercepted && String(fn).includes("updateIssueTx")) {
              intercepted = true;
              // Restore DB before running the concurrent HTTP status update so it commits normally.
              server.deps.db = origDb;
              await onPaused();
            }
            return (value as (...a: unknown[]) => Promise<unknown>).call(target, fn, ...rest);
          };
        },
      });
    };

    // Sub-case 1: destination todo has agent -> removed via HTTP right before updateIssueTx -> no delegate, no session.
    expect(
      (
        await api(
          owner,
          `/projects/${destProj.project.id}/statuses/${destTodo.id}`,
          jsonInit("PATCH", { agentId }),
        )
      ).status,
    ).toBe(200);
    const taskRemove = await readJson<Issue>(
      await api(owner, "/issues", jsonInit("POST", { title: "S19 remove agent race" })),
    );
    pauseBeforeFirstUpdateIssueTx(async () => {
      const clearRes = await api(
        owner,
        `/projects/${destProj.project.id}/statuses/${destTodo.id}`,
        jsonInit("PATCH", { agentId: null }),
      );
      expect(clearRes.status).toBe(200);
    });
    try {
      const res = await api(
        owner,
        `/issues/${taskRemove.id}`,
        jsonInit("PATCH", { projectId: destProj.project.id }),
      );
      expect(res.status).toBe(200);
      const moved = await readJson<Issue>(res);
      expect(moved.columnId).toBe(destTodo.id);
      expect(moved.delegate).toBeNull();
      const sessions = await origDb
        .select()
        .from(issueSessions)
        .where(eq(issueSessions.issueId, taskRemove.id));
      expect(sessions).toHaveLength(0);
    } finally {
      server.deps.db = origDb;
    }

    // Sub-case 2: destination todo has no agent -> added via HTTP right before updateIssueTx -> delegates & opens column session.
    const taskAdd = await readJson<Issue>(
      await api(owner, "/issues", jsonInit("POST", { title: "S19 add agent race" })),
    );
    pauseBeforeFirstUpdateIssueTx(async () => {
      const addRes = await api(
        owner,
        `/projects/${destProj.project.id}/statuses/${destTodo.id}`,
        jsonInit("PATCH", { agentId }),
      );
      expect(addRes.status).toBe(200);
    });
    try {
      const res = await api(
        owner,
        `/issues/${taskAdd.id}`,
        jsonInit("PATCH", { projectId: destProj.project.id }),
      );
      expect(res.status).toBe(200);
      const moved = await readJson<Issue>(res);
      expect(moved.columnId).toBe(destTodo.id);
      expect(moved.delegate).toEqual({ type: "agent", id: agentId });
      const sessions = await origDb.select().from(issueSessions).where(eq(issueSessions.issueId, taskAdd.id));
      expect(sessions.some((s) => s.agentId === agentId && s.trigger === "column")).toBe(true);
    } finally {
      server.deps.db = origDb;
    }
  });
});

describe("Round 3 review hardening (S15, S16, S19, S24, S25)", () => {
  test("S15: pausing consultable and moving the task to private yields 403 and zero runtime.complete calls for triage and criteria/check", async () => {
    const origComplete = server.deps.runtime.complete;
    const origDb = server.deps.db;

    const pauseOnSecondConsultable = (onConsultable: () => Promise<void>) => {
      let agentLookups = 0;
      let triggered = false;
      server.deps.db = new Proxy(origDb, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "select") return typeof value === "function" ? value.bind(target) : value;
          return (...args: unknown[]) =>
            wrapQuery((value as (...a: unknown[]) => unknown).apply(target, args), async (query) => {
              const sqlStr = query?.toSQL?.().sql ?? "";
              if (sqlStr.includes('from "agents"') && sqlStr.includes('"agents"."id" =')) {
                agentLookups += 1;
                if (agentLookups === 2 && !triggered) {
                  triggered = true;
                  server.deps.db = origDb;
                  await onConsultable();
                }
              }
            });
        },
      });
      return () => triggered;
    };

    // 1. Triage: task moves to private project during the final consultable lookup -> 403, 0 model calls.
    const triageTask = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", { title: "Secret triage title S15", projectId: wsProj.project.id }),
      ),
    );
    let modelCalls = 0;
    server.deps.runtime.complete = async () => {
      modelCalls += 1;
      return {
        ok: true,
        text: JSON.stringify({ triage: { priority: "high", reason: "Must never run" } }),
        runId: newId("run"),
      };
    };
    const triageTriggered = pauseOnSecondConsultable(async () => {
      const moveRes = await api(
        ana,
        `/issues/${triageTask.id}`,
        jsonInit("PATCH", { projectId: privProj.project.id }),
      );
      expect(moveRes.status).toBe(200);
    });
    try {
      const res = await api(ana, `/issues/${triageTask.id}/triage`, jsonInit("POST", { agentId }));
      expect(res.status).toBe(403);
      expect(triageTriggered()).toBe(true);
      expect(modelCalls).toBe(0);
      const [row] = await origDb.select().from(schema.issues).where(eq(schema.issues.id, triageTask.id));
      expect(row?.triage).toBeNull();
    } finally {
      server.deps.db = origDb;
      server.deps.runtime.complete = origComplete;
    }

    // 2. Criteria check: task moves to private project during the final consultable lookup -> 403, 0 model calls.
    const critTask = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", {
          title: "Secret criteria title S15",
          projectId: wsProj.project.id,
          criteria: ["Passes check"],
        }),
      ),
    );
    const critId = must(critTask.criteria[0], "criterion").id;
    expect(
      (
        await api(
          ana,
          `/issues/${critTask.id}/criteria/${critId}/evidence`,
          jsonInit("PUT", { evidence: [{ kind: "test", text: "all green" }] }),
        )
      ).status,
    ).toBe(200);
    modelCalls = 0;
    server.deps.runtime.complete = async () => {
      modelCalls += 1;
      return {
        ok: true,
        text: JSON.stringify({ checks: [{ id: critId, passes: true, reason: "Must never run" }] }),
        runId: newId("run"),
      };
    };
    const critTriggered = pauseOnSecondConsultable(async () => {
      const moveRes = await api(
        ana,
        `/issues/${critTask.id}`,
        jsonInit("PATCH", { projectId: privProj.project.id }),
      );
      expect(moveRes.status).toBe(200);
    });
    try {
      const res = await api(ana, `/issues/${critTask.id}/criteria/check`, jsonInit("POST", { agentId }));
      expect(res.status).toBe(403);
      expect(critTriggered()).toBe(true);
      expect(modelCalls).toBe(0);
      const [row] = await origDb.select().from(schema.issues).where(eq(schema.issues.id, critTask.id));
      expect(row?.criteria[0]?.check).toBeUndefined();
      const events = await origDb.select().from(issueTimeline).where(eq(issueTimeline.issueId, critTask.id));
      expect(events.some((e) => e.event === "criteria_checked")).toBe(false);
    } finally {
      server.deps.db = origDb;
      server.deps.runtime.complete = origComplete;
    }
  });

  test("S16: patching only the human assignee on a legacy agent row already in sector or private never promotes delegate", async () => {
    const secProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(
        owner,
        "/projects",
        jsonInit("POST", { name: "Sector S16 in-place", sectorId: activeSectorId, visibility: "sector" }),
      ),
    );

    const secTask = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", { title: "Legacy in sector", projectId: secProj.project.id }),
      ),
    );
    await server.deps.db
      .update(schema.issues)
      .set({ assignee: { type: "agent", id: agentId }, delegate: null })
      .where(eq(schema.issues.id, secTask.id));

    const privTask = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", { title: "Legacy in private", projectId: privProj.project.id }),
      ),
    );
    await server.deps.db
      .update(schema.issues)
      .set({ assignee: { type: "agent", id: agentId }, delegate: null })
      .where(eq(schema.issues.id, privTask.id));

    expect(
      (
        await api(
          owner,
          `/issues/${secTask.id}`,
          jsonInit("PATCH", { assignee: { type: "person", id: ana.user.id } }),
        )
      ).status,
    ).toBe(200);
    const [secAfter] = await server.deps.db
      .select()
      .from(schema.issues)
      .where(eq(schema.issues.id, secTask.id));
    expect(secAfter?.assignee).toEqual({ type: "person", id: ana.user.id });
    expect(secAfter?.delegate).toBeNull();
    expect(await seesIssue(server.deps.db, must(secAfter, "secAfter"), { workspaceId, agentId })).toBe(false);

    expect(
      (
        await api(
          owner,
          `/issues/${privTask.id}`,
          jsonInit("PATCH", { assignee: { type: "person", id: ana.user.id } }),
        )
      ).status,
    ).toBe(200);
    const [privAfter] = await server.deps.db
      .select()
      .from(schema.issues)
      .where(eq(schema.issues.id, privTask.id));
    expect(privAfter?.assignee).toEqual({ type: "person", id: ana.user.id });
    expect(privAfter?.delegate).toBeNull();
    expect(await seesIssue(server.deps.db, must(privAfter, "privAfter"), { workspaceId, agentId })).toBe(
      false,
    );
  });

  test("S19: PATCH { projectId: A } starting while already in A re-plans and opens column session after concurrent move to B", async () => {
    const projA = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(owner, "/projects", jsonInit("POST", { name: "S19 Project A", visibility: "workspace" })),
    );
    const projB = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(owner, "/projects", jsonInit("POST", { name: "S19 Project B", visibility: "workspace" })),
    );
    const todoA = statusOf(projA.statuses, "todo");
    expect(
      (await api(owner, `/projects/${projA.project.id}/statuses/${todoA.id}`, jsonInit("PATCH", { agentId })))
        .status,
    ).toBe(200);

    const task = await readJson<Issue>(
      await api(owner, "/issues", jsonInit("POST", { title: "Already in A", projectId: projA.project.id })),
    );
    expect(task.projectId).toBe(projA.project.id);
    expect(task.delegate).toBeNull();

    const origDb = server.deps.db;
    let movedToB = false;
    server.deps.db = new Proxy(origDb, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
        return async (fn: unknown, ...rest: unknown[]) => {
          if (!movedToB && String(fn).includes("updateIssueTx")) {
            movedToB = true;
            server.deps.db = origDb;
            const moveRes = await api(
              owner,
              `/issues/${task.id}`,
              jsonInit("PATCH", { projectId: projB.project.id }),
            );
            expect(moveRes.status).toBe(200);
          }
          return (value as (...a: unknown[]) => Promise<unknown>).call(target, fn, ...rest);
        };
      },
    });
    try {
      const res = await api(owner, `/issues/${task.id}`, jsonInit("PATCH", { projectId: projA.project.id }));
      expect(res.status).toBe(200);
      expect(movedToB).toBe(true);
      const updated = await readJson<Issue>(res);
      expect(updated.projectId).toBe(projA.project.id);
      expect(updated.columnId).toBe(todoA.id);
      expect(updated.delegate).toEqual({ type: "agent", id: agentId });
      const sessions = await origDb.select().from(issueSessions).where(eq(issueSessions.issueId, task.id));
      expect(sessions.some((s) => s.agentId === agentId && s.trigger === "column")).toBe(true);
    } finally {
      server.deps.db = origDb;
    }
  });

  test("S24: transferring a sector task to workspace during runtime.complete discards triage and criteria results with 409", async () => {
    const secProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(
        ana,
        "/projects",
        jsonInit("POST", { name: "Sector S24 leak guard", sectorId: activeSectorId, visibility: "sector" }),
      ),
    );
    const secretLabel = "sector-exclusive-falcon";
    const taskA = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", {
          title: "Sector label source",
          projectId: secProj.project.id,
          labels: [secretLabel],
        }),
      ),
    );
    const taskB = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", {
          title: "Sector triage target",
          projectId: secProj.project.id,
          delegate: { type: "agent", id: agentId },
        }),
      ),
    );
    const taskC = await readJson<Issue>(
      await api(
        ana,
        "/issues",
        jsonInit("POST", {
          title: "Sector criteria target",
          projectId: secProj.project.id,
          delegate: { type: "agent", id: agentId },
          criteria: ["Matches sector spec"],
        }),
      ),
    );
    const critCId = must(taskC.criteria[0], "criterion C").id;
    expect(
      (
        await api(
          ana,
          `/issues/${taskC.id}/criteria/${critCId}/evidence`,
          jsonInit("PUT", { evidence: [{ kind: "test", text: "sector proof" }] }),
        )
      ).status,
    ).toBe(200);

    // Bia is outside activeSectorId and cannot see Task A.
    expect((await api(bia, `/issues/seq/${taskA.number}`)).status).toBe(404);

    const origComplete = server.deps.runtime.complete;
    let sawSecretLabelInPrompt = false;
    server.deps.runtime.complete = async (req) => {
      if (req.what?.startsWith("triage")) {
        sawSecretLabelInPrompt = req.prompt.includes(secretLabel);
        const moveRes = await api(
          ana,
          `/issues/${taskB.id}`,
          jsonInit("PATCH", { projectId: wsProj.project.id }),
        );
        expect(moveRes.status).toBe(200);
        return {
          ok: true,
          text: JSON.stringify({ triage: { labels: [secretLabel], reason: "Matched sector label" } }),
          runId: newId("run"),
        };
      }
      const moveRes = await api(
        ana,
        `/issues/${taskC.id}`,
        jsonInit("PATCH", { projectId: wsProj.project.id }),
      );
      expect(moveRes.status).toBe(200);
      return {
        ok: true,
        text: JSON.stringify({ checks: [{ id: critCId, passes: true, reason: "Saw sector screenshot" }] }),
        runId: newId("run"),
      };
    };
    try {
      const triageRes = await api(ana, `/issues/${taskB.id}/triage`, jsonInit("POST", { agentId }));
      expect(triageRes.status).toBe(409);
      expect(await readJson(triageRes)).toMatchObject({ error: { code: "version.stale" } });
      expect(sawSecretLabelInPrompt).toBe(true);

      // Bia can now view Task B in wsProj, must see no leaked triage labels, and still gets 404 on Task A.
      expect((await api(bia, `/issues/seq/${taskA.number}`)).status).toBe(404);
      const biaTaskBRes = await api(bia, `/issues/seq/${taskB.number}`);
      expect(biaTaskBRes.status).toBe(200);
      const biaTaskB = await readJson<Issue>(biaTaskBRes);
      expect(biaTaskB.triage).toBeNull();
      expect(JSON.stringify(biaTaskB)).not.toContain(secretLabel);

      const critRes = await api(ana, `/issues/${taskC.id}/criteria/check`, jsonInit("POST", { agentId }));
      expect(critRes.status).toBe(409);
      expect(await readJson(critRes)).toMatchObject({ error: { code: "version.stale" } });
      const [rowC] = await server.deps.db.select().from(schema.issues).where(eq(schema.issues.id, taskC.id));
      expect(rowC?.criteria[0]?.done).toBe(false);
      expect(rowC?.criteria[0]?.check).toBeUndefined();
      const eventsC = await server.deps.db
        .select()
        .from(issueTimeline)
        .where(eq(issueTimeline.issueId, taskC.id));
      expect(eventsC.some((e) => e.event === "criteria_checked")).toBe(false);
    } finally {
      server.deps.runtime.complete = origComplete;
    }
  });

  test("S25: exhausting retry loops in PATCH /issues/:id and withLockedAiIssue returns 409 without writes or events", async () => {
    const origDb = server.deps.db;
    const origComplete = server.deps.runtime.complete;

    // 1. Toggle destination column agent on all 4 attempts of PATCH /issues/:id -> 409 version.stale, no write/session.
    const destProj = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(owner, "/projects", jsonInit("POST", { name: "S25 Column Race", visibility: "workspace" })),
    );
    const destTodo = statusOf(destProj.statuses, "todo");
    const colTask = await readJson<Issue>(
      await api(owner, "/issues", jsonInit("POST", { title: "S25 column retry exhaustion" })),
    );
    let colToggles = 0;
    const installColProxy = () => {
      server.deps.db = new Proxy(origDb, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
          return async (fn: unknown, ...rest: unknown[]) => {
            if (String(fn).includes("updateIssueTx")) {
              colToggles += 1;
              const nextAgent = colToggles % 2 === 1 ? agentId : null;
              server.deps.db = origDb;
              const toggleRes = await api(
                owner,
                `/projects/${destProj.project.id}/statuses/${destTodo.id}`,
                jsonInit("PATCH", { agentId: nextAgent }),
              );
              expect(toggleRes.status).toBe(200);
              installColProxy();
            }
            return (value as (...a: unknown[]) => Promise<unknown>).call(target, fn, ...rest);
          };
        },
      });
    };
    installColProxy();
    try {
      const res = await api(
        owner,
        `/issues/${colTask.id}`,
        jsonInit("PATCH", { projectId: destProj.project.id }),
      );
      expect(res.status).toBe(409);
      expect(await readJson(res)).toMatchObject({ error: { code: "version.stale" } });
      expect(colToggles).toBe(4);
      const [row] = await origDb.select().from(schema.issues).where(eq(schema.issues.id, colTask.id));
      expect(row?.projectId).toBeNull();
      expect(row?.delegate).toBeNull();
      const sessions = await origDb.select().from(issueSessions).where(eq(issueSessions.issueId, colTask.id));
      expect(sessions).toHaveLength(0);
    } finally {
      server.deps.db = origDb;
    }

    // 2. Alternate projectId between probe/hint and lock across all 5 attempts of withLockedAiIssue -> 409 version.stale.
    const aiProj1 = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(owner, "/projects", jsonInit("POST", { name: "S25 AI Proj 1", visibility: "workspace" })),
    );
    const aiProj2 = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(owner, "/projects", jsonInit("POST", { name: "S25 AI Proj 2", visibility: "workspace" })),
    );
    const aiCol1 = statusOf(aiProj1.statuses, "todo").id;
    const aiCol2 = statusOf(aiProj2.statuses, "todo").id;
    const aiTask = await readJson<Issue>(
      await api(
        owner,
        "/issues",
        jsonInit("POST", {
          title: "S25 AI lock retry exhaustion",
          projectId: aiProj1.project.id,
          criteria: ["Retry safe"],
        }),
      ),
    );
    const aiCritId = must(aiTask.criteria[0], "ai criterion").id;
    expect(
      (
        await api(
          owner,
          `/issues/${aiTask.id}/criteria/${aiCritId}/evidence`,
          jsonInit("PUT", { evidence: [{ kind: "test", text: "ok" }] }),
        )
      ).status,
    ).toBe(200);

    let aiFlips = 0;
    server.deps.runtime.complete = async () => {
      server.deps.db = new Proxy(origDb, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
          return async (fn: unknown, ...rest: unknown[]) => {
            aiFlips += 1;
            const flipTo2 = aiFlips % 2 === 1;
            await origDb
              .update(schema.issues)
              .set({
                projectId: flipTo2 ? aiProj2.project.id : aiProj1.project.id,
                columnId: flipTo2 ? aiCol2 : aiCol1,
              })
              .where(eq(schema.issues.id, aiTask.id));
            return (value as (...a: unknown[]) => Promise<unknown>).call(target, fn, ...rest);
          };
        },
      });
      return {
        ok: true,
        text: JSON.stringify({ checks: [{ id: aiCritId, passes: true, reason: "Checked" }] }),
        runId: newId("run"),
      };
    };
    try {
      const res = await api(owner, `/issues/${aiTask.id}/criteria/check`, jsonInit("POST", { agentId }));
      expect(res.status).toBe(409);
      expect(await readJson(res)).toMatchObject({ error: { code: "version.stale" } });
      expect(aiFlips).toBe(5);
      const [row] = await origDb.select().from(schema.issues).where(eq(schema.issues.id, aiTask.id));
      expect(row?.criteria[0]?.done).toBe(false);
      expect(row?.criteria[0]?.check).toBeUndefined();
      const events = await origDb.select().from(issueTimeline).where(eq(issueTimeline.issueId, aiTask.id));
      expect(events.some((e) => e.event === "criteria_checked")).toBe(false);
    } finally {
      server.deps.db = origDb;
      server.deps.runtime.complete = origComplete;
    }
  });
});
