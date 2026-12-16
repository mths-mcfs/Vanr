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

    // Task comment with public + private attachments and public + private pageRefs
    const task = await api.createIssue({
      workspaceId,
      body: { title: "Review docs", projectId: "prj_firmware" },
    });
    const comment = await api.createIssueComment({
      workspaceId,
      issueId: task.id,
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
});
