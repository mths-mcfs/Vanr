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
import { swapPrincipal } from "../test/principal";
import { memberOf, type Person, seedChannel, seedWorkspace } from "../test/seed";
import { createFile } from "./drive";
import { columnsOf, issueById, updateIssueTx } from "./issues";
import type { RunningServer } from "./server";

const { sectors, sectorMembers, issueSessions } = schema;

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

    // Create in wsProj's done status with all human fields + both files
    const wsDone = statusOf(wsProj.statuses, "done");
    const wsInProgress = statusOf(wsProj.statuses, "in_progress");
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
        fileIds: [publicFile.id, secretFile.id],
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
    expect(created.files).toEqual([publicFile.id, secretFile.id]);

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
});
