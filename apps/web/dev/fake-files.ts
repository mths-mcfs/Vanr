// The Drive and the search, for the fake server: files with their versions, the trash, resumable upload
// sessions (the bytes are only counted, never kept), the search over titles and written text, and an
// answer to a question built from the hits. Every change announces itself on the workspace's socket as
// the real server does. Wired into FakeServer's operations; never part of the production build.
import type * as T from "@vanr/contract";

/** What an operation answers: JSON, or raw bytes for a file's content. */
export type FilesReply = {
  status: number;
  body: unknown;
  bytes?: { data: Uint8Array; type: string };
};

type Scope = { workspaceId: string; user: T.User; role: T.Role };

/** What the fake server lends this module. */
export type FilesHost = {
  now: () => Date;
  id: (prefix: string) => string;
  /** The workspace and the caller of a member-only call, or the error answer. */
  scope: (params: Record<string, unknown>, session: string | undefined) => Scope | FilesReply;
  emit: (workspaceId: string, event: { type: string } & Record<string, unknown>) => void;
  /** Whether the person reads the channel (optional; defaults to allowed when omitted). */
  readsChannel?: (userId: string, channelId: string, workspaceId: string) => boolean;
  /** Whether the person can view a project-scoped file (optional; defaults to allowed when omitted). */
  canSeeProject?: (scope: Scope, projectId: string) => boolean;
  /** Validates upload/write access to a project (404 invisible, 403 viewer, null allowed). */
  checkProjectUpload?: (scope: Scope, projectId: string) => FilesReply | null;
  /** Validates that an issue exists, is writable, and matches `(projectId, channelId)` before uploading. */
  checkIssueUploadScope?: (
    scope: Scope,
    issueId: string,
    expected: { projectId: string | null; channelId: string | null },
  ) => FilesReply | null;
  /** Whether a project is restricted (private/sector) so search omits its files' snippets. */
  isProjectRestricted?: (workspaceId: string, projectId: string) => boolean;
};

type Version = {
  version: number;
  content: T.FileContent;
  author: T.ActorRef;
  createdAt: string;
  note: string | null;
};
export type FakeFile = {
  workspaceId: string;
  id: string;
  title: string;
  kind: T.FileKind;
  channelId: string | null;
  threadId: string | null;
  projectId?: string | null;
  createdBy: T.ActorRef;
  createdAt: string;
  deletedAt: string | null;
  versions: Version[];
};
type Upload = {
  workspaceId: string;
  userId: string;
  id: string;
  fileName: string;
  size: number;
  received: number;
  contentType: string | null;
  title: string | null;
  channelId: string | null;
  threadId: string | null;
  projectId: string | null;
  issueId: string | null;
  fileId: string | null;
  parentVersion: number | null;
  status: T.UploadSession["status"];
  resultFileId: string | null;
};

const DAY_MS = 86_400_000;
const TRASH_DAYS = 30;

const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string, params?: Record<string, unknown>) =>
  reply(status, { error: params ? { code, message, params } : { code, message } });
const notFound = () => fail(404, "not_found", "Not found");

const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const count = (value: unknown) => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isSafeInteger(n) ? n : undefined;
};
const person = (id: string): T.ActorRef => ({ type: "person", id });

export const uploaded = (
  name: string,
  size: number,
  contentType: string,
  extra: Partial<Extract<T.FileContent, { kind: "file" }>> = {},
): T.FileContent => ({
  kind: "file",
  name,
  size,
  contentType,
  detectedType: contentType,
  extract: "none",
  extractError: null,
  hasPreview: false,
  hasThumb: false,
  text: null,
  totalPages: 0,
  ...extra,
});

export class FakeFiles {
  files: FakeFile[] = [];
  uploads: Upload[] = [];
  /** The part size upload sessions announce; tests make it small to see a file go up in parts. */
  partSize = 8 * 1024 * 1024;
  /** The pages of text read from every uploaded file. */
  pages: { page: number; markdown: string }[] = [];

  constructor(private readonly host: FilesHost) {}

  seed(): void {
    const at = (daysAgo: number) => new Date(this.host.now().getTime() - daysAgo * DAY_MS).toISOString();
    const file = (
      id: string,
      title: string,
      kind: T.FileKind,
      createdBy: T.ActorRef,
      versions: Omit<Version, "author">[],
      extra: Partial<FakeFile> = {},
    ): FakeFile => ({
      workspaceId: "workspace_birchwood",
      id,
      title,
      kind,
      channelId: null,
      threadId: null,
      createdBy,
      createdAt: versions[0]?.createdAt ?? at(0),
      deletedAt: null,
      versions: versions.map((version) => ({ ...version, author: createdBy })),
      ...extra,
    });
    this.files = [
      file("fil_plan", "Release plan", "document", person("usr_ana"), [
        {
          version: 1,
          content: { kind: "document", markdown: "# Release plan\nShip the press calendar." },
          createdAt: at(6),
          note: null,
        },
        {
          version: 2,
          content: { kind: "document", markdown: "# Release plan\nShip the press calendar in March." },
          createdAt: at(2),
          note: "Moved to March",
        },
      ]),
      file(
        "fil_notes",
        "field-notes.txt",
        "file",
        { type: "agent", id: "agt_scout" },
        [
          {
            version: 1,
            content: uploaded("field-notes.txt", 2048, "text/plain", {
              text: "Ink drying times by paper weight.",
            }),
            createdAt: at(1),
            note: null,
          },
        ],
        { channelId: "ch_design" },
      ),
      file("fil_budget", "Budget", "table", person("usr_jonas"), [
        {
          version: 1,
          content: {
            kind: "table",
            columns: ["Item", "Cost"],
            rows: [
              ["Paper", "120"],
              ["Ink", "80"],
            ],
          },
          createdAt: at(3),
          note: null,
        },
      ]),
      file(
        "fil_old",
        "Old flyer",
        "document",
        person("usr_jonas"),
        [
          {
            version: 1,
            content: { kind: "document", markdown: "Spring sale" },
            createdAt: at(60),
            note: null,
          },
        ],
        { deletedAt: at(TRASH_DAYS - 2) },
      ),
      file(
        "fil_draft",
        "Draft poster",
        "document",
        person("usr_iris"),
        [{ version: 1, content: { kind: "document", markdown: "Poster" }, createdAt: at(10), note: null }],
        { deletedAt: at(1) },
      ),
    ];
    this.uploads = [];
  }

  private canSee(scope: Scope, file: FakeFile): boolean {
    if (file.workspaceId !== scope.workspaceId) return false;
    if (file.projectId && this.host.canSeeProject && !this.host.canSeeProject(scope, file.projectId)) {
      return false;
    }
    if (
      file.channelId &&
      this.host.readsChannel &&
      !this.host.readsChannel(scope.user.id, file.channelId, scope.workspaceId)
    ) {
      return false;
    }
    return true;
  }

  private find(scope: Scope, id: unknown, trashed = false): FakeFile | undefined {
    const file = this.files.find(
      (each) =>
        each.workspaceId === scope.workspaceId && each.id === id && (each.deletedAt !== null) === trashed,
    );
    return file !== undefined && this.canSee(scope, file) ? file : undefined;
  }

  private canWrite(scope: Scope, file: FakeFile): boolean {
    return !(
      file.projectId &&
      this.host.checkProjectUpload &&
      this.host.checkProjectUpload(scope, file.projectId) !== null
    );
  }

  private mayDelete(file: FakeFile, scope: Scope) {
    return (
      this.canWrite(scope, file) &&
      ((file.createdBy.type === "person" && file.createdBy.id === scope.user.id) || scope.role !== "member")
    );
  }

  private summary(file: FakeFile, scope: Scope): T.File {
    const latest = file.versions.at(-1);
    return {
      id: file.id,
      channelId: file.channelId,
      threadId: file.threadId,
      projectId: file.projectId ?? null,
      createdAt: file.createdAt,
      createdBy: file.createdBy,
      deletable: this.mayDelete(file, scope),
      kind: file.kind,
      title: file.title,
      updatedAt: latest?.createdAt ?? file.createdAt,
      updatedBy: latest?.author ?? file.createdBy,
      version: latest?.version ?? 1,
    };
  }

  private detail(file: FakeFile, scope: Scope, version?: number): T.FileDetail | undefined {
    const shown =
      version === undefined ? file.versions.at(-1) : file.versions.find((each) => each.version === version);
    if (shown === undefined) return undefined;
    return {
      ...this.summary(file, scope),
      content: shown.content,
      editable: this.canWrite(scope, file),
      viewVersion: shown.version,
    };
  }

  private body(file: FakeFile): string {
    const content = file.versions.at(-1)?.content;
    if (content === undefined) return "";
    if (content.kind === "document") return content.markdown;
    if (content.kind === "file") return content.text ?? "";
    if (content.kind === "table") return content.rows.flat().join(" ");
    return "";
  }

  private hits(scope: Scope, q: string, kinds: unknown): T.SearchHit[] {
    const words = q
      .toLowerCase()
      .split(/\s+/)
      .filter((word) => word.length >= 2);
    const wanted = Array.isArray(kinds) ? kinds : typeof kinds === "string" ? kinds.split(",") : undefined;
    if (wanted !== undefined && !wanted.includes("file")) return [];
    return this.files
      .filter((file) => file.workspaceId === scope.workspaceId && file.deletedAt === null)
      .filter((file) => this.canSee(scope, file))
      .filter(
        (file) =>
          !file.projectId ||
          !this.host.isProjectRestricted ||
          !this.host.isProjectRestricted(scope.workspaceId, file.projectId),
      )
      .filter((file) => {
        const haystack = `${file.title} ${this.body(file)}`.toLowerCase();
        return words.length > 0 && words.every((word) => haystack.includes(word));
      })
      .map((file) => ({
        kind: "file" as const,
        sourceId: file.id,
        title: file.title,
        snippet: this.body(file).slice(0, 160),
        channelIds: file.channelId === null ? [] : [file.channelId],
        threadId: null,
        authorId: `${file.createdBy.type}:${file.createdBy.id}`,
        createdAt: file.versions.at(-1)?.createdAt ?? file.createdAt,
        page: null,
      }));
  }

  private session(upload: Upload): T.UploadSession {
    return {
      id: upload.id,
      offset: upload.received,
      size: upload.size,
      partSize: this.partSize,
      status: upload.status,
      expiresAt: new Date(this.host.now().getTime() + DAY_MS).toISOString(),
      fileId: upload.resultFileId,
    };
  }

  /** The operations, by the client's method names; `raw` is the request body as sent. */
  operations(): Record<
    string,
    (
      params: Record<string, unknown>,
      session: string | undefined,
      raw: unknown,
    ) => FilesReply | Promise<FilesReply>
  > {
    const within =
      (
        handler: (
          scope: Scope,
          params: Record<string, unknown>,
          raw: unknown,
        ) => FilesReply | Promise<FilesReply>,
      ) =>
      (params: Record<string, unknown>, session: string | undefined, raw: unknown) => {
        const scope = this.host.scope(params, session);
        return "status" in scope ? scope : handler(scope, params, raw);
      };
    return {
      listFiles: within((scope, params) => {
        const q = text(params.q)?.toLowerCase();
        const files = this.files
          .filter((file) => file.workspaceId === scope.workspaceId && file.deletedAt === null)
          .filter((file) => this.canSee(scope, file))
          .filter((file) => q === undefined || file.title.toLowerCase().includes(q))
          .filter((file) => params.kind === undefined || file.kind === params.kind)
          .filter((file) => params.authorKind === undefined || file.createdBy.type === params.authorKind)
          .map((file) => this.summary(file, scope))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return reply(200, { files });
      }),
      getFile: within((scope, params) => {
        const file = this.find(scope, params.fileId);
        const detail = file && this.detail(file, scope, count(params.version));
        return detail === undefined ? notFound() : reply(200, detail);
      }),
      listFileVersions: within((scope, params) => {
        const file = this.find(scope, params.fileId);
        if (file === undefined) return notFound();
        return reply(200, {
          versions: file.versions.map(({ version, author, createdAt, note }) => ({
            version,
            author,
            createdAt,
            note,
          })),
        });
      }),
      getFileText: within((scope, params) => {
        const file = this.find(scope, params.fileId);
        if (file === undefined) return notFound();
        return reply(200, {
          version: file.versions.at(-1)?.version ?? 1,
          status: this.pages.length ? "ready" : "none",
          pages: this.pages,
        });
      }),
      getFileDownload: within((scope, params) => {
        const file = this.find(scope, params.fileId);
        if (file === undefined) return notFound();
        if (file.kind !== "file")
          return fail(400, "file.not_a_file", "Only uploaded files can be downloaded");
        return reply(200, {
          url: `https://files.vanr.test/${file.id}`,
          expiresAt: new Date(this.host.now().getTime() + 60_000).toISOString(),
        });
      }),
      getFileBlob: within((scope, params) => {
        const file = this.find(scope, params.fileId);
        if (file === undefined) return notFound();
        return {
          status: 200,
          body: null,
          bytes: { data: new TextEncoder().encode(this.body(file)), type: "text/plain" },
        };
      }),
      createFile: within((scope, params) => {
        const title = text(params.title)?.trim();
        const content = params.content as T.FileContent | undefined;
        if (title === undefined || title === "" || content === undefined)
          return fail(400, "invalid_request", "Invalid body");
        const projectId = text(params.projectId)?.trim() || null;
        if (projectId && this.host.checkProjectUpload) {
          const denied = this.host.checkProjectUpload(scope, projectId);
          if (denied) return denied;
        }
        const now = this.host.now().toISOString();
        const file: FakeFile = {
          workspaceId: scope.workspaceId,
          id: this.host.id("fil"),
          title,
          kind: content.kind === "file" ? "file" : content.kind,
          channelId: text(params.channelId) ?? null,
          threadId: null,
          projectId,
          createdBy: person(scope.user.id),
          createdAt: now,
          deletedAt: null,
          versions: [{ version: 1, content, author: person(scope.user.id), createdAt: now, note: null }],
        };
        this.files.push(file);
        this.host.emit(scope.workspaceId, {
          type: "file.created",
          fileId: file.id,
          channelId: file.channelId,
        });
        return reply(201, this.detail(file, scope));
      }),
      createFileVersion: within((scope, params) => {
        const file = this.find(scope, params.fileId);
        if (file === undefined) return notFound();
        if (file.projectId && this.host.checkProjectUpload) {
          const denied = this.host.checkProjectUpload(scope, file.projectId);
          if (denied) return denied;
        }
        const latest = file.versions.at(-1)?.version ?? 0;
        if (count(params.parentVersion) !== latest) {
          return fail(409, "file.version_conflict", "Someone saved a newer version", { version: latest });
        }
        file.versions.push({
          version: latest + 1,
          content: params.content as T.FileContent,
          author: person(scope.user.id),
          createdAt: this.host.now().toISOString(),
          note: text(params.note) ?? null,
        });
        this.host.emit(scope.workspaceId, {
          type: "file.updated",
          fileId: file.id,
          channelId: file.channelId,
        });
        return reply(200, this.detail(file, scope));
      }),
      deleteFile: within((scope, params) => {
        const file = this.find(scope, params.fileId);
        if (file === undefined) return notFound();
        if (file.projectId && this.host.checkProjectUpload) {
          const denied = this.host.checkProjectUpload(scope, file.projectId);
          if (denied) return denied;
        }
        if (!this.mayDelete(file, scope)) return fail(403, "forbidden", "Not yours");
        file.deletedAt = this.host.now().toISOString();
        this.host.emit(scope.workspaceId, {
          type: "file.deleted",
          fileId: file.id,
          channelId: file.channelId,
        });
        return reply(204, null);
      }),
      restoreFile: within((scope, params) => {
        const file = this.find(scope, params.fileId, true);
        if (file === undefined) return notFound();
        if (file.projectId && this.host.checkProjectUpload) {
          const denied = this.host.checkProjectUpload(scope, file.projectId);
          if (denied) return denied;
        }
        if (!this.mayDelete(file, scope)) return fail(403, "forbidden", "Not yours");
        file.deletedAt = null;
        this.host.emit(scope.workspaceId, {
          type: "file.updated",
          fileId: file.id,
          channelId: file.channelId,
        });
        return reply(200, this.detail(file, scope));
      }),
      getFileTrash: within((scope) => {
        const files: T.TrashedFile[] = this.files
          .filter(
            (file) =>
              file.workspaceId === scope.workspaceId && file.deletedAt !== null && this.canSee(scope, file),
          )
          .map((file) => ({
            id: file.id,
            title: file.title,
            kind: file.kind,
            createdBy: file.createdBy,
            deletedAt: file.deletedAt ?? "",
            expungeAt: new Date(Date.parse(file.deletedAt ?? "") + TRASH_DAYS * DAY_MS).toISOString(),
          }));
        return reply(200, { files });
      }),

      createFileUpload: within((scope, params) => {
        const size = count(params.size);
        const fileName = text(params.fileName);
        if (size === undefined || fileName === undefined) return fail(400, "invalid_request", "Invalid body");
        const fileId = text(params.fileId) ?? null;
        const issueId = text(params.issueId)?.trim() || null;
        const channelId = text(params.channelId)?.trim() || null;
        if (fileId !== null && issueId !== null) {
          return fail(400, "invalid_request", "issueId cannot be combined with fileId");
        }
        let projectId = text(params.projectId)?.trim() || null;
        if (fileId !== null) {
          const file = this.find(scope, fileId);
          if (file === undefined) return notFound();
          if (projectId !== null && projectId !== (file.projectId ?? null)) {
            return fail(400, "invalid_request", "projectId cannot differ from the target file's project");
          }
          projectId = file.projectId ?? null;
          if (projectId && this.host.checkProjectUpload) {
            const denied = this.host.checkProjectUpload(scope, projectId);
            if (denied) return denied;
          }
          if (count(params.parentVersion) !== file.versions.at(-1)?.version) {
            return fail(409, "file.version_conflict", "Someone saved a newer version");
          }
        } else {
          if (projectId && this.host.checkProjectUpload) {
            const denied = this.host.checkProjectUpload(scope, projectId);
            if (denied) return denied;
          }
          if (issueId && this.host.checkIssueUploadScope) {
            const scopeErr = this.host.checkIssueUploadScope(scope, issueId, { projectId, channelId });
            if (scopeErr) return scopeErr;
          }
        }
        const upload: Upload = {
          workspaceId: scope.workspaceId,
          userId: scope.user.id,
          id: this.host.id("upl"),
          fileName,
          size,
          received: 0,
          contentType: text(params.contentType) ?? null,
          title: text(params.title)?.trim() || null,
          channelId,
          threadId: text(params.threadId)?.trim() || null,
          projectId,
          issueId,
          fileId,
          parentVersion: count(params.parentVersion) ?? null,
          status: "open",
          resultFileId: null,
        };
        this.uploads.push(upload);
        return reply(201, this.session(upload));
      }),
      getFileUpload: within((scope, params) => {
        const upload = this.uploads.find(
          (each) =>
            each.id === params.uploadId &&
            each.userId === scope.user.id &&
            each.workspaceId === scope.workspaceId,
        );
        return upload === undefined ? notFound() : reply(200, this.session(upload));
      }),
      replaceFileUpload: within((scope, params, raw) => {
        const upload = this.uploads.find(
          (each) =>
            each.id === params.uploadId &&
            each.userId === scope.user.id &&
            each.workspaceId === scope.workspaceId,
        );
        if (upload === undefined) return notFound();
        if (upload.status !== "open") return fail(409, "upload.closed", "This upload is closed");
        const offset = count(params.offset);
        if (offset !== upload.received) {
          return fail(409, "upload.offset_mismatch", "Wrong offset", { offset: upload.received });
        }
        const size = raw instanceof Blob ? raw.size : raw instanceof Uint8Array ? raw.byteLength : 0;
        if (size === 0) return fail(400, "upload.empty_part", "Empty part");
        upload.received = Math.min(upload.size, upload.received + size);
        return reply(200, this.session(upload));
      }),
      completeFileUpload: within((scope, params) => {
        const upload = this.uploads.find(
          (each) =>
            each.id === params.uploadId &&
            each.userId === scope.user.id &&
            each.workspaceId === scope.workspaceId,
        );
        if (upload === undefined) return notFound();
        // Completing again gives back what the first completion made, as the server does.
        if (upload.status === "done" && upload.resultFileId !== null) {
          const made = this.find(scope, upload.resultFileId);
          if (made !== undefined) return reply(200, this.detail(made, scope));
          return notFound();
        }
        if (upload.received < upload.size) return fail(409, "upload.incomplete", "Parts are missing");
        const now = this.host.now().toISOString();
        const content = uploaded(
          upload.fileName,
          upload.size,
          upload.contentType ?? "application/octet-stream",
        );
        let file = upload.fileId === null ? undefined : this.find(scope, upload.fileId);
        if (upload.fileId !== null && file === undefined) return notFound();
        const effectiveProjectId = file ? (file.projectId ?? null) : upload.projectId;
        if (effectiveProjectId && this.host.checkProjectUpload) {
          const denied = this.host.checkProjectUpload(scope, effectiveProjectId);
          if (denied) return denied;
        }
        if (file === undefined && upload.issueId && this.host.checkIssueUploadScope) {
          const scopeErr = this.host.checkIssueUploadScope(scope, upload.issueId, {
            projectId: upload.projectId,
            channelId: upload.channelId,
          });
          if (scopeErr) return scopeErr;
        }
        if (file === undefined) {
          file = {
            workspaceId: scope.workspaceId,
            id: this.host.id("fil"),
            title: upload.title ?? upload.fileName,
            kind: "file",
            channelId: upload.channelId,
            threadId: upload.threadId,
            projectId: upload.projectId,
            createdBy: person(scope.user.id),
            createdAt: now,
            deletedAt: null,
            versions: [{ version: 1, content, author: person(scope.user.id), createdAt: now, note: null }],
          };
          this.files.push(file);
          this.host.emit(scope.workspaceId, {
            type: "file.created",
            fileId: file.id,
            channelId: file.channelId,
          });
        } else {
          const latest = file.versions.at(-1)?.version ?? 0;
          // Someone saved while the parts went up: the version this one replaces is no longer the current one.
          if (upload.parentVersion !== null && upload.parentVersion !== latest) {
            return fail(409, "file.version_conflict", "Someone saved a newer version");
          }
          file.versions.push({
            version: latest + 1,
            content,
            author: person(scope.user.id),
            createdAt: now,
            note: null,
          });
          this.host.emit(scope.workspaceId, {
            type: "file.updated",
            fileId: file.id,
            channelId: file.channelId,
          });
        }
        upload.status = "done";
        upload.resultFileId = file.id;
        return reply(200, this.detail(file, scope));
      }),
      deleteFileUpload: within((scope, params) => {
        const at = this.uploads.findIndex(
          (each) =>
            each.id === params.uploadId &&
            each.userId === scope.user.id &&
            each.workspaceId === scope.workspaceId,
        );
        if (at === -1) return notFound();
        this.uploads.splice(at, 1);
        return reply(204, null);
      }),
      uploadFile: within((scope, _params, raw) => {
        if (!(raw instanceof FormData))
          return fail(400, "file_required", "Send the file as multipart/form-data");
        const entry = raw.get("file");
        if (!(entry instanceof Blob)) return fail(400, "file_required", "File is required");
        const fileName =
          "name" in entry && typeof entry.name === "string" && entry.name ? entry.name : "file";
        const titleField = raw.get("title");
        const title = typeof titleField === "string" && titleField.trim() ? titleField.trim() : fileName;
        const channelIdField = raw.get("channelId");
        const channelId =
          typeof channelIdField === "string" && channelIdField.trim() ? channelIdField.trim() : null;
        const projectIdField = raw.get("projectId");
        const projectId =
          typeof projectIdField === "string" && projectIdField.trim() ? projectIdField.trim() : null;
        const issueIdField = raw.get("issueId");
        const issueId = typeof issueIdField === "string" && issueIdField.trim() ? issueIdField.trim() : null;
        if (projectId && this.host.checkProjectUpload) {
          const denied = this.host.checkProjectUpload(scope, projectId);
          if (denied) return denied;
        }
        if (issueId && this.host.checkIssueUploadScope) {
          const scopeErr = this.host.checkIssueUploadScope(scope, issueId, { projectId, channelId });
          if (scopeErr) return scopeErr;
        }
        const now = this.host.now().toISOString();
        const isBoard = fileName.toLowerCase().endsWith(".excalidraw");
        const content = uploaded(fileName, entry.size, entry.type || "application/octet-stream", {
          text: isBoard
            ? JSON.stringify({ type: "excalidraw", version: 2, elements: [], appState: {}, files: {} })
            : null,
        });
        const file: FakeFile = {
          workspaceId: scope.workspaceId,
          id: this.host.id("fil"),
          title,
          kind: "file",
          channelId,
          threadId: null,
          projectId,
          createdBy: person(scope.user.id),
          createdAt: now,
          deletedAt: null,
          versions: [{ version: 1, content, author: person(scope.user.id), createdAt: now, note: null }],
        };
        this.files.push(file);
        this.host.emit(scope.workspaceId, { type: "file.created", fileId: file.id, channelId });
        return reply(201, this.detail(file, scope));
      }),
      uploadFileVersion: within(async (scope, params, raw) => {
        if (!(raw instanceof FormData))
          return fail(400, "file_required", "Send the file as multipart/form-data");
        const entry = raw.get("file");
        if (!(entry instanceof Blob)) return fail(400, "file_required", "File is required");
        const initialFile = this.find(scope, params.fileId);
        if (initialFile === undefined) return notFound();
        if (initialFile.projectId && this.host.checkProjectUpload) {
          const denied = this.host.checkProjectUpload(scope, initialFile.projectId);
          if (denied) return denied;
        }
        const initialLatest = initialFile.versions.at(-1);
        const initialFileName =
          "name" in entry && typeof entry.name === "string" && entry.name
            ? entry.name
            : initialLatest?.content.kind === "file"
              ? initialLatest.content.name
              : initialFile.title;
        const mime = entry.type || "application/octet-stream";
        const isTextual =
          mime.startsWith("text/") ||
          mime === "application/json" ||
          /\.(excalidraw|canvas|json|md|txt)$/i.test(initialFileName);
        // Await reading uploaded bytes BEFORE checking `parentVersion` and mutating `file.versions`
        // so two concurrent uploads with the same `parentVersion` serialize cleanly (one 200, one 409).
        const readText = isTextual ? await entry.text() : null;

        const file = this.find(scope, params.fileId);
        if (file === undefined) return notFound();
        if (file.projectId && this.host.checkProjectUpload) {
          const denied = this.host.checkProjectUpload(scope, file.projectId);
          if (denied) return denied;
        }
        const latest = file.versions.at(-1);
        const rawParent = raw.get("parentVersion") ?? raw.get("expectedVersion");
        if (typeof rawParent === "string" && rawParent.trim() !== "") {
          const expected = Number(rawParent);
          if (!Number.isInteger(expected) || expected < 1) {
            return fail(400, "invalid_request", "parentVersion must be a positive integer");
          }
          if (expected !== (latest?.version ?? 0)) {
            return fail(409, "file.version_conflict", "Someone saved a newer version", {
              currentVersion: latest?.version ?? 1,
            });
          }
        }
        const fileName =
          "name" in entry && typeof entry.name === "string" && entry.name
            ? entry.name
            : latest?.content.kind === "file"
              ? latest.content.name
              : file.title;
        const prevText = latest?.content.kind === "file" ? latest.content.text : null;
        const uploadedText = isTextual ? readText : prevText;
        const noteField = raw.get("note");
        const now = this.host.now().toISOString();
        file.versions.push({
          version: (latest?.version ?? 0) + 1,
          content: uploaded(fileName, entry.size, mime, {
            text: uploadedText,
          }),
          author: person(scope.user.id),
          createdAt: now,
          note: typeof noteField === "string" && noteField.trim() ? noteField.trim() : null,
        });
        this.host.emit(scope.workspaceId, {
          type: "file.updated",
          fileId: file.id,
          channelId: file.channelId,
        });
        return reply(200, this.detail(file, scope));
      }),

      getSearch: within((scope, params) => {
        const q = text(params.q) ?? "";
        const limit = count(params.limit) ?? 30;
        return reply(200, { hits: this.hits(scope, q, params.kinds).slice(0, limit) });
      }),
      askSearch: within((scope, params) => {
        const sources = this.hits(scope, text(params.q) ?? "", undefined)
          .slice(0, 3)
          .map((hit, index) => ({ ...hit, n: index + 1 }));
        const blocks =
          sources.length === 0
            ? []
            : [{ text: `The workspace mentions this in ${sources[0]?.title}.`, sources: [1] }];
        return reply(200, { blocks, sources, testModel: true });
      }),
    };
  }
}
