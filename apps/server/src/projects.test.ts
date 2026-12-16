// HTTP + DB integration tests for Projects, Project Members, Custom Statuses, audience-filtered realtime,
// and search-index cleanup on visibility restriction.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Project, ProjectMember, ProjectStatus } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { holdNextIndexWrite, SERVER_TEST_MS, signedIn, startTestServer } from "../test/harness";
import { memberOf, type Person, seedChannel, seedWorkspace } from "../test/seed";
import { createFile } from "./drive";
import { columnsOf } from "./issues";
import { reindex } from "./search-index";
import type { RunningServer } from "./server";

const { issues, searchChunks, sectors, sectorMembers } = schema;

let server: RunningServer;
let owner: Person;
let ana: Person;
let caio: Person;
let bia: Person;
let outsider: Person;
let workspaceId: string;
let activeSectorId: string;
let archivedSectorId: string;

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

let issueSeq = 1000;

async function seedIssueInProject(opts: {
  projectId: string;
  columnId: string;
  title: string;
  channelId?: string | null;
  archivedAt?: Date | null;
  completedAt?: Date | null;
  boardPosition?: number;
}) {
  const id = newId("iss");
  const at = new Date("2026-11-01T10:00:00.000Z");
  await server.deps.db.insert(issues).values({
    id,
    workspaceId,
    number: ++issueSeq,
    title: opts.title,
    description: `Secret body for ${opts.title}`,
    columnId: opts.columnId,
    boardPosition: opts.boardPosition ?? 0,
    projectId: opts.projectId,
    channelId: opts.channelId ?? null,
    archivedAt: opts.archivedAt ?? null,
    completedAt: opts.completedAt ?? null,
    createdBy: { type: "person", id: ana.user.id },
    createdAt: at,
    updatedAt: at,
  });
  return id;
}

beforeAll(async () => {
  server = await startTestServer();
  owner = await signedIn(server, "Owner", "owner@projects.test");
  const seeded = await seedWorkspace(server, owner, "Projects Corp");
  workspaceId = seeded.workspaceId;
  ana = await memberOf(server, workspaceId, "Ana", "ana@projects.test", "member");
  caio = await memberOf(server, workspaceId, "Caio", "caio@projects.test", "member");
  bia = await memberOf(server, workspaceId, "Bia", "bia@projects.test", "member");
  outsider = await signedIn(server, "Outsider", "outsider@other.test");
  await seedWorkspace(server, outsider, "Other Corp");

  activeSectorId = newId("sec");
  archivedSectorId = newId("sec");
  await server.deps.db.insert(sectors).values([
    {
      id: activeSectorId,
      workspaceId,
      name: "Operations",
      slug: "operations",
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
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
});

describe("Projects CRUD, D1 defaults, visibility and counts", () => {
  test("D1 defaults: sectorId -> sector, no sector -> workspace, 5 seeded statuses, sector validation", async () => {
    // sector visibility without sectorId -> 400
    const badSector = await api(
      ana,
      "/projects",
      jsonInit("POST", { name: "No sector", visibility: "sector" }),
    );
    expect(badSector.status).toBe(400);

    // Non-member of sector cannot attach project to it -> 404
    const nonMemberSector = await api(
      bia,
      "/projects",
      jsonInit("POST", { name: "Snooping", sectorId: activeSectorId }),
    );
    expect(nonMemberSector.status).toBe(404);

    // Archived sector -> 409 sector.archived
    const archRes = await api(
      ana,
      "/projects",
      jsonInit("POST", { name: "Archived", sectorId: archivedSectorId }),
    );
    expect(archRes.status).toBe(409);

    // D1 with sectorId -> defaults to `sector`
    const secCreate = await api(
      ana,
      "/projects",
      jsonInit("POST", { name: "Ops Alpha", sectorId: activeSectorId }),
    );
    expect(secCreate.status).toBe(201);
    const secBody = await readJson<{ project: Project; statuses: ProjectStatus[] }>(secCreate);
    expect(secBody.project.visibility).toBe("sector");
    expect(secBody.project.sectorId).toBe(activeSectorId);
    expect(secBody.statuses).toHaveLength(5);
    expect(secBody.statuses.map((s) => s.stage)).toEqual([
      "todo",
      "in_progress",
      "reviewing",
      "done",
      "canceled",
    ]);
    expect(secBody.statuses.every((s) => s.projectId === secBody.project.id && s.color !== null)).toBe(true);

    // D1 without sectorId -> defaults to `workspace`
    const wsCreate = await api(ana, "/projects", jsonInit("POST", { name: "Public Launch", color: "teal" }));
    expect(wsCreate.status).toBe(201);
    const wsBody = await readJson<{ project: Project; statuses: ProjectStatus[] }>(wsCreate);
    expect(wsBody.project.visibility).toBe("workspace");
    expect(wsBody.project.sectorId).toBeNull();
    expect(wsBody.project.color).toBe("teal");
    expect(wsBody.statuses).toHaveLength(5);

    // Bia (not in activeSector) sees Public Launch, NOT Ops Alpha (404 on direct GET)
    const biaList = await readJson<{ projects: Project[] }>(await api(bia, "/projects"));
    expect(biaList.projects.map((p) => p.id)).toContain(wsBody.project.id);
    expect(biaList.projects.map((p) => p.id)).not.toContain(secBody.project.id);
    expect((await api(bia, `/projects/${secBody.project.id}`)).status).toBe(404);

    // Caio (member of activeSector) sees both; filtering by sectorId narrows to Ops Alpha
    const caioSectorList = await readJson<{ projects: Project[] }>(
      await api(caio, `/projects?sectorId=${activeSectorId}`),
    );
    expect(caioSectorList.projects.map((p) => p.id)).toEqual([secBody.project.id]);
  });

  test("openIssueCount counts only open, non-archived issues visible to the caller", async () => {
    const createRes = await api(ana, "/projects", jsonInit("POST", { name: "Counted Project" }));
    expect(createRes.status).toBe(201);
    const { project, statuses } = await readJson<{ project: Project; statuses: ProjectStatus[] }>(createRes);
    const todoId = must(
      statuses.find((s) => s.stage === "todo"),
      "todo status",
    ).id;
    const doneId = must(
      statuses.find((s) => s.stage === "done"),
      "done status",
    ).id;
    const canceledId = must(
      statuses.find((s) => s.stage === "canceled"),
      "canceled status",
    ).id;

    // Private channel that Ana sees, Bia does NOT
    const privChId = await seedChannel(server, workspaceId, {
      name: "secret-proj-ch",
      visibility: "private",
      members: [ana],
    });

    await seedIssueInProject({ projectId: project.id, columnId: todoId, title: "Open visible" });
    await seedIssueInProject({
      projectId: project.id,
      columnId: todoId,
      title: "Open in private channel",
      channelId: privChId,
    });
    await seedIssueInProject({
      projectId: project.id,
      columnId: todoId,
      title: "Archived open",
      archivedAt: new Date("2026-11-02T00:00:00.000Z"),
    });
    await seedIssueInProject({ projectId: project.id, columnId: doneId, title: "Done task" });
    await seedIssueInProject({ projectId: project.id, columnId: canceledId, title: "Canceled task" });

    // Ana sees 2 open issues (Open visible + Open in private channel)
    const anaDetail = await readJson<{ project: Project }>(await api(ana, `/projects/${project.id}`));
    expect(anaDetail.project.openIssueCount).toBe(2);

    // Bia sees only 1 open issue (Open visible)
    const biaList = await readJson<{ projects: Project[] }>(await api(bia, "/projects"));
    expect(biaList.projects.find((p) => p.id === project.id)?.openIssueCount).toBe(1);
  });

  test("archiving hides by default and includeArchived=true restores it; DELETE rejects 409 when items exist", async () => {
    const createRes = await api(ana, "/projects", jsonInit("POST", { name: "Disposable Project" }));
    const { project, statuses } = await readJson<{ project: Project; statuses: ProjectStatus[] }>(createRes);

    // Archive via PATCH
    const archRes = await api(ana, `/projects/${project.id}`, jsonInit("PATCH", { archived: true }));
    expect(archRes.status).toBe(200);
    expect((await readJson<{ project: Project }>(archRes)).project.archivedAt).not.toBeNull();

    const defaultList = await readJson<{ projects: Project[] }>(await api(ana, "/projects"));
    expect(defaultList.projects.some((p) => p.id === project.id)).toBe(false);

    const withArch = await readJson<{ projects: Project[] }>(
      await api(ana, "/projects?includeArchived=true"),
    );
    expect(withArch.projects.some((p) => p.id === project.id)).toBe(true);

    // Unarchive
    const unarch = await api(ana, `/projects/${project.id}`, jsonInit("PATCH", { archived: false }));
    expect(unarch.status).toBe(200);
    expect((await readJson<{ project: Project }>(unarch)).project.archivedAt).toBeNull();

    // Link an issue -> DELETE returns 409 project.has_items
    const issId = await seedIssueInProject({
      projectId: project.id,
      columnId: must(statuses[0], "first status").id,
      title: "Blocker task",
    });
    const delWithIssue = await api(ana, `/projects/${project.id}`, { method: "DELETE" });
    expect(delWithIssue.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(delWithIssue)).error.code).toBe("project.has_items");

    // Remove issue, link a file -> DELETE still returns 409 project.has_items
    await server.deps.db.delete(issues).where(eq(issues.id, issId));
    const { row: file } = await createFile(server.deps, {
      workspaceId,
      title: "Blueprint",
      content: { kind: "document", markdown: "spec" },
      projectId: project.id,
      author: { type: "person", id: ana.user.id },
    });
    const delWithFile = await api(ana, `/projects/${project.id}`, { method: "DELETE" });
    expect(delWithFile.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(delWithFile)).error.code).toBe("project.has_items");

    // Remove file -> DELETE succeeds 204
    await server.deps.db.delete(schema.files).where(eq(schema.files.id, file.id));
    const delOk = await api(ana, `/projects/${project.id}`, { method: "DELETE" });
    expect(delOk.status).toBe(204);
    expect((await api(ana, `/projects/${project.id}`)).status).toBe(404);
  });

  test("restricting workspace -> private purges search_chunks immediately and sends filtered realtime events", async () => {
    const createRes = await api(ana, "/projects", jsonInit("POST", { name: "Searchable Project" }));
    const { project, statuses } = await readJson<{ project: Project; statuses: ProjectStatus[] }>(createRes);

    const issueId = await seedIssueInProject({
      projectId: project.id,
      columnId: must(statuses[0], "first status").id,
      title: "Quasar milestone",
    });
    const { row: file } = await createFile(server.deps, {
      workspaceId,
      title: "Quasar architecture",
      content: { kind: "document", markdown: "Quasar design doc" },
      projectId: project.id,
      author: { type: "person", id: ana.user.id },
    });
    await reindex(server.deps, { kind: "issue", id: issueId });
    await reindex(server.deps, { kind: "file", id: file.id });

    const beforeIssueChunks = await server.deps.db
      .select({ id: searchChunks.id })
      .from(searchChunks)
      .where(and(eq(searchChunks.sourceKind, "issue"), eq(searchChunks.sourceId, issueId)));
    const beforeFileChunks = await server.deps.db
      .select({ id: searchChunks.id })
      .from(searchChunks)
      .where(and(eq(searchChunks.sourceKind, "file"), eq(searchChunks.sourceId, file.id)));
    expect(beforeIssueChunks.length).toBeGreaterThan(0);
    expect(beforeFileChunks.length).toBeGreaterThan(0);

    // Record realtime publications during restriction
    const published: { target: string; type: string; projectId?: string }[] = [];
    const off = server.deps.hub.onPublish((target, event) => {
      if (event.type === "project.updated" || event.type === "project.deleted") {
        published.push({ target, type: event.type, projectId: String(event.projectId ?? "") });
      }
    });

    const restrictRes = await api(
      ana,
      `/projects/${project.id}`,
      jsonInit("PATCH", { visibility: "private" }),
    );
    off();
    expect(restrictRes.status).toBe(200);

    // Search index must be empty immediately after commit
    const afterIssueChunks = await server.deps.db
      .select({ id: searchChunks.id })
      .from(searchChunks)
      .where(and(eq(searchChunks.sourceKind, "issue"), eq(searchChunks.sourceId, issueId)));
    const afterFileChunks = await server.deps.db
      .select({ id: searchChunks.id })
      .from(searchChunks)
      .where(and(eq(searchChunks.sourceKind, "file"), eq(searchChunks.sourceId, file.id)));
    expect(afterIssueChunks).toHaveLength(0);
    expect(afterFileChunks).toHaveLength(0);

    // Never broadcast toWorkspace when restricting to private; Bia/Caio get project.deleted, Ana/Owner get project.updated
    expect(published.some((e) => e.target.startsWith("workspace:"))).toBe(false);
    expect(published).toContainEqual({
      target: `user:${workspaceId}:${bia.user.id}`,
      type: "project.deleted",
      projectId: project.id,
    });
    expect(published).toContainEqual({
      target: `user:${workspaceId}:${ana.user.id}`,
      type: "project.updated",
      projectId: project.id,
    });
    expect(published).toContainEqual({
      target: `user:${workspaceId}:${owner.user.id}`,
      type: "project.updated",
      projectId: project.id,
    });

    // Ana kept manager membership and still accesses the project; Bia gets 404
    expect((await api(ana, `/projects/${project.id}`)).status).toBe(200);
    expect((await api(bia, `/projects/${project.id}`)).status).toBe(404);

    // Reopening to workspace reindexes tasks and files
    const reopenRes = await api(
      ana,
      `/projects/${project.id}`,
      jsonInit("PATCH", { visibility: "workspace" }),
    );
    expect(reopenRes.status).toBe(200);
    const reopenedIssueChunks = await server.deps.db
      .select({ id: searchChunks.id })
      .from(searchChunks)
      .where(and(eq(searchChunks.sourceKind, "issue"), eq(searchChunks.sourceId, issueId)));
    const reopenedFileChunks = await server.deps.db
      .select({ id: searchChunks.id })
      .from(searchChunks)
      .where(and(eq(searchChunks.sourceKind, "file"), eq(searchChunks.sourceId, file.id)));
    expect(reopenedIssueChunks.length).toBeGreaterThan(0);
    expect(reopenedFileChunks.length).toBeGreaterThan(0);
  });

  test("S1 + S2: reindex FOR SHARE serializes with private restriction and reopen publishes before reindexing", async () => {
    const createRes = await api(ana, "/projects", jsonInit("POST", { name: "Race Project" }));
    const { project, statuses } = await readJson<{ project: Project; statuses: ProjectStatus[] }>(createRes);
    const issueId = await seedIssueInProject({
      projectId: project.id,
      columnId: must(statuses[0], "first status").id,
      title: "Race issue",
    });
    const { row: file } = await createFile(server.deps, {
      workspaceId,
      title: "Race file",
      content: { kind: "document", markdown: "Race content" },
      projectId: project.id,
      author: { type: "person", id: ana.user.id },
    });
    const chunksFor = async (kind: "issue" | "file", id: string) =>
      (
        await server.deps.db
          .select({ id: searchChunks.id })
          .from(searchChunks)
          .where(and(eq(searchChunks.sourceKind, kind), eq(searchChunks.sourceId, id)))
      ).length;

    // S1: pause reindex for both issue and file while PATCH visibility -> private runs concurrently.
    for (const [kind, id] of [
      ["issue", issueId],
      ["file", file.id],
    ] as const) {
      await api(ana, `/projects/${project.id}`, jsonInit("PATCH", { visibility: "workspace" }));
      await reindex(server.deps, { kind, id });
      expect(await chunksFor(kind, id)).toBeGreaterThan(0);

      await holdNextIndexWrite(server, async ({ begun, release }) => {
        const writing = reindex(server.deps, { kind, id });
        await begun;
        const patchPromise = api(
          ana,
          `/projects/${project.id}`,
          jsonInit("PATCH", { visibility: "private" }),
        );
        await new Promise((r) => setTimeout(r, 25));
        release();
        const [, patchRes] = await Promise.all([writing, patchPromise]);
        expect(patchRes.status).toBe(200);
        expect(await chunksFor(kind, id)).toBe(0);
      });
    }

    // S2: reopen publishes workspace event immediately after commit, BEFORE awaiting reindexMany.
    const order: string[] = [];
    const off = server.deps.hub.onPublish((target, event) => {
      if (event.projectId !== project.id) return;
      if (target.startsWith("workspace:") && event.type === "project.updated")
        order.push("workspace:updated");
      if (target === `user:${workspaceId}:${bia.user.id}` && event.type === "project.deleted") {
        order.push("bia:deleted");
      }
    });
    await holdNextIndexWrite(server, async ({ begun, release }) => {
      const reopenPromise = api(
        ana,
        `/projects/${project.id}`,
        jsonInit("PATCH", { visibility: "workspace" }),
      );
      await begun;
      const restrictPromise = api(
        ana,
        `/projects/${project.id}`,
        jsonInit("PATCH", { visibility: "private" }),
      );
      await new Promise((r) => setTimeout(r, 25));
      release();
      const [reopenRes, restrictRes] = await Promise.all([reopenPromise, restrictPromise]);
      expect(reopenRes.status).toBe(200);
      expect(restrictRes.status).toBe(200);
    });
    off();
    expect(order).toEqual(["workspace:updated", "bia:deleted"]);
  });

  test("S4 + D5 + D6: editing private project keeps members intact, non-private rejects member writes (409), transition enrolls only actor", async () => {
    // S4: owner renaming a private project created by Ana must not enroll owner as manager
    const privRes = await api(
      ana,
      "/projects",
      jsonInit("POST", { name: "Private Original", visibility: "private" }),
    );
    const { project: priv } = await readJson<{ project: Project }>(privRes);
    const renameByOwner = await api(
      owner,
      `/projects/${priv.id}`,
      jsonInit("PATCH", { name: "Private Renamed" }),
    );
    expect(renameByOwner.status).toBe(200);
    const membersAfterRename = await readJson<{ members: ProjectMember[] }>(
      await api(owner, `/projects/${priv.id}/members`),
    );
    expect(membersAfterRename.members.map((m) => [m.userId, m.role])).toEqual([[ana.user.id, "manager"]]);
    expect(
      (await api(owner, `/projects/${priv.id}/members/${ana.user.id}`, jsonInit("PATCH", { role: "editor" })))
        .status,
    ).toBe(409);

    // D6: member mutations on workspace or sector projects return 409 project.not_private
    const secRes = await api(
      caio,
      "/projects",
      jsonInit("POST", { name: "Sector Owned By Caio", sectorId: activeSectorId }),
    );
    const { project: secProj } = await readJson<{ project: Project }>(secRes);
    const addOnSector = await api(
      ana,
      `/projects/${secProj.id}/members`,
      jsonInit("POST", { userId: bia.user.id, role: "manager" }),
    );
    expect(addOnSector.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(addOnSector)).error.code).toBe("project.not_private");

    // Seed a stale legacy row directly in DB to verify D6 wipe on transition
    await server.deps.db.insert(schema.projectMembers).values({
      workspaceId,
      projectId: secProj.id,
      userId: bia.user.id,
      role: "manager",
    });

    // D5 + D6: Ana (sector lead) converts Caio's sector project to private -> wipes stale Bia, enrolls ONLY Ana
    const toPrivate = await api(ana, `/projects/${secProj.id}`, jsonInit("PATCH", { visibility: "private" }));
    expect(toPrivate.status).toBe(200);
    const privMembers = await readJson<{ members: ProjectMember[] }>(
      await api(ana, `/projects/${secProj.id}/members`),
    );
    expect(privMembers.members.map((m) => [m.userId, m.role])).toEqual([[ana.user.id, "manager"]]);
    expect((await api(caio, `/projects/${secProj.id}`)).status).toBe(404);
    expect((await api(bia, `/projects/${secProj.id}`)).status).toBe(404);
  });
});

describe("Project members: D2 default role, last-manager guard, 403 viewer, audience realtime", () => {
  test("manages private project members safely with D2 default editor and filtered realtime", async () => {
    const createRes = await api(
      ana,
      "/projects",
      jsonInit("POST", { name: "Vault Project", visibility: "private" }),
    );
    expect(createRes.status).toBe(201);
    const { project } = await readJson<{ project: Project }>(createRes);

    // Creator auto-enrolled as manager
    const initialMembers = await readJson<{ members: ProjectMember[] }>(
      await api(ana, `/projects/${project.id}/members`),
    );
    expect(initialMembers.members).toHaveLength(1);
    expect(initialMembers.members[0]).toMatchObject({
      userId: ana.user.id,
      name: ana.user.name,
      role: "manager",
    });
    expect(initialMembers.members[0]?.handle).toBeTruthy();

    // Outsider from another workspace -> 404
    expect(
      (await api(ana, `/projects/${project.id}/members`, jsonInit("POST", { userId: outsider.user.id })))
        .status,
    ).toBe(404);

    // D2: adding Caio without role defaults to `editor`
    const addCaio = await api(
      ana,
      `/projects/${project.id}/members`,
      jsonInit("POST", { userId: caio.user.id }),
    );
    expect(addCaio.status).toBe(201);
    expect((await readJson<{ member: ProjectMember }>(addCaio)).member.role).toBe("editor");

    // Add Bia as `viewer`; viewer can view (200) but cannot mutate project/members/statuses (403)
    const addBia = await api(
      ana,
      `/projects/${project.id}/members`,
      jsonInit("POST", { userId: bia.user.id, role: "viewer" }),
    );
    expect(addBia.status).toBe(201);
    expect((await api(bia, `/projects/${project.id}`)).status).toBe(200);
    expect((await api(bia, `/projects/${project.id}`, jsonInit("PATCH", { name: "Hijack" }))).status).toBe(
      403,
    );
    expect(
      (
        await api(
          bia,
          `/projects/${project.id}/members/${caio.user.id}`,
          jsonInit("PATCH", { role: "viewer" }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await api(
          bia,
          `/projects/${project.id}/statuses`,
          jsonInit("POST", { name: "QA", stage: "reviewing" }),
        )
      ).status,
    ).toBe(403);

    // Last-manager guard: cannot demote or remove Ana while she is the only manager
    const demoteLast = await api(
      ana,
      `/projects/${project.id}/members/${ana.user.id}`,
      jsonInit("PATCH", { role: "editor" }),
    );
    expect(demoteLast.status).toBe(409);
    expect((await readJson<{ error: { code: string } }>(demoteLast)).error.code).toBe("project.last_manager");

    const removeLast = await api(ana, `/projects/${project.id}/members/${ana.user.id}`, { method: "DELETE" });
    expect(removeLast.status).toBe(409);

    // Promote Caio to manager -> now Ana can be demoted to editor
    const promoteCaio = await api(
      ana,
      `/projects/${project.id}/members/${caio.user.id}`,
      jsonInit("PATCH", { role: "manager" }),
    );
    expect(promoteCaio.status).toBe(200);
    const demoteAna = await api(
      caio,
      `/projects/${project.id}/members/${ana.user.id}`,
      jsonInit("PATCH", { role: "editor" }),
    );
    expect(demoteAna.status).toBe(200);

    // Remove Bia: emits project.deleted to Bia and project.updated to remaining audience, never toWorkspace
    const events: { target: string; type: string }[] = [];
    const off = server.deps.hub.onPublish((target, event) => {
      if (event.type === "project.updated" || event.type === "project.deleted") {
        events.push({ target, type: event.type });
      }
    });
    const rmBia = await api(caio, `/projects/${project.id}/members/${bia.user.id}`, { method: "DELETE" });
    off();
    expect(rmBia.status).toBe(204);
    expect(events.some((e) => e.target.startsWith("workspace:"))).toBe(false);
    expect(events).toContainEqual({ target: `user:${workspaceId}:${bia.user.id}`, type: "project.deleted" });
    expect(events).toContainEqual({ target: `user:${workspaceId}:${caio.user.id}`, type: "project.updated" });
    expect(events).toContainEqual({ target: `user:${workspaceId}:${ana.user.id}`, type: "project.updated" });
    expect(events).toContainEqual({
      target: `user:${workspaceId}:${owner.user.id}`,
      type: "project.updated",
    });

    // Bia immediately gets 404 after removal
    expect((await api(bia, `/projects/${project.id}`)).status).toBe(404);
  });
});

describe("Project custom statuses: CRUD, stage transitions, completedAt sync and moveTo isolation", () => {
  test("creates, renames, recolors, changes stage and deletes statuses with moveTo and completedAt sync", async () => {
    const p1 = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(ana, "/projects", jsonInit("POST", { name: "Workflow Project" })),
    );
    const p2 = await readJson<{ project: Project; statuses: ProjectStatus[] }>(
      await api(ana, "/projects", jsonInit("POST", { name: "Other Project" })),
    );
    const wsCols = await columnsOf(server.deps.db, workspaceId);
    const wsColId = must(wsCols[0], "workspace column").id;
    const p2ColId = must(p2.statuses[0], "other project status").id;

    const todoStatus = must(
      p1.statuses.find((s) => s.stage === "todo"),
      "todo status",
    );
    const doneStatus = must(
      p1.statuses.find((s) => s.stage === "done"),
      "done status",
    );

    // Create a second `todo` status ("Backlog") and a second `done` status ("Shipped")
    const createBacklog = await api(
      ana,
      `/projects/${p1.project.id}/statuses`,
      jsonInit("POST", { name: "Backlog", stage: "todo", color: "violet", afterId: todoStatus.id }),
    );
    expect(createBacklog.status).toBe(201);
    const backlogBody = await readJson<{ status: ProjectStatus; statuses: ProjectStatus[] }>(createBacklog);
    expect(backlogBody.status.name).toBe("Backlog");
    expect(backlogBody.status.color).toBe("violet");
    expect(backlogBody.statuses).toHaveLength(6);

    const createShipped = await api(
      ana,
      `/projects/${p1.project.id}/statuses`,
      jsonInit("POST", { name: "Shipped", stage: "done", color: "teal" }),
    );
    expect(createShipped.status).toBe(201);
    const shippedBody = await readJson<{ status: ProjectStatus; statuses: ProjectStatus[] }>(createShipped);

    // Rename & recolor Backlog
    const renameRes = await api(
      ana,
      `/projects/${p1.project.id}/statuses/${backlogBody.status.id}`,
      jsonInit("PATCH", { name: "Ready", color: "rose" }),
    );
    expect(renameRes.status).toBe(200);
    const renamed = await readJson<{ status: ProjectStatus }>(renameRes);
    expect(renamed.status).toMatchObject({ name: "Ready", color: "rose" });

    // Cross-project or workspace status ID -> 404
    expect(
      (await api(ana, `/projects/${p1.project.id}/statuses/${p2ColId}`, jsonInit("PATCH", { name: "X" })))
        .status,
    ).toBe(404);
    expect(
      (await api(ana, `/projects/${p1.project.id}/statuses/${wsColId}`, { method: "DELETE" })).status,
    ).toBe(404);

    // Cannot change stage of the only `reviewing` column -> 409
    const onlyReview = must(
      p1.statuses.find((s) => s.stage === "reviewing"),
      "reviewing status",
    );
    expect(
      (
        await api(
          ana,
          `/projects/${p1.project.id}/statuses/${onlyReview.id}`,
          jsonInit("PATCH", { stage: "todo" }),
        )
      ).status,
    ).toBe(409);

    // Seed an issue in "Ready" (`todo`) and move its status's stage to `done` -> sets completedAt
    const stageIssueId = await seedIssueInProject({
      projectId: p1.project.id,
      columnId: backlogBody.status.id,
      title: "Stage flip task",
    });
    const toDone = await api(
      ana,
      `/projects/${p1.project.id}/statuses/${backlogBody.status.id}`,
      jsonInit("PATCH", { stage: "done" }),
    );
    expect(toDone.status).toBe(200);
    const [afterToDone] = await server.deps.db.select().from(issues).where(eq(issues.id, stageIssueId));
    expect(afterToDone?.completedAt).not.toBeNull();

    // Flip it back to `in_progress` -> clears completedAt
    const backToWork = await api(
      ana,
      `/projects/${p1.project.id}/statuses/${backlogBody.status.id}`,
      jsonInit("PATCH", { stage: "in_progress" }),
    );
    expect(backToWork.status).toBe(200);
    const [afterBack] = await server.deps.db.select().from(issues).where(eq(issues.id, stageIssueId));
    expect(afterBack?.completedAt).toBeNull();

    // Cannot delete last column of a stage -> 409
    expect(
      (await api(ana, `/projects/${p1.project.id}/statuses/${onlyReview.id}`, { method: "DELETE" })).status,
    ).toBe(409);

    // Deleting column with issues without moveTo -> 400
    expect(
      (await api(ana, `/projects/${p1.project.id}/statuses/${backlogBody.status.id}`, { method: "DELETE" }))
        .status,
    ).toBe(400);

    // moveTo pointing to another project's status or workspace column -> 400
    expect(
      (
        await api(ana, `/projects/${p1.project.id}/statuses/${backlogBody.status.id}?moveTo=${p2ColId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(ana, `/projects/${p1.project.id}/statuses/${backlogBody.status.id}?moveTo=${wsColId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(400);

    // Delete `backlogBody.status` (`in_progress`) moving its task into `doneStatus` (`done`) -> sets completedAt!
    const existingDoneIssueId = await seedIssueInProject({
      projectId: p1.project.id,
      columnId: doneStatus.id,
      title: "Already done",
      boardPosition: 5,
      completedAt: new Date("2026-10-01T00:00:00.000Z"),
    });
    const delToDone = await api(
      ana,
      `/projects/${p1.project.id}/statuses/${backlogBody.status.id}?moveTo=${doneStatus.id}`,
      { method: "DELETE" },
    );
    expect(delToDone.status).toBe(200);
    const [movedIntoDone] = await server.deps.db.select().from(issues).where(eq(issues.id, stageIssueId));
    expect(movedIntoDone?.columnId).toBe(doneStatus.id);
    expect(movedIntoDone?.boardPosition).toBeGreaterThan(5);
    expect(movedIntoDone?.completedAt).not.toBeNull();

    // Delete `shippedBody.status` (empty `done` column) with no moveTo -> succeeds 200
    const delEmpty = await api(ana, `/projects/${p1.project.id}/statuses/${shippedBody.status.id}`, {
      method: "DELETE",
    });
    expect(delEmpty.status).toBe(200);

    // Add another `done` status and delete `doneStatus` moving tasks back to `todoStatus` -> clears completedAt!
    const createDone2 = await api(
      ana,
      `/projects/${p1.project.id}/statuses`,
      jsonInit("POST", { name: "Completed", stage: "done" }),
    );
    expect(createDone2.status).toBe(201);
    const delOutOfDone = await api(
      ana,
      `/projects/${p1.project.id}/statuses/${doneStatus.id}?moveTo=${todoStatus.id}`,
      { method: "DELETE" },
    );
    expect(delOutOfDone.status).toBe(200);
    const [reopened1] = await server.deps.db.select().from(issues).where(eq(issues.id, stageIssueId));
    const [reopened2] = await server.deps.db.select().from(issues).where(eq(issues.id, existingDoneIssueId));
    expect(reopened1?.columnId).toBe(todoStatus.id);
    expect(reopened1?.completedAt).toBeNull();
    expect(reopened2?.columnId).toBe(todoStatus.id);
    expect(reopened2?.completedAt).toBeNull();
  });
});
