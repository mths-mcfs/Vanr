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
      { id: "file_board", workspaceId, channelId: null, projectId: "prj_board", deletedAt: null },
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

    // S4: cross-channel file cannot be attached to a non-channel task
    const badFileScope = await api
      .createIssue({
        workspaceId,
        body: { title: "Cross-channel", projectId: "prj_board", fileIds: ["file_sec"] },
      })
      .catch((e) => e);
    expect(badFileScope).toMatchObject({ status: 400, code: "invalid_request" });

    // Create task in private project with human fields and compatible files (global + same project)
    const parent = await api.createIssue({
      workspaceId,
      body: {
        title: "Board deck",
        projectId: "prj_board",
        startDate: "2026-11-10",
        dueDate: "2026-11-20",
        delegatedSectorId: "sec_hardware",
        fileIds: ["file_pub", "file_board"],
      },
    });
    expect(parent.projectId).toBe("prj_board");
    expect(parent.startDate).toBe("2026-11-10");
    expect(parent.completedAt).toBeNull();
    expect(parent.files).toEqual(["file_pub", "file_board"]);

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

    // Sam cannot see private project tasks, checklists, private tags, or private file carried over on a moved task
    const movedTask = await api.createIssue({
      workspaceId,
      body: { title: "Public doc", projectId: "prj_board", fileIds: ["file_pub", "file_board"] },
    });
    const pubTask = await api.updateIssue({
      workspaceId,
      issueId: movedTask.id,
      body: { projectId: "prj_firmware" },
    });
    server.signIn("user_sam");
    expect(await api.listIssues({ workspaceId, query: { projectId: "prj_board" } })).toEqual([]);
    expect((await api.getIssueBySeq({ workspaceId, issueSeq: String(pubTask.number) })).files).toEqual([
      "file_pub",
    ]);
    // S1: additive patch preserves invisible file_board while removing/adding visible files
    await api.updateIssue({
      workspaceId,
      issueId: pubTask.id,
      body: { removeFileIds: ["file_pub"] },
    });
    expect(
      await api
        .updateIssue({ workspaceId, issueId: pubTask.id, body: { removeFileIds: ["file_board"] } })
        .catch((e) => e),
    ).toMatchObject({ status: 404, code: "not_found" });
    server.signIn("user_ada");
    expect((await api.getIssueBySeq({ workspaceId, issueSeq: String(pubTask.number) })).files).toEqual([
      "file_board",
    ]);
    server.signIn("user_sam");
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

  test("fake server parity for S6 parent channel, S10 private D4 delegation, S13 column-move position, and S14 checklist item max length", async () => {
    const { api, workspaceId } = setup();
    const secret = await api.createChannel({ workspaceId, body: { name: "sec-s6", visibility: "private" } });

    // S6: parent with channelId: null rejects child with private channel
    const openParent = await api.createIssue({
      workspaceId,
      body: { title: "Open parent", projectId: "prj_firmware" },
    });
    expect(
      await api
        .createIssue({
          workspaceId,
          body: {
            title: "Mismatched channel",
            parentId: openParent.id,
            projectId: "prj_firmware",
            channelId: secret.id,
          },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 400, code: "issue.parent_scope" });

    // S10: D4 rejects explicit agent delegation in private project and clears implicit delegation on move
    expect(
      await api
        .createIssue({
          workspaceId,
          body: {
            title: "No agent in private",
            projectId: "prj_board",
            delegate: { type: "agent", id: "agt_1" },
          },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 403, code: "forbidden" });
    const delegated = await api.createIssue({
      workspaceId,
      body: {
        title: "Delegated in workspace",
        projectId: "prj_firmware",
        delegate: { type: "agent", id: "agt_1" },
      },
    });
    expect(delegated.delegate).toEqual({ type: "agent", id: "agt_1" });
    expect(
      await api
        .updateIssue({
          workspaceId,
          issueId: delegated.id,
          body: { projectId: "prj_board", delegate: { type: "agent", id: "agt_1" } },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 403, code: "forbidden" });
    const privatized = await api.updateIssue({
      workspaceId,
      issueId: delegated.id,
      body: { projectId: "prj_board" },
    });
    expect(privatized.delegate).toBeNull();

    // S13: moving across columns without boardPosition/after places card at top so subsequent `after` keeps exact order
    const p1 = await api.createProject({ workspaceId, body: { name: "Order A" } });
    const p2 = await api.createProject({ workspaceId, body: { name: "Order B" } });
    const a = await api.createIssue({ workspaceId, body: { title: "A", projectId: p1.id } });
    const b = await api.createIssue({ workspaceId, body: { title: "B", projectId: p2.id } });
    await api.updateIssue({ workspaceId, issueId: b.id, body: { projectId: p1.id } });
    const c = await api.createIssue({ workspaceId, body: { title: "C", projectId: p1.id } });
    await api.updateIssue({ workspaceId, issueId: c.id, body: { after: b.id } });
    const ordered = await api.listIssues({ workspaceId, query: { projectId: p1.id } });
    expect(ordered.map((x) => x.title)).toEqual(["B", "C", "A"]);

    // S14: checklist item title > 300 chars rejected on both create and update
    const cl = await api.createIssueChecklist({ workspaceId, issueId: a.id, body: { title: "Limits" } });
    const tooLong = "x".repeat(301);
    expect(
      await api
        .createIssueChecklistItem({
          workspaceId,
          issueId: a.id,
          checklistId: cl.id,
          body: { title: tooLong },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 400, code: "invalid_request" });
    const okItem = await api.createIssueChecklistItem({
      workspaceId,
      issueId: a.id,
      checklistId: cl.id,
      body: { title: "Short" },
    });
    expect(
      await api
        .updateIssueChecklistItem({
          workspaceId,
          issueId: a.id,
          checklistId: cl.id,
          itemId: okItem.id,
          body: { title: tooLong },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 400, code: "invalid_request" });

    // S22: explicit delegate: null overrides legacy agent assignee on create in both private and workspace projects
    const privExplicitNull = await api.createIssue({
      workspaceId,
      body: {
        title: "Private explicit null delegate",
        projectId: "prj_board",
        assignee: { type: "agent", id: "agt_1" },
        delegate: null,
      },
    });
    expect(privExplicitNull.delegate).toBeNull();
    expect(privExplicitNull.assignee).toBeNull();
    const wsExplicitNull = await api.createIssue({
      workspaceId,
      body: {
        title: "Workspace explicit null delegate",
        projectId: "prj_firmware",
        assignee: { type: "agent", id: "agt_1" },
        delegate: null,
      },
    });
    expect(wsExplicitNull.delegate).toBeNull();
    expect(wsExplicitNull.assignee).toBeNull();
    const wsLegacyFallback = await api.createIssue({
      workspaceId,
      body: {
        title: "Workspace legacy fallback",
        projectId: "prj_firmware",
        assignee: { type: "agent", id: "agt_1" },
      },
    });
    expect(wsLegacyFallback.delegate).toEqual({ type: "agent", id: "agt_1" });
  });

  test("PR-5 parity: projectId uploads, comment attachment ACL & unlinking, pageRefs, and ACL-safe links", async () => {
    const { api, workspaceId, server } = setup();
    server.state.wikiPages.push(
      {
        id: "kp_pub",
        workspaceId,
        slug: "guide",
        title: "Guide",
        deletedAt: null,
        access: null,
      },
      {
        id: "kp_priv",
        workspaceId,
        slug: "exec-only",
        title: "Exec Only",
        deletedAt: null,
        access: { kind: "private", userIds: ["user_ada"] },
      },
    );
    server.state.bases.push(
      { id: "db_pub", workspaceId, title: "Public Base", pageId: null, sourceFileId: null },
      { id: "db_priv", workspaceId, title: "Private Base", pageId: "kp_priv", sourceFileId: null },
    );
    server.state.baseRows.push(
      { id: "row_pub", workspaceId, databaseId: "db_pub", tableId: "tbl_pub", title: "Alpha" },
      { id: "row_priv", workspaceId, databaseId: "db_priv", tableId: "tbl_priv", title: "Secret" },
    );

    // Upload private project file via multipart & resumable upload
    const privUpload = await api.uploadFile({
      workspaceId,
      body: {
        file: { blob: new Blob(["secret"], { type: "text/plain" }), fileName: "board.txt" },
        projectId: "prj_board",
      },
    });
    expect(privUpload.projectId).toBe("prj_board");
    const pubUpload = await api.uploadFile({
      workspaceId,
      body: {
        file: { blob: new Blob(["public"], { type: "text/plain" }), fileName: "readme.txt" },
      },
    });
    expect(pubUpload.projectId).toBeNull();

    const sess = await api.createFileUpload({
      workspaceId,
      body: { fileName: "chunk.txt", size: 5, projectId: "prj_board" },
    });
    await api.replaceFileUpload({
      workspaceId,
      uploadId: sess.id,
      query: { offset: 0 },
      body: new Blob(["12345"]),
    });
    const completed = await api.completeFileUpload({ workspaceId, uploadId: sess.id });
    expect(completed.projectId).toBe("prj_board");

    // Task comment with public + private attachments (created while task was in prj_board, then moved to prj_firmware)
    const boardTask = await api.createIssue({
      workspaceId,
      body: { title: "Review docs", projectId: "prj_board" },
    });
    const comment = await api.createIssueComment({
      workspaceId,
      issueId: boardTask.id,
      body: {
        text: "See docs",
        attachedFileIds: [pubUpload.id, privUpload.id],
        pageRefs: [
          { pageId: "kp_pub", title: "spoof" },
          { pageId: "kp_priv", title: "spoof" },
        ],
      },
    });
    expect(comment.attachments).toEqual([pubUpload.id, privUpload.id]);
    expect(comment.pageRefs).toEqual([
      { pageId: "kp_pub", slug: "guide", title: "Guide" },
      { pageId: "kp_priv", slug: "exec-only", title: "Exec Only" },
    ]);
    const task = await api.updateIssue({
      workspaceId,
      issueId: boardTask.id,
      body: { projectId: "prj_firmware" },
    });
    // S4: cross-project attachment on a prj_firmware comment is rejected at write time
    expect(
      await api
        .createIssueComment({
          workspaceId,
          issueId: task.id,
          body: { text: "Cross-project", attachedFileIds: [privUpload.id] },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 400, code: "invalid_request" });
    // S2: upload bound to issueId fails with 409 issue.scope_changed if projectId doesn't match live task scope
    expect(
      await api
        .createFileUpload({
          workspaceId,
          body: { fileName: "stale.txt", size: 4, projectId: "prj_board", issueId: task.id },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 409, code: "issue.scope_changed" });
    expect(
      await api
        .uploadFile({
          workspaceId,
          body: {
            file: { blob: new Blob(["x"]), fileName: "stale.txt" },
            projectId: "prj_board",
            issueId: task.id,
          },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 409, code: "issue.scope_changed" });

    // S2 (Round 2): upload started on unscoped task -> part uploaded -> task moved to prj_board -> /complete rejects 409 with zero file created
    const unscopedTask = await api.createIssue({
      workspaceId,
      body: { title: "Unscoped drift" },
    });
    const driftSess = await api.createFileUpload({
      workspaceId,
      body: { fileName: "drift.txt", size: 5, issueId: unscopedTask.id },
    });
    await api.replaceFileUpload({
      workspaceId,
      uploadId: driftSess.id,
      query: { offset: 0 },
      body: new Blob(["12345"]),
    });
    await api.updateIssue({
      workspaceId,
      issueId: unscopedTask.id,
      body: { projectId: "prj_board" },
    });
    const filesCountBefore = server.state.files.length;
    expect(
      await api.completeFileUpload({ workspaceId, uploadId: driftSess.id }).catch((e) => e),
    ).toMatchObject({ status: 409, code: "issue.scope_changed" });
    expect(server.state.files.length).toBe(filesCountBefore);
    expect(server.state.files.some((f) => f.title === "drift.txt")).toBe(false);

    // Links CRUD + URL validation + dedupe
    const badUrl = await api
      .createIssueLink({
        workspaceId,
        issueId: task.id,
        body: { targetKind: "url", url: "javascript:alert(1)" },
      })
      .catch((e) => e);
    expect(badUrl).toMatchObject({ status: 400, code: "invalid_url" });
    const lWikiPub = await api.createIssueLink({
      workspaceId,
      issueId: task.id,
      body: { targetKind: "wiki_page", targetId: "kp_pub" },
    });
    const lWikiPriv = await api.createIssueLink({
      workspaceId,
      issueId: task.id,
      body: { targetKind: "wiki_page", targetId: "kp_priv" },
    });
    const lBasePub = await api.createIssueLink({
      workspaceId,
      issueId: task.id,
      body: { targetKind: "base", targetId: "db_pub" },
    });
    const lBasePriv = await api.createIssueLink({
      workspaceId,
      issueId: task.id,
      body: { targetKind: "base", targetId: "db_priv" },
    });
    const lRowPub = await api.createIssueLink({
      workspaceId,
      issueId: task.id,
      body: { targetKind: "base_row", targetId: "row_pub", targetMeta: { databaseId: "db_pub" } },
    });
    const lRowPriv = await api.createIssueLink({
      workspaceId,
      issueId: task.id,
      body: { targetKind: "base_row", targetId: "row_priv", targetMeta: { databaseId: "db_priv" } },
    });
    const lUrl = await api.createIssueLink({
      workspaceId,
      issueId: task.id,
      body: { targetKind: "url", url: "https://vanr.dev", label: "Vanr" },
    });
    expect((await api.listIssueLinks({ workspaceId, issueId: task.id })).length).toBe(7);

    // Sam cannot see private files, private pageRefs, or private links, and cannot upload to prj_board
    server.signIn("user_sam");
    expect((await api.listFiles({ workspaceId })).map((f) => f.id)).toEqual([pubUpload.id]);
    expect(await api.getFile({ workspaceId, fileId: privUpload.id }).catch((e) => e)).toMatchObject({
      status: 404,
      code: "not_found",
    });
    expect(
      await api
        .uploadFile({
          workspaceId,
          body: {
            file: { blob: new Blob(["x"]), fileName: "x.txt" },
            projectId: "prj_board",
          },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 404, code: "not_found" });

    const samActivity = await api.getIssueActivity({ workspaceId, issueId: task.id });
    expect(samActivity[0]?.attachments).toEqual([pubUpload.id]);
    expect(samActivity[0]?.pageRefs).toEqual([{ pageId: "kp_pub", slug: "guide", title: "Guide" }]);
    expect(
      await api
        .removeCommentAttachment({
          workspaceId,
          issueId: task.id,
          activityId: comment.id,
          fileId: privUpload.id,
        })
        .catch((e) => e),
    ).toMatchObject({ status: 404, code: "not_found" });

    const samLinks = await api.listIssueLinks({ workspaceId, issueId: task.id });
    expect(samLinks.map((l) => l.id)).toEqual([lWikiPub.id, lBasePub.id, lRowPub.id, lUrl.id]);
    expect(lWikiPriv.id && lBasePriv.id && lRowPriv.id).toBeTruthy();

    // Ada unlinks pubUpload from comment: removed from comment, file stays in Drive; deletes link
    server.signIn("user_ada");
    const unlinked = await api.removeCommentAttachment({
      workspaceId,
      issueId: task.id,
      activityId: comment.id,
      fileId: pubUpload.id,
    });
    expect(unlinked.attachments).toEqual([privUpload.id]);
    expect((await api.getFile({ workspaceId, fileId: pubUpload.id })).id).toBe(pubUpload.id);
    await api.deleteIssueLink({ workspaceId, issueId: task.id, linkId: lUrl.id });
    expect((await api.listIssueLinks({ workspaceId, issueId: task.id })).some((l) => l.id === lUrl.id)).toBe(
      false,
    );
  });

  test("supports createFile, getFileUpload, resumable version uploads with 409 conflict & idempotent complete, and viewer capability flags (S2/S5)", async () => {
    const server = createFakeServer();
    const { api } = createClient({ fetch: server.fetch });
    const { workspaceId } = server.sample;

    // createFile (structured document) on private project
    const doc = await api.createFile({
      workspaceId,
      body: {
        title: "Board Memo",
        projectId: "prj_board",
        content: { kind: "document", markdown: "# Board Memo" },
      },
    });
    expect(doc.kind).toBe("document");
    expect(doc.projectId).toBe("prj_board");
    expect(doc.version).toBe(1);
    expect(doc.editable).toBe(true);
    expect(doc.deletable).toBe(true);
    expect(doc.content).toEqual({ kind: "document", markdown: "# Board Memo" });

    // Resumable upload v1 with getFileUpload
    const v1Sess = await api.createFileUpload({
      workspaceId,
      body: {
        fileName: "spec.bin",
        size: 4,
        contentType: "application/octet-stream",
        projectId: "prj_board",
      },
    });
    expect((await api.getFileUpload({ workspaceId, uploadId: v1Sess.id })).offset).toBe(0);
    await api.replaceFileUpload({
      workspaceId,
      uploadId: v1Sess.id,
      query: { offset: 0 },
      body: new Blob([new Uint8Array([1, 2, 3, 4])]),
    });
    expect((await api.getFileUpload({ workspaceId, uploadId: v1Sess.id })).offset).toBe(4);
    const v1 = await api.completeFileUpload({ workspaceId, uploadId: v1Sess.id });
    expect(v1.version).toBe(1);
    expect(v1.projectId).toBe("prj_board");
    const filesCountAfterV1 = server.state.files.length;

    // Kind mismatch on document target and mismatched projectId are rejected
    expect(
      await api
        .createFileUpload({
          workspaceId,
          body: { fileName: "bad.bin", size: 2, fileId: doc.id, parentVersion: 1 },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 400, code: "file.kind_mismatch" });
    expect(
      await api
        .createFileUpload({
          workspaceId,
          body: { fileName: "bad.bin", size: 2, fileId: v1.id, projectId: "prj_firmware", parentVersion: 1 },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 400, code: "invalid_request" });

    // Two concurrent resumable v2 uploads targeting v1.id with parentVersion: 1
    const v2Sess = await api.createFileUpload({
      workspaceId,
      body: { fileName: "spec-v2.bin", size: 5, fileId: v1.id, parentVersion: 1 },
    });
    const staleSess = await api.createFileUpload({
      workspaceId,
      body: { fileName: "spec-stale.bin", size: 3, fileId: v1.id, parentVersion: 1 },
    });
    await api.replaceFileUpload({
      workspaceId,
      uploadId: v2Sess.id,
      query: { offset: 0 },
      body: new Blob([new Uint8Array([1, 2, 3, 4, 5])]),
    });
    await api.replaceFileUpload({
      workspaceId,
      uploadId: staleSess.id,
      query: { offset: 0 },
      body: new Blob([new Uint8Array([9, 8, 7])]),
    });

    const v2 = await api.completeFileUpload({ workspaceId, uploadId: v2Sess.id });
    expect(v2.id).toBe(v1.id);
    expect(v2.version).toBe(2);
    expect(v2.viewVersion).toBe(2);
    expect(v2.projectId).toBe("prj_board");
    expect(server.state.files.length).toBe(filesCountAfterV1);

    // Repeating completeFileUpload returns the exact same file & version 2 idempotently
    const v2Replay = await api.completeFileUpload({ workspaceId, uploadId: v2Sess.id });
    expect(v2Replay.id).toBe(v1.id);
    expect(v2Replay.version).toBe(2);
    expect(v2Replay.viewVersion).toBe(2);
    expect(server.state.files.length).toBe(filesCountAfterV1);

    // Completing staleSess with parentVersion 1 fails with 409 file.version_conflict
    expect(
      await api.completeFileUpload({ workspaceId, uploadId: staleSess.id }).catch((e) => e),
    ).toMatchObject({ status: 409, code: "file.version_conflict" });

    // Viewer on prj_board sees editable=false and deletable=false on list and detail
    await api.addProjectMember({
      workspaceId,
      projectId: "prj_board",
      body: { userId: "user_sam", role: "viewer" },
    });
    server.signIn("user_sam");
    const samFiles = await api.listFiles({ workspaceId });
    expect(samFiles.find((f) => f.id === doc.id)?.deletable).toBe(false);
    expect(samFiles.find((f) => f.id === v1.id)?.deletable).toBe(false);
    const samDetail = await api.getFile({ workspaceId, fileId: v1.id });
    expect(samDetail.editable).toBe(false);
    expect(samDetail.deletable).toBe(false);
    expect(
      await api
        .createFile({
          workspaceId,
          body: {
            title: "Blocked",
            projectId: "prj_board",
            content: { kind: "document", markdown: "nope" },
          },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 403, code: "forbidden" });
  });

  test("enforces pre-dedupe comment array caps (10 files, 20 pageRefs) and 100-link cap with duplicate 200 and orphan pruning (S6)", async () => {
    const server = createFakeServer();
    const { api } = createClient({ fetch: server.fetch });
    const { workspaceId } = server.sample;

    const uploaded = await api.uploadFile({
      workspaceId,
      body: { file: { blob: new Blob(["ok"]), fileName: "ok.txt" } },
    });
    server.state.wikiPages.push(
      { id: "kp_a", workspaceId, slug: "a", title: "Page A", deletedAt: null, access: null },
      {
        id: "kp_priv_s6",
        workspaceId,
        slug: "priv-s6",
        title: "Private S6",
        deletedAt: null,
        access: { kind: "private", userIds: ["user_ada"] },
      },
    );
    server.state.bases.push({
      id: "db_s6",
      workspaceId,
      title: "Temp Base",
      pageId: null,
      sourceFileId: null,
    });
    server.state.baseRows.push({
      id: "row_s6",
      workspaceId,
      databaseId: "db_s6",
      tableId: "tbl_s6",
      title: "Temp Row",
    });

    const task = await api.createIssue({
      workspaceId,
      body: { title: "Limits test", projectId: "prj_firmware" },
    });

    // 11 attachedFileIds (even all duplicates of 1 valid file!) rejected BEFORE dedupe with 400
    expect(
      await api
        .createIssueComment({
          workspaceId,
          issueId: task.id,
          body: { text: "Too many files", attachedFileIds: Array.from({ length: 11 }, () => uploaded.id) },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 400, code: "invalid_request" });

    // 21 pageRefs (even all duplicates of 1 valid page!) rejected BEFORE dedupe with 400
    expect(
      await api
        .createIssueComment({
          workspaceId,
          issueId: task.id,
          body: {
            text: "Too many pages",
            pageRefs: Array.from({ length: 21 }, () => ({ pageId: "kp_a", title: "Page A" })),
          },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 400, code: "invalid_request" });

    // Fill 100 links: 1 base_row + 1 private wiki page + 98 URLs
    await api.createIssueLink({
      workspaceId,
      issueId: task.id,
      body: { targetKind: "base_row", targetId: "row_s6", targetMeta: { databaseId: "db_s6" } },
    });
    await api.createIssueLink({
      workspaceId,
      issueId: task.id,
      body: { targetKind: "wiki_page", targetId: "kp_priv_s6" },
    });
    for (let i = 0; i < 98; i++) {
      await api.createIssueLink({
        workspaceId,
        issueId: task.id,
        body: { targetKind: "url", url: `https://vanr.dev/item/${i}` },
      });
    }

    // At 100 links: duplicate returns HTTP 200; new URL returns 409 issue.too_many_links
    const dupRes = await server.fetch(`/api/v1/workspaces/${workspaceId}/issues/${task.id}/links`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetKind: "url", url: "https://vanr.dev/item/0" }),
    });
    expect(dupRes.status).toBe(200);

    expect(
      await api
        .createIssueLink({
          workspaceId,
          issueId: task.id,
          body: { targetKind: "url", url: "https://vanr.dev/item/101" },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 409, code: "issue.too_many_links" });

    // Permanently deleting db_s6 frees 1 slot -> new URL succeeds with 201 (while private wiki page stays preserved!)
    server.state.bases = server.state.bases.filter((b) => b.id !== "db_s6");
    server.state.baseRows = server.state.baseRows.filter((r) => r.databaseId !== "db_s6");
    const afterPruneRes = await server.fetch(`/api/v1/workspaces/${workspaceId}/issues/${task.id}/links`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetKind: "url", url: "https://vanr.dev/item/101" }),
    });
    expect(afterPruneRes.status).toBe(201);
    // Back at 100 links (private page NOT pruned), so 102nd fails with 409
    expect(
      await api
        .createIssueLink({
          workspaceId,
          issueId: task.id,
          body: { targetKind: "url", url: "https://vanr.dev/item/102" },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 409, code: "issue.too_many_links" });
  });

  test("rejects blank or oversized projectId on createFile and createFileUpload (S8) and enforces persisted upload expiry (S9)", async () => {
    let nowMs = Date.parse("2026-11-02T09:00:00.000Z");
    const server = createFakeServer({ now: () => new Date(nowMs) });
    const { api } = createClient({ fetch: server.fetch });
    const { workspaceId } = server.sample;

    // S8: blank or >64-char projectId rejected with 400 invalid_request before converting to null
    for (const badProjectId of ["", "   ", "p".repeat(65)]) {
      expect(
        await api
          .createFile({
            workspaceId,
            body: {
              title: "Blank Project",
              projectId: badProjectId,
              content: { kind: "document", markdown: "x" },
            },
          })
          .catch((e) => e),
      ).toMatchObject({ status: 400, code: "invalid_request" });
      expect(
        await api
          .createFileUpload({
            workspaceId,
            body: { fileName: "blank.bin", size: 4, projectId: badProjectId },
          })
          .catch((e) => e),
      ).toMatchObject({ status: 400, code: "invalid_request" });
    }

    const existing = await api.uploadFile({
      workspaceId,
      body: { file: { blob: new Blob(["init"]), fileName: "init.bin" } },
    });
    expect(
      await api
        .createFileUpload({
          workspaceId,
          body: { fileName: "v2.bin", size: 4, fileId: existing.id, projectId: "   " },
        })
        .catch((e) => e),
    ).toMatchObject({ status: 400, code: "invalid_request" });

    // S9: expiresAt persists across GET (never renewed on GET) and expires after 25h without parts (404 on GET & complete)
    const zeroSess = await api.createFileUpload({
      workspaceId,
      body: { fileName: "expire-me.bin", size: 0 },
    });
    const initialExpires = zeroSess.expiresAt;
    expect(Date.parse(initialExpires)).toBe(nowMs + 24 * 60 * 60_000);

    // Advance 2h: GET returns the exact persisted expiresAt (does NOT renew)
    nowMs += 2 * 60 * 60_000;
    const afterGet = await api.getFileUpload({ workspaceId, uploadId: zeroSess.id });
    expect(afterGet.expiresAt).toBe(initialExpires);

    // Advance another 23h (25h total without parts): GET, PUT and complete all return 404
    nowMs += 23 * 60 * 60_000;
    expect(await api.getFileUpload({ workspaceId, uploadId: zeroSess.id }).catch((e) => e)).toMatchObject({
      status: 404,
      code: "not_found",
    });
    expect(
      await api
        .replaceFileUpload({
          workspaceId,
          uploadId: zeroSess.id,
          query: { offset: 0 },
          body: new Blob([]),
        })
        .catch((e) => e),
    ).toMatchObject({ status: 404, code: "not_found" });
    expect(
      await api.completeFileUpload({ workspaceId, uploadId: zeroSess.id }).catch((e) => e),
    ).toMatchObject({ status: 404, code: "not_found" });

    // Accepting a part renews expiresAt so completing >24h after creation (but <24h after the part) succeeds
    const renewedSess = await api.createFileUpload({
      workspaceId,
      body: { fileName: "renew.bin", size: 4 },
    });
    nowMs += 12 * 60 * 60_000;
    const afterPart1 = await api.replaceFileUpload({
      workspaceId,
      uploadId: renewedSess.id,
      query: { offset: 0 },
      body: new Blob([new Uint8Array([1, 2])]),
    });
    const renewedExpires = afterPart1.expiresAt;
    expect(Date.parse(renewedExpires)).toBe(nowMs + 24 * 60 * 60_000);

    // Advance 20h (32h after creation, 20h after part 1): GET keeps renewedExpires, part 2 + complete succeed
    nowMs += 20 * 60 * 60_000;
    expect((await api.getFileUpload({ workspaceId, uploadId: renewedSess.id })).expiresAt).toBe(
      renewedExpires,
    );
    await api.replaceFileUpload({
      workspaceId,
      uploadId: renewedSess.id,
      query: { offset: 2 },
      body: new Blob([new Uint8Array([3, 4])]),
    });
    const completed = await api.completeFileUpload({ workspaceId, uploadId: renewedSess.id });
    expect(completed.version).toBe(1);

    // Rejected parts (0 bytes -> 400 upload.empty_part; >remaining -> 413 upload.part_too_large) must NOT renew expiresAt
    const emptyPartSess = await api.createFileUpload({
      workspaceId,
      body: { fileName: "empty-part.bin", size: 4 },
    });
    const oversizePartSess = await api.createFileUpload({
      workspaceId,
      body: { fileName: "oversize-part.bin", size: 4 },
    });
    const emptyInitialExpires = emptyPartSess.expiresAt;
    const oversizeInitialExpires = oversizePartSess.expiresAt;

    nowMs += 23 * 60 * 60_000;
    expect(
      await api
        .replaceFileUpload({
          workspaceId,
          uploadId: emptyPartSess.id,
          query: { offset: 0 },
          body: new Blob([]),
        })
        .catch((e) => e),
    ).toMatchObject({ status: 400, code: "upload.empty_part" });
    expect(
      await api
        .replaceFileUpload({
          workspaceId,
          uploadId: oversizePartSess.id,
          query: { offset: 0 },
          body: new Blob([new Uint8Array([1, 2, 3, 4, 5])]),
        })
        .catch((e) => e),
    ).toMatchObject({ status: 413, code: "upload.part_too_large" });

    // Both sessions still have original offset=0 and original expiresAt at hour 23
    expect(await api.getFileUpload({ workspaceId, uploadId: emptyPartSess.id })).toMatchObject({
      offset: 0,
      expiresAt: emptyInitialExpires,
    });
    expect(await api.getFileUpload({ workspaceId, uploadId: oversizePartSess.id })).toMatchObject({
      offset: 0,
      expiresAt: oversizeInitialExpires,
    });

    // At hour 25 (2h later), both sessions have expired and return 404 on GET and complete
    nowMs += 2 * 60 * 60_000;
    for (const id of [emptyPartSess.id, oversizePartSess.id]) {
      expect(await api.getFileUpload({ workspaceId, uploadId: id }).catch((e) => e)).toMatchObject({
        status: 404,
        code: "not_found",
      });
      expect(await api.completeFileUpload({ workspaceId, uploadId: id }).catch((e) => e)).toMatchObject({
        status: 404,
        code: "not_found",
      });
    }
  });

  test("my-work, atomic bulk updates, templates, and project-scoped issue views work against the fake server", async () => {
    const { api, workspaceId, server } = setup();

    // Seeded templates include both a project template and a task template.
    const seededTemplates = await api.listWorkTemplates({ workspaceId });
    expect(seededTemplates.map((t) => t.kind).sort()).toEqual(["project", "task"]);

    // Apply project template -> creates project + custom statuses + starter tasks + subtasks + checklists.
    const projectTpl = seededTemplates.find((t) => t.kind === "project");
    const taskTpl = seededTemplates.find((t) => t.kind === "task");
    if (!projectTpl || !taskTpl) throw new Error("Expected seeded project and task templates");

    const appliedProject = await api.applyWorkTemplate({
      workspaceId,
      templateId: projectTpl.id,
      body: { name: "Q1 Release", visibility: "workspace" },
    });
    expect(appliedProject.projectId).toBeTruthy();
    const createdProj = await api.getProject({
      workspaceId,
      projectId: appliedProject.projectId as string,
    });
    expect(createdProj.name).toBe("Q1 Release");
    expect(createdProj.statuses?.map((s) => s.name)).toEqual([
      "Planning",
      "Building",
      "Review",
      "Launched",
      "Dropped",
    ]);
    const projIssues = await api.listIssues({
      workspaceId,
      query: { projectId: createdProj.id },
    });
    const scopeTask = projIssues.find((i) => i.title === "Confirm launch scope");
    expect(scopeTask?.subIssues).toHaveLength(2);
    expect(await api.listIssueChecklists({ workspaceId, issueId: scopeTask?.id ?? "" })).toHaveLength(1);

    // Apply task template into the new project.
    const appliedTask = await api.applyWorkTemplate({
      workspaceId,
      templateId: taskTpl.id,
      body: { projectId: createdProj.id, name: "Fix sensor drift" },
    });
    expect(appliedTask.issueId).toBeTruthy();
    const appliedChecklists = await api.listIssueChecklists({
      workspaceId,
      issueId: appliedTask.issueId as string,
    });
    expect(appliedChecklists[0]?.items.map((x) => x.title)).toEqual([
      "Confirm root cause",
      "Verify fix on staging",
    ]);

    // My Work buckets (overdue, today, upcoming, noDate) + ACL exclusion.
    const tOver = await api.createIssue({
      workspaceId,
      body: {
        title: "Past due",
        projectId: "prj_firmware",
        assignee: { type: "person", id: "user_ada" },
        dueDate: "2026-11-01",
      },
    });
    const tToday = await api.createIssue({
      workspaceId,
      body: {
        title: "Due today",
        projectId: "prj_firmware",
        assignee: { type: "person", id: "user_ada" },
        dueDate: "2026-11-03",
      },
    });
    const tUpcoming = await api.createIssue({
      workspaceId,
      body: {
        title: "Next week",
        projectId: "prj_firmware",
        assignee: { type: "person", id: "user_ada" },
        dueDate: "2026-11-10",
      },
    });
    const tNoDate = await api.createIssue({
      workspaceId,
      body: {
        title: "Backlog",
        projectId: "prj_board",
        assignee: { type: "person", id: "user_ada" },
      },
    });
    const myWork = await api.getMyWork({ workspaceId, query: { today: "2026-11-03" } });
    expect(myWork.overdue.map((i) => i.id)).toEqual([tOver.id]);
    expect(myWork.today.map((i) => i.id)).toEqual([tToday.id]);
    expect(myWork.upcoming.map((i) => i.id)).toEqual([tUpcoming.id]);
    expect(myWork.noDate.map((i) => i.id)).toEqual([tNoDate.id]);

    // Bulk update succeeds atomically, and rolls back completely when one ID is invisible to Sam.
    const bulkRes = await api.bulkUpdateIssues({
      workspaceId,
      body: {
        issueIds: [tOver.id, tToday.id],
        priority: "urgent",
        labelsAdd: ["sprint-1"],
      },
    });
    expect(bulkRes.updatedIds).toEqual([tOver.id, tToday.id]);
    expect((await api.getIssueBySeq({ workspaceId, issueSeq: String(tOver.number) })).priority).toBe(
      "urgent",
    );

    server.signIn("user_sam");
    const bulkHiddenErr = await api
      .bulkUpdateIssues({
        workspaceId,
        body: { issueIds: [tOver.id, tNoDate.id], priority: "low" },
      })
      .catch((e) => e);
    expect(bulkHiddenErr).toMatchObject({ status: 404, code: "not_found" });
    // tOver stayed urgent (atomic rollback).
    expect((await api.getIssueBySeq({ workspaceId, issueSeq: String(tOver.number) })).priority).toBe(
      "urgent",
    );

    // Project-scoped layout-only saved views (no filter predicates required) + ACL.
    server.signIn("user_ada");
    const privView = await api.createIssueView({
      workspaceId,
      body: {
        name: "Board by priority",
        projectId: "prj_board",
        viewType: "board",
        groupBy: "priority",
        sortBy: [{ key: "dueDate", dir: "asc" }],
        columns: ["title", "priority", "dueDate"],
        shared: true,
      },
    });
    expect(privView.projectId).toBe("prj_board");
    expect(privView.filter).toEqual({ match: "all", rules: [] });
    expect(privView.viewType).toBe("board");

    server.signIn("user_sam");
    expect(await api.listIssueViews({ workspaceId })).toEqual([]);
    expect(
      await api.listIssueViews({ workspaceId, query: { projectId: "prj_board" } }).catch((e) => e),
    ).toMatchObject({ status: 404, code: "not_found" });

    // S8: bulk auto-delegation sets delegate + assignee atomically and rolls back completely on error.
    server.signIn("user_ada");
    const createdInProg = createdProj.statuses?.find((s) => s.stage === "in_progress");
    if (!createdInProg) throw new Error("Expected in_progress status");
    await api.updateProjectStatus({
      workspaceId,
      projectId: createdProj.id,
      statusId: createdInProg.id,
      body: { agentId: "agt_fake_auto" },
    });
    const autoA = await api.createIssue({
      workspaceId,
      body: { title: "Auto bulk A", projectId: createdProj.id },
    });
    const autoB = await api.createIssue({
      workspaceId,
      body: { title: "Auto bulk B", projectId: createdProj.id },
    });
    const autoFail = await api
      .bulkUpdateIssues({
        workspaceId,
        body: { issueIds: [autoA.id, "iss_missing_id"], columnId: createdInProg.id },
      })
      .catch((e) => e);
    expect(autoFail).toMatchObject({ status: 404, code: "not_found" });
    const autoAAfterFail = await api.getIssueBySeq({ workspaceId, issueSeq: String(autoA.number) });
    expect(autoAAfterFail.delegate).toBeNull();
    expect(autoAAfterFail.assignee).toBeNull();

    await api.bulkUpdateIssues({
      workspaceId,
      body: { issueIds: [autoA.id, autoB.id], columnId: createdInProg.id },
    });
    const autoAAfterOk = await api.getIssueBySeq({ workspaceId, issueSeq: String(autoA.number) });
    const autoBAfterOk = await api.getIssueBySeq({ workspaceId, issueSeq: String(autoB.number) });
    expect(autoAAfterOk.delegate).toEqual({ type: "agent", id: "agt_fake_auto" });
    expect(autoAAfterOk.assignee).toEqual({ type: "person", id: "user_ada" });
    expect(autoBAfterOk.delegate).toEqual({ type: "agent", id: "agt_fake_auto" });
    expect(autoBAfterOk.assignee).toEqual({ type: "person", id: "user_ada" });

    // S9 + S6: invalid template PATCH (including malformed inner task fields) rejects with 400 and
    // preserves the original template intact so subsequent listWorkTemplates decodes cleanly.
    const originalTaskName = taskTpl.name;
    const badTplPatch = await api
      .updateWorkTemplate({
        workspaceId,
        templateId: taskTpl.id,
        body: { name: "Unexpected", payload: {} },
      })
      .catch((e) => e);
    expect(badTplPatch).toMatchObject({ status: 400, code: "invalid_request" });

    const rawEmptyTaskRes = await server.fetch(
      `/api/v1/workspaces/${workspaceId}/work-templates/${taskTpl.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Unexpected", payload: { task: {} } }),
      },
    );
    expect(rawEmptyTaskRes.status).toBe(400);

    const patchWithKind = await api
      .updateWorkTemplate({
        workspaceId,
        templateId: taskTpl.id,
        body: {
          kind: "task",
          name: "Unexpected",
          payload: { task: { title: "OK" } },
        } as unknown as Parameters<typeof api.updateWorkTemplate>[0]["body"],
      })
      .catch((e) => e);
    expect(patchWithKind).toMatchObject({ status: 400, code: "invalid_request" });

    const createWithExtraKey = await api
      .createWorkTemplate({
        workspaceId,
        body: {
          kind: "task",
          name: "Extra key tpl",
          extra: true,
          payload: { task: { title: "OK" } },
        } as unknown as Parameters<typeof api.createWorkTemplate>[0]["body"],
      })
      .catch((e) => e);
    expect(createWithExtraKey).toMatchObject({ status: 400, code: "invalid_request" });

    const createLongProjectId = await api
      .createWorkTemplate({
        workspaceId,
        body: {
          kind: "task",
          name: "Long project id",
          projectId: "p".repeat(65),
          payload: { task: { title: "OK" } },
        },
      })
      .catch((e) => e);
    expect(createLongProjectId).toMatchObject({ status: 400, code: "invalid_request" });

    const blankTitlePatch = await api
      .updateWorkTemplate({
        workspaceId,
        templateId: taskTpl.id,
        body: { name: "Unexpected", payload: { task: { title: "   " } } },
      })
      .catch((e) => e);
    expect(blankTitlePatch).toMatchObject({ status: 400, code: "invalid_request" });

    const badChecklistPatch = await api
      .updateWorkTemplate({
        workspaceId,
        templateId: taskTpl.id,
        body: {
          name: "Unexpected",
          payload: { task: { title: "Valid", checklists: [{ title: "  ", items: ["step"] }] } },
        },
      })
      .catch((e) => e);
    expect(badChecklistPatch).toMatchObject({ status: 400, code: "invalid_request" });

    const blankTitleCreate = await api
      .createWorkTemplate({
        workspaceId,
        body: { kind: "task", name: "Blank task tpl", payload: { task: { title: "   " } } },
      })
      .catch((e) => e);
    expect(blankTitleCreate).toMatchObject({ status: 400, code: "invalid_request" });

    const templatesAfterBadPatch = await api.listWorkTemplates({ workspaceId });
    expect(templatesAfterBadPatch.find((t) => t.id === taskTpl.id)?.name).toBe(originalTaskName);

    const badStageTpl = await api
      .createWorkTemplate({
        workspaceId,
        body: {
          kind: "project",
          name: "Incomplete stages",
          payload: { statuses: [{ name: "Done only", stage: "done" }] },
        },
      })
      .catch((e) => e);
    expect(badStageTpl).toMatchObject({ status: 400, code: "invalid_request" });

    // S10: GET /calendar dueItems interval overlap, closed/archived exclusion, fields, and private ACL.
    const calLeftOverlap = await api.createIssue({
      workspaceId,
      body: {
        title: "Left overlap",
        projectId: "prj_firmware",
        priority: "high",
        startDate: "2026-11-05",
        dueDate: "2026-11-12",
      },
    });
    const calRightOverlap = await api.createIssue({
      workspaceId,
      body: {
        title: "Right overlap",
        projectId: "prj_firmware",
        priority: "medium",
        startDate: "2026-11-14",
        dueDate: "2026-11-20",
      },
    });
    const calSpanning = await api.createIssue({
      workspaceId,
      body: {
        title: "Full span",
        projectId: "prj_firmware",
        priority: "urgent",
        startDate: "2026-11-01",
        dueDate: "2026-11-25",
      },
    });
    const calPrivate = await api.createIssue({
      workspaceId,
      body: {
        title: "Private due",
        projectId: "prj_board",
        priority: "low",
        startDate: "2026-11-11",
        dueDate: "2026-11-13",
      },
    });
    const firmwareDone = (await api.getProject({ workspaceId, projectId: "prj_firmware" })).statuses?.find(
      (s) => s.stage === "done",
    );
    const calClosed = await api.createIssue({
      workspaceId,
      body: {
        title: "Closed due",
        projectId: "prj_firmware",
        columnId: firmwareDone?.id,
        dueDate: "2026-11-12",
      },
    });
    const calArchived = await api.createIssue({
      workspaceId,
      body: { title: "Archived due", projectId: "prj_firmware", dueDate: "2026-11-12" },
    });
    await api.updateIssue({ workspaceId, issueId: calArchived.id, body: { archived: true } });

    const adaCal = await api.getCalendar({
      workspaceId,
      query: { from: "2026-11-10T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" },
    });
    const adaDueIds = adaCal.dueItems.map((d) => d.issueId);
    expect(adaDueIds).toContain(calLeftOverlap.id);
    expect(adaDueIds).toContain(calRightOverlap.id);
    expect(adaDueIds).toContain(calSpanning.id);
    expect(adaDueIds).toContain(calPrivate.id);
    expect(adaDueIds).not.toContain(calClosed.id);
    expect(adaDueIds).not.toContain(calArchived.id);
    expect(adaDueIds).not.toContain(tOver.id);
    expect(adaCal.dueItems.find((d) => d.issueId === calLeftOverlap.id)).toMatchObject({
      startDate: "2026-11-05",
      date: "2026-11-12",
      projectId: "prj_firmware",
      priority: "high",
    });

    server.signIn("user_sam");
    const samCal = await api.getCalendar({
      workspaceId,
      query: { from: "2026-11-10T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" },
    });
    expect(samCal.dueItems.map((d) => d.issueId)).toContain(calLeftOverlap.id);
    expect(samCal.dueItems.map((d) => d.issueId)).not.toContain(calPrivate.id);

    // S13: GET /calendar requires ISO datetimes with timezone offset and enforces to > from within 400 days.
    const calOffsetOk = await api.getCalendar({
      workspaceId,
      query: { from: "2026-11-10T00:00:00-03:00", to: "2026-11-15T23:59:59-03:00" },
    });
    expect(calOffsetOk.dueItems.map((d) => d.issueId)).toContain(calLeftOverlap.id);

    const calLongFractionOk = await api.getCalendar({
      workspaceId,
      query: { from: "2025-12-31T21:00:00.1234567890Z", to: "2026-01-01T00:00:00Z" },
    });
    expect(Array.isArray(calLongFractionOk.dueItems)).toBe(true);

    const calMissingOffset = await api
      .getCalendar({
        workspaceId,
        query: { from: "2026-11-10T00:00:00", to: "2026-11-15T23:59:59Z" },
      })
      .catch((e) => e);
    expect(calMissingOffset).toMatchObject({ status: 400, code: "invalid_request" });

    const calDateOnly = await api
      .getCalendar({
        workspaceId,
        query: { from: "2026-11-10", to: "2026-11-15" },
      })
      .catch((e) => e);
    expect(calDateOnly).toMatchObject({ status: 400, code: "invalid_request" });

    const calInverted = await api
      .getCalendar({
        workspaceId,
        query: { from: "2026-11-10T00:00:00Z", to: "2026-10-15T00:00:00Z" },
      })
      .catch((e) => e);
    expect(calInverted).toMatchObject({ status: 400, code: "calendar.range" });

    const calEqual = await api
      .getCalendar({
        workspaceId,
        query: { from: "2026-11-10T00:00:00Z", to: "2026-11-10T00:00:00Z" },
      })
      .catch((e) => e);
    expect(calEqual).toMatchObject({ status: 400, code: "calendar.range" });

    const calTooWide = await api
      .getCalendar({
        workspaceId,
        query: { from: "2026-01-01T00:00:00Z", to: "2027-03-01T00:00:00Z" },
      })
      .catch((e) => e);
    expect(calTooWide).toMatchObject({ status: 400, code: "calendar.range" });
  });
});
