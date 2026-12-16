// The client against the in-memory server: the sample data comes back through the real schemas, writes
// show up on the next read, and failures arrive as the server's error envelope.
import { describe, expect, test } from "bun:test";
import { createClient } from "../src/client.ts";
import { ApiError } from "../src/errors.ts";
import { createFakeServer } from "../src/testing/fake-server.ts";

function setup() {
  const server = createFakeServer({ now: () => new Date("2026-11-03T10:00:00.000Z") });
  const client = createClient({ baseUrl: "http://fake.vanr", fetch: server.fetch });
  return { server, client, api: client.api, workspaceId: server.sample.workspaceId };
}

describe("fake server", () => {
  test("the sample workspace reads back through the client's schemas", async () => {
    const { api, workspaceId } = setup();
    const me = await api.getMe();
    expect(me?.user.name).toBe("Ada Park");
    expect(me?.workspaces).toEqual([{ id: workspaceId, name: "Harbor Labs", logo: null, role: "owner" }]);
    const channels = await api.listChannels({ workspaceId });
    expect(channels.map((c) => c.name)).toEqual(["general", "firmware", "field-tests"]);
    expect(channels.find((c) => c.name === "general")?.unreadCount).toBe(1);
    expect(await api.listMembers({ workspaceId })).toHaveLength(2);
    expect(await api.getPeople({ workspaceId })).toHaveLength(2);
  });

  test("a posted message is listed, a retried post is stored once, and reading clears the unread count", async () => {
    const { api, workspaceId, server } = setup();
    const channelId = server.sample.defaultChannelId;
    const post = { workspaceId, channelId, body: { body: "Buoy is charged.", clientId: "p_1" } };
    const first = await api.createChannelMessage(post);
    const again = await api.createChannelMessage(post);
    expect(again.id).toBe(first.id);
    const messages = await api.listChannelMessages({ workspaceId, channelId });
    expect(messages.map((m) => m.body)).toContain("Buoy is charged.");
    expect(messages.filter((m) => m.clientId === "p_1")).toHaveLength(1);
    await api.markChannelRead({ workspaceId, channelId });
    expect((await api.listChannels({ workspaceId })).find((c) => c.id === channelId)?.unreadCount).toBe(0);
  });

  test("creating a workspace makes its #general and lists it in getMe", async () => {
    const { api } = setup();
    const created = await api.createWorkspace({ body: { name: "Dune Works" } });
    const channels = await api.listChannels({ workspaceId: created.workspace.id });
    expect(channels).toHaveLength(1);
    expect(channels[0]?.id).toBe(created.defaultChannelId);
    expect((await api.getMe())?.workspaces.map((w) => w.name)).toContain("Dune Works");
  });

  test("reactions add up per person and come off again", async () => {
    const { api, workspaceId } = setup();
    const added = await api.createMessageReaction({
      workspaceId,
      messageId: "msg_1",
      body: { reaction: "🌊" },
    });
    expect(added).toEqual([{ reaction: "🌊", count: 1, userIds: ["user_ada"], agentIds: [] }]);
    const removed = await api.clearMessageReactions({
      workspaceId,
      messageId: "msg_1",
      query: { reaction: "🌊" },
    });
    expect(removed).toEqual([]);
  });

  test("failures use the server's error envelope", async () => {
    const { api, workspaceId, server } = setup();
    const taken = await api
      .createChannel({ workspaceId, body: { name: "general", visibility: "public" } })
      .catch((e) => e);
    expect(taken).toBeInstanceOf(ApiError);
    expect(taken).toMatchObject({ status: 409, code: "channel.name_taken", params: { name: "general" } });

    const missing = await api.getWorkspace({ workspaceId: "workspace_nope" }).catch((e) => e);
    expect(missing).toMatchObject({ status: 404, code: "not_found" });

    const bad = await api
      .createChannel({ workspaceId, body: { name: "x", visibility: "secret" as "public" } })
      .catch((e) => e);
    expect(bad).toMatchObject({ status: 400, code: "invalid_request" });

    const notYet = await api.listAgents({ workspaceId }).catch((e) => e);
    expect(notYet).toMatchObject({ status: 501, code: "route_not_found" });

    server.signIn(null);
    expect(await api.getMe()).toBeNull();
    expect(await api.listChannels({ workspaceId }).catch((e) => e)).toMatchObject({
      status: 401,
      code: "unauthorized",
    });
  });

  test("a person who isn't a member can't read a private channel", async () => {
    const { api, workspaceId, server } = setup();
    const secret = await api.createChannel({ workspaceId, body: { name: "board", visibility: "private" } });
    const msg = await api.createChannelMessage({
      workspaceId,
      channelId: secret.id,
      body: { body: "private", clientId: "secret" },
    });
    server.signIn("user_sam");
    expect((await api.listChannels({ workspaceId })).map((c) => c.id)).not.toContain(secret.id);
    const err = await api.listChannelMessages({ workspaceId, channelId: secret.id }).catch((e) => e);
    expect(err).toMatchObject({ status: 404, code: "not_found" });
    const args = { workspaceId, messageId: msg.id };
    const results = await Promise.allSettled([
      api.listMessageReactions(args),
      api.createMessageReaction({ ...args, body: { reaction: "x" } }),
      api.clearMessageReactions({ ...args, query: { reaction: "x" } }),
    ]);
    for (const result of results)
      expect(result).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
    server.signIn("user_ada");
    expect(await api.listMessageReactions(args)).toEqual([]);
  });

  test("projects, members and custom statuses work end-to-end against the fake server", async () => {
    const { api, workspaceId, server } = setup();
    const initial = await api.listProjects({ workspaceId });
    expect(initial.map((p) => [p.name, p.visibility, p.sectorId])).toEqual([
      ["Harbor firmware", "workspace", "sec_hardware"],
      ["Board roadmap", "private", null],
    ]);
    expect(initial[0]?.statuses).toHaveLength(5);

    // S9: unknown sectorId returns 404; D6: non-private project rejects member writes with 409
    const badSector = await api
      .createProject({ workspaceId, body: { name: "Missing", sectorId: "sector_missing" } })
      .catch((e) => e);
    expect(badSector).toMatchObject({ status: 404, code: "not_found" });
    const nonPrivMember = await api
      .addProjectMember({ workspaceId, projectId: "prj_firmware", body: { userId: "user_sam" } })
      .catch((e) => e);
    expect(nonPrivMember).toMatchObject({ status: 409, code: "project.not_private" });

    // Sam (member) sees only the workspace project, not the private project
    server.signIn("user_sam");
    expect((await api.listProjects({ workspaceId })).map((p) => p.name)).toEqual(["Harbor firmware"]);
    const hidden = await api.getProject({ workspaceId, projectId: "prj_board" }).catch((e) => e);
    expect(hidden).toMatchObject({ status: 404, code: "not_found" });

    // Ada creates a private project, adds Sam (defaults to editor), manages statuses, and protects last manager
    server.signIn("user_ada");
    const created = await api.createProject({
      workspaceId,
      body: { name: "Sensor R&D", visibility: "private", color: "teal" },
    });
    expect(created.visibility).toBe("private");
    expect(created.statuses).toHaveLength(5);

    const added = await api.addProjectMember({
      workspaceId,
      projectId: created.id,
      body: { userId: "user_sam" },
    });
    expect(added.role).toBe("editor");
    expect(added.name).toBe("Sam Rivera");

    const updatedMember = await api.updateProjectMember({
      workspaceId,
      projectId: created.id,
      userId: "user_sam",
      body: { role: "viewer" },
    });
    expect(updatedMember.role).toBe("viewer");

    const lastMgr = await api
      .removeProjectMember({ workspaceId, projectId: created.id, userId: "user_ada" })
      .catch((e) => e);
    expect(lastMgr).toMatchObject({ status: 409, code: "project.last_manager" });

    // S8: moving a status right within its stage and across stages without index
    const withSecond = await api.createProjectStatus({
      workspaceId,
      projectId: created.id,
      body: { name: "Second", stage: "todo", color: "violet" },
    });
    expect(withSecond.filter((st) => st.stage === "todo").map((st) => st.name)).toEqual(["To do", "Second"]);
    const firstTodo = withSecond.find((st) => st.name === "To do");
    const secondTodo = withSecond.find((st) => st.name === "Second");
    if (!firstTodo || !secondTodo) throw new Error("Expected todo statuses");
    const swapped = await api.updateProjectStatus({
      workspaceId,
      projectId: created.id,
      statusId: firstTodo.id,
      body: { index: 1 },
    });
    expect(swapped.filter((st) => st.stage === "todo").map((st) => st.name)).toEqual(["Second", "To do"]);
    const movedToDone = await api.updateProjectStatus({
      workspaceId,
      projectId: created.id,
      statusId: secondTodo.id,
      body: { stage: "done" },
    });
    expect(movedToDone.filter((st) => st.stage === "done").map((st) => st.name)).toEqual(["Done", "Second"]);

    // S10: D4 rejects agentId on private project status, allows and persists on workspace project status
    const privAgentErr = await api
      .updateProjectStatus({
        workspaceId,
        projectId: created.id,
        statusId: firstTodo.id,
        body: { agentId: "agt_1" },
      })
      .catch((e) => e);
    expect(privAgentErr).toMatchObject({ status: 403, code: "forbidden" });
    const wsStatuses = await api.updateProjectStatus({
      workspaceId,
      projectId: "prj_firmware",
      statusId: "col_prj_firmware_todo",
      body: { agentId: "agt_1" },
    });
    expect(wsStatuses.find((st) => st.id === "col_prj_firmware_todo")?.agentId).toBe("agt_1");

    const afterDelete = await api.deleteProjectStatus({
      workspaceId,
      projectId: created.id,
      statusId: secondTodo.id,
    });
    expect(afterDelete).toHaveLength(5);

    await api.removeProjectMember({ workspaceId, projectId: created.id, userId: "user_sam" });
    expect(await api.listProjectMembers({ workspaceId, projectId: created.id })).toHaveLength(1);
    await api.deleteProject({ workspaceId, projectId: created.id });
    const gone = await api.getProject({ workspaceId, projectId: created.id }).catch((e) => e);
    expect(gone).toMatchObject({ status: 404, code: "not_found" });
  });

  test("tasks with human fields, subtask scope inheritance, checklists, and work tags work against the fake server", async () => {
    const { api, workspaceId, server } = setup();
    const secret = await api.createChannel({ workspaceId, body: { name: "vault", visibility: "private" } });
    server.state.files.push(
      { id: "file_pub", workspaceId, channelId: null, deletedAt: null },
      { id: "file_sec", workspaceId, channelId: secret.id, deletedAt: null },
    );

    // Date range validation
    const badDates = await api
      .createIssue({
        workspaceId,
        body: { title: "Backwards", startDate: "2026-12-10", dueDate: "2026-12-01" },
      })
      .catch((e) => e);
    expect(badDates).toMatchObject({ status: 400, code: "issue.date_range" });

    // Create task in private project with human fields
    const parent = await api.createIssue({
      workspaceId,
      body: {
        title: "Board deck",
        projectId: "prj_board",
        startDate: "2026-11-10",
        dueDate: "2026-11-20",
        delegatedSectorId: "sec_hardware",
        fileIds: ["file_pub", "file_sec"],
      },
    });
    expect(parent.projectId).toBe("prj_board");
    expect(parent.startDate).toBe("2026-11-10");
    expect(parent.completedAt).toBeNull();
    expect(parent.files).toEqual(["file_pub", "file_sec"]);

    // Subtask inherits parent's private project; mismatched projectId rejected with 400
    const child = await api.createIssue({
      workspaceId,
      body: { title: "Charts", parentId: parent.id, subtaskPosition: 1 },
    });
    expect(child.projectId).toBe("prj_board");
    const badSub = await api
      .createIssue({
        workspaceId,
        body: { title: "Escape", parentId: parent.id, projectId: "prj_firmware" },
      })
      .catch((e) => e);
    expect(badSub).toMatchObject({ status: 400, code: "issue.parent_scope" });

    // Moving to done sets completedAt; archiving excludes from default listIssues
    const doneChild = await api.updateIssue({
      workspaceId,
      issueId: child.id,
      body: { columnId: "col_prj_board_done", archived: true },
    });
    expect(doneChild.completedAt).toBeTruthy();
    expect(doneChild.archivedAt).toBeTruthy();
    expect(
      (await api.listIssues({ workspaceId, query: { projectId: "prj_board" } })).map((i) => i.id),
    ).toEqual([parent.id]);
    expect(
      (await api.listIssues({ workspaceId, query: { projectId: "prj_board", includeArchived: true } })).map(
        (i) => i.id,
      ),
    ).toEqual([child.id, parent.id]);

    // Checklists and items CRUD
    const cl = await api.createIssueChecklist({
      workspaceId,
      issueId: parent.id,
      body: { title: "Slides" },
    });
    const item = await api.createIssueChecklistItem({
      workspaceId,
      issueId: parent.id,
      checklistId: cl.id,
      body: { title: "Revenue chart", assigneeId: "user_ada", dueDate: "2026-11-18" },
    });
    const toggled = await api.updateIssueChecklistItem({
      workspaceId,
      issueId: parent.id,
      checklistId: cl.id,
      itemId: item.id,
      body: { done: true },
    });
    expect(toggled.done).toBe(true);
    const lists = await api.listIssueChecklists({ workspaceId, issueId: parent.id });
    expect(lists).toHaveLength(1);
    expect(lists[0]?.items[0]?.done).toBe(true);

    // Work tags CRUD + duplicate 409 + visibility filtering
    const wsTag = await api.createWorkTag({ workspaceId, body: { name: "Urgent", color: "rose" } });
    const privTag = await api.createWorkTag({
      workspaceId,
      body: { name: "Board", color: "violet", projectId: "prj_board" },
    });
    const dupTag = await api.createWorkTag({ workspaceId, body: { name: "urgent" } }).catch((e) => e);
    expect(dupTag).toMatchObject({ status: 409, code: "work_tag.duplicate" });

    // Sam cannot see private project tasks, checklists, private tags, or secret file on a workspace task
    const pubTask = await api.createIssue({
      workspaceId,
      body: { title: "Public doc", projectId: "prj_firmware", fileIds: ["file_pub", "file_sec"] },
    });
    server.signIn("user_sam");
    expect(await api.listIssues({ workspaceId, query: { projectId: "prj_board" } })).toEqual([]);
    expect((await api.getIssueBySeq({ workspaceId, issueSeq: String(pubTask.number) })).files).toEqual([
      "file_pub",
    ]);
    expect(await api.listIssueChecklists({ workspaceId, issueId: parent.id }).catch((e) => e)).toMatchObject({
      status: 404,
      code: "not_found",
    });
    expect((await api.listWorkTags({ workspaceId })).map((t) => t.id)).toEqual([wsTag.id]);
    expect(await api.deleteWorkTag({ workspaceId, tagId: wsTag.id }).catch((e) => e)).toMatchObject({
      status: 403,
      code: "forbidden",
    });

    server.signIn("user_ada");
    await api.deleteIssueChecklistItem({
      workspaceId,
      issueId: parent.id,
      checklistId: cl.id,
      itemId: item.id,
    });
    await api.deleteIssueChecklist({ workspaceId, issueId: parent.id, checklistId: cl.id });
    await api.deleteWorkTag({ workspaceId, tagId: privTag.id });
    await api.deleteWorkTag({ workspaceId, tagId: wsTag.id });
    expect(await api.listWorkTags({ workspaceId })).toEqual([]);
  });
});
