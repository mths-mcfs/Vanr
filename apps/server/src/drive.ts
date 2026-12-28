import type { ActorRef, File, FileContent, FileDetail, TrashedFile } from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { isTextual, SNIFF_BYTES, sniffType } from "@vanr/engine/file-type";
import { newId, randomId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNotNull, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { agentChannelsSql, canReadChannel, readableChannelsSql } from "./channels";
import type { AppDeps, WorkspaceMember } from "./context";
import { extractable } from "./drive-extract";
import { conflict, forbidden, HttpError, notFound } from "./http";
import { confirmBlobs, discardBlob } from "./integrations/storage";
import { reindex, unindex } from "./search-index";
import {
  allowsProjectAction,
  assertTaskAccess,
  issueAudience,
  projectAccess,
  resolveProjectAccess,
  visibleProjectsSql,
  writableProjectIds,
} from "./work-access";

const { files, fileVersions, issues, uploadSessions, projects } = schema;
export type FileRow = typeof files.$inferSelect;
export type FileVersionRow = typeof fileVersions.$inferSelect;

export const TRASH_DAYS = 30;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const WORKSPACE_DRIVE_QUOTA_BYTES = 1024 * 1024 * 1024;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

export type DriveQuotaDeps = AppDeps & { workspaceDriveQuotaBytes?: number };

export function workspaceDriveQuotaBytes(deps: DriveQuotaDeps): number {
  if (
    typeof deps.workspaceDriveQuotaBytes === "number" &&
    Number.isFinite(deps.workspaceDriveQuotaBytes) &&
    deps.workspaceDriveQuotaBytes >= 0
  ) {
    return Math.floor(deps.workspaceDriveQuotaBytes);
  }
  const raw = process.env.WORKSPACE_DRIVE_QUOTA_BYTES;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return WORKSPACE_DRIVE_QUOTA_BYTES;
}

export async function workspaceDriveUsageBytes(db: Db, workspaceId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${fileVersions.size}), 0)` })
    .from(fileVersions)
    .innerJoin(files, eq(files.id, fileVersions.fileId))
    .where(eq(files.workspaceId, workspaceId));
  const total = Number(row?.total ?? 0);
  return Number.isFinite(total) ? total : 0;
}

/** Serializes workspace Drive quota checks before file row locks to prevent AB/BA deadlocks. */
export async function lockDriveQuota(db: Db, workspaceId: string): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`drive-quota:${workspaceId}`}, 0))`);
}

async function assertDriveQuota(
  db: Db,
  deps: DriveQuotaDeps,
  workspaceId: string,
  incomingBytes: number,
  lock: boolean,
): Promise<void> {
  if (incomingBytes <= 0) return;
  const quotaBytes = workspaceDriveQuotaBytes(deps);
  if (lock) await lockDriveQuota(db, workspaceId);
  const usedBytes = await workspaceDriveUsageBytes(db, workspaceId);
  if (usedBytes + incomingBytes > quotaBytes) {
    throw new HttpError(413, "drive.quota_exceeded", "Workspace Drive storage quota exceeded", {
      usedBytes,
      incomingBytes,
      quotaBytes,
    });
  }
}

export const fileContentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("document"), markdown: z.string().max(1_000_000) }),
  z.object({
    kind: z.literal("table"),
    columns: z.array(z.string().max(200)).min(1).max(100),
    rows: z.array(z.array(z.string().max(10_000)).max(100)).max(5000),
  }),
  z.object({
    kind: z.literal("diff"),
    files: z.array(z.object({ path: z.string().min(1).max(500), patch: z.string().max(1_000_000) })).max(200),
  }),
  z.object({ kind: z.literal("diagram"), mermaid: z.string().max(200_000) }),
  z.object({ kind: z.literal("html"), html: z.string().max(1_000_000) }),
]);
export type StructuredContent = z.infer<typeof fileContentSchema>;

export const titleSchema = z.string().trim().min(1).max(200);

const isPerson = (a: ActorRef, userId: string) => a.type === "person" && a.id === userId;

export function canDeleteFile(row: FileRow, me: WorkspaceMember | null, canWriteProject = true): boolean {
  if (!me || !canWriteProject) return false;
  return isPerson(row.createdBy, me.userId) || can(me.role, "configure");
}

export function toFile(row: FileRow, me: WorkspaceMember | null, opts?: { canWriteProject?: boolean }): File {
  const canWrite = opts?.canWriteProject ?? true;
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    version: row.version,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    channelId: row.channelId,
    threadId: row.threadId,
    projectId: row.projectId,
    deletable: canDeleteFile(row, me, canWrite),
  };
}

export function contentOf(v: FileVersionRow): FileContent {
  if (v.blobKey) {
    return {
      kind: "file",
      name: v.fileName ?? "file",
      contentType: v.contentType ?? "application/octet-stream",
      size: v.size ?? 0,
      text: v.text,
      detectedType: v.detectedType,
      extract: v.extractStatus,
      extractError: v.extractError,
      totalPages: v.pages?.length ?? 0,
      hasThumb: !!v.thumbKey,
      hasPreview: !!v.previewKey,
    };
  }
  const parsed = fileContentSchema.safeParse(v.content);
  return parsed.success ? parsed.data : { kind: "document", markdown: "" };
}

export function textOf(v: FileVersionRow): string | null {
  if (!v.pages?.length) return v.text;
  if (v.pages.length === 1) return v.pages[0]?.markdown ?? null;
  return v.pages.map((p) => `[Page ${p.page}]\n${p.markdown}`).join("\n\n");
}

export function toFileDetail(
  row: FileRow,
  v: FileVersionRow,
  me: WorkspaceMember | null,
  opts?: { canWriteProject?: boolean },
): FileDetail {
  const canWrite = Boolean(me) && (opts?.canWriteProject ?? true);
  return {
    ...toFile(row, me, { canWriteProject: canWrite }),
    content: contentOf(v),
    viewVersion: v.version,
    editable: canWrite,
  };
}

export async function fileDetailFor(
  db: Db,
  row: FileRow,
  v: FileVersionRow,
  me: WorkspaceMember,
): Promise<FileDetail> {
  const canWriteProject = row.projectId
    ? (await writableProjectIds(db, me, [row.projectId])).has(row.projectId)
    : true;
  return toFileDetail(row, v, me, { canWriteProject });
}

export function toTrashed(row: FileRow): TrashedFile {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    createdBy: row.createdBy,
    deletedAt: (row.deletedAt ?? row.updatedAt).toISOString(),
    expungeAt: (row.expungeAt ?? row.updatedAt).toISOString(),
  };
}

export async function canSeeFile(db: Db, row: FileRow, viewer: ActorRef): Promise<boolean> {
  if (row.projectId) {
    const projectViewer =
      viewer.type === "person"
        ? { workspaceId: row.workspaceId, userId: viewer.id }
        : { workspaceId: row.workspaceId, agentId: viewer.id };
    const access = await projectAccess(db, projectViewer, row.projectId);
    if (!access?.canView) return false;
  }
  if (!row.channelId) return true;
  if (viewer.type === "person") {
    return canReadChannel(db, { workspaceId: row.workspaceId, userId: viewer.id, channelId: row.channelId });
  }
  const [m] = await db
    .select({ id: schema.channelMemberships.memberId })
    .from(schema.channelMemberships)
    .where(
      and(
        eq(schema.channelMemberships.channelId, row.channelId),
        eq(schema.channelMemberships.memberType, "agent"),
        eq(schema.channelMemberships.memberId, viewer.id),
      ),
    );
  return !!m;
}

export async function fileFor(db: Db, workspaceId: string, id: string, viewer: ActorRef): Promise<FileRow> {
  const [row] = await db
    .select()
    .from(files)
    .where(and(eq(files.id, id), eq(files.workspaceId, workspaceId)));
  if (!row || row.deletedAt || !(await canSeeFile(db, row, viewer))) throw notFound("File not found");
  return row;
}

export async function versionOf(db: Db, row: FileRow, version?: number): Promise<FileVersionRow> {
  const [v] = await db
    .select()
    .from(fileVersions)
    .where(and(eq(fileVersions.fileId, row.id), eq(fileVersions.version, version ?? row.version)));
  if (!v) throw notFound("Version not found");
  return v;
}

async function dispatchFileEvent(
  deps: AppDeps,
  row: FileRow,
  event: { type: string; [key: string]: unknown },
): Promise<void> {
  if (row.projectId) {
    const audience = await issueAudience(deps.db, row);
    if (audience !== "workspace") {
      for (const userId of audience) deps.hub.toUser(row.workspaceId, userId, event);
      return;
    }
  }
  if (row.channelId) deps.hub.toChannel(row.channelId, event);
  else deps.hub.toWorkspace(row.workspaceId, event);
}

export async function publishFile(
  deps: AppDeps,
  type: "file.created" | "file.updated",
  row: FileRow,
): Promise<void> {
  await dispatchFileEvent(deps, row, { type, file: toFile(row, null) });
}

export async function publishFileDeleted(deps: AppDeps, row: FileRow): Promise<void> {
  await dispatchFileEvent(deps, row, { type: "file.deleted", fileId: row.id, channelId: row.channelId });
}

// Random suffix per version key prevents a losing concurrent upload from overwriting the winner's bytes.
const blobKey = (workspaceId: string, fileId: string, version: number) =>
  `files/${workspaceId}/${fileId}/${version}-${randomId(8)}`;

async function withBlob<T>(
  deps: AppDeps,
  key: string | null,
  file: PreparedFile | null,
  write: () => Promise<T>,
): Promise<T> {
  if (!key || !file) return write();
  await deps.blobs.put(key, file.data, file.contentType);
  try {
    return await write();
  } catch (err) {
    // A lost COMMIT reply may have saved the version. Delete bytes only after confirming they are unreferenced.
    const [recorded] = await deps.db
      .select({ id: fileVersions.fileId })
      .from(fileVersions)
      .where(eq(fileVersions.blobKey, key));
    if (!recorded) await discardBlob(deps.blobs, key);
    throw err;
  }
}

export function visibleFilesSql(viewer: ActorRef, workspaceId: string): SQL {
  const channelOk = or(
    isNull(files.channelId),
    sql`${files.channelId} in ${
      viewer.type === "person"
        ? readableChannelsSql({ workspaceId, userId: viewer.id })
        : agentChannelsSql(viewer.id)
    }`,
  ) as SQL;
  const projectViewer =
    viewer.type === "person" ? { workspaceId, userId: viewer.id } : { workspaceId, agentId: viewer.id };
  const projectOk = sql`(${files.projectId} is null or ${files.projectId} in (
    select ${projects.id} from ${projects} where ${visibleProjectsSql(projectViewer)}
  ))`;
  return and(channelOk, projectOk) as SQL;
}

export type FilePayload = { fileName: string; contentType: string } & (
  | { bytes: Uint8Array }
  | { blob: globalThis.Blob; sha256?: string }
);

interface PreparedFile {
  data: Uint8Array | globalThis.Blob;
  fileName: string;
  contentType: string;
  size: number;
  sha256: string;
  detectedType: string | null;
  text: string | null;
}

export async function sha256Of(blob: globalThis.Blob): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of blob.stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

export async function prepareFile(file: FilePayload): Promise<PreparedFile> {
  const data = "bytes" in file ? file.bytes : file.blob;
  const size = "bytes" in file ? file.bytes.byteLength : file.blob.size;
  const head =
    "bytes" in file ? file.bytes.subarray(0, SNIFF_BYTES) : await file.blob.slice(0, SNIFF_BYTES).bytes();
  const sha256 =
    "bytes" in file
      ? new Bun.CryptoHasher("sha256").update(file.bytes).digest("hex")
      : (file.sha256 ?? (await sha256Of(file.blob)));
  const detectedType = sniffType(head, file.fileName);
  const inlineText = detectedType && isTextual(detectedType) && size <= MAX_TEXT_BYTES;
  const text = inlineText
    ? new TextDecoder("utf-8", { fatal: false }).decode(
        "bytes" in file ? file.bytes : await file.blob.bytes(),
      )
    : null;
  return { data, fileName: file.fileName, contentType: file.contentType, size, sha256, detectedType, text };
}

export type Form = Awaited<ReturnType<Request["formData"]>>;

export async function readFormFile(form: Form): Promise<FilePayload> {
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "file_required", "Attach a file");
  if (!file.name.trim()) throw new HttpError(400, "file_name_required", "The file needs a name");
  if (file.size > MAX_UPLOAD_BYTES)
    throw new HttpError(413, "file.too_large", "File is larger than 50 MB", {
      maxBytes: MAX_UPLOAD_BYTES,
    });
  return {
    bytes: new Uint8Array(await file.arrayBuffer()),
    fileName: file.name.trim().slice(0, 255),
    contentType: file.type || "application/octet-stream",
  };
}

type UploadClaim = Pick<typeof uploadSessions.$inferSelect, "id" | "updatedAt">;
type DriveTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Lock order: `projects FOR SHARE` before `drive-quota`/`files`/`upload_sessions`. */
export async function requireLockedProjectComment(
  tx: DriveTx,
  workspaceId: string,
  actor: ActorRef,
  projectId: string,
): Promise<void> {
  const [project] = await tx
    .select()
    .from(projects)
    .where(and(eq(projects.workspaceId, workspaceId), eq(projects.id, projectId)))
    .for("share");
  if (!project) throw notFound("Project not found");
  const viewer =
    actor.type === "person" ? { workspaceId, userId: actor.id } : { workspaceId, agentId: actor.id };
  const access = await resolveProjectAccess(tx as unknown as Db, viewer, project);
  if (!access.canView) throw notFound("Project not found");
  if (!allowsProjectAction(access, "comment")) {
    throw forbidden("You don't have permission for this project action");
  }
}

async function finishUpload(tx: Db, claim: UploadClaim | undefined, row: FileRow, version: FileVersionRow) {
  if (!claim) return;
  const [done] = await tx
    .update(uploadSessions)
    .set({
      status: "done",
      resultFileId: row.id,
      resultVersion: version.version,
      updatedAt: version.createdAt,
    })
    .where(
      and(
        eq(uploadSessions.id, claim.id),
        eq(uploadSessions.status, "completing"),
        eq(uploadSessions.updatedAt, claim.updatedAt),
      ),
    )
    .returning({ id: uploadSessions.id });
  if (!done) throw new HttpError(409, "upload.completing", "This upload is already finishing");
}

class IssueScopeLockRetryError extends Error {
  constructor(readonly projectIds: string[]) {
    super("issue_scope_lock_retry");
  }
}

function viewerOfActor(workspaceId: string, actor: ActorRef) {
  return actor.type === "person" ? { workspaceId, userId: actor.id } : { workspaceId, agentId: actor.id };
}

/** Precheck before staging; authoritative check runs under `projects -> issues` locks in `runWithLockedUploadScope`. */
export async function assertIssueUploadScope(
  db: Db,
  workspaceId: string,
  actor: ActorRef,
  issueId: string,
  expected: { projectId: string | null; channelId: string | null },
): Promise<void> {
  const [issue] = await db
    .select()
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.workspaceId, workspaceId)));
  if (!issue) throw notFound("Issue not found");
  await assertTaskAccess(db, viewerOfActor(workspaceId, actor), issue, "comment");
  if ((issue.projectId ?? null) !== expected.projectId || (issue.channelId ?? null) !== expected.channelId) {
    throw conflict("issue.scope_changed", "This task changed project or channel; retry your upload");
  }
}

/** Lock order: `projects (asc id FOR SHARE)` -> `issues (FOR SHARE)` -> caller writes; retries if issue moved. */
export async function runWithLockedUploadScope<T>(
  db: Db,
  workspaceId: string,
  actor: ActorRef,
  scope: { issueId?: string | null; projectId?: string | null; channelId?: string | null },
  run: (tx: DriveTx) => Promise<T>,
): Promise<T> {
  const expectedProjectId = scope.projectId ?? null;
  const expectedChannelId = scope.channelId ?? null;
  const issueId = scope.issueId;
  if (!issueId) {
    return db.transaction(async (tx) => {
      if (expectedProjectId) {
        await requireLockedProjectComment(tx, workspaceId, actor, expectedProjectId);
      }
      return run(tx);
    });
  }
  let hintProjectIds: string[] = expectedProjectId ? [expectedProjectId] : [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const [probe] = await db
      .select({ projectId: issues.projectId })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.workspaceId, workspaceId)));
    const lockIds = [
      ...new Set([
        ...hintProjectIds,
        ...(expectedProjectId ? [expectedProjectId] : []),
        ...(probe?.projectId ? [probe.projectId] : []),
      ]),
    ].sort();
    try {
      return await db.transaction(async (tx) => {
        if (lockIds.length > 0) {
          await tx
            .select({ id: projects.id })
            .from(projects)
            .where(and(eq(projects.workspaceId, workspaceId), inArray(projects.id, lockIds)))
            .orderBy(asc(projects.id))
            .for("share");
        }
        const lockedSet = new Set(lockIds);
        const [issue] = await tx
          .select()
          .from(issues)
          .where(and(eq(issues.id, issueId), eq(issues.workspaceId, workspaceId)))
          .for("share");
        if (!issue) throw notFound("Issue not found");
        if (issue.projectId && !lockedSet.has(issue.projectId)) {
          throw new IssueScopeLockRetryError([...lockedSet, issue.projectId]);
        }
        const txDb = tx as unknown as Db;
        await assertTaskAccess(txDb, viewerOfActor(workspaceId, actor), issue, "comment");
        if (
          (issue.projectId ?? null) !== expectedProjectId ||
          (issue.channelId ?? null) !== expectedChannelId
        ) {
          throw conflict("issue.scope_changed", "This task changed project or channel; retry your upload");
        }
        if (expectedProjectId) {
          await requireLockedProjectComment(tx, workspaceId, actor, expectedProjectId);
        }
        return run(tx);
      });
    } catch (err) {
      if (err instanceof IssueScopeLockRetryError) {
        hintProjectIds = [...new Set([...hintProjectIds, ...err.projectIds])];
        continue;
      }
      throw err;
    }
  }
  throw conflict("issue.scope_changed", "This task changed project or channel; retry your upload");
}

interface NewFile {
  upload?: UploadClaim;
  inTx?: (tx: Parameters<Parameters<AppDeps["db"]["transaction"]>[0]>[0], row: FileRow) => Promise<void>;
  workspaceId: string;
  title: string;
  author: ActorRef;
  channelId?: string | null;
  threadId?: string | null;
  projectId?: string | null;
  issueId?: string | null;
  note?: string | null;
}

export async function createFile(
  deps: AppDeps,
  input: NewFile & ({ content: StructuredContent } | { file: FilePayload }),
): Promise<{ row: FileRow; version: FileVersionRow }> {
  const { db } = deps;
  const id = newId("file");
  const at = deps.now();
  const kind = "file" in input ? "file" : input.content.kind;
  const key = "file" in input ? blobKey(input.workspaceId, id, 1) : null;
  const file = "file" in input ? await prepareFile(input.file) : null;
  if (input.issueId) {
    await assertIssueUploadScope(db, input.workspaceId, input.author, input.issueId, {
      projectId: input.projectId ?? null,
      channelId: input.channelId ?? null,
    });
  }
  if (file) await assertDriveQuota(db, deps, input.workspaceId, file.size, false);
  const result = await withBlob(deps, key, file, () =>
    runWithLockedUploadScope(
      db,
      input.workspaceId,
      input.author,
      {
        issueId: input.issueId ?? null,
        projectId: input.projectId ?? null,
        channelId: input.channelId ?? null,
      },
      async (tx) => {
        if (file) await assertDriveQuota(tx, deps, input.workspaceId, file.size, true);
        await confirmBlobs(tx, [key]);
        const [row] = await tx
          .insert(files)
          .values({
            id,
            workspaceId: input.workspaceId,
            title: input.title,
            kind,
            version: 1,
            createdBy: input.author,
            updatedBy: input.author,
            channelId: input.channelId ?? null,
            threadId: input.threadId ?? null,
            projectId: input.projectId ?? null,
            createdAt: at,
            updatedAt: at,
          })
          .returning();
        const [version] = await tx
          .insert(fileVersions)
          .values({
            fileId: id,
            version: 1,
            author: input.author,
            note: input.note ?? null,
            createdAt: at,
            ...versionData(deps, input, file, key),
          })
          .returning();
        if (!row || !version) throw new Error("file insert failed");
        await finishUpload(tx, input.upload, row, version);
        await input.inTx?.(tx, row);
        return { row, version };
      },
    ),
  );
  await reindex(deps, { kind: "file", id: result.row.id });
  await publishFile(deps, "file.created", result.row);
  return result;
}

function versionData(
  deps: AppDeps,
  input: { content: StructuredContent } | { file: FilePayload },
  file: PreparedFile | null,
  key: string | null,
): Partial<typeof fileVersions.$inferInsert> {
  if ("content" in input || !file) return { content: "content" in input ? input.content : null };
  return {
    blobKey: key,
    fileName: file.fileName,
    contentType: file.contentType,
    size: file.size,
    sha256: file.sha256,
    detectedType: file.detectedType,
    text: file.text,
    extractStatus:
      !file.text && file.detectedType && extractable(file.detectedType, deps.config.drive)
        ? "pending"
        : "none",
  };
}

export async function addVersion(
  deps: AppDeps,
  input: {
    row: FileRow;
    author: ActorRef;
    parentVersion?: number;
    upload?: UploadClaim;
    title?: string;
    note?: string | null;
  } & ({ content: StructuredContent } | { file: FilePayload }),
): Promise<{ row: FileRow; version: FileVersionRow }> {
  const { db } = deps;
  const { row } = input;
  if (input.parentVersion !== undefined && input.parentVersion !== row.version)
    throw new HttpError(409, "file.version_conflict", "Someone saved a newer version", {
      currentVersion: row.version,
    });
  const kind = "file" in input ? "file" : input.content.kind;
  if (kind !== row.kind)
    throw new HttpError(400, "file.kind_mismatch", `This file is a ${row.kind}`, { kind: row.kind });
  const next = row.version + 1;
  const at = deps.now();
  const key = "file" in input ? blobKey(row.workspaceId, row.id, next) : null;
  const file = "file" in input ? await prepareFile(input.file) : null;
  if (file) await assertDriveQuota(db, deps, row.workspaceId, file.size, false);
  const result = await withBlob(deps, key, file, () =>
    db.transaction(async (tx) => {
      if (row.projectId) {
        await requireLockedProjectComment(tx, row.workspaceId, input.author, row.projectId);
      }
      if (file) await assertDriveQuota(tx, deps, row.workspaceId, file.size, true);
      await confirmBlobs(tx, [key]);
      const [updated] = await tx
        .update(files)
        .set({
          version: next,
          updatedBy: input.author,
          updatedAt: at,
          ...(input.title ? { title: input.title } : {}),
        })
        .where(and(eq(files.id, row.id), eq(files.version, row.version)))
        .returning();
      if (!updated) {
        const [latest] = await tx.select({ version: files.version }).from(files).where(eq(files.id, row.id));
        throw new HttpError(409, "file.version_conflict", "Someone saved a newer version", {
          currentVersion: latest?.version ?? row.version + 1,
        });
      }
      const [version] = await tx
        .insert(fileVersions)
        .values({
          fileId: row.id,
          version: next,
          author: input.author,
          note: input.note ?? null,
          createdAt: at,
          ...versionData(deps, input, file, key),
        })
        .returning();
      if (!version) throw new Error("version insert failed");
      await finishUpload(tx, input.upload, updated, version);
      return { row: updated, version };
    }),
  );
  await reindex(deps, { kind: "file", id: result.row.id });
  await publishFile(deps, "file.updated", result.row);
  deps.whiteboardLive?.fileSaved(result.row, result.version.text);
  return result;
}

export async function fileBytes(deps: AppDeps, v: FileVersionRow) {
  return v.blobKey ? deps.blobs.get(v.blobKey) : null;
}

export async function trashFile(deps: AppDeps, row: FileRow, by: ActorRef): Promise<FileRow> {
  const at = deps.now();
  // Canonical lock order: `projects FOR SHARE` before updating `files` and `search_chunks`.
  const updated = await deps.db.transaction(async (tx) => {
    if (row.projectId) {
      await requireLockedProjectComment(tx, row.workspaceId, by, row.projectId);
    }
    const [r] = await tx
      .update(files)
      .set({
        deletedAt: at,
        deletedBy: by,
        expungeAt: new Date(at.getTime() + TRASH_DAYS * 86_400_000),
        updatedAt: at,
      })
      .where(and(eq(files.id, row.id), eq(files.workspaceId, row.workspaceId)))
      .returning();
    if (r) await unindex(tx, deps, { kind: "file", id: r.id });
    return r;
  });
  if (!updated) throw notFound("File not found");
  await publishFileDeleted(deps, updated);
  deps.whiteboardLive?.fileClosed(updated);
  return updated;
}

export async function restoreFile(deps: AppDeps, row: FileRow, by: ActorRef): Promise<FileRow> {
  // Canonical lock order: `projects FOR SHARE` -> `drive-quota` -> `files`.
  const updated = await deps.db.transaction(async (tx) => {
    if (row.projectId) {
      await requireLockedProjectComment(tx, row.workspaceId, by, row.projectId);
    }
    await lockDriveQuota(tx, row.workspaceId);
    const [current] = await tx
      .select()
      .from(files)
      .where(and(eq(files.id, row.id), eq(files.workspaceId, row.workspaceId)))
      .for("no key update");
    if (!current) throw notFound("File not found");
    if (current.deletedAt !== null) {
      const [fileSum] = await tx
        .select({ total: sql<string>`coalesce(sum(${fileVersions.size}), 0)` })
        .from(fileVersions)
        .where(eq(fileVersions.fileId, row.id));
      const restoreBytes = Number(fileSum?.total ?? 0);
      if (Number.isFinite(restoreBytes) && restoreBytes > 0) {
        // Trash blobs are already counted in usage; avoid double-counting restored file.
        const quotaBytes = workspaceDriveQuotaBytes(deps);
        const usedBytes = await workspaceDriveUsageBytes(tx, row.workspaceId);
        if (usedBytes > quotaBytes) {
          throw new HttpError(413, "drive.quota_exceeded", "Workspace Drive storage quota exceeded", {
            usedBytes,
            incomingBytes: restoreBytes,
            quotaBytes,
          });
        }
      }
    }
    const [restored] = await tx
      .update(files)
      .set({ deletedAt: null, deletedBy: null, expungeAt: null, updatedAt: deps.now() })
      .where(and(eq(files.id, row.id), eq(files.workspaceId, row.workspaceId)))
      .returning();
    return restored;
  });
  if (!updated) throw notFound("File not found");
  await reindex(deps, { kind: "file", id: updated.id });
  await publishFile(deps, "file.created", updated);
  return updated;
}

export async function purgeTrash(deps: AppDeps): Promise<number> {
  const due = await deps.db
    .select()
    .from(files)
    .where(and(isNotNull(files.deletedAt), lte(files.expungeAt, deps.now())))
    .orderBy(asc(files.expungeAt))
    .limit(100);
  if (due.length === 0) return 0;
  const versions = await deps.db
    .select()
    .from(fileVersions)
    .where(
      inArray(
        fileVersions.fileId,
        due.map((r) => r.id),
      ),
    );
  for (const v of versions)
    for (const key of [v.blobKey, v.thumbKey, v.previewKey]) if (key) await deps.blobs.delete(key);
  await deps.db.transaction(async (tx) => {
    await tx.delete(files).where(
      inArray(
        files.id,
        due.map((r) => r.id),
      ),
    );
    for (const r of due) await unindex(tx, deps, { kind: "file", id: r.id });
  });
  return due.length;
}
