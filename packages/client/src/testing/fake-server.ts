// An in-memory Vanr server behind a fetch function: account, workspaces, channels and messages, with the
// real error envelope. For the client's own tests and for building the web app before the server lands.
//
//   const server = createFakeServer();
//   const client = createClient({ fetch: server.fetch });
//
// Routes the table knows but this fake doesn't implement answer 501; unknown paths answer 404
// `route_not_found`, like the server.
import type * as T from "@vanr/contract";
import { endpoints, type MethodName } from "../api/index.ts";
import * as C from "../contract-schemas.ts";
import { pathParamNames } from "../endpoint.ts";
import type { ServerErrorCode } from "../errors.ts";
import * as s from "../schema.ts";

class Fail extends Error {
  constructor(
    readonly status: number,
    readonly code: ServerErrorCode,
    message: string,
    readonly params?: Record<string, unknown>,
  ) {
    super(message);
  }
}

interface Request {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
}

type Handler = (req: Request) => unknown;

export interface FakeSector {
  id: string;
  workspaceId: string;
  name: string;
  archivedAt: string | null;
  memberIds: string[];
  leadIds: string[];
}

export interface FakeState {
  users: T.User[];
  workspaces: (T.Workspace & { settings: { timezone: string } })[];
  members: (T.Person & { workspaceId: string })[];
  channels: (Omit<T.Channel, "isMember" | "unreadCount"> & { workspaceId: string; memberIds: string[] })[];
  messages: T.Message[];
  /** Per person and channel: id of the last message they read. */
  reads: Map<string, string>;
  sectors: FakeSector[];
  projects: (Omit<T.Project, "openIssueCount" | "statuses"> & { workspaceId: string })[];
  projectMembers: (Omit<T.ProjectMember, "name" | "handle"> & { workspaceId: string })[];
  projectStatuses: (T.ProjectStatus & { workspaceId: string })[];
  issueColumns: (T.IssueColumn & { workspaceId: string })[];
  issues: (T.Issue & { workspaceId: string; parentId: string | null })[];
  issueActivity: (T.IssueActivity & { workspaceId: string; issueId: string })[];
  issueChecklists: (T.IssueChecklist & { workspaceId: string })[];
  issueLinks: (T.IssueLink & { workspaceId: string })[];
  workTags: (T.WorkTag & { workspaceId: string })[];
  files: {
    id: string;
    workspaceId: string;
    channelId: string | null;
    threadId?: string | null;
    projectId?: string | null;
    title?: string;
    kind?: T.FileKind;
    version?: number;
    createdBy?: T.ActorRef;
    updatedBy?: T.ActorRef;
    content?: T.FileContent;
    fileName?: string;
    size?: number;
    contentType?: string;
    deletedAt: string | null;
  }[];
  uploads: {
    id: string;
    workspaceId: string;
    userId: string;
    fileId: string | null;
    parentVersion: number | null;
    fileName: string;
    size: number;
    received: number;
    contentType: string;
    title: string | null;
    channelId: string | null;
    threadId: string | null;
    projectId: string | null;
    status: T.UploadSession["status"];
    expiresAt: string;
    resultFileId: string | null;
    resultVersion: number | null;
  }[];
  wikiPages: {
    id: string;
    workspaceId: string;
    slug: string;
    title: string;
    deletedAt: string | null;
    access: { kind: "private"; userIds: string[] } | { kind: "channel"; channelId: string } | null;
  }[];
  bases: {
    id: string;
    workspaceId: string;
    title: string;
    pageId: string | null;
    sourceFileId: string | null;
  }[];
  baseRows: {
    id: string;
    workspaceId: string;
    databaseId: string;
    tableId: string;
    title: string;
    linkedDatabaseIds?: string[];
  }[];
}

export interface FakeServerOptions {
  /** Who is signed in; null answers 401 to everything that needs a session. Default: the first seed user. */
  actingUser?: string | null;
  /** Starts empty instead of with the sample workspace. */
  empty?: boolean;
  /** Clock for createdAt fields (tests pass a fixed one). */
  now?: () => Date;
}

export interface FakeServer {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  state: FakeState;
  signIn(userId: string | null): void;
  /** Ids from the sample data, for tests. */
  sample: { workspaceId: string; defaultChannelId: string; userId: string };
}

const SAMPLE_TIME = "2026-11-02T09:00:00.000Z";
const PROJECT_STAGES: readonly T.IssueStage[] = ["todo", "in_progress", "reviewing", "done", "canceled"];
const DEFAULT_PROJECT_STATUSES: readonly {
  name: string;
  stage: T.IssueStage;
  color: T.ProjectTone;
}[] = [
  { name: "To do", stage: "todo", color: "ink" },
  { name: "In progress", stage: "in_progress", color: "cobalt" },
  { name: "In review", stage: "reviewing", color: "amber" },
  { name: "Done", stage: "done", color: "moss" },
  { name: "Canceled", stage: "canceled", color: "clay" },
];
const TONE_SCHEMA = s.literal("amber", "clay", "cobalt", "ink", "moss", "rose", "teal", "violet");
const VISIBILITY_SCHEMA = s.literal("private", "sector", "workspace");
const VIEW_TYPE_SCHEMA = s.literal("board", "calendar", "list", "timeline");
const MEMBER_ROLE_SCHEMA = s.literal("editor", "manager", "viewer");
const STAGE_SCHEMA = s.literal("todo", "in_progress", "reviewing", "done", "canceled");
const PRIORITY_SCHEMA = s.literal("high", "low", "medium", "none", "urgent");
const ACTOR_SCHEMA = s.object({ type: s.literal("person", "agent"), id: s.string });
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMMENT_FILES_MAX = 10;
const COMMENT_PAGE_REFS_MAX = 20;
const MAX_ISSUE_LINKS = 100;
const UPLOAD_SESSION_MS = 24 * 60 * 60_000;
const MAX_UPLOAD_PART_BYTES = 16 * 1024 * 1024;

function isIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function seedWorkspaceColumns(workspaceId: string): (T.IssueColumn & { workspaceId: string })[] {
  return PROJECT_STAGES.map((stage, position) => ({
    id: `col_${workspaceId}_${stage}`,
    workspaceId,
    projectId: null,
    name: "",
    stage,
    color: null,
    position,
    agentId: null,
  }));
}

function seedProjectStatuses(
  workspaceId: string,
  projectId: string,
  nextId: (prefix: string) => string,
): (T.ProjectStatus & { workspaceId: string })[] {
  return DEFAULT_PROJECT_STATUSES.map((st, position) => ({
    id: nextId("col_"),
    workspaceId,
    projectId,
    name: st.name,
    stage: st.stage,
    color: st.color,
    position,
    agentId: null,
  }));
}

function person(user: T.User, role: T.Role, handle: string, timezone: string, workspaceId: string) {
  return {
    workspaceId,
    userId: user.id,
    name: user.name,
    email: user.email,
    handle,
    image: null,
    avatarUrl: null,
    role,
    timezone,
    online: false,
    lastOnlineAt: null,
    memberSince: SAMPLE_TIME,
  };
}

function emptyMessage(
  fields: Pick<T.Message, "author" | "body" | "channelId" | "createdAt" | "id">,
): T.Message {
  return {
    actions: [],
    agentMentionIds: [],
    clientId: null,
    editedAt: null,
    memories: [],
    meta: {},
    reactions: [],
    receipts: { claimedBy: [], handled: [], viewedBy: [] },
    replyCount: 0,
    runId: null,
    threadId: null,
    usage: null,
    ...fields,
  };
}

/** A small workspace with two people, three channels and a short conversation. */
function sampleState(): FakeState {
  const ada: T.User = { id: "user_ada", email: "ada@harbor.example", image: null, name: "Ada Park" };
  const sam: T.User = { id: "user_sam", email: "sam@harbor.example", image: null, name: "Sam Rivera" };
  const workspaceId = "workspace_harbor";
  const channel = (id: string, name: string, topic: string, isGeneral: boolean, memberIds: string[]) => ({
    id,
    workspaceId,
    name,
    topic,
    isGeneral,
    visibility: "public" as const,
    budgetPerMonthUsd: null,
    createdAt: SAMPLE_TIME,
    memberIds,
  });
  const at = (minute: number) => `2026-11-02T09:${String(minute).padStart(2, "0")}:00.000Z`;
  const by = (id: string): T.ActorRef => ({ id, type: "person" });
  return {
    users: [ada, sam],
    workspaces: [
      {
        id: workspaceId,
        name: "Harbor Labs",
        context: "A small team building tide sensors.",
        logo: null,
        settings: { timezone: "Europe/Lisbon" },
      },
    ],
    members: [
      person(ada, "owner", "ada", "Europe/Lisbon", workspaceId),
      person(sam, "member", "sam", "America/Toronto", workspaceId),
    ],
    channels: [
      channel("ch_general", "general", "Anything for the whole team", true, [ada.id, sam.id]),
      channel("ch_firmware", "firmware", "Sensor firmware and releases", false, [ada.id, sam.id]),
      channel("ch_field", "field-tests", "Notes from the pier", false, [sam.id]),
    ],
    messages: [
      emptyMessage({
        id: "msg_1",
        channelId: "ch_general",
        author: by(ada.id),
        body: "Morning! Pier test at 2pm.",
        createdAt: at(1),
      }),
      emptyMessage({
        id: "msg_2",
        channelId: "ch_general",
        author: by(sam.id),
        body: "I'll bring the spare buoy.",
        createdAt: at(4),
      }),
      emptyMessage({
        id: "msg_3",
        channelId: "ch_firmware",
        author: by(sam.id),
        body: "v0.9 flashes fine on rev B.",
        createdAt: at(7),
      }),
    ],
    reads: new Map(),
    sectors: [
      {
        id: "sec_hardware",
        workspaceId,
        name: "Hardware",
        archivedAt: null,
        memberIds: [ada.id, sam.id],
        leadIds: [ada.id],
      },
    ],
    projects: [
      {
        id: "prj_firmware",
        workspaceId,
        sectorId: "sec_hardware",
        name: "Harbor firmware",
        description: "Tide sensor firmware milestones.",
        color: "cobalt",
        icon: null,
        visibility: "workspace",
        position: 0,
        defaultView: "list",
        archivedAt: null,
        createdBy: ada.id,
        createdAt: SAMPLE_TIME,
        updatedAt: SAMPLE_TIME,
      },
      {
        id: "prj_board",
        workspaceId,
        sectorId: null,
        name: "Board roadmap",
        description: "Private leadership planning.",
        color: "violet",
        icon: null,
        visibility: "private",
        position: 1,
        defaultView: "board",
        archivedAt: null,
        createdBy: ada.id,
        createdAt: SAMPLE_TIME,
        updatedAt: SAMPLE_TIME,
      },
    ],
    projectMembers: [
      {
        workspaceId,
        projectId: "prj_board",
        userId: ada.id,
        role: "manager",
        createdAt: SAMPLE_TIME,
      },
    ],
    projectStatuses: [
      ...DEFAULT_PROJECT_STATUSES.map((st, position) => ({
        id: `col_prj_firmware_${st.stage}`,
        workspaceId,
        projectId: "prj_firmware",
        name: st.name,
        stage: st.stage,
        color: st.color,
        position,
        agentId: null,
      })),
      ...DEFAULT_PROJECT_STATUSES.map((st, position) => ({
        id: `col_prj_board_${st.stage}`,
        workspaceId,
        projectId: "prj_board",
        name: st.name,
        stage: st.stage,
        color: st.color,
        position,
        agentId: null,
      })),
    ],
    issueColumns: seedWorkspaceColumns(workspaceId),
    issues: [],
    issueActivity: [],
    issueChecklists: [],
    issueLinks: [],
    workTags: [],
    files: [],
    uploads: [],
    wikiPages: [],
    bases: [],
    baseRows: [],
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const errorResponse = (status: number, code: string, message: string, params?: Record<string, unknown>) =>
  json({ error: params ? { code, message, params } : { code, message } }, status);

function bodyOf<V>(schema: s.Schema<V>, body: unknown): V {
  const r = schema.check(body, "$");
  if (!r.ok)
    throw new Fail(400, "invalid_request", "Invalid body", {
      path: r.issue.path,
      expected: r.issue.expected,
    });
  return r.value;
}

function compile(path: string): { re: RegExp; names: string[] } {
  const base = path.split("?")[0] ?? "";
  const names = pathParamNames(base);
  const re = new RegExp(
    `^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:[A-Za-z]\w*/g, "([^/]+)")}$`,
  );
  return { re, names };
}

const ROUTES = Object.entries(endpoints).map(([name, ep]) => ({ name, ep, ...compile(ep.path) }));

export function createFakeServer(options: FakeServerOptions = {}): FakeServer {
  const state: FakeState = options.empty
    ? {
        users: [],
        workspaces: [],
        members: [],
        channels: [],
        messages: [],
        reads: new Map(),
        sectors: [],
        projects: [],
        projectMembers: [],
        projectStatuses: [],
        issueColumns: [],
        issues: [],
        issueActivity: [],
        issueChecklists: [],
        issueLinks: [],
        workTags: [],
        files: [],
        uploads: [],
        wikiPages: [],
        bases: [],
        baseRows: [],
      }
    : sampleState();
  let me: string | null =
    options.actingUser === undefined ? (state.users[0]?.id ?? null) : options.actingUser;
  const now = options.now ?? (() => new Date());
  let seq = 100;
  const newId = (prefix: string) => `${prefix}${seq++}`;

  const user = () => {
    const u = state.users.find((x) => x.id === me);
    if (!u) throw new Fail(401, "unauthorized", "Sign in to continue");
    return u;
  };
  const membership = (workspaceId: string | undefined) => {
    const u = user();
    const m = state.members.find((x) => x.workspaceId === workspaceId && x.userId === u.id);
    if (!m) throw new Fail(404, "not_found", "Workspace not found");
    return m;
  };
  const channelIn = (req: Request) => {
    const m = membership(req.params.workspaceId);
    const c = state.channels.find((x) => x.id === req.params.channelId && x.workspaceId === m.workspaceId);
    if (!c || (c.visibility === "private" && !c.memberIds.includes(m.userId))) {
      throw new Fail(404, "not_found", "Channel not found");
    }
    return { m, c };
  };
  const unread = (userId: string, channelId: string) => {
    const lastRead = state.reads.get(`${userId}:${channelId}`);
    const list = state.messages.filter((x) => x.channelId === channelId && x.threadId === null);
    const from = lastRead ? list.findIndex((x) => x.id === lastRead) + 1 : 0;
    return list.slice(from).filter((x) => x.author.id !== userId).length;
  };
  const toChannel = (c: FakeState["channels"][number], userId: string): T.Channel => ({
    id: c.id,
    name: c.name,
    topic: c.topic,
    isGeneral: c.isGeneral,
    visibility: c.visibility,
    budgetPerMonthUsd: c.budgetPerMonthUsd,
    createdAt: c.createdAt,
    isMember: c.memberIds.includes(userId),
    unreadCount: c.memberIds.includes(userId) ? unread(userId, c.id) : 0,
  });
  const workspaceOf = (id: string | undefined) => {
    const w = state.workspaces.find((x) => x.id === id);
    if (!w) throw new Fail(404, "not_found", "Workspace not found");
    return w;
  };
  const toWorkspace = (w: FakeState["workspaces"][number]): T.Workspace => ({
    id: w.id,
    name: w.name,
    context: w.context,
    logo: w.logo,
  });
  const messageIn = (req: Request) => {
    const m = membership(req.params.workspaceId);
    const msg = state.messages.find((x) => x.id === req.params.messageId);
    const c = msg && state.channels.find((x) => x.id === msg.channelId && x.workspaceId === m.workspaceId);
    if (!msg || !c || (c.visibility === "private" && !c.memberIds.includes(m.userId))) {
      throw new Fail(404, "not_found", "Message not found");
    }
    return { m, msg };
  };
  const reactionsOf = (msg: T.Message) => ({ reactions: msg.reactions });
  const isAdmin = (role: T.Role) => role === "owner" || role === "admin";
  const requireWritableSector = (m: FakeState["members"][number], sectorId: string) => {
    const sec = state.sectors.find((x) => x.workspaceId === m.workspaceId && x.id === sectorId);
    if (!sec || (!isAdmin(m.role) && !sec.memberIds.includes(m.userId))) {
      throw new Fail(404, "not_found", "Sector not found");
    }
    if (sec.archivedAt !== null) {
      throw new Fail(409, "sector.archived", "The sector is archived");
    }
  };
  const projectRoleOf = (
    m: FakeState["members"][number],
    p: FakeState["projects"][number],
  ): "none" | "viewer" | "editor" | "manager" => {
    if (p.workspaceId !== m.workspaceId) return "none";
    if (isAdmin(m.role)) return "manager";
    const isCreator = p.createdBy !== null && p.createdBy === m.userId;
    const sec = p.sectorId
      ? state.sectors.find((x) => x.workspaceId === m.workspaceId && x.id === p.sectorId)
      : undefined;
    if (p.visibility === "workspace") {
      return isCreator || sec?.leadIds.includes(m.userId) ? "manager" : "editor";
    }
    if (p.visibility === "sector") {
      if (!p.sectorId) return isCreator ? "manager" : "none";
      if (!sec?.memberIds.includes(m.userId)) return "none";
      return isCreator || sec.leadIds.includes(m.userId) ? "manager" : "editor";
    }
    const pm = state.projectMembers.find(
      (x) => x.workspaceId === m.workspaceId && x.projectId === p.id && x.userId === m.userId,
    );
    return pm?.role ?? "none";
  };
  const projectStatusesOf = (workspaceId: string, projectId: string): T.ProjectStatus[] =>
    state.projectStatuses
      .filter((x) => x.workspaceId === workspaceId && x.projectId === projectId)
      .sort((a, b) => a.position - b.position)
      .map(({ workspaceId: _w, ...st }) => st);
  const saveProjectStatusOrder = (ordered: (T.ProjectStatus & { workspaceId: string })[]) => {
    const sorted = [...ordered].sort(
      (a, b) => PROJECT_STAGES.indexOf(a.stage) - PROJECT_STAGES.indexOf(b.stage),
    );
    sorted.forEach((st, idx) => {
      st.position = idx;
    });
  };
  const readsChannel = (m: FakeState["members"][number], channelId: string) => {
    const c = state.channels.find((x) => x.id === channelId && x.workspaceId === m.workspaceId);
    return Boolean(c && (c.visibility === "public" || c.memberIds.includes(m.userId)));
  };
  const canSeeFile = (m: FakeState["members"][number], fileId: string) => {
    const f = state.files.find(
      (x) => x.id === fileId && x.workspaceId === m.workspaceId && x.deletedAt === null,
    );
    if (!f) return false;
    if (f.projectId) {
      const p = state.projects.find((x) => x.workspaceId === m.workspaceId && x.id === f.projectId);
      if (!p || projectRoleOf(m, p) === "none") return false;
    }
    return f.channelId === null || readsChannel(m, f.channelId);
  };
  const canReadWikiPage = (
    m: FakeState["members"][number],
    page: FakeState["wikiPages"][number],
  ): boolean => {
    if (page.workspaceId !== m.workspaceId || page.deletedAt !== null) return false;
    if (!page.access) return true;
    if (page.access.kind === "private") return page.access.userIds.includes(m.userId);
    return readsChannel(m, page.access.channelId);
  };
  const canReadBase = (m: FakeState["members"][number], base: FakeState["bases"][number]): boolean => {
    if (base.workspaceId !== m.workspaceId) return false;
    if (base.pageId) {
      const page = state.wikiPages.find((p) => p.workspaceId === m.workspaceId && p.id === base.pageId);
      if (!page || !canReadWikiPage(m, page)) return false;
    }
    if (base.sourceFileId && !canSeeFile(m, base.sourceFileId)) return false;
    return true;
  };
  const parseHttpUrl = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2000) return null;
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
      return trimmed;
    } catch {
      return null;
    }
  };
  const canWriteFileProject = (m: FakeState["members"][number], f: FakeState["files"][number]): boolean => {
    if (!f.projectId) return true;
    const p = state.projects.find((x) => x.workspaceId === m.workspaceId && x.id === f.projectId);
    if (!p) return false;
    const role = projectRoleOf(m, p);
    return role === "editor" || role === "manager";
  };
  const toFileSummary = (f: FakeState["files"][number], m: FakeState["members"][number]): T.File => {
    const canWrite = canWriteFileProject(m, f);
    const createdBy = f.createdBy ?? { type: "person", id: m.userId };
    const mayDelete = isAdmin(m.role) || (createdBy.type === "person" && createdBy.id === m.userId);
    return {
      id: f.id,
      title: f.title ?? f.id,
      kind: f.kind ?? "file",
      version: f.version ?? 1,
      createdBy,
      updatedBy: f.updatedBy ?? createdBy,
      createdAt: SAMPLE_TIME,
      updatedAt: SAMPLE_TIME,
      channelId: f.channelId,
      threadId: f.threadId ?? null,
      projectId: f.projectId ?? null,
      deletable: canWrite && mayDelete,
    };
  };
  const toFileDetail = (
    f: FakeState["files"][number],
    m: FakeState["members"][number],
    fileName?: string,
    size?: number,
    contentType?: string,
    viewVersion?: number,
  ): T.FileDetail => {
    const canWrite = canWriteFileProject(m, f);
    const resolvedType = contentType ?? f.contentType ?? "application/octet-stream";
    return {
      ...toFileSummary(f, m),
      content: f.content ?? {
        kind: "file",
        name: fileName ?? f.fileName ?? f.title ?? f.id,
        contentType: resolvedType,
        size: size ?? f.size ?? 0,
        text: null,
        detectedType: resolvedType,
        extract: "none",
        extractError: null,
        totalPages: 0,
        hasThumb: false,
        hasPreview: false,
      },
      viewVersion: viewVersion ?? f.version ?? 1,
      editable: canWrite,
    };
  };
  const parseOptionalProjectId = (raw: string | undefined): string | null => {
    if (raw === undefined) return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) {
      throw new Fail(400, "invalid_request", "Invalid projectId");
    }
    return trimmed;
  };
  const activeUploadFor = (m: FakeState["members"][number], uploadId: string | undefined) => {
    const upload = state.uploads.find(
      (u) => u.id === uploadId && u.workspaceId === m.workspaceId && u.userId === m.userId,
    );
    if (!upload || Date.parse(upload.expiresAt) <= now().getTime()) {
      throw new Fail(404, "not_found", "Upload not found");
    }
    return upload;
  };
  const toUploadSession = (upload: FakeState["uploads"][number]): T.UploadSession => ({
    id: upload.id,
    offset: upload.received,
    size: upload.size,
    partSize: 8 * 1024 * 1024,
    status: upload.status,
    expiresAt: upload.expiresAt,
    fileId: upload.resultFileId,
  });
  const linkTargetExists = (link: FakeState["issueLinks"][number]): boolean => {
    if (link.targetKind === "url") return true;
    if (link.targetKind === "wiki_page") {
      return Boolean(
        link.targetId &&
          state.wikiPages.some((p) => p.workspaceId === link.workspaceId && p.id === link.targetId),
      );
    }
    if (link.targetKind === "base") {
      return Boolean(
        link.targetId &&
          state.bases.some((b) => b.workspaceId === link.workspaceId && b.id === link.targetId),
      );
    }
    const dbId = link.targetMeta?.databaseId;
    if (!link.targetId || !dbId) return false;
    if (!state.bases.some((b) => b.workspaceId === link.workspaceId && b.id === dbId)) return false;
    const row = state.baseRows.find((r) => r.workspaceId === link.workspaceId && r.id === link.targetId);
    if (!row) return false;
    if (!state.bases.some((b) => b.workspaceId === link.workspaceId && b.id === row.databaseId)) return false;
    if (link.targetMeta?.tableId && link.targetMeta.tableId !== row.tableId) return false;
    return row.databaseId === dbId || (row.linkedDatabaseIds ?? []).includes(dbId);
  };
  const hydrateActivity = (
    m: FakeState["members"][number],
    entry: FakeState["issueActivity"][number],
  ): T.IssueActivity => {
    const { workspaceId: _w, issueId: _i, ...rest } = entry;
    const attachments = entry.attachments.filter((id) => canSeeFile(m, id));
    const pageRefs: T.IssuePageRef[] = [];
    for (const ref of entry.pageRefs ?? []) {
      const page = state.wikiPages.find((p) => p.id === ref.pageId && canReadWikiPage(m, p));
      if (page) pageRefs.push({ pageId: page.id, slug: page.slug, title: page.title });
    }
    return {
      ...rest,
      attachments,
      ...(pageRefs.length > 0 ? { pageRefs } : { pageRefs: undefined }),
    };
  };
  const resolveLink = (
    m: FakeState["members"][number],
    link: FakeState["issueLinks"][number],
  ): T.IssueLink | null => {
    const { workspaceId: _w, ...rest } = link;
    if (link.targetKind === "wiki_page") {
      const page = link.targetId
        ? state.wikiPages.find((p) => p.id === link.targetId && canReadWikiPage(m, p))
        : undefined;
      if (!page) return null;
      return {
        ...rest,
        targetId: page.id,
        targetMeta: { slug: page.slug },
        label: link.label?.trim() || page.title,
        url: null,
      };
    }
    if (link.targetKind === "base") {
      const base = link.targetId
        ? state.bases.find((b) => b.id === link.targetId && canReadBase(m, b))
        : undefined;
      if (!base) return null;
      return {
        ...rest,
        targetId: base.id,
        targetMeta: null,
        label: link.label?.trim() || base.title,
        url: null,
      };
    }
    if (link.targetKind === "base_row") {
      const databaseId = link.targetMeta?.databaseId;
      const requestedBase = databaseId
        ? state.bases.find((b) => b.id === databaseId && canReadBase(m, b))
        : undefined;
      if (!requestedBase || !link.targetId) return null;
      const row = state.baseRows.find((r) => r.workspaceId === m.workspaceId && r.id === link.targetId);
      if (!row) return null;
      const ownerBase = state.bases.find((b) => b.id === row.databaseId && canReadBase(m, b));
      if (!ownerBase) return null;
      if (link.targetMeta?.tableId && link.targetMeta.tableId !== row.tableId) return null;
      if (row.databaseId !== requestedBase.id && !(row.linkedDatabaseIds ?? []).includes(requestedBase.id)) {
        return null;
      }
      return {
        ...rest,
        targetId: row.id,
        targetMeta: { databaseId: requestedBase.id, tableId: row.tableId },
        label: link.label?.trim() || row.title || "Untitled",
        url: null,
      };
    }
    const safeUrl = link.url ? parseHttpUrl(link.url) : null;
    if (!safeUrl) return null;
    return { ...rest, targetId: null, targetMeta: null, url: safeUrl };
  };
  const workspaceColumnsOf = (workspaceId: string) => {
    let cols = state.issueColumns.filter((x) => x.workspaceId === workspaceId);
    if (cols.length === 0) {
      cols = seedWorkspaceColumns(workspaceId);
      state.issueColumns.push(...cols);
    }
    return cols.sort((a, b) => a.position - b.position);
  };
  const boardColumnsOf = (workspaceId: string, projectId: string | null) =>
    projectId
      ? state.projectStatuses
          .filter((x) => x.workspaceId === workspaceId && x.projectId === projectId)
          .sort((a, b) => a.position - b.position)
      : workspaceColumnsOf(workspaceId);
  const stageOf = (workspaceId: string, columnId: string): T.IssueStage =>
    state.issueColumns.find((x) => x.workspaceId === workspaceId && x.id === columnId)?.stage ??
    state.projectStatuses.find((x) => x.workspaceId === workspaceId && x.id === columnId)?.stage ??
    "todo";
  const seesIssue = (m: FakeState["members"][number], issue: FakeState["issues"][number]): boolean => {
    if (issue.workspaceId !== m.workspaceId) return false;
    if (issue.projectId) {
      const p = state.projects.find((x) => x.workspaceId === m.workspaceId && x.id === issue.projectId);
      if (!p || projectRoleOf(m, p) === "none") return false;
    }
    return issue.channelId === null || readsChannel(m, issue.channelId);
  };
  const requireProjectAction = (
    m: FakeState["members"][number],
    projectId: string,
    need: "view" | "create_task" | "edit_task" | "manage",
  ) => {
    const p = state.projects.find((x) => x.workspaceId === m.workspaceId && x.id === projectId);
    if (!p) throw new Fail(404, "not_found", "Project not found");
    const role = projectRoleOf(m, p);
    if (role === "none") throw new Fail(404, "not_found", "Project not found");
    if (need === "manage" && role !== "manager") {
      throw new Fail(403, "forbidden", "You don't have permission for this project action");
    }
    if ((need === "create_task" || need === "edit_task") && role === "viewer") {
      throw new Fail(403, "forbidden", "You don't have permission for this project action");
    }
    return p;
  };
  const requireIssue = (req: Request, need: "view" | "edit") => {
    const m = membership(req.params.workspaceId);
    const issue = state.issues.find((x) => x.workspaceId === m.workspaceId && x.id === req.params.issueId);
    if (!issue || !seesIssue(m, issue)) throw new Fail(404, "not_found", "Issue not found");
    if (need === "edit" && issue.projectId) {
      const p = state.projects.find((x) => x.workspaceId === m.workspaceId && x.id === issue.projectId);
      if (!p || projectRoleOf(m, p) === "viewer") {
        throw new Fail(403, "forbidden", "You don't have permission for this task action");
      }
    }
    return { m, issue };
  };
  const assertDateRange = (startDate: string | null, dueDate: string | null) => {
    if (startDate !== null && !isIsoDate(startDate)) {
      throw new Fail(400, "invalid_request", "Invalid startDate");
    }
    if (dueDate !== null && !isIsoDate(dueDate)) {
      throw new Fail(400, "invalid_request", "Invalid dueDate");
    }
    if (startDate !== null && dueDate !== null && startDate > dueDate) {
      throw new Fail(400, "issue.date_range", "startDate must be on or before dueDate");
    }
  };
  const projectAllowsAgent = (p: FakeState["projects"][number]) =>
    p.visibility === "workspace" || (p.visibility === "sector" && p.sectorId !== null);
  const assertParentScope = (
    parent: FakeState["issues"][number],
    projectId: string | null,
    channelId: string | null,
  ) => {
    if ((projectId ?? null) !== (parent.projectId ?? null)) {
      throw new Fail(400, "issue.parent_scope", "Subtask must stay in its parent's project");
    }
    if ((channelId ?? null) !== (parent.channelId ?? null)) {
      throw new Fail(400, "issue.parent_scope", "Subtask must stay within its parent's channel");
    }
  };
  const toIssue = (m: FakeState["members"][number], issue: FakeState["issues"][number]): T.Issue => {
    const parent = issue.parentId
      ? state.issues.find((x) => x.id === issue.parentId && seesIssue(m, x))
      : undefined;
    const subIssues = state.issues
      .filter((x) => x.parentId === issue.id && seesIssue(m, x))
      .sort((a, b) => {
        const ap = a.subtaskPosition ?? null;
        const bp = b.subtaskPosition ?? null;
        if (ap !== null && bp !== null && ap !== bp) return ap - bp;
        if (ap !== null && bp === null) return -1;
        if (ap === null && bp !== null) return 1;
        return a.number - b.number;
      })
      .map((x) => ({
        id: x.id,
        number: x.number,
        title: x.title,
        status: stageOf(x.workspaceId, x.columnId),
      }));
    const { workspaceId: _w, parentId: _p, ...rest } = issue;
    return {
      ...rest,
      status: stageOf(issue.workspaceId, issue.columnId),
      parent: parent ? { id: parent.id, number: parent.number, title: parent.title } : null,
      subIssues,
      files: issue.files.filter((fileId) => canSeeFile(m, fileId)),
    };
  };
  const toChecklist = (c: FakeState["issueChecklists"][number]): T.IssueChecklist => {
    const { workspaceId: _w, ...rest } = c;
    return {
      ...rest,
      items: [...c.items].sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt)),
    };
  };
  const toProject = (p: FakeState["projects"][number], m?: FakeState["members"][number]): T.Project => {
    const { workspaceId: _w, ...rest } = p;
    const openIssueCount = m
      ? state.issues.filter((i) => {
          if (i.projectId !== p.id || (i.archivedAt ?? null) !== null) return false;
          const st = stageOf(i.workspaceId, i.columnId);
          return st !== "done" && st !== "canceled" && seesIssue(m, i);
        }).length
      : 0;
    return { ...rest, openIssueCount, statuses: projectStatusesOf(p.workspaceId, p.id) };
  };
  const toProjectMember = (pm: FakeState["projectMembers"][number]): T.ProjectMember => {
    const personRow = state.members.find((x) => x.workspaceId === pm.workspaceId && x.userId === pm.userId);
    return {
      projectId: pm.projectId,
      userId: pm.userId,
      role: pm.role,
      createdAt: pm.createdAt,
      ...(personRow ? { name: personRow.name, handle: personRow.handle } : {}),
    };
  };
  const projectIn = (req: Request, need: "view" | "manage" = "view") => {
    const m = membership(req.params.workspaceId);
    const p = state.projects.find((x) => x.workspaceId === m.workspaceId && x.id === req.params.projectId);
    if (!p) throw new Fail(404, "not_found", "Project not found");
    const role = projectRoleOf(m, p);
    if (role === "none") throw new Fail(404, "not_found", "Project not found");
    if (need === "manage" && role !== "manager") {
      throw new Fail(403, "forbidden", "You don't have permission for this project action");
    }
    return { m, p };
  };

  const handlers: Partial<Record<MethodName, Handler>> = {
    getHealth: () => ({
      status: "ok",
      version: "0.0.0-fake",
      edition: "community",
      database: "ok",
      modules: [],
    }),
    getAuthConfig: () => ({
      socialProviders: { google: false, github: false, apple: false },
      signupOpen: true,
      firstRun: state.users.length === 0,
    }),
    getMe: () => {
      const u = user();
      const workspaces = state.members
        .filter((m) => m.userId === u.id)
        .map((m) => ({ ...toWorkspace(workspaceOf(m.workspaceId)), role: m.role }))
        .map(({ id, name, logo, role }) => ({ id, name, logo, role }));
      return { user: u, workspaces };
    },
    createWorkspace: ({ body }) => {
      const u = user();
      const input = bodyOf(
        s.object({ name: s.string, context: s.optional(s.string), timezone: s.optional(s.string) }),
        body,
      );
      if (!input.name.trim()) throw new Fail(400, "invalid_request", "A workspace needs a name");
      const w = {
        id: newId("workspace_"),
        name: input.name.trim(),
        context: input.context ?? "",
        logo: null,
        settings: { timezone: input.timezone ?? "UTC" },
      };
      state.workspaces.push(w);
      state.members.push(
        person(u, "owner", u.name.split(" ")[0]?.toLowerCase() ?? "me", w.settings.timezone, w.id),
      );
      const general = {
        id: newId("ch_"),
        workspaceId: w.id,
        name: "general",
        topic: "",
        isGeneral: true,
        visibility: "public" as const,
        budgetPerMonthUsd: null,
        createdAt: now().toISOString(),
        memberIds: [u.id],
      };
      state.channels.push(general);
      return { workspace: toWorkspace(w), defaultChannelId: general.id };
    },
    getWorkspace: (req) => toWorkspace(workspaceOf(membership(req.params.workspaceId).workspaceId)),
    updateWorkspace: (req) => {
      const m = membership(req.params.workspaceId);
      if (m.role === "member") throw new Fail(403, "forbidden", "Only admins can change the workspace");
      const input = bodyOf(s.object({ name: s.optional(s.string), context: s.optional(s.string) }), req.body);
      const w = workspaceOf(m.workspaceId);
      if (input.name !== undefined) w.name = input.name;
      if (input.context !== undefined) w.context = input.context;
      return null;
    },
    listMembers: (req) => {
      const m = membership(req.params.workspaceId);
      return {
        members: state.members
          .filter((x) => x.workspaceId === m.workspaceId)
          .map(({ avatarUrl, email, handle, image, name, role, timezone, userId }) => ({
            avatarUrl,
            email,
            handle,
            image,
            name,
            role,
            timezone,
            userId,
          })),
      };
    },
    getPeople: (req) => {
      const m = membership(req.params.workspaceId);
      return {
        people: state.members
          .filter((x) => x.workspaceId === m.workspaceId)
          .map(({ workspaceId: _w, ...p }) => p),
      };
    },
    listChannels: (req) => {
      const m = membership(req.params.workspaceId);
      return {
        channels: state.channels
          .filter(
            (c) =>
              c.workspaceId === m.workspaceId &&
              (c.visibility === "public" || c.memberIds.includes(m.userId)),
          )
          .map((c) => toChannel(c, m.userId)),
      };
    },
    createChannel: (req) => {
      const m = membership(req.params.workspaceId);
      const input = bodyOf(
        s.object({ name: s.string, topic: s.optional(s.string), visibility: s.literal("private", "public") }),
        req.body,
      );
      const name = input.name.trim().toLowerCase().replace(/\s+/g, "-");
      if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(name))
        throw new Fail(400, "invalid_request", "Use letters, digits and dashes");
      if (state.channels.some((c) => c.workspaceId === m.workspaceId && c.name === name)) {
        throw new Fail(409, "channel.name_taken", "A channel with that name already exists", { name });
      }
      const c = {
        id: newId("ch_"),
        workspaceId: m.workspaceId,
        name,
        topic: input.topic ?? "",
        isGeneral: false,
        visibility: input.visibility,
        budgetPerMonthUsd: null,
        createdAt: now().toISOString(),
        memberIds: [m.userId],
      };
      state.channels.push(c);
      return toChannel(c, m.userId);
    },
    updateChannel: (req) => {
      const { m, c } = channelIn(req);
      const input = bodyOf(
        s.object({
          name: s.optional(s.string),
          topic: s.optional(s.string),
          budgetPerMonthUsd: s.optional(s.nullable(s.number)),
        }),
        req.body,
      );
      if (input.name !== undefined && c.isGeneral)
        throw new Fail(409, "channel.general", "#general keeps its name");
      if (input.name !== undefined) c.name = input.name;
      if (input.topic !== undefined) c.topic = input.topic;
      if (input.budgetPerMonthUsd !== undefined) c.budgetPerMonthUsd = input.budgetPerMonthUsd;
      return toChannel(c, m.userId);
    },
    joinChannel: (req) => {
      const { m, c } = channelIn(req);
      if (!c.memberIds.includes(m.userId)) c.memberIds.push(m.userId);
      return null;
    },
    markChannelRead: (req) => {
      const { m, c } = channelIn(req);
      const last = state.messages.filter((x) => x.channelId === c.id && x.threadId === null).at(-1);
      if (last) state.reads.set(`${m.userId}:${c.id}`, last.id);
      return null;
    },
    listChannelMembers: (req) => {
      const { c } = channelIn(req);
      return { members: c.memberIds.map((id) => ({ id, type: "person" })) };
    },
    listChannelMessages: (req) => {
      const { c } = channelIn(req);
      const threadId = req.query.get("threadId");
      const before = req.query.get("before");
      const limit = Math.min(Math.max(Number(req.query.get("limit") ?? 50) || 50, 1), 200);
      let list = state.messages.filter((x) => x.channelId === c.id && x.threadId === (threadId || null));
      if (before) {
        const i = list.findIndex((x) => x.id === before);
        if (i >= 0) list = list.slice(0, i);
      }
      return { messages: list.slice(-limit) };
    },
    createChannelMessage: (req) => {
      const { m, c } = channelIn(req);
      if (!c.memberIds.includes(m.userId)) throw new Fail(403, "forbidden", "Join the channel to post");
      const input = bodyOf(
        s.object({
          body: s.string,
          clientId: s.string,
          threadId: s.optional(s.string),
          replyTo: s.optional(s.string),
        }),
        req.body,
      );
      if (!input.body.trim()) throw new Fail(400, "invalid_request", "The message is empty");
      // A retried post (same clientId) is stored once.
      const existing = state.messages.find((x) => x.clientId === input.clientId && x.author.id === m.userId);
      if (existing) return existing;
      const msg = {
        ...emptyMessage({
          id: newId("msg_"),
          channelId: c.id,
          author: { id: m.userId, type: "person" },
          body: input.body,
          createdAt: now().toISOString(),
        }),
        clientId: input.clientId,
        threadId: input.threadId ?? null,
      };
      state.messages.push(msg);
      return msg;
    },
    listMessageReactions: (req) => reactionsOf(messageIn(req).msg),
    createMessageReaction: (req) => {
      const { m, msg } = messageIn(req);
      const { reaction } = bodyOf(s.object({ reaction: s.string }), req.body);
      const r = msg.reactions.find((x) => x.reaction === reaction);
      if (!r) msg.reactions.push({ reaction, count: 1, userIds: [m.userId], agentIds: [] });
      else if (!r.userIds.includes(m.userId)) {
        r.userIds.push(m.userId);
        r.count++;
      }
      return reactionsOf(msg);
    },
    clearMessageReactions: (req) => {
      const { m, msg } = messageIn(req);
      const reaction = req.query.get("reaction");
      const r = msg.reactions.find((x) => x.reaction === reaction);
      if (r?.userIds.includes(m.userId)) {
        r.userIds = r.userIds.filter((id) => id !== m.userId);
        r.count--;
        if (r.count === 0) msg.reactions = msg.reactions.filter((x) => x !== r);
      }
      return reactionsOf(msg);
    },
    listProjects: (req) => {
      const m = membership(req.params.workspaceId);
      const includeArchived =
        req.query.get("includeArchived") === "true" || req.query.get("includeArchived") === "1";
      const sectorId = req.query.get("sectorId");
      return {
        projects: state.projects
          .filter(
            (p) =>
              p.workspaceId === m.workspaceId &&
              projectRoleOf(m, p) !== "none" &&
              (includeArchived || p.archivedAt === null) &&
              (!sectorId || p.sectorId === sectorId),
          )
          .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt))
          .map((p) => toProject(p, m)),
      };
    },
    createProject: (req) => {
      const m = membership(req.params.workspaceId);
      const input = bodyOf(
        s.object({
          name: s.string,
          description: s.optional(s.nullable(s.string)),
          color: s.optional(TONE_SCHEMA),
          icon: s.optional(s.nullable(s.string)),
          sectorId: s.optional(s.nullable(s.string)),
          visibility: s.optional(VISIBILITY_SCHEMA),
          position: s.optional(s.number),
          defaultView: s.optional(VIEW_TYPE_SCHEMA),
        }),
        req.body,
      );
      const name = input.name.trim();
      if (!name) throw new Fail(400, "invalid_request", "A project needs a name");
      const sectorId = input.sectorId ?? null;
      const visibility: T.ProjectVisibility = input.visibility ?? (sectorId ? "sector" : "workspace");
      if (visibility === "sector" && !sectorId) {
        throw new Fail(400, "invalid_request", "A sector project requires a sectorId");
      }
      if (sectorId) requireWritableSector(m, sectorId);
      const at = now().toISOString();
      const wsProjects = state.projects.filter((x) => x.workspaceId === m.workspaceId);
      const nextPos = wsProjects.length > 0 ? Math.max(...wsProjects.map((x) => x.position)) + 1 : 0;
      const p: FakeState["projects"][number] = {
        id: newId("prj_"),
        workspaceId: m.workspaceId,
        sectorId,
        name,
        description: input.description ?? null,
        color: input.color ?? "cobalt",
        icon: input.icon ?? null,
        visibility,
        position: input.position ?? nextPos,
        defaultView: input.defaultView ?? "list",
        archivedAt: null,
        createdBy: m.userId,
        createdAt: at,
        updatedAt: at,
      };
      state.projects.push(p);
      if (visibility === "private") {
        state.projectMembers.push({
          workspaceId: m.workspaceId,
          projectId: p.id,
          userId: m.userId,
          role: "manager",
          createdAt: at,
        });
      }
      state.projectStatuses.push(...seedProjectStatuses(m.workspaceId, p.id, newId));
      const statuses = projectStatusesOf(m.workspaceId, p.id);
      return { project: toProject(p, m), statuses };
    },
    getProject: (req) => {
      const { m, p } = projectIn(req, "view");
      return { project: toProject(p, m), statuses: projectStatusesOf(p.workspaceId, p.id) };
    },
    updateProject: (req) => {
      const { m, p } = projectIn(req, "manage");
      const input = bodyOf(
        s.object({
          name: s.optional(s.string),
          description: s.optional(s.nullable(s.string)),
          color: s.optional(TONE_SCHEMA),
          icon: s.optional(s.nullable(s.string)),
          sectorId: s.optional(s.nullable(s.string)),
          visibility: s.optional(VISIBILITY_SCHEMA),
          position: s.optional(s.number),
          defaultView: s.optional(VIEW_TYPE_SCHEMA),
          archived: s.optional(s.boolean),
        }),
        req.body,
      );
      const nextSectorId = input.sectorId !== undefined ? input.sectorId : p.sectorId;
      const nextVisibility = input.visibility !== undefined ? input.visibility : p.visibility;
      if (nextVisibility === "sector" && !nextSectorId) {
        throw new Fail(400, "invalid_request", "A sector project requires a sectorId");
      }
      if (
        nextSectorId !== null &&
        (input.sectorId !== undefined || (nextVisibility === "sector" && p.visibility !== "sector"))
      ) {
        requireWritableSector(m, nextSectorId);
      }
      const prevVisibility = p.visibility;
      const at = now().toISOString();
      if (input.name !== undefined) p.name = input.name.trim();
      if (input.description !== undefined) p.description = input.description;
      if (input.color !== undefined) p.color = input.color;
      if (input.icon !== undefined) p.icon = input.icon;
      if (input.sectorId !== undefined) p.sectorId = input.sectorId;
      if (input.visibility !== undefined) p.visibility = input.visibility;
      if (input.position !== undefined) p.position = input.position;
      if (input.defaultView !== undefined) p.defaultView = input.defaultView;
      if (input.archived !== undefined) p.archivedAt = input.archived ? (p.archivedAt ?? at) : null;
      p.updatedAt = at;
      if (prevVisibility !== "private" && p.visibility === "private") {
        state.projectMembers = state.projectMembers.filter(
          (x) => !(x.workspaceId === m.workspaceId && x.projectId === p.id),
        );
        state.projectMembers.push({
          workspaceId: m.workspaceId,
          projectId: p.id,
          userId: m.userId,
          role: "manager",
          createdAt: at,
        });
        for (const st of state.projectStatuses) {
          if (st.workspaceId === m.workspaceId && st.projectId === p.id) st.agentId = null;
        }
        for (const iss of state.issues) {
          if (iss.workspaceId === m.workspaceId && iss.projectId === p.id) {
            if (iss.delegate !== null) iss.delegate = null;
            if (iss.assignee?.type === "agent") iss.assignee = null;
          }
        }
      }
      return { project: toProject(p, m), statuses: projectStatusesOf(p.workspaceId, p.id) };
    },
    deleteProject: (req) => {
      const { m, p } = projectIn(req, "manage");
      if (state.issues.some((i) => i.workspaceId === m.workspaceId && i.projectId === p.id)) {
        throw new Fail(409, "project.has_items", "This project still has linked tasks");
      }
      state.projects = state.projects.filter((x) => x.id !== p.id);
      state.projectMembers = state.projectMembers.filter((x) => x.projectId !== p.id);
      state.projectStatuses = state.projectStatuses.filter((x) => x.projectId !== p.id);
      state.workTags = state.workTags.filter((x) => x.projectId !== p.id);
      return null;
    },
    listProjectMembers: (req) => {
      const { p } = projectIn(req, "view");
      return {
        members: state.projectMembers
          .filter((x) => x.workspaceId === p.workspaceId && x.projectId === p.id)
          .map(toProjectMember),
      };
    },
    addProjectMember: (req) => {
      const { p } = projectIn(req, "manage");
      if (p.visibility !== "private") {
        throw new Fail(409, "project.not_private", "Only private projects manage explicit members");
      }
      const input = bodyOf(s.object({ userId: s.string, role: s.optional(MEMBER_ROLE_SCHEMA) }), req.body);
      const wsMember = state.members.find(
        (x) => x.workspaceId === p.workspaceId && x.userId === input.userId,
      );
      if (!wsMember) throw new Fail(404, "not_found", "Member not found");
      const role: T.ProjectMemberRole = input.role ?? "editor";
      const existing = state.projectMembers.find(
        (x) => x.workspaceId === p.workspaceId && x.projectId === p.id && x.userId === input.userId,
      );
      if (p.visibility === "private" && existing?.role === "manager" && role !== "manager") {
        const otherManagers = state.projectMembers.filter(
          (x) =>
            x.workspaceId === p.workspaceId &&
            x.projectId === p.id &&
            x.role === "manager" &&
            x.userId !== input.userId,
        );
        if (otherManagers.length === 0) {
          throw new Fail(409, "project.last_manager", "A private project needs at least one manager");
        }
      }
      if (existing) {
        existing.role = role;
        return { member: toProjectMember(existing) };
      }
      const created = {
        workspaceId: p.workspaceId,
        projectId: p.id,
        userId: input.userId,
        role,
        createdAt: now().toISOString(),
      };
      state.projectMembers.push(created);
      return { member: toProjectMember(created) };
    },
    updateProjectMember: (req) => {
      const { p } = projectIn(req, "manage");
      if (p.visibility !== "private") {
        throw new Fail(409, "project.not_private", "Only private projects manage explicit members");
      }
      const { role } = bodyOf(s.object({ role: MEMBER_ROLE_SCHEMA }), req.body);
      const targetUserId = req.params.userId ?? "";
      const existing = state.projectMembers.find(
        (x) => x.workspaceId === p.workspaceId && x.projectId === p.id && x.userId === targetUserId,
      );
      if (!existing) throw new Fail(404, "not_found", "Member not found");
      if (p.visibility === "private" && existing.role === "manager" && role !== "manager") {
        const otherManagers = state.projectMembers.filter(
          (x) =>
            x.workspaceId === p.workspaceId &&
            x.projectId === p.id &&
            x.role === "manager" &&
            x.userId !== targetUserId,
        );
        if (otherManagers.length === 0) {
          throw new Fail(409, "project.last_manager", "A private project needs at least one manager");
        }
      }
      existing.role = role;
      return { member: toProjectMember(existing) };
    },
    removeProjectMember: (req) => {
      const { p } = projectIn(req, "manage");
      if (p.visibility !== "private") {
        throw new Fail(409, "project.not_private", "Only private projects manage explicit members");
      }
      const targetUserId = req.params.userId ?? "";
      const existing = state.projectMembers.find(
        (x) => x.workspaceId === p.workspaceId && x.projectId === p.id && x.userId === targetUserId,
      );
      if (!existing) throw new Fail(404, "not_found", "Member not found");
      if (p.visibility === "private" && existing.role === "manager") {
        const otherManagers = state.projectMembers.filter(
          (x) =>
            x.workspaceId === p.workspaceId &&
            x.projectId === p.id &&
            x.role === "manager" &&
            x.userId !== targetUserId,
        );
        if (otherManagers.length === 0) {
          throw new Fail(409, "project.last_manager", "A private project needs at least one manager");
        }
      }
      state.projectMembers = state.projectMembers.filter((x) => x !== existing);
      return null;
    },
    listProjectStatuses: (req) => {
      const { p } = projectIn(req, "view");
      return { statuses: projectStatusesOf(p.workspaceId, p.id) };
    },
    createProjectStatus: (req) => {
      const { p } = projectIn(req, "manage");
      const input = bodyOf(
        s.object({
          name: s.string,
          stage: STAGE_SCHEMA,
          color: s.optional(s.nullable(TONE_SCHEMA)),
          afterId: s.optional(s.string),
        }),
        req.body,
      );
      const cols = state.projectStatuses
        .filter((x) => x.workspaceId === p.workspaceId && x.projectId === p.id)
        .sort((a, b) => a.position - b.position);
      const after = input.afterId ? cols.find((x) => x.id === input.afterId) : undefined;
      if (input.afterId && (!after || after.stage !== input.stage)) {
        throw new Fail(400, "issue.column_stage", "Put the status next to one of the same stage");
      }
      const created = {
        id: newId("col_"),
        workspaceId: p.workspaceId,
        projectId: p.id,
        name: input.name.trim(),
        stage: input.stage,
        color: input.color ?? null,
        position: cols.length,
        agentId: null,
      };
      state.projectStatuses.push(created);
      const sameStage = cols.filter((x) => x.stage === input.stage);
      const anchor = after ?? sameStage[sameStage.length - 1];
      const ordered = [...cols];
      ordered.splice(anchor ? ordered.indexOf(anchor) + 1 : ordered.length, 0, created);
      saveProjectStatusOrder(ordered);
      const statuses = projectStatusesOf(p.workspaceId, p.id);
      return { status: statuses.find((x) => x.id === created.id), statuses };
    },
    updateProjectStatus: (req) => {
      const { m, p } = projectIn(req, "manage");
      const input = bodyOf(
        s.object({
          name: s.optional(s.string),
          stage: s.optional(STAGE_SCHEMA),
          color: s.optional(s.nullable(TONE_SCHEMA)),
          index: s.optional(s.number),
          agentId: s.optional(s.nullable(s.string)),
        }),
        req.body,
      );
      if (input.agentId !== undefined) {
        if (!isAdmin(m.role)) throw new Fail(403, "forbidden", "Only an admin sets the agent of a status");
        const allowsAgent =
          p.visibility === "workspace" || (p.visibility === "sector" && p.sectorId !== null);
        if (input.agentId !== null && !allowsAgent) {
          throw new Fail(403, "forbidden", "Agents cannot be assigned to statuses in a private project");
        }
      }
      const cols = state.projectStatuses
        .filter((x) => x.workspaceId === p.workspaceId && x.projectId === p.id)
        .sort((a, b) => a.position - b.position);
      const col = cols.find((x) => x.id === req.params.statusId);
      if (!col) throw new Fail(404, "not_found", "Status not found");
      const nextStage = input.stage ?? col.stage;
      const stageChanged = nextStage !== col.stage;
      if (stageChanged && cols.filter((x) => x.stage === col.stage).length <= 1) {
        throw new Fail(409, "issue.column_last_of_stage", "Each stage keeps at least one status");
      }
      if (input.name !== undefined) col.name = input.name.trim();
      if (input.color !== undefined) col.color = input.color;
      if (input.agentId !== undefined) col.agentId = input.agentId;
      if (stageChanged) {
        const at = now().toISOString();
        for (const issue of state.issues) {
          if (issue.workspaceId !== p.workspaceId || issue.columnId !== col.id) continue;
          if (col.stage !== "done" && nextStage === "done") {
            issue.completedAt = issue.completedAt ?? at;
          } else if (col.stage === "done" && nextStage !== "done") {
            issue.completedAt = null;
          }
          issue.status = nextStage;
        }
        col.stage = nextStage;
      }
      if (stageChanged || input.index !== undefined) {
        const rest = cols.filter((x) => x.id !== col.id);
        if (stageChanged) {
          const sameStage = rest.filter((x) => x.stage === nextStage);
          const ordered = [...rest];
          if (input.index !== undefined) {
            const first = ordered.findIndex((x) => x.stage === nextStage);
            const count = sameStage.length + 1;
            if (first >= 0) {
              ordered.splice(Math.min(Math.max(input.index, first), first + count - 1), 0, col);
            } else {
              ordered.push(col);
            }
          } else {
            const anchor = sameStage[sameStage.length - 1];
            ordered.splice(anchor ? ordered.indexOf(anchor) + 1 : ordered.length, 0, col);
          }
          saveProjectStatusOrder(ordered);
        } else if (input.index !== undefined) {
          const first = cols.findIndex((x) => x.stage === col.stage);
          const count = cols.filter((x) => x.stage === col.stage).length;
          rest.splice(Math.min(Math.max(input.index, first), first + count - 1), 0, col);
          saveProjectStatusOrder(rest);
        }
      }
      const statuses = projectStatusesOf(p.workspaceId, p.id);
      return { status: statuses.find((x) => x.id === col.id), statuses };
    },
    deleteProjectStatus: (req) => {
      const { p } = projectIn(req, "manage");
      const cols = state.projectStatuses
        .filter((x) => x.workspaceId === p.workspaceId && x.projectId === p.id)
        .sort((a, b) => a.position - b.position);
      const col = cols.find((x) => x.id === req.params.statusId);
      if (!col) throw new Fail(404, "not_found", "Status not found");
      if (cols.filter((x) => x.stage === col.stage).length <= 1) {
        throw new Fail(409, "issue.column_last_of_stage", "Each stage keeps at least one status");
      }
      const moveTo = req.query.get("moveTo");
      const target = moveTo !== null ? cols.find((x) => x.id === moveTo) : undefined;
      if (moveTo !== null && (!target || target.id === col.id)) {
        throw new Fail(400, "issue.column_move_to", "Pick another status of this project");
      }
      const linked = state.issues
        .filter((i) => i.workspaceId === p.workspaceId && i.columnId === col.id)
        .sort((a, b) => a.boardPosition - b.boardPosition || b.number - a.number);
      if (linked.length > 0 && !target) {
        throw new Fail(400, "issue.column_move_to", "Choose a target status for this column's tasks");
      }
      if (linked.length > 0 && target) {
        const at = now().toISOString();
        let top = Math.max(
          -1,
          ...state.issues
            .filter((i) => i.workspaceId === p.workspaceId && i.columnId === target.id)
            .map((i) => i.boardPosition),
        );
        for (const issue of linked) {
          issue.columnId = target.id;
          issue.boardPosition = ++top;
          if (col.stage !== "done" && target.stage === "done") {
            issue.completedAt = issue.completedAt ?? at;
          } else if (col.stage === "done" && target.stage !== "done") {
            issue.completedAt = null;
          }
          issue.status = target.stage;
        }
      }
      state.projectStatuses = state.projectStatuses.filter((x) => x.id !== col.id);
      saveProjectStatusOrder(cols.filter((x) => x.id !== col.id));
      return { statuses: projectStatusesOf(p.workspaceId, p.id) };
    },
    listIssueColumns: (req) => {
      const m = membership(req.params.workspaceId);
      return { columns: workspaceColumnsOf(m.workspaceId).map(({ workspaceId: _w, ...c }) => c) };
    },
    listIssues: (req) => {
      const m = membership(req.params.workspaceId);
      const q = (req.query.get("q") ?? "").trim().replace(/^#/, "").toLowerCase();
      const projectId = req.query.get("projectId");
      const includeArchived =
        req.query.get("includeArchived") === "true" || req.query.get("includeArchived") === "1";
      const rawLimit = req.query.get("limit");
      const rawOffset = req.query.get("offset");
      const limit = rawLimit !== null ? Math.min(Math.max(Number(rawLimit) || 1, 1), 1000) : 1000;
      const offset = rawOffset !== null ? Math.max(Number(rawOffset) || 0, 0) : 0;
      const filtered = state.issues
        .filter((issue) => seesIssue(m, issue))
        .filter((issue) => includeArchived || (issue.archivedAt ?? null) === null)
        .filter((issue) =>
          projectId === null
            ? true
            : projectId === "none"
              ? (issue.projectId ?? null) === null
              : issue.projectId === projectId,
        )
        .filter(
          (issue) =>
            q === "" ||
            issue.title.toLowerCase().includes(q) ||
            issue.description.toLowerCase().includes(q) ||
            String(issue.number).includes(q),
        )
        .sort((a, b) => a.boardPosition - b.boardPosition || b.number - a.number);
      return { issues: filtered.slice(offset, offset + limit).map((issue) => toIssue(m, issue)) };
    },
    getIssueBySeq: (req) => {
      const m = membership(req.params.workspaceId);
      const issue = state.issues.find((x) => String(x.number) === req.params.issueSeq && seesIssue(m, x));
      if (!issue) throw new Fail(404, "not_found", "Issue not found");
      return toIssue(m, issue);
    },
    createIssue: (req) => {
      const m = membership(req.params.workspaceId);
      const input = bodyOf(
        s.object({
          title: s.string,
          description: s.optional(s.string),
          columnId: s.optional(s.string),
          channelId: s.optional(s.string),
          projectId: s.optional(s.nullable(s.string)),
          parentId: s.optional(s.nullable(s.string)),
          priority: s.optional(PRIORITY_SCHEMA),
          assignee: s.optional(s.nullable(ACTOR_SCHEMA)),
          delegate: s.optional(s.nullable(ACTOR_SCHEMA)),
          delegatedSectorId: s.optional(s.nullable(s.string)),
          startDate: s.optional(s.nullable(s.string)),
          dueDate: s.optional(s.nullable(s.string)),
          subtaskPosition: s.optional(s.nullable(s.number)),
          labels: s.optional(s.array(s.string)),
          fileIds: s.optional(s.array(s.string)),
          criteria: s.optional(s.array(s.string)),
        }),
        req.body,
      );
      const title = input.title.trim();
      if (!title || title.length > 300)
        throw new Fail(400, "invalid_request", "A title of 1 to 300 characters");
      let projectId = input.projectId ?? null;
      let channelId = input.channelId ?? null;
      const parentId = input.parentId ?? null;
      if (parentId !== null) {
        const parent = state.issues.find((x) => x.id === parentId && seesIssue(m, x));
        if (!parent) throw new Fail(404, "not_found", "Parent issue not found");
        if (input.projectId === undefined) projectId = parent.projectId ?? null;
        if (input.channelId === undefined) channelId = parent.channelId;
        assertParentScope(parent, projectId, channelId);
      }
      if (projectId !== null) requireProjectAction(m, projectId, "create_task");
      if (channelId !== null && !readsChannel(m, channelId)) {
        throw new Fail(404, "not_found", "Channel not found");
      }
      const startDate = input.startDate ?? null;
      const dueDate = input.dueDate ?? null;
      assertDateRange(startDate, dueDate);
      const delegatedSectorId = input.delegatedSectorId ?? null;
      if (delegatedSectorId !== null) requireWritableSector(m, delegatedSectorId);
      const fileIds = [...new Set(input.fileIds ?? [])];
      for (const fileId of fileIds) {
        if (!canSeeFile(m, fileId)) throw new Fail(404, "not_found", "File not found");
      }
      const delegate =
        input.delegate !== undefined
          ? input.delegate
          : input.assignee?.type === "agent"
            ? input.assignee
            : null;
      if (delegate !== null && projectId !== null) {
        const proj = state.projects.find((p) => p.workspaceId === m.workspaceId && p.id === projectId);
        if (proj && !projectAllowsAgent(proj)) {
          throw new Fail(403, "forbidden", "Agents cannot be delegated tasks in a private project");
        }
      }
      const cols = boardColumnsOf(m.workspaceId, projectId);
      const column = input.columnId
        ? cols.find((c) => c.id === input.columnId)
        : (cols.find((c) => c.stage === "todo") ?? cols[0]);
      if (!column) throw new Fail(404, "not_found", "Column not found");
      const at = now().toISOString();
      const number =
        Math.max(0, ...state.issues.filter((i) => i.workspaceId === m.workspaceId).map((i) => i.number)) + 1;
      const top = Math.min(
        1024,
        ...state.issues.filter((i) => i.columnId === column.id).map((i) => i.boardPosition),
      );
      const issue: FakeState["issues"][number] = {
        id: newId("iss_"),
        workspaceId: m.workspaceId,
        parentId,
        number,
        title,
        description: input.description ?? "",
        columnId: column.id,
        status: column.stage,
        boardPosition: top - 1024,
        channelId,
        projectId,
        priority: input.priority ?? "none",
        assignee: input.assignee?.type === "person" ? input.assignee : null,
        delegate,
        delegatedSectorId,
        delegation: null,
        sessionCapUsd: null,
        startDate,
        dueDate,
        completedAt: column.stage === "done" ? at : null,
        archivedAt: null,
        subtaskPosition: input.subtaskPosition ?? null,
        labels: input.labels ?? [],
        files: fileIds,
        criteria: (input.criteria ?? []).map((text) => ({ id: newId("crit_"), text, done: false })),
        fields: {},
        parent: null,
        subIssues: [],
        blockedBy: [],
        blocks: [],
        debates: [],
        pullRequests: [],
        session: null,
        triage: null,
        work: null,
        source: { kind: "manual" },
        createdBy: { type: "person", id: m.userId },
        createdAt: at,
        updatedAt: at,
      };
      state.issues.push(issue);
      return toIssue(m, issue);
    },
    updateIssue: (req) => {
      const { m, issue } = requireIssue(req, "edit");
      const input = bodyOf(
        s.object({
          title: s.optional(s.string),
          description: s.optional(s.string),
          columnId: s.optional(s.string),
          boardPosition: s.optional(s.number),
          after: s.optional(s.nullable(s.string)),
          archived: s.optional(s.boolean),
          projectId: s.optional(s.nullable(s.string)),
          parentId: s.optional(s.nullable(s.string)),
          priority: s.optional(PRIORITY_SCHEMA),
          assignee: s.optional(s.nullable(ACTOR_SCHEMA)),
          delegate: s.optional(s.nullable(ACTOR_SCHEMA)),
          delegatedSectorId: s.optional(s.nullable(s.string)),
          startDate: s.optional(s.nullable(s.string)),
          dueDate: s.optional(s.nullable(s.string)),
          subtaskPosition: s.optional(s.nullable(s.number)),
          labels: s.optional(s.array(s.string)),
          fileIds: s.optional(s.array(s.string)),
        }),
        req.body,
      );
      const currentProjectId = issue.projectId ?? null;
      const nextProjectId = input.projectId !== undefined ? input.projectId : currentProjectId;
      const projectChanged = nextProjectId !== currentProjectId;
      if (projectChanged) {
        if (state.issues.some((child) => child.parentId === issue.id)) {
          throw new Fail(
            409,
            "issue.has_subtasks",
            "Move or detach subtasks before moving this task to another project",
          );
        }
        if (nextProjectId !== null) requireProjectAction(m, nextProjectId, "create_task");
      }
      const nextParentId = input.parentId !== undefined ? input.parentId : issue.parentId;
      if (nextParentId !== null && (input.parentId !== undefined || projectChanged)) {
        const parent = state.issues.find((x) => x.id === nextParentId && seesIssue(m, x));
        if (!parent) throw new Fail(404, "not_found", "Parent issue not found");
        for (let at: string | null = nextParentId; at !== null; ) {
          if (at === issue.id)
            throw new Fail(409, "issue.parent_cycle", "That would put the issue under itself");
          at = state.issues.find((x) => x.id === at)?.parentId ?? null;
        }
        assertParentScope(parent, nextProjectId, issue.channelId);
      }
      const nextStartDate = input.startDate !== undefined ? input.startDate : (issue.startDate ?? null);
      const nextDueDate = input.dueDate !== undefined ? input.dueDate : issue.dueDate;
      assertDateRange(nextStartDate, nextDueDate);
      if (input.delegatedSectorId !== undefined && input.delegatedSectorId !== null) {
        requireWritableSector(m, input.delegatedSectorId);
      }
      let nextFiles: string[] | undefined;
      if (input.fileIds !== undefined) {
        nextFiles = [...new Set(input.fileIds)];
        for (const fileId of nextFiles) {
          if (!canSeeFile(m, fileId)) throw new Fail(404, "not_found", "File not found");
        }
      }
      const prevStage = stageOf(issue.workspaceId, issue.columnId);
      const targetCols = boardColumnsOf(m.workspaceId, nextProjectId);
      let nextColumnId = issue.columnId;
      if (input.columnId !== undefined) {
        const col = targetCols.find((c) => c.id === input.columnId);
        if (!col) throw new Fail(404, "not_found", "Column not found");
        nextColumnId = col.id;
      } else if (projectChanged) {
        const remapped =
          targetCols.find((c) => c.stage === prevStage) ??
          targetCols.find((c) => c.stage === "todo") ??
          targetCols[0];
        if (!remapped) throw new Fail(404, "not_found", "Column not found");
        nextColumnId = remapped.id;
      }
      const targetProj =
        nextProjectId !== null
          ? state.projects.find((p) => p.workspaceId === m.workspaceId && p.id === nextProjectId)
          : undefined;
      const targetForbidsAgent = targetProj !== undefined && !projectAllowsAgent(targetProj);
      const askedDelegate =
        input.delegate !== undefined
          ? input.delegate
          : input.assignee?.type === "agent"
            ? input.assignee
            : undefined;
      if (targetForbidsAgent && askedDelegate !== undefined && askedDelegate !== null) {
        throw new Fail(403, "forbidden", "Agents cannot be delegated tasks in a private project");
      }
      const prevColumnId = issue.columnId;
      let nextBoardPosition = input.boardPosition;
      if (input.after !== undefined) {
        const inCol = state.issues
          .filter((x) => x.workspaceId === m.workspaceId && x.columnId === nextColumnId && x.id !== issue.id)
          .sort((a, b) => a.boardPosition - b.boardPosition || b.number - a.number);
        if (input.after === null) {
          const first = inCol[0];
          nextBoardPosition = first ? first.boardPosition - 1024 : 0;
        } else {
          const anchor = inCol.find((x) => x.id === input.after && seesIssue(m, x));
          if (!anchor) throw new Fail(404, "not_found", "Issue not found");
          const idx = inCol.indexOf(anchor);
          const afterNext = inCol[idx + 1];
          nextBoardPosition = afterNext
            ? (anchor.boardPosition + afterNext.boardPosition) / 2
            : anchor.boardPosition + 1024;
        }
      } else if (nextBoardPosition === undefined && nextColumnId !== prevColumnId) {
        const inDest = state.issues.filter(
          (x) => x.workspaceId === m.workspaceId && x.columnId === nextColumnId && x.id !== issue.id,
        );
        nextBoardPosition = inDest.length > 0 ? Math.min(...inDest.map((x) => x.boardPosition)) - 1024 : 0;
      }
      const at = now().toISOString();
      const nextStage = stageOf(issue.workspaceId, nextColumnId);
      if (input.title !== undefined) issue.title = input.title.trim();
      if (input.description !== undefined) issue.description = input.description;
      issue.projectId = nextProjectId;
      issue.columnId = nextColumnId;
      issue.status = nextStage;
      if (nextBoardPosition !== undefined) issue.boardPosition = nextBoardPosition;
      if (prevStage !== "done" && nextStage === "done") {
        issue.completedAt = issue.completedAt ?? at;
      } else if (prevStage === "done" && nextStage !== "done") {
        issue.completedAt = null;
      }
      if (input.archived !== undefined) {
        issue.archivedAt = input.archived ? (issue.archivedAt ?? at) : null;
      }
      issue.parentId = nextParentId;
      if (input.priority !== undefined) issue.priority = input.priority;
      if (input.assignee !== undefined) {
        issue.assignee = input.assignee?.type === "person" ? input.assignee : null;
      }
      if (askedDelegate !== undefined) {
        issue.delegate = askedDelegate;
      } else if (targetForbidsAgent) {
        issue.delegate = null;
      }
      if (input.delegatedSectorId !== undefined) issue.delegatedSectorId = input.delegatedSectorId;
      issue.startDate = nextStartDate;
      issue.dueDate = nextDueDate;
      if (input.subtaskPosition !== undefined) issue.subtaskPosition = input.subtaskPosition;
      if (input.labels !== undefined) issue.labels = input.labels;
      if (nextFiles !== undefined) issue.files = nextFiles;
      issue.updatedAt = at;
      return toIssue(m, issue);
    },
    listIssueChecklists: (req) => {
      const { issue } = requireIssue(req, "view");
      return {
        checklists: state.issueChecklists
          .filter((c) => c.workspaceId === issue.workspaceId && c.issueId === issue.id)
          .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt))
          .map(toChecklist),
      };
    },
    createIssueChecklist: (req) => {
      const { issue } = requireIssue(req, "edit");
      const input = bodyOf(s.object({ title: s.string, position: s.optional(s.number) }), req.body);
      const title = input.title.trim();
      if (!title || title.length > 200) throw new Fail(400, "invalid_request", "A checklist needs a title");
      const existing = state.issueChecklists.filter((c) => c.issueId === issue.id);
      const nextPos = existing.length > 0 ? Math.max(...existing.map((c) => c.position)) + 1 : 0;
      const at = now().toISOString();
      const created: FakeState["issueChecklists"][number] = {
        id: newId("ichk_"),
        workspaceId: issue.workspaceId,
        issueId: issue.id,
        title,
        position: input.position ?? nextPos,
        items: [],
        createdAt: at,
        updatedAt: at,
      };
      state.issueChecklists.push(created);
      return { checklist: toChecklist(created) };
    },
    updateIssueChecklist: (req) => {
      const { issue } = requireIssue(req, "edit");
      const input = bodyOf(
        s.object({ title: s.optional(s.string), position: s.optional(s.number) }),
        req.body,
      );
      const cl = state.issueChecklists.find(
        (c) =>
          c.workspaceId === issue.workspaceId && c.issueId === issue.id && c.id === req.params.checklistId,
      );
      if (!cl) throw new Fail(404, "not_found", "Checklist not found");
      if (input.title !== undefined) {
        const title = input.title.trim();
        if (!title || title.length > 200) throw new Fail(400, "invalid_request", "A checklist needs a title");
        cl.title = title;
      }
      if (input.position !== undefined) cl.position = input.position;
      cl.updatedAt = now().toISOString();
      return { checklist: toChecklist(cl) };
    },
    deleteIssueChecklist: (req) => {
      const { issue } = requireIssue(req, "edit");
      const before = state.issueChecklists.length;
      state.issueChecklists = state.issueChecklists.filter(
        (c) =>
          !(c.workspaceId === issue.workspaceId && c.issueId === issue.id && c.id === req.params.checklistId),
      );
      if (state.issueChecklists.length === before) throw new Fail(404, "not_found", "Checklist not found");
      return null;
    },
    createIssueChecklistItem: (req) => {
      const { m, issue } = requireIssue(req, "edit");
      const cl = state.issueChecklists.find(
        (c) =>
          c.workspaceId === issue.workspaceId && c.issueId === issue.id && c.id === req.params.checklistId,
      );
      if (!cl) throw new Fail(404, "not_found", "Checklist not found");
      const input = bodyOf(
        s.object({
          title: s.string,
          done: s.optional(s.boolean),
          assigneeId: s.optional(s.nullable(s.string)),
          dueDate: s.optional(s.nullable(s.string)),
          position: s.optional(s.number),
        }),
        req.body,
      );
      const title = input.title.trim();
      if (!title || title.length > 300) throw new Fail(400, "invalid_request", "An item needs a title");
      const assigneeId = input.assigneeId ?? null;
      if (
        assigneeId !== null &&
        !state.members.some((x) => x.workspaceId === m.workspaceId && x.userId === assigneeId)
      ) {
        throw new Fail(404, "not_found", "Member not found");
      }
      const dueDate = input.dueDate ?? null;
      if (dueDate !== null && !isIsoDate(dueDate)) throw new Fail(400, "invalid_request", "Invalid dueDate");
      const nextPos = cl.items.length > 0 ? Math.max(...cl.items.map((x) => x.position)) + 1 : 0;
      const at = now().toISOString();
      const item: T.IssueChecklistItem = {
        id: newId("ichki_"),
        checklistId: cl.id,
        title,
        done: input.done ?? false,
        assigneeId,
        dueDate,
        position: input.position ?? nextPos,
        createdAt: at,
        updatedAt: at,
      };
      cl.items.push(item);
      cl.updatedAt = at;
      return { item };
    },
    updateIssueChecklistItem: (req) => {
      const { m, issue } = requireIssue(req, "edit");
      const cl = state.issueChecklists.find(
        (c) =>
          c.workspaceId === issue.workspaceId && c.issueId === issue.id && c.id === req.params.checklistId,
      );
      if (!cl) throw new Fail(404, "not_found", "Checklist not found");
      const item = cl.items.find((x) => x.id === req.params.itemId);
      if (!item) throw new Fail(404, "not_found", "Checklist item not found");
      const input = bodyOf(
        s.object({
          title: s.optional(s.string),
          done: s.optional(s.boolean),
          assigneeId: s.optional(s.nullable(s.string)),
          dueDate: s.optional(s.nullable(s.string)),
          position: s.optional(s.number),
        }),
        req.body,
      );
      if (input.assigneeId !== undefined && input.assigneeId !== null) {
        if (!state.members.some((x) => x.workspaceId === m.workspaceId && x.userId === input.assigneeId)) {
          throw new Fail(404, "not_found", "Member not found");
        }
      }
      if (input.dueDate !== undefined && input.dueDate !== null && !isIsoDate(input.dueDate)) {
        throw new Fail(400, "invalid_request", "Invalid dueDate");
      }
      if (input.title !== undefined) {
        const title = input.title.trim();
        if (!title || title.length > 300) throw new Fail(400, "invalid_request", "An item needs a title");
        item.title = title;
      }
      if (input.done !== undefined) item.done = input.done;
      if (input.assigneeId !== undefined) item.assigneeId = input.assigneeId;
      if (input.dueDate !== undefined) item.dueDate = input.dueDate;
      if (input.position !== undefined) item.position = input.position;
      const at = now().toISOString();
      item.updatedAt = at;
      cl.updatedAt = at;
      return { item };
    },
    deleteIssueChecklistItem: (req) => {
      const { issue } = requireIssue(req, "edit");
      const cl = state.issueChecklists.find(
        (c) =>
          c.workspaceId === issue.workspaceId && c.issueId === issue.id && c.id === req.params.checklistId,
      );
      if (!cl) throw new Fail(404, "not_found", "Checklist not found");
      const before = cl.items.length;
      cl.items = cl.items.filter((x) => x.id !== req.params.itemId);
      if (cl.items.length === before) throw new Fail(404, "not_found", "Checklist item not found");
      cl.updatedAt = now().toISOString();
      return null;
    },
    listWorkTags: (req) => {
      const m = membership(req.params.workspaceId);
      const projectId = req.query.get("projectId");
      if (projectId !== null) {
        requireProjectAction(m, projectId, "view");
        return {
          tags: state.workTags
            .filter(
              (t) => t.workspaceId === m.workspaceId && (t.projectId === null || t.projectId === projectId),
            )
            .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
            .map(({ workspaceId: _w, ...t }) => t),
        };
      }
      const visibleProjects = new Set(
        state.projects
          .filter((p) => p.workspaceId === m.workspaceId && projectRoleOf(m, p) !== "none")
          .map((p) => p.id),
      );
      return {
        tags: state.workTags
          .filter(
            (t) =>
              t.workspaceId === m.workspaceId && (t.projectId === null || visibleProjects.has(t.projectId)),
          )
          .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
          .map(({ workspaceId: _w, ...t }) => t),
      };
    },
    createWorkTag: (req) => {
      const m = membership(req.params.workspaceId);
      const input = bodyOf(
        s.object({
          name: s.string,
          color: s.optional(TONE_SCHEMA),
          projectId: s.optional(s.nullable(s.string)),
        }),
        req.body,
      );
      const name = input.name.trim();
      if (!name || name.length > 40) throw new Fail(400, "invalid_request", "A tag needs a name");
      const projectId = input.projectId ?? null;
      if (projectId !== null) requireProjectAction(m, projectId, "edit_task");
      const lower = name.toLowerCase();
      const dup = state.workTags.some(
        (t) => t.workspaceId === m.workspaceId && t.projectId === projectId && t.name.toLowerCase() === lower,
      );
      if (dup) throw new Fail(409, "work_tag.duplicate", "A tag with that name already exists");
      const created: FakeState["workTags"][number] = {
        id: newId("wtag_"),
        workspaceId: m.workspaceId,
        projectId,
        name,
        color: input.color ?? "cobalt",
        createdAt: now().toISOString(),
      };
      state.workTags.push(created);
      const { workspaceId: _w, ...tag } = created;
      return { tag };
    },
    deleteWorkTag: (req) => {
      const m = membership(req.params.workspaceId);
      const tag = state.workTags.find((t) => t.workspaceId === m.workspaceId && t.id === req.params.tagId);
      if (!tag) throw new Fail(404, "not_found", "Tag not found");
      if (tag.projectId !== null) {
        const p = state.projects.find((x) => x.workspaceId === m.workspaceId && x.id === tag.projectId);
        const role = p ? projectRoleOf(m, p) : "none";
        if (role === "none") throw new Fail(404, "not_found", "Tag not found");
        if (role !== "manager")
          throw new Fail(403, "forbidden", "You don't have permission for this project action");
      } else if (!isAdmin(m.role)) {
        throw new Fail(403, "forbidden", "Only admins can delete workspace tags");
      }
      state.workTags = state.workTags.filter((t) => t !== tag);
      return null;
    },
    listFiles: (req) => {
      const m = membership(req.params.workspaceId);
      return {
        files: state.files
          .filter((f) => f.workspaceId === m.workspaceId && f.deletedAt === null && canSeeFile(m, f.id))
          .map((f) => toFileSummary(f, m)),
      };
    },
    getFile: (req) => {
      const m = membership(req.params.workspaceId);
      if (!canSeeFile(m, req.params.fileId ?? "")) throw new Fail(404, "not_found", "File not found");
      const f = state.files.find((x) => x.id === req.params.fileId && x.workspaceId === m.workspaceId);
      if (!f) throw new Fail(404, "not_found", "File not found");
      return toFileDetail(f, m);
    },
    createFile: (req) => {
      const m = membership(req.params.workspaceId);
      const input = bodyOf(
        s.object({
          title: s.string,
          content: C.FileContent,
          channelId: s.optional(s.string),
          threadId: s.optional(s.string),
          projectId: s.optional(s.string),
          note: s.optional(s.string),
        }),
        req.body,
      );
      const title = input.title.trim();
      if (!title || title.length > 200) throw new Fail(400, "invalid_request", "A file needs a title");
      if (input.content.kind === "file") {
        throw new Fail(400, "invalid_request", "Use uploadFile for binary files");
      }
      if (input.threadId && !input.channelId) {
        throw new Fail(400, "invalid_request", "threadId needs channelId");
      }
      const projectId = parseOptionalProjectId(input.projectId);
      const channelId = input.channelId?.trim() || null;
      const threadId = input.threadId?.trim() || null;
      if (projectId) requireProjectAction(m, projectId, "edit_task");
      if (channelId && !readsChannel(m, channelId)) throw new Fail(404, "not_found", "Channel not found");
      const actor: T.ActorRef = { type: "person", id: m.userId };
      const created: FakeState["files"][number] = {
        id: newId("file_"),
        workspaceId: m.workspaceId,
        channelId,
        threadId,
        projectId,
        title,
        kind: input.content.kind,
        version: 1,
        createdBy: actor,
        updatedBy: actor,
        content: input.content,
        deletedAt: null,
      };
      state.files.push(created);
      return toFileDetail(created, m);
    },
    uploadFile: (req) => {
      const m = membership(req.params.workspaceId);
      if (!(req.body instanceof FormData)) {
        throw new Fail(400, "file_required", "Send the file as multipart/form-data");
      }
      const entry = req.body.get("file");
      if (!(entry instanceof Blob)) throw new Fail(400, "file_required", "Attach a file");
      const fileName =
        "name" in entry && typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : "file";
      const titleRaw = req.body.get("title");
      const title = typeof titleRaw === "string" && titleRaw.trim() ? titleRaw.trim() : fileName;
      const channelRaw = req.body.get("channelId");
      const channelId = typeof channelRaw === "string" && channelRaw.trim() ? channelRaw.trim() : null;
      const threadRaw = req.body.get("threadId");
      const threadId = typeof threadRaw === "string" && threadRaw.trim() ? threadRaw.trim() : null;
      const projectRaw = req.body.get("projectId");
      const projectId = typeof projectRaw === "string" && projectRaw.trim() ? projectRaw.trim() : null;
      if (threadId && !channelId) throw new Fail(400, "invalid_request", "threadId needs channelId");
      if (projectId) requireProjectAction(m, projectId, "edit_task");
      if (channelId && !readsChannel(m, channelId)) throw new Fail(404, "not_found", "Channel not found");
      const actor: T.ActorRef = { type: "person", id: m.userId };
      const contentType = entry.type || "application/octet-stream";
      const created: FakeState["files"][number] = {
        id: newId("file_"),
        workspaceId: m.workspaceId,
        channelId,
        threadId,
        projectId,
        title,
        kind: "file",
        version: 1,
        createdBy: actor,
        updatedBy: actor,
        fileName,
        size: entry.size,
        contentType,
        deletedAt: null,
      };
      state.files.push(created);
      return toFileDetail(created, m, fileName, entry.size, contentType);
    },
    createFileUpload: (req) => {
      const m = membership(req.params.workspaceId);
      const input = bodyOf(
        s.object({
          fileName: s.string,
          size: s.number,
          contentType: s.optional(s.string),
          title: s.optional(s.string),
          channelId: s.optional(s.string),
          threadId: s.optional(s.string),
          projectId: s.optional(s.string),
          note: s.optional(s.string),
          fileId: s.optional(s.string),
          parentVersion: s.optional(s.number),
          sha256: s.optional(s.string),
        }),
        req.body,
      );
      const fileName = input.fileName.trim();
      if (!fileName) throw new Fail(400, "invalid_request", "fileName is required");
      if (!Number.isInteger(input.size) || input.size < 0) {
        throw new Fail(400, "invalid_request", "size must be a non-negative integer");
      }
      const requestedProjectId = parseOptionalProjectId(input.projectId);
      let sessionProjectId: string | null = null;
      let targetFileId: string | null = null;
      if (input.fileId) {
        if (!canSeeFile(m, input.fileId)) throw new Fail(404, "not_found", "File not found");
        const target = state.files.find(
          (f) => f.id === input.fileId && f.workspaceId === m.workspaceId && f.deletedAt === null,
        );
        if (!target) throw new Fail(404, "not_found", "File not found");
        const targetKind = target.kind ?? "file";
        if (targetKind !== "file") {
          throw new Fail(400, "file.kind_mismatch", `This file is a ${targetKind}`, { kind: targetKind });
        }
        if (input.projectId !== undefined && requestedProjectId !== (target.projectId ?? null)) {
          throw new Fail(400, "invalid_request", "projectId cannot differ from the target file's project");
        }
        if (target.projectId) requireProjectAction(m, target.projectId, "edit_task");
        sessionProjectId = target.projectId ?? null;
        targetFileId = target.id;
      } else {
        if (input.threadId && !input.channelId) {
          throw new Fail(400, "invalid_request", "threadId needs channelId");
        }
        sessionProjectId = requestedProjectId;
        if (sessionProjectId) requireProjectAction(m, sessionProjectId, "edit_task");
        if (input.channelId && !readsChannel(m, input.channelId)) {
          throw new Fail(404, "not_found", "Channel not found");
        }
      }
      const upload: FakeState["uploads"][number] = {
        id: newId("upl_"),
        workspaceId: m.workspaceId,
        userId: m.userId,
        fileId: targetFileId,
        parentVersion: input.parentVersion ?? null,
        fileName,
        size: input.size,
        received: 0,
        contentType: input.contentType ?? "application/octet-stream",
        title: input.title ?? null,
        channelId: input.channelId ?? null,
        threadId: input.threadId ?? null,
        projectId: sessionProjectId,
        status: "open",
        expiresAt: new Date(now().getTime() + UPLOAD_SESSION_MS).toISOString(),
        resultFileId: null,
        resultVersion: null,
      };
      state.uploads.push(upload);
      return toUploadSession(upload);
    },
    getFileUpload: (req) => {
      const m = membership(req.params.workspaceId);
      const upload = activeUploadFor(m, req.params.uploadId);
      return toUploadSession(upload);
    },
    replaceFileUpload: (req) => {
      const m = membership(req.params.workspaceId);
      const upload = activeUploadFor(m, req.params.uploadId);
      if (upload.status !== "open") throw new Fail(409, "upload.closed", "This upload is already finishing");
      const offset = Number(req.query.get("offset") ?? "-1");
      if (offset !== upload.received) {
        throw new Fail(409, "upload.offset_mismatch", "Wrong offset", { offset: upload.received });
      }
      const len =
        req.body instanceof Blob
          ? req.body.size
          : req.body instanceof ArrayBuffer
            ? req.body.byteLength
            : ArrayBuffer.isView(req.body)
              ? req.body.byteLength
              : typeof req.body === "string"
                ? new TextEncoder().encode(req.body).byteLength
                : 0;
      if (len > MAX_UPLOAD_PART_BYTES || offset + len > upload.size) {
        throw new Fail(413, "upload.part_too_large", "The part goes past the limit or the file size", {
          maxBytes: Math.min(MAX_UPLOAD_PART_BYTES, upload.size - offset),
        });
      }
      if (len === 0 && upload.size > 0) {
        throw new Fail(400, "upload.empty_part", "The part is empty");
      }
      upload.received += len;
      upload.expiresAt = new Date(now().getTime() + UPLOAD_SESSION_MS).toISOString();
      return toUploadSession(upload);
    },
    completeFileUpload: (req) => {
      const m = membership(req.params.workspaceId);
      const upload = activeUploadFor(m, req.params.uploadId);
      if (upload.status === "done" && upload.resultFileId) {
        if (!canSeeFile(m, upload.resultFileId)) throw new Fail(404, "not_found", "File not found");
        const done = state.files.find(
          (f) => f.id === upload.resultFileId && f.workspaceId === m.workspaceId && f.deletedAt === null,
        );
        if (!done) throw new Fail(404, "not_found", "File not found");
        return toFileDetail(
          done,
          m,
          upload.fileName,
          upload.size,
          upload.contentType,
          upload.resultVersion ?? done.version ?? 1,
        );
      }
      if (upload.received < upload.size) {
        throw new Fail(409, "upload.incomplete", "Parts missing", { offset: upload.received });
      }
      const actor: T.ActorRef = { type: "person", id: m.userId };
      if (upload.fileId) {
        if (!canSeeFile(m, upload.fileId)) throw new Fail(404, "not_found", "File not found");
        const target = state.files.find(
          (f) => f.id === upload.fileId && f.workspaceId === m.workspaceId && f.deletedAt === null,
        );
        if (!target) throw new Fail(404, "not_found", "File not found");
        const targetKind = target.kind ?? "file";
        if (targetKind !== "file") {
          throw new Fail(400, "file.kind_mismatch", `This file is a ${targetKind}`, { kind: targetKind });
        }
        if (target.projectId) requireProjectAction(m, target.projectId, "edit_task");
        const currentVersion = target.version ?? 1;
        if (upload.parentVersion !== null && upload.parentVersion !== currentVersion) {
          throw new Fail(409, "file.version_conflict", "Someone saved a newer version", {
            currentVersion,
          });
        }
        const nextVersion = currentVersion + 1;
        target.version = nextVersion;
        target.updatedBy = actor;
        target.fileName = upload.fileName;
        target.size = upload.size;
        target.contentType = upload.contentType;
        upload.status = "done";
        upload.resultFileId = target.id;
        upload.resultVersion = nextVersion;
        return toFileDetail(target, m, upload.fileName, upload.size, upload.contentType, nextVersion);
      }
      if (upload.projectId) requireProjectAction(m, upload.projectId, "edit_task");
      if (upload.channelId && !readsChannel(m, upload.channelId)) {
        throw new Fail(404, "not_found", "Channel not found");
      }
      const created: FakeState["files"][number] = {
        id: newId("file_"),
        workspaceId: m.workspaceId,
        channelId: upload.channelId,
        threadId: upload.threadId,
        projectId: upload.projectId,
        title: upload.title ?? upload.fileName,
        kind: "file",
        version: 1,
        createdBy: actor,
        updatedBy: actor,
        fileName: upload.fileName,
        size: upload.size,
        contentType: upload.contentType,
        deletedAt: null,
      };
      state.files.push(created);
      upload.status = "done";
      upload.resultFileId = created.id;
      upload.resultVersion = 1;
      return toFileDetail(created, m, upload.fileName, upload.size, upload.contentType, 1);
    },
    getIssueActivity: (req) => {
      const { m, issue } = requireIssue(req, "view");
      return {
        activity: state.issueActivity
          .filter((a) => a.workspaceId === m.workspaceId && a.issueId === issue.id)
          .map((a) => hydrateActivity(m, a)),
      };
    },
    createIssueComment: (req) => {
      const { m, issue } = requireIssue(req, "edit");
      const input = bodyOf(
        s.object({
          text: s.string,
          attachedFileIds: s.optional(s.array(s.string)),
          pageRefs: s.optional(
            s.array(s.object({ pageId: s.string, slug: s.optional(s.string), title: s.string })),
          ),
        }),
        req.body,
      );
      const trimmed = input.text.trim();
      if (!trimmed || trimmed.length > 20_000) {
        throw new Fail(400, "invalid_request", "A comment needs text");
      }
      const rawAttached = input.attachedFileIds ?? [];
      if (rawAttached.length > COMMENT_FILES_MAX) {
        throw new Fail(400, "invalid_request", `At most ${COMMENT_FILES_MAX} attachments per comment`);
      }
      const rawPageRefs = input.pageRefs ?? [];
      if (rawPageRefs.length > COMMENT_PAGE_REFS_MAX) {
        throw new Fail(
          400,
          "invalid_request",
          `At most ${COMMENT_PAGE_REFS_MAX} page references per comment`,
        );
      }
      const attachments = [...new Set(rawAttached)];
      for (const fileId of attachments) {
        if (!canSeeFile(m, fileId)) throw new Fail(404, "not_found", "File not found");
      }
      const pageRefs: T.IssuePageRef[] = [];
      for (const pageId of new Set(rawPageRefs.map((p) => p.pageId))) {
        const page = state.wikiPages.find((p) => p.id === pageId && canReadWikiPage(m, p));
        if (!page) throw new Fail(404, "not_found", "Page not found");
        pageRefs.push({ pageId: page.id, slug: page.slug, title: page.title });
      }
      const entry: FakeState["issueActivity"][number] = {
        id: newId("iact_"),
        workspaceId: m.workspaceId,
        issueId: issue.id,
        kind: "comment",
        event: null,
        textKey: null,
        textVars: null,
        text: trimmed,
        author: { type: "person", id: m.userId },
        createdAt: now().toISOString(),
        auto: false,
        attachments,
        ...(pageRefs.length > 0 ? { pageRefs } : {}),
      };
      state.issueActivity.push(entry);
      return hydrateActivity(m, entry);
    },
    removeCommentAttachment: (req) => {
      const { m, issue } = requireIssue(req, "edit");
      const entry = state.issueActivity.find(
        (a) =>
          a.workspaceId === m.workspaceId &&
          a.issueId === issue.id &&
          a.id === req.params.activityId &&
          a.kind === "comment",
      );
      if (!entry) throw new Fail(404, "not_found", "Comment not found");
      const fileId = req.params.fileId ?? "";
      if (!entry.attachments.includes(fileId) || !canSeeFile(m, fileId)) {
        throw new Fail(404, "not_found", "Attachment not found");
      }
      entry.attachments = entry.attachments.filter((id) => id !== fileId);
      return hydrateActivity(m, entry);
    },
    listIssueLinks: (req) => {
      const { m, issue } = requireIssue(req, "view");
      const links = state.issueLinks
        .filter((l) => l.workspaceId === m.workspaceId && l.issueId === issue.id)
        .map((l) => resolveLink(m, l))
        .filter((l): l is T.IssueLink => l !== null);
      return { links };
    },
    createIssueLink: (req) => {
      const { m, issue } = requireIssue(req, "edit");
      const input = bodyOf(
        s.object({
          targetKind: s.literal("wiki_page", "base", "base_row", "url"),
          targetId: s.optional(s.nullable(s.string)),
          targetMeta: s.optional(
            s.nullable(
              s.object({
                slug: s.optional(s.string),
                databaseId: s.optional(s.string),
                tableId: s.optional(s.string),
              }),
            ),
          ),
          label: s.optional(s.nullable(s.string)),
          url: s.optional(s.nullable(s.string)),
        }),
        req.body,
      );
      const label = input.label?.trim() || null;
      let targetId: string | null = null;
      let targetMeta: T.IssueLinkMeta | null = null;
      let url: string | null = null;
      if (input.targetKind === "url") {
        if (!input.url) throw new Fail(400, "invalid_url", "URL is required");
        if (input.targetId) throw new Fail(400, "invalid_request", "URL links do not take targetId");
        const parsed = parseHttpUrl(input.url);
        if (!parsed) throw new Fail(400, "invalid_url", "URL must use http:// or https://");
        url = parsed;
      } else if (input.targetKind === "wiki_page") {
        if (!input.targetId?.trim() || input.url)
          throw new Fail(400, "invalid_request", "Invalid wiki_page link");
        const page = state.wikiPages.find((p) => p.id === input.targetId?.trim() && canReadWikiPage(m, p));
        if (!page) throw new Fail(404, "not_found", "Page not found");
        targetId = page.id;
        targetMeta = { slug: page.slug };
      } else if (input.targetKind === "base") {
        if (!input.targetId?.trim() || input.url) throw new Fail(400, "invalid_request", "Invalid base link");
        const base = state.bases.find((b) => b.id === input.targetId?.trim() && canReadBase(m, b));
        if (!base) throw new Fail(404, "not_found", "Database not found");
        targetId = base.id;
      } else {
        const dbId = input.targetMeta?.databaseId?.trim();
        if (!input.targetId?.trim() || !dbId || input.url) {
          throw new Fail(400, "invalid_request", "base_row requires targetId and targetMeta.databaseId");
        }
        const requestedBase = state.bases.find((b) => b.id === dbId && canReadBase(m, b));
        const row = state.baseRows.find(
          (r) => r.workspaceId === m.workspaceId && r.id === input.targetId?.trim(),
        );
        const ownerBase = row
          ? state.bases.find((b) => b.id === row.databaseId && canReadBase(m, b))
          : undefined;
        if (
          !requestedBase ||
          !row ||
          !ownerBase ||
          (input.targetMeta?.tableId && input.targetMeta.tableId !== row.tableId) ||
          (row.databaseId !== requestedBase.id && !(row.linkedDatabaseIds ?? []).includes(requestedBase.id))
        ) {
          throw new Fail(404, "not_found", "Row not found");
        }
        targetId = row.id;
        targetMeta = { databaseId: requestedBase.id, tableId: row.tableId };
      }
      const dup = state.issueLinks.find(
        (l) =>
          l.workspaceId === m.workspaceId &&
          l.issueId === issue.id &&
          l.targetKind === input.targetKind &&
          (input.targetKind === "url"
            ? l.url === url
            : input.targetKind === "base_row"
              ? l.targetId === targetId && l.targetMeta?.databaseId === targetMeta?.databaseId
              : l.targetId === targetId),
      );
      if (dup) {
        const resolved = resolveLink(m, dup);
        if (resolved) return json({ link: resolved }, 200);
      }
      let existingCount = state.issueLinks.filter(
        (l) => l.workspaceId === m.workspaceId && l.issueId === issue.id,
      ).length;
      if (existingCount >= MAX_ISSUE_LINKS) {
        state.issueLinks = state.issueLinks.filter(
          (l) => !(l.workspaceId === m.workspaceId && l.issueId === issue.id) || linkTargetExists(l),
        );
        existingCount = state.issueLinks.filter(
          (l) => l.workspaceId === m.workspaceId && l.issueId === issue.id,
        ).length;
      }
      if (existingCount >= MAX_ISSUE_LINKS) {
        throw new Fail(409, "issue.too_many_links", `An issue can have at most ${MAX_ISSUE_LINKS} links`);
      }
      const created: FakeState["issueLinks"][number] = {
        id: newId("ilnk_"),
        workspaceId: m.workspaceId,
        issueId: issue.id,
        targetKind: input.targetKind,
        targetId,
        targetMeta,
        label,
        url,
        createdBy: m.userId,
        createdAt: now().toISOString(),
      };
      state.issueLinks.push(created);
      const resolved = resolveLink(m, created);
      if (!resolved) throw new Fail(404, "not_found", "Link target not found");
      return json({ link: resolved }, 201);
    },
    deleteIssueLink: (req) => {
      const { m, issue } = requireIssue(req, "edit");
      const before = state.issueLinks.length;
      state.issueLinks = state.issueLinks.filter(
        (l) => !(l.workspaceId === m.workspaceId && l.issueId === issue.id && l.id === req.params.linkId),
      );
      if (state.issueLinks.length === before) throw new Fail(404, "not_found", "Link not found");
      return null;
    },
  };

  async function handle(url: string, init: RequestInit): Promise<Response> {
    const u = new URL(url, "http://fake.vanr");
    const verb = (init.method ?? "GET").toUpperCase();
    const matches = ROUTES.filter((r) => r.ep.verb === verb && r.re.test(u.pathname));
    if (matches.length === 0)
      return errorResponse(404, "route_not_found", `No route for ${verb} ${u.pathname}`);
    const route = matches.find((r) => handlers[r.name as MethodName]) ?? matches[0];
    const handler = route && handlers[route.name as MethodName];
    if (!route || !handler)
      return errorResponse(501, "route_not_found", `The fake server doesn't implement ${route?.name}`);
    const values = route.re.exec(u.pathname)?.slice(1) ?? [];
    const params: Record<string, string> = {};
    route.names.forEach((name, i) => {
      params[name] = decodeURIComponent(values[i] ?? "");
    });
    let body: unknown;
    if (typeof init.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        return errorResponse(400, "invalid_request", "Body is not valid JSON");
      }
    } else if (
      init.body instanceof FormData ||
      init.body instanceof Blob ||
      init.body instanceof Uint8Array
    ) {
      body = init.body;
    }
    try {
      const out = handler({ params, query: u.searchParams, body });
      return out === null || out === undefined
        ? new Response(null, { status: 204 })
        : out instanceof Response
          ? out
          : json(out);
    } catch (err) {
      if (err instanceof Fail) return errorResponse(err.status, err.code, err.message, err.params);
      return errorResponse(500, "internal", "The fake server failed");
    }
  }

  const general = state.channels.find((c) => c.isGeneral);
  return {
    fetch: async (url, init) => handle(url, init),
    state,
    signIn: (userId) => {
      me = userId;
    },
    sample: {
      workspaceId: state.workspaces[0]?.id ?? "",
      defaultChannelId: general?.id ?? "",
      userId: state.users[0]?.id ?? "",
    },
  };
}
