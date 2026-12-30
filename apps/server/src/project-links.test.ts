import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  AppNotification,
  Base,
  BaseRow,
  File,
  FileDetail,
  Issue,
  IssueActivity,
  IssueLink,
  NotificationCounts,
  Project,
  ProjectStatus,
  UploadSession,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq } from "drizzle-orm";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "../test/harness";
import { sqlText, wrapQuery } from "../test/lock-double";
import { swapPrincipal } from "../test/principal";
import { memberOf, type Person, seedChannel, seedWorkspace } from "../test/seed";
import { createDatabase } from "./bases/write";
import { restoreFile, trashFile } from "./drive/drive";
import { drainDeliveries } from "./notify/delivery";
import type { RunningServer } from "./server";

const {
  dbRows,
  dbTables,
  domainEvents,
  files,
  issueLinks,
  issueSessions,
  issueTimeline,
  knowledgePages,
  members,
  notificationDeliveries,
  pushSubscriptions,
  searchChunks,
  sectorMembers,
  sectors,
  uploadSessions,
} = schema;

let server: RunningServer;
let owner: Person;
let ana: Person;
let caio: Person;
let bia: Person;
let workspaceId: string;
let otherWorkspaceId: string;
let secretChannelId: string;
let engSectorId: string;
let wsProj: { project: Project; statuses: ProjectStatus[] };
let privProj: { project: Project; statuses: ProjectStatus[] };
let sectorProj: { project: Project; statuses: ProjectStatus[] };
let scoutAgentId: string;
let pushSent: { endpoint: string; payload: Record<string, unknown> }[] = [];

const api = (p: Person, path: string, init?: RequestInit, ws = workspaceId) =>
  p.browser.fetch(`/api/v1/workspaces/${ws}${path}`, init);

const jsonInit = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

async function readJson<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function uploadMultipart(
  p: Person,
  fileName: string,
  content: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([content], { type: "text/plain" }), fileName);
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return api(p, "/files/files", { method: "POST", body: form });
}

async function handleOf(p: Person): Promise<string> {
  const [m] = await server.deps.db
    .select({ handle: members.handle })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, p.user.id)));
  if (!m) throw new Error(`Missing handle for ${p.user.name}`);
  return m.handle;
}

beforeAll(async () => {
  pushSent = [];
  server = await startTestServer();
  server.deps.push = {
    publicKey: "test-vapid-key",
    send: async (sub, payload) => {
      pushSent.push({ endpoint: sub.endpoint, payload: payload as unknown as Record<string, unknown> });
      return 201;
    },
  };
  owner = await signedIn(server, "Owner", "owner@pr5.test");
  const seeded = await seedWorkspace(server, owner, "PR5 Corp");
  workspaceId = seeded.workspaceId;
  const otherSeeded = await seedWorkspace(server, owner, "Foreign Corp");
  otherWorkspaceId = otherSeeded.workspaceId;

  ana = await memberOf(server, workspaceId, "Ana", "ana@pr5.test", "member");
  caio = await memberOf(server, workspaceId, "Caio", "caio@pr5.test", "member");
  bia = await memberOf(server, workspaceId, "Bia", "bia@pr5.test", "member");

  secretChannelId = await seedChannel(server, workspaceId, {
    name: "vault-ana",
    visibility: "private",
    members: [ana],
  });

  engSectorId = newId("sec");
  await server.deps.db.insert(sectors).values({
    id: engSectorId,
    workspaceId,
    name: "Engineering",
    slug: "engineering",
    createdBy: owner.user.id,
  });
  await server.deps.db.insert(sectorMembers).values([
    { workspaceId, sectorId: engSectorId, userId: ana.user.id, role: "lead" },
    { workspaceId, sectorId: engSectorId, userId: caio.user.id, role: "member" },
  ]);

  wsProj = await readJson(
    await api(ana, "/projects", jsonInit("POST", { name: "Public Work", visibility: "workspace" })),
  );
  privProj = await readJson(
    await api(ana, "/projects", jsonInit("POST", { name: "Board Secrets", visibility: "private" })),
  );
  sectorProj = await readJson(
    await api(
      ana,
      "/projects",
      jsonInit("POST", { name: "Eng Private", visibility: "sector", sectorId: engSectorId }),
    ),
  );

  const addCaio = await api(
    ana,
    `/projects/${privProj.project.id}/members`,
    jsonInit("POST", { userId: caio.user.id, role: "viewer" }),
  );
  expect(addCaio.status).toBe(201);

  scoutAgentId = newId("agt");
  await swapPrincipal(server.deps.db, {
    id: scoutAgentId,
    workspaceId,
    name: "Scout",
    handle: "scout",
    role: "Researcher",
    model: "test",
    instructions: "Help the team.",
    ownerUserId: owner.user.id,
    appearance: { color: "cobalt", eyes: "round", adornment: "none" },
  });
}, SERVER_TEST_MS);

afterAll(() => server.stop(), SERVER_TEST_MS);

describe("PR-5: private Drive uploads with projectId", () => {
  test(
    "multipart upload with private/sector projectId enforces ACL, hides in Drive & search, and blocks viewer",
    async () => {
      expect(
        (await uploadMultipart(caio, "blocked.txt", "nope", { projectId: privProj.project.id })).status,
      ).toBe(403);
      expect(
        (await uploadMultipart(bia, "hidden.txt", "nope", { projectId: privProj.project.id })).status,
      ).toBe(404);
      expect(
        (await uploadMultipart(bia, "sec.txt", "nope", { projectId: sectorProj.project.id })).status,
      ).toBe(404);

      const privRes = await uploadMultipart(
        ana,
        "board-q4-secret.txt",
        "CONFIDENTIAL_QUARTERLY_REVENUE_TOKEN",
        { projectId: privProj.project.id },
      );
      expect(privRes.status).toBe(200);
      const privFile = await readJson<FileDetail>(privRes);
      expect(privFile.projectId).toBe(privProj.project.id);

      const secRes = await uploadMultipart(ana, "eng-plan.txt", "SECTOR_SECRET_ARCHITECTURE_TOKEN", {
        projectId: sectorProj.project.id,
      });
      expect(secRes.status).toBe(200);
      const secFile = await readJson<FileDetail>(secRes);
      expect(secFile.projectId).toBe(sectorProj.project.id);

      const biaList = await readJson<{ files: File[] }>(await api(bia, "/files"));
      expect(biaList.files.some((f) => f.id === privFile.id)).toBe(false);
      expect(biaList.files.some((f) => f.id === secFile.id)).toBe(false);
      expect((await api(bia, `/files/${privFile.id}`)).status).toBe(404);
      expect((await api(bia, `/files/${privFile.id}/download`)).status).toBe(404);
      expect((await api(bia, `/files/${privFile.id}/blob`)).status).toBe(404);

      expect((await api(caio, `/files/${privFile.id}`)).status).toBe(200);
      expect((await api(caio, `/files/${privFile.id}/download`)).status).toBe(200);
      const verForm = new FormData();
      verForm.append("file", new Blob(["v2"], { type: "text/plain" }), "board-q4-secret.txt");
      expect((await api(caio, `/files/${privFile.id}/files`, { method: "POST", body: verForm })).status).toBe(
        403,
      );
      expect((await api(caio, `/files/${privFile.id}`, { method: "DELETE" })).status).toBe(403);

      const privChunks = await server.deps.db
        .select({ id: searchChunks.id })
        .from(searchChunks)
        .where(and(eq(searchChunks.sourceKind, "file"), eq(searchChunks.sourceId, privFile.id)));
      const secChunks = await server.deps.db
        .select({ id: searchChunks.id })
        .from(searchChunks)
        .where(and(eq(searchChunks.sourceKind, "file"), eq(searchChunks.sourceId, secFile.id)));
      expect(privChunks).toHaveLength(0);
      expect(secChunks).toHaveLength(0);

      const searchBia = await readJson<{ hits: { sourceId: string }[] }>(
        await api(bia, "/search?q=CONFIDENTIAL_QUARTERLY_REVENUE_TOKEN"),
      );
      expect(searchBia.hits).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "resumable upload persists projectId on upload_sessions, propagates to files, and revalidates access on complete",
    async () => {
      const payload = new TextEncoder().encode("RESUMABLE_PRIVATE_PAYLOAD");

      expect(
        (
          await api(
            caio,
            "/files/uploads",
            jsonInit("POST", {
              fileName: "viewer.txt",
              size: payload.byteLength,
              contentType: "text/plain",
              projectId: privProj.project.id,
            }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await api(
            bia,
            "/files/uploads",
            jsonInit("POST", {
              fileName: "outsider.txt",
              size: payload.byteLength,
              contentType: "text/plain",
              projectId: privProj.project.id,
            }),
          )
        ).status,
      ).toBe(404);

      const startRes = await api(
        ana,
        "/files/uploads",
        jsonInit("POST", {
          fileName: "resumable-board.txt",
          size: payload.byteLength,
          contentType: "text/plain",
          projectId: privProj.project.id,
        }),
      );
      expect(startRes.status).toBe(200);
      const sess = await readJson<UploadSession>(startRes);
      const [dbSess] = await server.deps.db
        .select({ projectId: uploadSessions.projectId })
        .from(uploadSessions)
        .where(eq(uploadSessions.id, sess.id));
      expect(dbSess?.projectId).toBe(privProj.project.id);

      const partRes = await api(ana, `/files/uploads/${sess.id}?offset=0`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: payload,
      });
      expect(partRes.status).toBe(200);

      const doneRes = await api(ana, `/files/uploads/${sess.id}/complete`, jsonInit("POST", {}));
      expect(doneRes.status).toBe(200);
      const created = await readJson<FileDetail>(doneRes);
      expect(created.projectId).toBe(privProj.project.id);
      expect((await api(bia, `/files/${created.id}`)).status).toBe(404);

      const conflictRes = await api(
        ana,
        "/files/uploads",
        jsonInit("POST", {
          fileName: "resumable-board.txt",
          size: payload.byteLength,
          contentType: "text/plain",
          fileId: created.id,
          projectId: wsProj.project.id,
        }),
      );
      expect(conflictRes.status).toBe(400);

      const raceProj = await readJson<{ project: Project }>(
        await api(ana, "/projects", jsonInit("POST", { name: "Race Proj", visibility: "private" })),
      );
      await api(
        ana,
        `/projects/${raceProj.project.id}/members`,
        jsonInit("POST", { userId: bia.user.id, role: "editor" }),
      );
      const raceStart = await readJson<UploadSession>(
        await api(
          bia,
          "/files/uploads",
          jsonInit("POST", {
            fileName: "race.txt",
            size: payload.byteLength,
            contentType: "text/plain",
            projectId: raceProj.project.id,
          }),
        ),
      );
      expect(
        (
          await api(bia, `/files/uploads/${raceStart.id}?offset=0`, {
            method: "PUT",
            headers: { "content-type": "application/octet-stream" },
            body: payload,
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await api(
            ana,
            `/projects/${raceProj.project.id}/members/${bia.user.id}`,
            jsonInit("PATCH", { role: "viewer" }),
          )
        ).status,
      ).toBe(200);
      const demotedComplete = await api(bia, `/files/uploads/${raceStart.id}/complete`, jsonInit("POST", {}));
      expect(demotedComplete.status).toBe(403);

      expect(
        (await api(ana, `/projects/${raceProj.project.id}/members/${bia.user.id}`, { method: "DELETE" }))
          .status,
      ).toBe(204);
      const removedComplete = await api(bia, `/files/uploads/${raceStart.id}/complete`, jsonInit("POST", {}));
      expect(removedComplete.status).toBe(404);
      const [afterRace] = await server.deps.db
        .select({ resultFileId: uploadSessions.resultFileId })
        .from(uploadSessions)
        .where(eq(uploadSessions.id, raceStart.id));
      expect(afterRace?.resultFileId).toBeNull();
    },
    SERVER_TEST_MS,
  );
});

describe("PR-5: comment attachments filtering and unlinking", () => {
  test(
    "filters comment attachments by canSeeFile in batch and unlinks without deleting the Drive file",
    async () => {
      const pubFile = await readJson<FileDetail>(await uploadMultipart(ana, "pub.txt", "public content"));
      const privFile = await readJson<FileDetail>(
        await uploadMultipart(ana, "priv.txt", "private project content", { projectId: privProj.project.id }),
      );
      const chanFile = await readJson<FileDetail>(
        await uploadMultipart(ana, "chan.txt", "private channel content", { channelId: secretChannelId }),
      );

      const wsIssue = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", { title: "Attachment visibility", projectId: wsProj.project.id }),
        ),
      );
      expect(
        (
          await api(
            ana,
            `/issues/${wsIssue.id}/comments`,
            jsonInit("POST", { text: "Cross-project", attachedFileIds: [privFile.id] }),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await api(
            ana,
            `/issues/${wsIssue.id}/comments`,
            jsonInit("POST", { text: "Cross-channel", attachedFileIds: [chanFile.id] }),
          )
        ).status,
      ).toBe(400);

      const movedIssue = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", { title: "Moved attachment visibility", projectId: privProj.project.id }),
        ),
      );
      const commentRes = await api(
        ana,
        `/issues/${movedIssue.id}/comments`,
        jsonInit("POST", {
          text: "Attached files",
          attachedFileIds: [pubFile.id, privFile.id],
        }),
      );
      expect(commentRes.status).toBe(201);
      const comment = await readJson<IssueActivity>(commentRes);
      expect(comment.attachments).toEqual([pubFile.id, privFile.id]);
      await server.deps.db
        .update(issueTimeline)
        .set({ attachments: [pubFile.id, privFile.id, chanFile.id] })
        .where(eq(issueTimeline.id, comment.id));
      expect(
        (await api(ana, `/issues/${movedIssue.id}`, jsonInit("PATCH", { projectId: wsProj.project.id })))
          .status,
      ).toBe(200);

      const anaAct = await readJson<{ activity: IssueActivity[] }>(
        await api(ana, `/issues/${movedIssue.id}/activity`),
      );
      const caioAct = await readJson<{ activity: IssueActivity[] }>(
        await api(caio, `/issues/${movedIssue.id}/activity`),
      );
      const biaAct = await readJson<{ activity: IssueActivity[] }>(
        await api(bia, `/issues/${movedIssue.id}/activity`),
      );
      expect(anaAct.activity.find((a) => a.id === comment.id)?.attachments).toEqual([
        pubFile.id,
        privFile.id,
        chanFile.id,
      ]);
      expect(caioAct.activity.find((a) => a.id === comment.id)?.attachments).toEqual([
        pubFile.id,
        privFile.id,
      ]);
      expect(biaAct.activity.find((a) => a.id === comment.id)?.attachments).toEqual([pubFile.id]);

      expect(
        (
          await api(bia, `/issues/${movedIssue.id}/activity/${comment.id}/attachments/${privFile.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(404);

      const unlinkRes = await api(
        ana,
        `/issues/${movedIssue.id}/activity/${comment.id}/attachments/${pubFile.id}`,
        { method: "DELETE" },
      );
      expect(unlinkRes.status).toBe(200);
      const updated = await readJson<IssueActivity>(unlinkRes);
      expect(updated.attachments).toEqual([privFile.id, chanFile.id]);
      expect((await api(bia, `/files/${pubFile.id}`)).status).toBe(200);
      const [evt] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, movedIssue.id), eq(domainEvents.type, "issue.updated")))
        .orderBy(desc(domainEvents.createdAt))
        .limit(1);
      expect(evt?.payload).toMatchObject({ changes: ["activity_attachments"], activityId: comment.id });

      const privIssue = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", { title: "Private board task", projectId: privProj.project.id }),
        ),
      );
      const privComment = await readJson<IssueActivity>(
        await api(
          ana,
          `/issues/${privIssue.id}/comments`,
          jsonInit("POST", { text: "Board doc", attachedFileIds: [privFile.id] }),
        ),
      );
      expect(
        (
          await api(caio, `/issues/${privIssue.id}/activity/${privComment.id}/attachments/${privFile.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await api(bia, `/issues/${privIssue.id}/activity/${privComment.id}/attachments/${privFile.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await api(ana, `/issues/${wsIssue.id}/activity/${comment.id}/attachments/${pubFile.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(404);
      const createdEvent = anaAct.activity.find((a) => a.kind === "event");
      expect(createdEvent).toBeDefined();
      expect(
        (
          await api(ana, `/issues/${wsIssue.id}/activity/${createdEvent?.id}/attachments/${privFile.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(404);
    },
    SERVER_TEST_MS,
  );
});

describe("PR-5: ACL-safe links (Wiki, Base, Base row, URL)", () => {
  test(
    "enforces ACL on create and read, omits private/trashed targets completely, validates URLs, and handles dedupe/delete",
    async () => {
      const pubPageId = newId("kp");
      const privPageId = newId("kp");
      const trashedPageId = newId("kp");
      await server.deps.db.insert(knowledgePages).values([
        {
          id: pubPageId,
          workspaceId,
          slug: "launch-playbook",
          title: "Launch Playbook",
          body: "Public guide",
          updatedBy: { type: "person", id: ana.user.id },
        },
        {
          id: privPageId,
          workspaceId,
          slug: "executive-comp",
          title: "Executive Compensation",
          body: "Top secret",
          access: { kind: "private", principals: [`user:${ana.user.id}`] },
          updatedBy: { type: "person", id: ana.user.id },
        },
        {
          id: trashedPageId,
          workspaceId,
          slug: "old-notes",
          title: "Old Notes",
          body: "Gone",
          deletedAt: new Date("2026-01-01T00:00:00Z"),
          updatedBy: { type: "person", id: ana.user.id },
        },
      ]);

      const pubBaseRes = await api(ana, "/bases", jsonInit("POST", { title: "Customers" }));
      expect(pubBaseRes.status).toBe(201);
      const pubBase = await readJson<Base>(pubBaseRes);
      const pubTableId = pubBase.tables[0]?.id ?? "";
      const titlePropId = pubBase.tables[0]?.titlePropId ?? "";
      const pubRowRes = await api(
        ana,
        `/bases/${pubBase.id}/tables/${pubTableId}/rows`,
        jsonInit("POST", { props: { [titlePropId]: "Acme Corp" } }),
      );
      expect(pubRowRes.status).toBe(201);
      const pubRow = await readJson<BaseRow>(pubRowRes);

      const viewBase = await createDatabase(server.deps, {
        workspaceId,
        title: "Regional Dashboard",
        linkedTableId: pubTableId,
        actor: { type: "person", id: ana.user.id },
      });

      const privPageBaseRow = await createDatabase(server.deps, {
        workspaceId,
        title: "Board Metrics",
        pageSlug: "executive-comp",
        actor: { type: "person", id: ana.user.id },
      });
      const privPageBase = await readJson<Base>(await api(ana, `/bases/${privPageBaseRow.id}`));
      const privPageTable = privPageBase.tables[0];
      if (!privPageTable) throw new Error("Expected table on privPageBase");
      const privPageRowRes = await api(
        ana,
        `/bases/${privPageBase.id}/tables/${privPageTable.id}/rows`,
        jsonInit("POST", { props: { [privPageTable.titlePropId]: "Secret Row" } }),
      );
      expect(privPageRowRes.status).toBe(201);
      const privPageRow = await readJson<BaseRow>(privPageRowRes);

      const privDriveFile = await readJson<FileDetail>(
        await uploadMultipart(ana, "sheet.csv", "a,b\n1,2", { projectId: privProj.project.id }),
      );
      const privFileBase = await createDatabase(server.deps, {
        workspaceId,
        title: "Private Sheet Base",
        sourceFileId: privDriveFile.id,
        actor: { type: "person", id: ana.user.id },
      });

      const wsIssue = await readJson<Issue>(
        await api(ana, "/issues", jsonInit("POST", { title: "Linked work", projectId: wsProj.project.id })),
      );
      const otherIssue = await readJson<Issue>(
        await api(ana, "/issues", jsonInit("POST", { title: "Other task", projectId: wsProj.project.id })),
      );
      const privIssue = await readJson<Issue>(
        await api(ana, "/issues", jsonInit("POST", { title: "Board task", projectId: privProj.project.id })),
      );

      for (const bad of [
        "javascript:alert(1)",
        "data:text/html,<b>x</b>",
        "file:///etc/passwd",
        "not-a-url",
      ]) {
        const badRes = await api(
          ana,
          `/issues/${wsIssue.id}/links`,
          jsonInit("POST", { targetKind: "url", url: bad }),
        );
        expect(badRes.status).toBe(400);
        const body = await readJson<{ error: { code: string } }>(badRes);
        expect(body.error.code).toBe("invalid_url");
      }

      expect(
        (
          await api(
            ana,
            `/issues/${wsIssue.id}/links`,
            jsonInit("POST", { targetKind: "wiki_page", targetId: trashedPageId }),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await api(
            bia,
            `/issues/${wsIssue.id}/links`,
            jsonInit("POST", { targetKind: "wiki_page", targetId: privPageId }),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await api(
            bia,
            `/issues/${wsIssue.id}/links`,
            jsonInit("POST", { targetKind: "base", targetId: privPageBase.id }),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await api(
            bia,
            `/issues/${wsIssue.id}/links`,
            jsonInit("POST", { targetKind: "base", targetId: privFileBase.id }),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await api(
            ana,
            `/issues/${wsIssue.id}/links`,
            jsonInit("POST", {
              targetKind: "base_row",
              targetId: pubRow.id,
              targetMeta: { databaseId: privPageBase.id },
            }),
          )
        ).status,
      ).toBe(404);

      expect(
        (
          await api(
            caio,
            `/issues/${privIssue.id}/links`,
            jsonInit("POST", { targetKind: "url", url: "https://example.com" }),
          )
        ).status,
      ).toBe(403);
      expect((await api(bia, `/issues/${privIssue.id}/links`)).status).toBe(404);

      const linkPubWiki = await readJson<{ link: IssueLink }>(
        await api(
          ana,
          `/issues/${wsIssue.id}/links`,
          jsonInit("POST", { targetKind: "wiki_page", targetId: pubPageId }),
        ),
      );
      expect(linkPubWiki.link).toMatchObject({
        targetKind: "wiki_page",
        targetId: pubPageId,
        targetMeta: { slug: "launch-playbook" },
        label: "Launch Playbook",
      });
      const dupWikiRes = await api(
        ana,
        `/issues/${wsIssue.id}/links`,
        jsonInit("POST", { targetKind: "wiki_page", targetId: pubPageId }),
      );
      expect(dupWikiRes.status).toBe(200);
      expect((await readJson<{ link: IssueLink }>(dupWikiRes)).link.id).toBe(linkPubWiki.link.id);

      const linkPrivWiki = await readJson<{ link: IssueLink }>(
        await api(
          ana,
          `/issues/${wsIssue.id}/links`,
          jsonInit("POST", { targetKind: "wiki_page", targetId: privPageId }),
        ),
      );
      const linkPubBase = await readJson<{ link: IssueLink }>(
        await api(
          ana,
          `/issues/${wsIssue.id}/links`,
          jsonInit("POST", { targetKind: "base", targetId: pubBase.id }),
        ),
      );
      const linkPrivPageBase = await readJson<{ link: IssueLink }>(
        await api(
          ana,
          `/issues/${wsIssue.id}/links`,
          jsonInit("POST", { targetKind: "base", targetId: privPageBase.id }),
        ),
      );
      const linkPrivFileBase = await readJson<{ link: IssueLink }>(
        await api(
          ana,
          `/issues/${wsIssue.id}/links`,
          jsonInit("POST", { targetKind: "base", targetId: privFileBase.id }),
        ),
      );
      const linkPubRow = await readJson<{ link: IssueLink }>(
        await api(
          ana,
          `/issues/${wsIssue.id}/links`,
          jsonInit("POST", {
            targetKind: "base_row",
            targetId: pubRow.id,
            targetMeta: { databaseId: pubBase.id },
          }),
        ),
      );
      const linkLinkedViewRow = await readJson<{ link: IssueLink }>(
        await api(
          ana,
          `/issues/${wsIssue.id}/links`,
          jsonInit("POST", {
            targetKind: "base_row",
            targetId: pubRow.id,
            targetMeta: { databaseId: viewBase.id },
          }),
        ),
      );
      const linkPrivRow = await readJson<{ link: IssueLink }>(
        await api(
          ana,
          `/issues/${wsIssue.id}/links`,
          jsonInit("POST", {
            targetKind: "base_row",
            targetId: privPageRow.id,
            targetMeta: { databaseId: privPageBase.id },
          }),
        ),
      );
      const linkUrl = await readJson<{ link: IssueLink }>(
        await api(
          ana,
          `/issues/${wsIssue.id}/links`,
          jsonInit("POST", { targetKind: "url", url: "https://example.com/spec", label: "External Spec" }),
        ),
      );
      expect(linkPubRow.link.label).toBe("Acme Corp");
      expect(linkLinkedViewRow.link.targetMeta).toEqual({
        databaseId: viewBase.id,
        tableId: pubTableId,
      });

      const anaLinks = await readJson<{ links: IssueLink[] }>(await api(ana, `/issues/${wsIssue.id}/links`));
      expect(anaLinks.links).toHaveLength(9);

      const biaLinks = await readJson<{ links: IssueLink[] }>(await api(bia, `/issues/${wsIssue.id}/links`));
      expect(biaLinks.links.map((l) => l.id)).toEqual([
        linkPubWiki.link.id,
        linkPubBase.link.id,
        linkPubRow.link.id,
        linkLinkedViewRow.link.id,
        linkUrl.link.id,
      ]);
      const serializedBia = JSON.stringify(biaLinks);
      expect(serializedBia).not.toContain("Executive Compensation");
      expect(serializedBia).not.toContain("executive-comp");
      expect(serializedBia).not.toContain("Board Metrics");
      expect(serializedBia).not.toContain("Private Sheet Base");
      expect(serializedBia).not.toContain("Secret Row");

      await server.deps.db
        .update(knowledgePages)
        .set({ deletedAt: new Date() })
        .where(eq(knowledgePages.id, pubPageId));
      const anaAfterTrash = await readJson<{ links: IssueLink[] }>(
        await api(ana, `/issues/${wsIssue.id}/links`),
      );
      expect(anaAfterTrash.links.some((l) => l.id === linkPubWiki.link.id)).toBe(false);

      expect(
        (await api(ana, `/issues/${otherIssue.id}/links/${linkUrl.link.id}`, { method: "DELETE" })).status,
      ).toBe(404);
      expect(
        (
          await api(
            owner,
            `/issues/${wsIssue.id}/links/${linkUrl.link.id}`,
            { method: "DELETE" },
            otherWorkspaceId,
          )
        ).status,
      ).toBe(404);

      expect(
        (await api(ana, `/issues/${wsIssue.id}/links/${linkUrl.link.id}`, { method: "DELETE" })).status,
      ).toBe(204);
      const afterDelete = await readJson<{ links: IssueLink[] }>(
        await api(ana, `/issues/${wsIssue.id}/links`),
      );
      expect(afterDelete.links.some((l) => l.id === linkUrl.link.id)).toBe(false);
      expect(linkPrivWiki.link.id).toBeTruthy();
      expect(linkPrivPageBase.link.id).toBeTruthy();
      expect(linkPrivFileBase.link.id).toBeTruthy();
      expect(linkPrivRow.link.id).toBeTruthy();
    },
    SERVER_TEST_MS,
  );
});

describe("PR-5: comments with @pessoa mentions and typed pageRefs", () => {
  test(
    "typed pageRefs never trigger agent sessions even for agent-homonymous pages and enforce live read ACL",
    async () => {
      const homonymPageId = newId("kp");
      const privPageId = newId("kp");
      await server.deps.db.insert(knowledgePages).values([
        {
          id: homonymPageId,
          workspaceId,
          slug: "scout",
          title: "Scout",
          body: "Wiki page sharing the agent handle.",
          updatedBy: { type: "person", id: ana.user.id },
        },
        {
          id: privPageId,
          workspaceId,
          slug: "scout-roadmap",
          title: "Scout Private Roadmap",
          body: "Ana only",
          access: { kind: "private", principals: [`user:${ana.user.id}`] },
          updatedBy: { type: "person", id: ana.user.id },
        },
      ]);

      const issue = await readJson<Issue>(
        await api(ana, "/issues", jsonInit("POST", { title: "Docs review", projectId: wsProj.project.id })),
      );

      expect(
        (
          await api(
            bia,
            `/issues/${issue.id}/comments`,
            jsonInit("POST", {
              text: "Sneaky ref",
              pageRefs: [{ pageId: privPageId, slug: "scout-roadmap", title: "Scout Private Roadmap" }],
            }),
          )
        ).status,
      ).toBe(404);

      const commentRes = await api(
        ana,
        `/issues/${issue.id}/comments`,
        jsonInit("POST", {
          text: "Consulte as páginas vinculadas antes de aprovar.",
          pageRefs: [
            { pageId: homonymPageId, slug: "spoofed", title: "Spoofed" },
            { pageId: privPageId, slug: "spoofed-2", title: "Spoofed 2" },
          ],
        }),
      );
      expect(commentRes.status).toBe(201);
      const comment = await readJson<IssueActivity>(commentRes);
      expect(comment.pageRefs).toEqual([
        { pageId: homonymPageId, slug: "scout", title: "Scout" },
        { pageId: privPageId, slug: "scout-roadmap", title: "Scout Private Roadmap" },
      ]);

      const sessions = await server.deps.db
        .select()
        .from(issueSessions)
        .where(eq(issueSessions.issueId, issue.id));
      expect(sessions).toHaveLength(0);

      await server.deps.db
        .update(knowledgePages)
        .set({ title: "Scout Playbook v2", slug: "scout-playbook-v2" })
        .where(eq(knowledgePages.id, homonymPageId));

      const anaAct = await readJson<{ activity: IssueActivity[] }>(
        await api(ana, `/issues/${issue.id}/activity`),
      );
      const biaAct = await readJson<{ activity: IssueActivity[] }>(
        await api(bia, `/issues/${issue.id}/activity`),
      );
      expect(anaAct.activity.find((a) => a.id === comment.id)?.pageRefs).toEqual([
        { pageId: homonymPageId, slug: "scout-playbook-v2", title: "Scout Playbook v2" },
        { pageId: privPageId, slug: "scout-roadmap", title: "Scout Private Roadmap" },
      ]);
      expect(biaAct.activity.find((a) => a.id === comment.id)?.pageRefs).toEqual([
        { pageId: homonymPageId, slug: "scout-playbook-v2", title: "Scout Playbook v2" },
      ]);
      expect(JSON.stringify(biaAct)).not.toContain("Scout Private Roadmap");
      expect(JSON.stringify(biaAct)).not.toContain("scout-roadmap");
    },
    SERVER_TEST_MS,
  );

  test(
    "@pessoa mentions notify authorized members with neutral preview without duplicating watchers, silence unauthorized users, and revalidate after project turns private",
    async () => {
      const anaHandle = await handleOf(ana);
      const caioHandle = await handleOf(caio);
      const biaHandle = await handleOf(bia);
      const wsIssue = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", {
            title: "Confidential Launch Title",
            projectId: wsProj.project.id,
            assignee: { type: "person", id: bia.user.id },
          }),
        ),
      );
      const commentRes = await api(
        ana,
        `/issues/${wsIssue.id}/comments`,
        jsonInit("POST", {
          text: `Oi @${caioHandle} e @${biaHandle} (cc @${anaHandle}), texto sensível aqui!`,
        }),
      );
      expect(commentRes.status).toBe(201);
      await settle(server);

      const caioInbox = await readJson<{ items: AppNotification[] }>(
        await api(caio, "/notifications?filter=all"),
      );
      const caioMention = caioInbox.items.find((n) => n.source.issueId === wsIssue.id);
      expect(caioMention).toBeDefined();
      expect(caioMention?.kind).toBe("mention");
      expect(caioMention?.reason).toBe("mentioned");
      expect(caioMention?.source).toMatchObject({ issueId: wsIssue.id, issueSeq: wsIssue.number });
      expect(caioMention?.latest).toEqual({});

      const biaInbox = await readJson<{ items: AppNotification[] }>(
        await api(bia, "/notifications?filter=all"),
      );
      const biaCommentNotices = biaInbox.items.filter(
        (n) => n.source.issueId === wsIssue.id && (n.kind === "mention" || n.kind === "issue_discussion"),
      );
      expect(biaCommentNotices).toHaveLength(1);
      expect(biaCommentNotices[0]?.kind).toBe("mention");
      expect(biaCommentNotices[0]?.latest).toEqual({});

      const anaInbox = await readJson<{ items: AppNotification[] }>(
        await api(ana, "/notifications?filter=all"),
      );
      expect(anaInbox.items.some((n) => n.source.issueId === wsIssue.id && n.kind === "mention")).toBe(false);

      const privIssue = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", { title: "Secret Acquisition", projectId: privProj.project.id }),
        ),
      );
      const privComment = await api(
        ana,
        `/issues/${privIssue.id}/comments`,
        jsonInit("POST", { text: `Ping @${biaHandle} and @${caioHandle}` }),
      );
      expect(privComment.status).toBe(201);
      await settle(server);

      const biaAfterPriv = await readJson<{ items: AppNotification[] }>(
        await api(bia, "/notifications?filter=all"),
      );
      expect(biaAfterPriv.items.some((n) => n.source.issueId === privIssue.id)).toBe(false);
      const caioAfterPriv = await readJson<{ items: AppNotification[] }>(
        await api(caio, "/notifications?filter=all"),
      );
      expect(caioAfterPriv.items.some((n) => n.source.issueId === privIssue.id)).toBe(true);

      const revProj = await readJson<{ project: Project }>(
        await api(ana, "/projects", jsonInit("POST", { name: "Soon Private", visibility: "workspace" })),
      );
      const revIssue = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", { title: "Top Secret Plan", projectId: revProj.project.id }),
        ),
      );
      await server.deps.db.insert(pushSubscriptions).values({
        id: newId("psub"),
        userId: bia.user.id,
        endpoint: "https://push.test/bia-device",
        p256dh: "p256dh-test",
        auth: "auth-test",
      });
      await api(
        ana,
        `/issues/${revIssue.id}/comments`,
        jsonInit("POST", { text: `Check this @${biaHandle}` }),
      );
      await settle(server);

      const biaBeforeRevoke = await readJson<{ items: AppNotification[] }>(
        await api(bia, "/notifications?filter=all"),
      );
      const revNotice = biaBeforeRevoke.items.find((n) => n.source.issueId === revIssue.id);
      expect(revNotice).toBeDefined();
      const revNoticeId = revNotice?.id ?? "";

      const pendingDeliveryId = newId("ndl");
      const now = server.deps.now();
      await server.deps.db.insert(notificationDeliveries).values({
        id: pendingDeliveryId,
        workspaceId,
        userId: bia.user.id,
        notificationId: revNoticeId,
        channel: "push",
        cause: "reminder",
        status: "pending",
        dueAt: new Date(now.getTime() - 1000),
        createdAt: now,
      });

      const turnPrivate = await api(
        ana,
        `/projects/${revProj.project.id}`,
        jsonInit("PATCH", { visibility: "private" }),
      );
      expect(turnPrivate.status).toBe(200);

      const biaAfterRevoke = await readJson<{ items: AppNotification[] }>(
        await api(bia, "/notifications?filter=all"),
      );
      expect(biaAfterRevoke.items.some((n) => n.id === revNoticeId)).toBe(false);

      expect(
        (await api(bia, `/notifications/${revNoticeId}/read`, jsonInit("POST", { read: true }))).status,
      ).toBe(404);

      const readAll = await readJson<{ ids: string[] }>(
        await api(bia, "/notifications/read-all", jsonInit("POST", { filter: "all" })),
      );
      expect(readAll.ids).not.toContain(revNoticeId);

      const biaCounts = await readJson<NotificationCounts>(await api(bia, "/notifications/counts"));
      expect(biaCounts.unread).toBe(0);

      const pushCountBefore = pushSent.length;
      await drainDeliveries(server.deps);
      expect(pushSent.length).toBe(pushCountBefore);
      const [delivery] = await server.deps.db
        .select({ status: notificationDeliveries.status, note: notificationDeliveries.note })
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.id, pendingDeliveryId));
      expect(delivery).toEqual({ status: "skipped", note: "issue_access" });
    },
    SERVER_TEST_MS,
  );
});

describe("PR-5 Round 1 fixes (S1, S2, S3)", () => {
  test(
    "S1: prunes permanently-deleted orphan links before enforcing the 100-link cap while preserving trashed and private targets",
    async () => {
      const task = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", { title: "100-link cap task", projectId: wsProj.project.id }),
        ),
      );
      const bulkBase = await createDatabase(server.deps, {
        workspaceId,
        title: "Bulk Rows Base",
        actor: { type: "person", id: ana.user.id },
        titlePropId: "prop_title",
        rows: Array.from({ length: 100 }, (_, i) => ({ prop_title: `Row ${i + 1}` })),
      });
      const [bulkTable] = await server.deps.db
        .select({ id: dbTables.id })
        .from(dbTables)
        .where(eq(dbTables.databaseId, bulkBase.id));
      if (!bulkTable) throw new Error("Expected bulkBase table");
      const rows = await server.deps.db
        .select({ id: dbRows.id, tableId: dbRows.tableId })
        .from(dbRows)
        .where(eq(dbRows.tableId, bulkTable.id));
      expect(rows).toHaveLength(100);

      await server.deps.db.insert(issueLinks).values(
        rows.slice(0, 98).map((r) => ({
          id: newId("ilnk"),
          workspaceId,
          issueId: task.id,
          targetKind: "base_row" as const,
          targetId: r.id,
          targetMeta: { databaseId: bulkBase.id, tableId: r.tableId },
          createdBy: ana.user.id,
        })),
      );
      for (const r of rows.slice(98)) {
        const res = await api(
          ana,
          `/issues/${task.id}/links`,
          jsonInit("POST", {
            targetKind: "base_row",
            targetId: r.id,
            targetMeta: { databaseId: bulkBase.id, tableId: r.tableId },
          }),
        );
        expect(res.status).toBe(201);
      }

      const dupAtCap = await api(
        ana,
        `/issues/${task.id}/links`,
        jsonInit("POST", {
          targetKind: "base_row",
          targetId: rows[0]?.id,
          targetMeta: { databaseId: bulkBase.id, tableId: rows[0]?.tableId },
        }),
      );
      expect(dupAtCap.status).toBe(200);

      const overCap = await api(
        ana,
        `/issues/${task.id}/links`,
        jsonInit("POST", { targetKind: "url", url: "https://vanr.dev/too-many" }),
      );
      expect(overCap.status).toBe(409);
      expect((await readJson<{ error: { code: string } }>(overCap)).error.code).toBe("issue.too_many_links");

      expect((await api(ana, `/bases/${bulkBase.id}`, { method: "DELETE" })).status).toBe(204);
      const afterDeleteList = await readJson<{ links: IssueLink[] }>(
        await api(ana, `/issues/${task.id}/links`),
      );
      expect(afterDeleteList.links).toHaveLength(0);

      const afterPrunePost = await api(
        ana,
        `/issues/${task.id}/links`,
        jsonInit("POST", { targetKind: "url", url: "https://vanr.dev/after-delete", label: "Fresh URL" }),
      );
      expect(afterPrunePost.status).toBe(201);
      const afterPruneList = await readJson<{ links: IssueLink[] }>(
        await api(ana, `/issues/${task.id}/links`),
      );
      expect(afterPruneList.links).toHaveLength(1);
      expect(afterPruneList.links[0]?.url).toBe("https://vanr.dev/after-delete");

      const task2 = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", { title: "Preserve trashed and private links", projectId: wsProj.project.id }),
        ),
      );
      const privPageId = newId("kp");
      const trashPageId = newId("kp");
      await server.deps.db.insert(knowledgePages).values([
        {
          id: privPageId,
          workspaceId,
          slug: "s1-private-preserved",
          title: "S1 Private Page",
          body: "Hidden from Bia",
          access: { kind: "private", principals: [`user:${ana.user.id}`] },
          updatedBy: { type: "person", id: ana.user.id },
        },
        {
          id: trashPageId,
          workspaceId,
          slug: "s1-trashed-preserved",
          title: "S1 Trashed Page",
          body: "Recoverable",
          updatedBy: { type: "person", id: ana.user.id },
        },
      ]);

      expect(
        (
          await api(
            ana,
            `/issues/${task2.id}/links`,
            jsonInit("POST", { targetKind: "wiki_page", targetId: privPageId }),
          )
        ).status,
      ).toBe(201);
      expect(
        (
          await api(
            ana,
            `/issues/${task2.id}/links`,
            jsonInit("POST", { targetKind: "wiki_page", targetId: trashPageId }),
          )
        ).status,
      ).toBe(201);
      await server.deps.db.insert(issueLinks).values(
        Array.from({ length: 98 }, (_, i) => ({
          id: newId("ilnk"),
          workspaceId,
          issueId: task2.id,
          targetKind: "url" as const,
          url: `https://vanr.dev/keep/${i}`,
          createdBy: ana.user.id,
        })),
      );

      expect((await api(owner, "/wiki/pages/s1-trashed-preserved", { method: "DELETE" })).status).toBe(204);

      expect(
        (await readJson<{ links: IssueLink[] }>(await api(bia, `/issues/${task2.id}/links`))).links,
      ).toHaveLength(98);
      const biaOver = await api(
        bia,
        `/issues/${task2.id}/links`,
        jsonInit("POST", { targetKind: "url", url: "https://vanr.dev/must-not-prune" }),
      );
      expect(biaOver.status).toBe(409);
      expect((await readJson<{ error: { code: string } }>(biaOver)).error.code).toBe("issue.too_many_links");

      const storedLinks = await server.deps.db
        .select({ id: issueLinks.id })
        .from(issueLinks)
        .where(and(eq(issueLinks.workspaceId, workspaceId), eq(issueLinks.issueId, task2.id)));
      expect(storedLinks).toHaveLength(100);

      await server.deps.db
        .update(knowledgePages)
        .set({ deletedAt: null })
        .where(eq(knowledgePages.id, trashPageId));
      expect(
        (await readJson<{ links: IssueLink[] }>(await api(ana, `/issues/${task2.id}/links`))).links,
      ).toHaveLength(100);
    },
    SERVER_TEST_MS,
  );

  test(
    "S2: demoting a private project file author to viewer sets editable=false and deletable=false on list and detail",
    async () => {
      const demoteProj = await readJson<{ project: Project }>(
        await api(ana, "/projects", jsonInit("POST", { name: "Demote Project", visibility: "private" })),
      );
      expect(
        (
          await api(
            ana,
            `/projects/${demoteProj.project.id}/members`,
            jsonInit("POST", { userId: bia.user.id, role: "editor" }),
          )
        ).status,
      ).toBe(201);

      const docRes = await api(
        bia,
        "/files",
        jsonInit("POST", {
          title: "Bia Doc",
          projectId: demoteProj.project.id,
          content: { kind: "document", markdown: "# Draft" },
        }),
      );
      expect(docRes.status).toBe(200);
      const doc = await readJson<FileDetail>(docRes);
      expect(doc.editable).toBe(true);
      expect(doc.deletable).toBe(true);

      const binRes = await uploadMultipart(bia, "bia-upload.txt", "binary payload", {
        projectId: demoteProj.project.id,
      });
      expect(binRes.status).toBe(200);
      const bin = await readJson<FileDetail>(binRes);
      expect(bin.editable).toBe(true);
      expect(bin.deletable).toBe(true);

      const demoteRes = await api(
        ana,
        `/projects/${demoteProj.project.id}/members/${bia.user.id}`,
        jsonInit("PATCH", { role: "viewer" }),
      );
      expect(demoteRes.status).toBe(200);

      const biaList = await readJson<{ files: File[] }>(await api(bia, "/files"));
      const listedDoc = biaList.files.find((f) => f.id === doc.id);
      const listedBin = biaList.files.find((f) => f.id === bin.id);
      expect(listedDoc?.deletable).toBe(false);
      expect(listedBin?.deletable).toBe(false);

      const docDetail = await readJson<FileDetail>(await api(bia, `/files/${doc.id}`));
      expect(docDetail.editable).toBe(false);
      expect(docDetail.deletable).toBe(false);
      const binDetail = await readJson<FileDetail>(await api(bia, `/files/${bin.id}`));
      expect(binDetail.editable).toBe(false);
      expect(binDetail.deletable).toBe(false);

      expect(
        (
          await api(
            bia,
            `/files/${doc.id}/versions`,
            jsonInit("POST", { content: { kind: "document", markdown: "# Edit" }, parentVersion: 1 }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await api(
            bia,
            "/files/uploads",
            jsonInit("POST", { fileName: "bia-v2.txt", size: 5, fileId: bin.id, parentVersion: 1 }),
          )
        ).status,
      ).toBe(403);
      expect((await api(bia, `/files/${doc.id}`, { method: "DELETE" })).status).toBe(403);

      const ownerDetail = await readJson<FileDetail>(await api(owner, `/files/${bin.id}`));
      expect(ownerDetail.editable).toBe(true);
      expect(ownerDetail.deletable).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "S3: trashFile and restoreFile lock projects FOR SHARE before quota/files inside the transaction and block demoted viewers",
    async () => {
      const lockProj = await readJson<{ project: Project }>(
        await api(ana, "/projects", jsonInit("POST", { name: "Lock Order Project", visibility: "private" })),
      );
      expect(
        (
          await api(
            ana,
            `/projects/${lockProj.project.id}/members`,
            jsonInit("POST", { userId: bia.user.id, role: "editor" }),
          )
        ).status,
      ).toBe(201);

      const upRes = await uploadMultipart(bia, "lock-order.txt", "lock payload", {
        projectId: lockProj.project.id,
      });
      expect(upRes.status).toBe(200);
      const uploaded = await readJson<FileDetail>(upRes);

      const [fileRow] = await server.deps.db
        .select()
        .from(files)
        .where(and(eq(files.id, uploaded.id), eq(files.workspaceId, workspaceId)));
      if (!fileRow) throw new Error("Expected uploaded file row");

      const traceDb = (log: string[]) => {
        const realDb = server.deps.db;
        return new Proxy(realDb, {
          get(target, prop) {
            if (prop !== "transaction") return Reflect.get(target, prop, target);
            // biome-ignore lint/suspicious/noExplicitAny: matches drizzle transaction callback signature
            return (fn: (tx: any) => Promise<unknown>) =>
              target.transaction(async (tx) => {
                // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle transaction methods
                const wrapped = new Proxy(tx as any, {
                  get(t, p) {
                    const value = Reflect.get(t, p, t);
                    if (p === "execute") {
                      // biome-ignore lint/suspicious/noExplicitAny: raw drizzle sql template
                      return (q: any) => {
                        log.push(sqlText(q));
                        return value.call(t, q);
                      };
                    }
                    if (p === "select" || p === "update") {
                      return (...args: unknown[]) =>
                        wrapQuery(value.apply(t, args), async (query) => {
                          log.push(query.toSQL().sql);
                        });
                    }
                    return typeof value === "function" ? value.bind(t) : value;
                  },
                });
                return fn(wrapped);
              });
          },
        });
      };

      const trashSql: string[] = [];
      const trashed = await trashFile({ ...server.deps, db: traceDb(trashSql) }, fileRow, {
        type: "person",
        id: bia.user.id,
      });
      expect(trashed.deletedAt).not.toBeNull();
      const trashProjectLockIdx = trashSql.findIndex(
        (s) => s.includes('"projects"') && s.toLowerCase().includes("for share"),
      );
      const trashFileUpdateIdx = trashSql.findIndex((s) => s.toLowerCase().includes('update "files"'));
      expect(trashProjectLockIdx).toBeGreaterThanOrEqual(0);
      expect(trashFileUpdateIdx).toBeGreaterThan(trashProjectLockIdx);

      expect(
        (
          await api(
            ana,
            `/projects/${lockProj.project.id}/members/${bia.user.id}`,
            jsonInit("PATCH", { role: "viewer" }),
          )
        ).status,
      ).toBe(200);
      expect((await api(bia, `/files/${uploaded.id}/restore`, jsonInit("POST", {}))).status).toBe(403);

      expect(
        (
          await api(
            ana,
            `/projects/${lockProj.project.id}/members/${bia.user.id}`,
            jsonInit("PATCH", { role: "editor" }),
          )
        ).status,
      ).toBe(200);

      const restoreSql: string[] = [];
      const restored = await restoreFile({ ...server.deps, db: traceDb(restoreSql) }, trashed, {
        type: "person",
        id: bia.user.id,
      });
      expect(restored.deletedAt).toBeNull();
      const restoreProjectLockIdx = restoreSql.findIndex(
        (s) => s.includes('"projects"') && s.toLowerCase().includes("for share"),
      );
      const restoreQuotaLockIdx = restoreSql.findIndex((s) => s.includes("pg_advisory_xact_lock"));
      const restoreFilesLockIdx = restoreSql.findIndex(
        (s) => s.includes('"files"') && s.toLowerCase().includes("for no key update"),
      );
      expect(restoreProjectLockIdx).toBeGreaterThanOrEqual(0);
      expect(restoreQuotaLockIdx).toBeGreaterThan(restoreProjectLockIdx);
      expect(restoreFilesLockIdx).toBeGreaterThan(restoreQuotaLockIdx);

      expect(
        (
          await api(
            ana,
            `/projects/${lockProj.project.id}/members/${bia.user.id}`,
            jsonInit("PATCH", { role: "viewer" }),
          )
        ).status,
      ).toBe(200);
      expect((await api(bia, `/files/${uploaded.id}`, { method: "DELETE" })).status).toBe(403);
    },
    SERVER_TEST_MS,
  );
});

describe("PR-14 Round 1 fixes (S1, S2, S4)", () => {
  test(
    "S1: addFileIds/removeFileIds preserve invisible attachments, support concurrent tabs, and reject combined fileIds",
    async () => {
      const privFile = await readJson<FileDetail>(
        await uploadMultipart(ana, "hidden-x.txt", "secret", { projectId: privProj.project.id }),
      );
      const pubY1 = await readJson<FileDetail>(await uploadMultipart(ana, "pub-y1.txt", "y1"));
      const pubY2 = await readJson<FileDetail>(await uploadMultipart(ana, "pub-y2.txt", "y2"));
      const pubY3 = await readJson<FileDetail>(await uploadMultipart(ana, "pub-y3.txt", "y3"));

      const task = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", {
            title: "Additive attachments",
            projectId: privProj.project.id,
            fileIds: [privFile.id, pubY1.id],
          }),
        ),
      );
      expect(
        (await api(ana, `/issues/${task.id}`, jsonInit("PATCH", { projectId: wsProj.project.id }))).status,
      ).toBe(200);

      expect(
        (
          await api(
            bia,
            `/issues/${task.id}`,
            jsonInit("PATCH", { fileIds: [pubY1.id], addFileIds: [pubY2.id] }),
          )
        ).status,
      ).toBe(400);

      const [resA, resB] = await Promise.all([
        api(bia, `/issues/${task.id}`, jsonInit("PATCH", { addFileIds: [pubY2.id] })),
        api(bia, `/issues/${task.id}`, jsonInit("PATCH", { addFileIds: [pubY3.id] })),
      ]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);

      const anaView = await readJson<Issue>(await api(ana, `/issues/seq/${task.number}`));
      expect(anaView.files).toContain(privFile.id);
      expect(anaView.files).toContain(pubY1.id);
      expect(anaView.files).toContain(pubY2.id);
      expect(anaView.files).toContain(pubY3.id);

      expect(
        (await api(bia, `/issues/${task.id}`, jsonInit("PATCH", { removeFileIds: [privFile.id] }))).status,
      ).toBe(404);
      const afterUnlink = await api(
        bia,
        `/issues/${task.id}`,
        jsonInit("PATCH", { removeFileIds: [pubY1.id] }),
      );
      expect(afterUnlink.status).toBe(200);
      const finalFiles = (await readJson<Issue>(await api(ana, `/issues/seq/${task.number}`))).files;
      expect(finalFiles).toHaveLength(3);
      expect(finalFiles[0]).toBe(privFile.id);
      expect(finalFiles.slice(1).sort()).toEqual([pubY2.id, pubY3.id].sort());
      expect((await api(bia, `/files/${pubY1.id}`)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "S2: issueId on resumable and multipart uploads verifies current task scope under lock and rejects 409 issue.scope_changed",
    async () => {
      const task = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", { title: "Scoped upload task", projectId: wsProj.project.id }),
        ),
      );

      const okSess = await api(
        ana,
        "/files/uploads",
        jsonInit("POST", {
          fileName: "ok.txt",
          size: 2,
          projectId: wsProj.project.id,
          issueId: task.id,
        }),
      );
      expect(okSess.status).toBe(200);
      const okMulti = await uploadMultipart(ana, "ok-multi.txt", "hi", {
        projectId: wsProj.project.id,
        issueId: task.id,
      });
      expect(okMulti.status).toBe(200);

      const createdMulti = await readJson<FileDetail>(okMulti);
      expect(
        (
          await api(
            ana,
            "/files/uploads",
            jsonInit("POST", {
              fileName: "v2.txt",
              size: 2,
              fileId: createdMulti.id,
              issueId: task.id,
            }),
          )
        ).status,
      ).toBe(400);

      expect(
        (await api(ana, `/issues/${task.id}`, jsonInit("PATCH", { projectId: privProj.project.id }))).status,
      ).toBe(200);

      const staleSess = await api(
        ana,
        "/files/uploads",
        jsonInit("POST", {
          fileName: "stale.txt",
          size: 4,
          projectId: wsProj.project.id,
          issueId: task.id,
        }),
      );
      expect(staleSess.status).toBe(409);
      expect((await readJson<{ error: { code: string } }>(staleSess)).error.code).toBe("issue.scope_changed");

      const staleMulti = await uploadMultipart(ana, "stale-multi.txt", "leak", {
        projectId: wsProj.project.id,
        issueId: task.id,
      });
      expect(staleMulti.status).toBe(409);
      expect((await readJson<{ error: { code: string } }>(staleMulti)).error.code).toBe(
        "issue.scope_changed",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "S2 (Round 2): persists issueId on upload_sessions and rejects /complete with 409 issue.scope_changed (zero Drive file) if task moves to private project mid-upload",
    async () => {
      const task = await readJson<Issue>(
        await api(ana, "/issues", jsonInit("POST", { title: "Mid-upload scope drift" })),
      );
      expect(task.projectId ?? null).toBeNull();
      expect(task.channelId).toBeNull();

      const startRes = await api(
        ana,
        "/files/uploads",
        jsonInit("POST", {
          fileName: "mid-upload-secret.txt",
          size: 7,
          contentType: "text/plain",
          issueId: task.id,
        }),
      );
      expect(startRes.status).toBe(200);
      const session = await readJson<UploadSession>(startRes);

      const [storedStart] = await server.deps.db
        .select()
        .from(uploadSessions)
        .where(eq(uploadSessions.id, session.id));
      expect(storedStart?.issueId).toBe(task.id);

      const partRes = await api(ana, `/files/uploads/${session.id}?offset=0`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: "payload",
      });
      expect(partRes.status).toBe(200);

      expect(
        (await api(ana, `/issues/${task.id}`, jsonInit("PATCH", { projectId: privProj.project.id }))).status,
      ).toBe(200);

      const completeRes = await api(ana, `/files/uploads/${session.id}/complete`, jsonInit("POST"));
      expect(completeRes.status).toBe(409);
      expect((await readJson<{ error: { code: string } }>(completeRes)).error.code).toBe(
        "issue.scope_changed",
      );

      const leakedFiles = await server.deps.db
        .select()
        .from(files)
        .where(and(eq(files.workspaceId, workspaceId), eq(files.title, "mid-upload-secret.txt")));
      expect(leakedFiles).toHaveLength(0);

      const [storedAfter] = await server.deps.db
        .select()
        .from(uploadSessions)
        .where(eq(uploadSessions.id, session.id));
      expect(storedAfter?.issueId).toBe(task.id);
      expect(storedAfter?.resultFileId).toBeNull();

      const existingGlobal = await readJson<FileDetail>(
        await uploadMultipart(ana, "existing-global.txt", "global"),
      );
      const linkRes = await api(
        ana,
        `/issues/${task.id}`,
        jsonInit("PATCH", { addFileIds: [existingGlobal.id] }),
      );
      expect(linkRes.status).toBe(200);
      expect((await readJson<Issue>(linkRes)).files).toContain(existingGlobal.id);
    },
    SERVER_TEST_MS,
  );

  test(
    "S4: rejects attaching cross-project or cross-channel Drive files to tasks while allowing global and same-scope files",
    async () => {
      const pubFile = await readJson<FileDetail>(await uploadMultipart(ana, "s4-pub.txt", "pub"));
      const privFile = await readJson<FileDetail>(
        await uploadMultipart(ana, "s4-priv.txt", "priv", { projectId: privProj.project.id }),
      );
      const chanFile = await readJson<FileDetail>(
        await uploadMultipart(ana, "s4-chan.txt", "chan", { channelId: secretChannelId }),
      );

      expect(
        (
          await api(
            ana,
            "/issues",
            jsonInit("POST", {
              title: "S4 bad create proj",
              projectId: wsProj.project.id,
              fileIds: [privFile.id],
            }),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await api(
            ana,
            "/issues",
            jsonInit("POST", {
              title: "S4 bad create chan",
              projectId: wsProj.project.id,
              fileIds: [chanFile.id],
            }),
          )
        ).status,
      ).toBe(400);

      const privTask = await readJson<Issue>(
        await api(
          ana,
          "/issues",
          jsonInit("POST", {
            title: "S4 valid priv",
            projectId: privProj.project.id,
            fileIds: [pubFile.id, privFile.id],
          }),
        ),
      );
      expect(privTask.files).toEqual([pubFile.id, privFile.id]);
      expect(
        (await api(ana, `/issues/${privTask.id}`, jsonInit("PATCH", { addFileIds: [chanFile.id] }))).status,
      ).toBe(400);
      expect(
        (
          await api(
            ana,
            `/issues/${privTask.id}`,
            jsonInit("PATCH", { fileIds: [pubFile.id, privFile.id, chanFile.id] }),
          )
        ).status,
      ).toBe(400);
    },
    SERVER_TEST_MS,
  );
});
