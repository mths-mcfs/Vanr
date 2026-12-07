// Memory: the three stores (agent, person, workspace) and the precedents of sectors and processes, editing with
// the hash precondition, immutable versions and restore, the review queue; feedback on an answer and reminders.
import { can, type MemoryVersion, type Message, type Reminder } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { contentSha256, MEMORY_ITEM_MAX_BYTES, MEMORY_PATH_MAX, MemoryPathError } from "@vanr/engine/memory";
import { and, asc, desc, eq, or } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import {
  type Author,
  activeAtSql,
  changeMemory,
  createMemory,
  isPrecedentScope,
  type MemoryRow,
  type MemoryVersionRow,
  memoriesAt,
  memoryFilePath,
  memoryTxWriter,
  memoryVersionsOf,
  precedentAccess,
  precedentStore,
  refusePrecedentReshape,
  restoreMemory,
  storeWhere,
  validAtSql,
  visibleTo,
} from "../agent-memory";
import { agentInWorkspace, requireActiveAgent } from "../agents";
import { canReadChannel, readableChannel, writableChannel } from "../channels";
import type { AppDeps, AppEnv, WorkspaceMember } from "../context";
import { badRequest, conflict, forbidden, notFound, param, readJson, readQuery } from "../http";
import { approveReview, rejectReview, reviewsFor } from "../memory-reviews";
import { viewMemories, viewMemory, viewMemoryReview, viewMemoryReviews } from "../memory-view";
import { channelNameOf, hydrateOne, memoriesFor, messageInWorkspace, postMessage } from "../messages";
import { requireMember, WORKSPACE } from "../workspace-scope";

const { memories, processes, reminders } = schema;

/** The longest text of a short note (`remember`) and of feedback on an answer; a file goes up to 100 kB. */
export const MEMORY_NOTE_MAX = 4000;
/** The longest reason of a change and note of a rejected review. */
export const MEMORY_REASON_MAX = 500;
/** The longest reminder text. */
export const REMINDER_TEXT_MAX = 500;
/** How far ahead a reminder may be set. */
export const REMINDER_HORIZON_MS = 366 * 24 * 3600 * 1000;
/** How many items a store listing returns. */
export const STORE_LIST_LIMIT = 2000;
/** How many reminders the list returns. */
export const REMINDER_LIST_LIMIT = 500;

/**
 * A memory item the person may see: in the agent's store (a workspace member), in the workspace's (a member), in
 * their own store (only its owner; for anyone else, 404) or a precedent of a sector or of one of its processes (a
 * member of the sector or an admin; for anyone else, 404). `editable` says whether they may also change it: a
 * precedent, only the sector's lead or an admin.
 */
export async function memoryFor(deps: AppDeps, me: WorkspaceMember, id: string) {
  // A lesson confined to a channel the person doesn't read is a 404, as if it weren't there.
  const [row] = await deps.db
    .select()
    .from(memories)
    .where(and(eq(memories.id, id), eq(memories.workspaceId, me.workspaceId), visibleTo(me)));
  if (!row) throw notFound("Memory not found");
  if (row.scope === "person") {
    if (row.ownerUserId !== me.userId) throw notFound("Memory not found");
    return { row, agent: null, editable: true };
  }
  if (row.scope === "workspace") return { row, agent: null, editable: can(me.role, "manage_agents") };
  if (isPrecedentScope(row.scope)) {
    const access = row.sectorId ? await precedentAccess(deps.db, me, row.sectorId) : null;
    if (!access?.read) throw notFound("Memory not found");
    return { row, agent: null, editable: access.manage };
  }
  const agent = await agentInWorkspace(deps.db, me.workspaceId, row.agentId ?? "");
  return { row, agent, editable: can(me.role, "manage_agents") || agent.ownerUserId === me.userId };
}

/** A memory the person may change; an archived agent's store is read-only. */
async function editableMemory(deps: AppDeps, me: WorkspaceMember, id: string) {
  const found = await memoryFor(deps, me, id);
  if (!found.editable) throw forbidden();
  if (found.agent) requireActiveAgent(found.agent);
  return found.row;
}

const person = (me: WorkspaceMember): Author => ({ type: "person", id: me.userId });

/** memory.recorded goes to the channel the memory came from, if any (only the agent's store). */
export async function publishMemory(deps: AppDeps, row: MemoryRow) {
  if (!row.originMessageId || row.scope !== "agent" || !row.agentId) return;
  const [origin] = await deps.db
    .select({ channelId: schema.messages.channelId })
    .from(schema.messages)
    .where(eq(schema.messages.id, row.originMessageId));
  if (!origin) return;
  deps.hub.toChannel(origin.channelId, {
    type: "memory.recorded",
    agentId: row.agentId,
    memory: await viewMemory(deps.db, { channelId: origin.channelId }, row),
  });
  const list = (await memoriesFor(deps.db, [row.originMessageId])).get(row.originMessageId) ?? [];
  deps.hub.toChannel(origin.channelId, {
    type: "message.memories_updated",
    messageId: row.originMessageId,
    memories: list,
  });
}

/** A file path inside a store (`clients/acme.md`), by the same rules as the memory tool. */
function storePath(raw: string): string {
  try {
    return memoryFilePath(raw.replace(/^\/+/, ""));
  } catch (err) {
    if (err instanceof MemoryPathError) throw badRequest(`Invalid path: ${err.message}`, { field: "path" });
    throw err;
  }
}

const reason = z.string().trim().max(MEMORY_REASON_MAX).optional();
const isoTime = z.string().datetime({ offset: true });
const bitemporalQuery = z.object({
  asOf: isoTime.optional(),
  recordedAt: isoTime.optional(),
  activeOnly: z.enum(["true", "false"]).optional(),
});

function parseTemporalWindow(validFrom?: string | null, validUntil?: string | null) {
  const from = validFrom ? new Date(validFrom) : validFrom === null ? null : undefined;
  const until = validUntil ? new Date(validUntil) : validUntil === null ? null : undefined;
  if (from && until && until.getTime() <= from.getTime()) {
    throw badRequest("validUntil must be after validFrom", { field: "validUntil" });
  }
  return { validFrom: from, validUntil: until };
}

function toVersion(v: MemoryVersionRow): MemoryVersion {
  return {
    id: v.id,
    memoryId: v.memoryId,
    seq: v.seq,
    op: v.op,
    text: v.text,
    path: v.path,
    archived: v.archived,
    sha256: v.sha256,
    author: { type: v.authorKind, id: v.authorId },
    runId: v.runId,
    reason: v.reason,
    approvedByUserId: v.approvedByUserId,
    restoredFromSeq: v.restoredFromSeq,
    validFrom: v.validFrom?.toISOString() ?? null,
    validUntil: v.validUntil?.toISOString() ?? null,
    createdAt: v.createdAt.toISOString(),
  };
}

/**
 * The sector's precedents to a member of it or an admin (404 for anyone else, as if the sector weren't there), and
 * the store of the sector or of one of its processes (404 for a process of another sector).
 */
async function precedentStoreFor(
  deps: AppDeps,
  me: WorkspaceMember,
  sectorId: string,
  processId: string | null,
  need: "read" | "manage",
) {
  const access = await precedentAccess(deps.db, me, sectorId);
  if (!access?.read) throw notFound("Sector not found");
  if (need === "manage" && !access.manage) throw forbidden();
  if (processId !== null) {
    const [process] = await deps.db
      .select({ id: processes.id })
      .from(processes)
      .where(
        and(
          eq(processes.id, processId),
          eq(processes.workspaceId, me.workspaceId),
          eq(processes.sectorId, sectorId),
        ),
      );
    if (!process) throw notFound("Process not found");
  }
  return precedentStore({ workspaceId: me.workspaceId, sectorId, processId });
}

const MEMORY_KINDS = ["decision", "fact", "lesson", "preference"] as const;
const idParam = z.string().min(1).max(64);

function toReminder(row: typeof reminders.$inferSelect): Reminder {
  return {
    id: row.id,
    agentId: row.agentId,
    channelId: row.channelId,
    threadId: row.threadId,
    text: row.text,
    at: row.at.toISOString(),
    status: row.status,
    createdBy: { type: row.createdByType, id: row.createdById },
    createdAt: row.createdAt.toISOString(),
  };
}

export function registerMemories(app: Hono<AppEnv>) {
  // The agent's store (the person's and the workspace's have their own routes).
  app.get(`${WORKSPACE}/agents/:agentId/memories`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db } = deps;
    const agent = await agentInWorkspace(db, me.workspaceId, param(c, "agentId"));
    const q = readQuery(c, bitemporalQuery.extend({ about: z.string().max(200).optional() }));
    const about = q.about || undefined;
    const base = and(
      eq(memories.agentId, agent.id),
      eq(memories.scope, "agent"),
      visibleTo(me),
      about ? eq(memories.about, about) : undefined,
    );
    const rows =
      q.asOf || q.recordedAt
        ? await memoriesAt(db, base as NonNullable<typeof base>, {
            asOf: q.asOf ? new Date(q.asOf) : undefined,
            recordedAt: q.recordedAt ? new Date(q.recordedAt) : undefined,
          })
        : await db
            .select()
            .from(memories)
            .where(q.activeOnly === "true" ? and(base, activeAtSql(deps.now())) : base)
            .orderBy(desc(memories.pinned), desc(memories.updatedAt));
    // The origins depend on who asks: no shared cache keeps one person's answer for another.
    return c.json({ memories: await viewMemories(db, me, rows) }, 200, { "cache-control": "no-store" });
  });

  // The person's store: what the agents kept about them. Only they see it.
  app.get(`${WORKSPACE}/memories/mine`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db } = deps;
    const q = readQuery(c, bitemporalQuery);
    const base = storeWhere({ scope: "person", workspaceId: me.workspaceId, userId: me.userId });
    const rows =
      q.asOf || q.recordedAt
        ? await memoriesAt(db, base, {
            asOf: q.asOf ? new Date(q.asOf) : undefined,
            recordedAt: q.recordedAt ? new Date(q.recordedAt) : undefined,
            limit: STORE_LIST_LIMIT,
          })
        : await db
            .select()
            .from(memories)
            .where(q.activeOnly === "true" ? and(base, activeAtSql(deps.now())) : base)
            .orderBy(desc(memories.updatedAt))
            .limit(STORE_LIST_LIMIT);
    // One person's store: no browser or proxy keeps a copy for whoever signs in next.
    return c.json({ memories: await viewMemories(db, me, rows) }, 200, { "cache-control": "no-store" });
  });

  // The workspace's store: every member reads it (the agents too); only who manages agents writes.
  app.get(`${WORKSPACE}/memories/workspace`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db } = deps;
    const q = readQuery(c, bitemporalQuery);
    const base = storeWhere({ scope: "workspace", workspaceId: me.workspaceId });
    const rows =
      q.asOf || q.recordedAt
        ? await memoriesAt(db, base, {
            asOf: q.asOf ? new Date(q.asOf) : undefined,
            recordedAt: q.recordedAt ? new Date(q.recordedAt) : undefined,
            limit: STORE_LIST_LIMIT,
          })
        : await db
            .select()
            .from(memories)
            .where(q.activeOnly === "true" ? and(base, activeAtSql(deps.now())) : base)
            .orderBy(memories.path)
            .limit(STORE_LIST_LIMIT);
    return c.json({ memories: await viewMemories(db, me, rows) }, 200, { "cache-control": "no-store" });
  });

  // A sector's precedents, or (with `processId`) one of its processes': members of the sector and admins read.
  app.get(`${WORKSPACE}/memories/sectors/:sectorId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db } = deps;
    const q = readQuery(c, bitemporalQuery.extend({ processId: idParam.optional() }));
    const store = await precedentStoreFor(deps, me, param(c, "sectorId"), q.processId ?? null, "read");
    const base = storeWhere(store);
    const rows =
      q.asOf || q.recordedAt
        ? await memoriesAt(db, base, {
            asOf: q.asOf ? new Date(q.asOf) : undefined,
            recordedAt: q.recordedAt ? new Date(q.recordedAt) : undefined,
            limit: STORE_LIST_LIMIT,
          })
        : await db
            .select()
            .from(memories)
            // In force now, as `PrecedentPort.find` reads it: a predecessor whose successor starts later is
            // archived and still in force until then.
            .where(q.activeOnly === "true" ? and(base, validAtSql(deps.now())) : base)
            .orderBy(desc(memories.updatedAt), desc(memories.id))
            .limit(STORE_LIST_LIMIT);
    return c.json({ memories: await viewMemories(db, me, rows) }, 200, { "cache-control": "no-store" });
  });

  // A new precedent of the sector or of one of its processes: the sector's lead or an admin.
  app.post(`${WORKSPACE}/memories/sectors/:sectorId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const sectorId = param(c, "sectorId");
    const query = readQuery(c, z.object({ processId: idParam.optional() }));
    const input = await readJson(
      c,
      z
        .object({
          processId: idParam.nullable().optional(),
          path: z.string().trim().min(1).max(MEMORY_PATH_MAX).nullable().optional(),
          // Characters never outnumber UTF-8 bytes: a longer text is too big before counting its bytes.
          text: z.string().min(1).max(MEMORY_ITEM_MAX_BYTES),
          kind: z.enum(MEMORY_KINDS).optional(),
          validFrom: isoTime.nullable().optional(),
          supersedes: idParam.nullable().optional(),
        })
        .strict(),
    );
    if (query.processId !== undefined && input.processId != null && input.processId !== query.processId)
      throw badRequest("The process in the query and in the body differ", { field: "processId" });
    const processId = input.processId ?? query.processId ?? null;
    await precedentStoreFor(deps, me, sectorId, processId, "manage");
    const writer = memoryTxWriter(deps);
    const written = await deps.db.transaction((tx) =>
      writer.writePrecedent(tx, {
        actor: { type: "person", id: me.userId },
        workspaceId: me.workspaceId,
        sectorId,
        processId,
        path: input.path ? input.path.replace(/^\/+/, "") : null,
        text: input.text,
        kind: input.kind ?? "decision",
        validFrom: input.validFrom ? new Date(input.validFrom) : null,
        supersedes: input.supersedes ?? null,
      }),
    );
    await written.afterCommit();
    const [row] = await deps.db.select().from(memories).where(eq(memories.id, written.value.memoryId));
    if (!row) throw notFound("Memory not found");
    return c.json(await viewMemory(deps.db, me, row), 201);
  });

  app.post(`${WORKSPACE}/memories`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readJson(
      c,
      z
        .object({
          scope: z.enum(["workspace", "person"]),
          path: z.string().trim().min(1).max(MEMORY_PATH_MAX),
          // Characters never outnumber UTF-8 bytes: a longer text is too big before counting its bytes.
          text: z.string().min(1).max(MEMORY_ITEM_MAX_BYTES),
          validFrom: isoTime.nullable().optional(),
          validUntil: isoTime.nullable().optional(),
          confidence: z.number().min(0).max(1).optional(),
          reason,
        })
        .strict(),
    );
    if (input.scope === "workspace" && !can(me.role, "manage_agents")) throw forbidden();
    const temporal = parseTemporalWindow(input.validFrom, input.validUntil);
    const at = deps.now();
    const row = await createMemory(
      deps.db,
      at,
      {
        workspaceId: me.workspaceId,
        agentId: null,
        scope: input.scope,
        ownerUserId: input.scope === "person" ? me.userId : null,
        path: storePath(input.path),
        text: input.text,
        source: "person",
        verified: true,
        ...(temporal.validFrom !== undefined ? { validFrom: temporal.validFrom } : {}),
        ...(temporal.validUntil !== undefined ? { validUntil: temporal.validUntil } : {}),
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        origin: {
          by: { type: "person", id: me.userId },
          name: me.handle || null,
          channel: null,
          at: at.toISOString(),
        },
      },
      { author: person(me), reason: input.reason ?? "" },
    );
    return c.json(await viewMemory(deps.db, me, row), 201);
  });

  // One PATCH changes the text (with the hash precondition), the path, the pin, validity or the archive.
  app.patch(`${WORKSPACE}/memories/:memoryId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await editableMemory(deps, me, param(c, "memoryId"));
    const input = await readJson(
      c,
      z
        .object({
          // The same cap as feedback (4000) on short notes; a file goes up to 100 kB.
          text: (row.path ? z.string() : z.string().trim())
            .min(1)
            .max(row.path || isPrecedentScope(row.scope) ? MEMORY_ITEM_MAX_BYTES : MEMORY_NOTE_MAX)
            .optional(),
          path: z.string().trim().min(1).max(MEMORY_PATH_MAX).optional(),
          pinned: z.boolean().optional(),
          archived: z.boolean().optional(),
          validFrom: isoTime.nullable().optional(),
          validUntil: isoTime.nullable().optional(),
          confidence: z.number().min(0).max(1).optional(),
          expectedSha256: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional(),
          reason,
        })
        .strict()
        .refine(
          (v) => Object.keys(v).some((k) => k !== "expectedSha256" && k !== "reason"),
          "Nothing to change",
        ),
    );
    // Validate explicit request bounds upfront; `changeMemory` re-validates against the locked row AFTER
    // clearing expired `validUntil` on `archived: false` or applying `archiveValidityPatch` on `archived: true`.
    const temporal = parseTemporalWindow(input.validFrom, input.validUntil);
    const textChanged = input.text !== undefined && input.text !== row.text;
    // `changeMemory` checks the same against the locked row; this answers before anything is locked.
    if (isPrecedentScope(row.scope))
      refusePrecedentReshape(row, {
        ...(textChanged ? { text: input.text } : {}),
        path: input.path,
        archived: input.archived,
        validFrom: temporal.validFrom,
        validUntil: temporal.validUntil,
      });
    const op =
      input.archived === true
        ? "archive"
        : input.archived === false
          ? "unarchive"
          : input.path !== undefined && !textChanged
            ? "rename"
            : "update";
    const updated = await changeMemory(
      deps.db,
      deps.now(),
      row.id,
      {
        ...(textChanged
          ? { text: input.text, textBefore: row.text, editorUserId: me.userId, verified: true }
          : {}),
        ...(input.path !== undefined ? { path: storePath(input.path) } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.archived !== undefined ? { archived: input.archived } : {}),
        ...(input.validFrom !== undefined ? { validFrom: temporal.validFrom } : {}),
        ...(input.validUntil !== undefined ? { validUntil: temporal.validUntil } : {}),
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      },
      { op, author: person(me), reason: input.reason ?? "", expectedSha256: input.expectedSha256 },
    );
    await publishMemory(deps, updated);
    return c.json(await viewMemory(deps.db, me, updated));
  });

  // Brings back the text before the last edit by a person (it is a new version).
  app.post(`${WORKSPACE}/memories/:memoryId/revert`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await editableMemory(deps, me, param(c, "memoryId"));
    if (row.textBefore === null)
      throw conflict("memory.nothing_to_revert", "This memory has no earlier version");
    const updated = await changeMemory(
      deps.db,
      deps.now(),
      row.id,
      { text: row.textBefore, textBefore: row.text, editorUserId: me.userId },
      { op: "update", author: person(me), reason: "revert", expectedSha256: contentSha256(row.text) },
    );
    await publishMemory(deps, updated);
    return c.json(await viewMemory(deps.db, me, updated));
  });

  // One item of any store the person may see (after the fixed paths `mine` and `workspace`).
  app.get(`${WORKSPACE}/memories/:memoryId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { row } = await memoryFor(deps, me, param(c, "memoryId"));
    return c.json(await viewMemory(deps.db, me, row), 200, { "cache-control": "no-store" });
  });

  app.get(`${WORKSPACE}/memories/:memoryId/versions`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { row } = await memoryFor(deps, me, param(c, "memoryId"));
    const versions: MemoryVersion[] = (await memoryVersionsOf(deps.db, row.id)).map(toVersion);
    return c.json({ versions });
  });

  // Restoring is rewriting: the chosen version comes back as a new version; no version changes.
  app.post(`${WORKSPACE}/memories/:memoryId/versions/:versionId/restore`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await editableMemory(deps, me, param(c, "memoryId"));
    const input = await readJson(c, z.object({ reason }).strict());
    const updated = await restoreMemory(
      deps.db,
      deps.now(),
      row.id,
      param(c, "versionId"),
      person(me),
      input.reason ?? "",
    );
    await publishMemory(deps, updated);
    return c.json(await viewMemory(deps.db, me, updated));
  });

  // ---- review queue (a run's write under flag A) ----

  app.get(`${WORKSPACE}/memory-reviews`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const q = readQuery(
      c,
      z.object({
        agentId: z.string().max(64).optional(),
        includeWorkspace: z.enum(["true", "false", "1", "0"]).optional(),
      }),
    );
    const agentId = q.agentId || undefined;
    const includeWorkspace = q.includeWorkspace === "true" || q.includeWorkspace === "1";
    // The origins depend on who asks: no shared cache keeps one person's answer for another.
    return c.json(
      {
        reviews: await viewMemoryReviews(db, me, await reviewsFor(db, me, agentId, { includeWorkspace })),
      },
      200,
      { "cache-control": "no-store" },
    );
  });

  app.post(`${WORKSPACE}/memory-reviews/:memoryReviewId/approve`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readJson(
      c,
      z.object({ resolution: z.enum(["supersede", "keep_both"]).optional() }).strict(),
    );
    const row = await approveReview(deps, me, param(c, "memoryReviewId"), input.resolution);
    return c.json(await viewMemoryReview(deps.db, me, row), 200, { "cache-control": "no-store" });
  });

  app.post(`${WORKSPACE}/memory-reviews/:memoryReviewId/reject`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readJson(
      c,
      z.object({ note: z.string().trim().max(MEMORY_REASON_MAX).optional() }).strict(),
    );
    const row = await rejectReview(deps, me, param(c, "memoryReviewId"), input.note ?? null);
    return c.json(await viewMemoryReview(deps.db, me, row), 200, { "cache-control": "no-store" });
  });

  // Feedback on an agent's answer: it goes into the answer's thread and becomes a lesson for the agent. Everything
  // that can reject it (the body, the message, the channel, the store's room and size) is checked before anything
  // shows: the lesson is written first (the store's checks), the message goes out after it, and a message that
  // can't go out takes the lesson back, so the two exist together or not at all.
  app.post(`${WORKSPACE}/messages/:messageId/feedback`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db } = deps;
    const input = await readJson(
      c,
      z.object({ body: z.string().trim().min(1).max(MEMORY_NOTE_MAX) }).strict(),
    );
    const target = await messageInWorkspace(db, me.workspaceId, param(c, "messageId"));
    if (!target) throw notFound("Message not found");
    if (target.authorKind !== "agent") throw badRequest("Only agent replies take feedback");
    // The lesson goes into the agent's store, which is read-only once the agent is archived.
    requireActiveAgent(await agentInWorkspace(db, me.workspaceId, target.authorId));
    const viewer = { workspaceId: me.workspaceId, userId: me.userId, channelId: target.channelId };
    // The right to write, without joining the channel yet (joining is an effect).
    const { channel } = await readableChannel(db, viewer);
    // Feedback given where not everyone reads (a private channel, a DM) stays there: the lesson is used in that
    // channel's runs and shown only to its readers.
    const confined = channel.kind === "dm" || channel.visibility === "private";
    const at = deps.now();
    const lesson = await createMemory(
      db,
      at,
      {
        workspaceId: me.workspaceId,
        agentId: target.authorId,
        scope: "agent",
        text: input.body,
        kind: "lesson",
        source: "feedback",
        channelId: confined ? channel.id : null,
        verified: true,
        origin: {
          by: { type: "person", id: me.userId },
          name: null,
          channel: await channelNameOf(db, channel.id),
          at: at.toISOString(),
        },
      },
      { author: person(me), reason: "feedback" },
    );
    const clientId = `feedback:${target.id}:${newId("fb")}`;
    let messageId: string;
    try {
      const { message } = await postMessage(deps, {
        workspaceId: me.workspaceId,
        channel: await writableChannel(db, viewer),
        author: { type: "person", id: me.userId },
        body: input.body,
        clientId,
        threadId: target.threadId ?? target.id,
        meta: { feedback: { messageId: target.id, agentId: target.authorId } },
      });
      messageId = message.id;
    } catch (err) {
      // postMessage may reject after inserting and publishing. Only compensate an absent message.
      const [posted] = await db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.workspaceId, me.workspaceId),
            eq(schema.messages.channelId, channel.id),
            eq(schema.messages.authorKind, "person"),
            eq(schema.messages.authorId, me.userId),
            eq(schema.messages.clientId, clientId),
          ),
        );
      if (!posted) {
        await db.delete(memories).where(eq(memories.id, lesson.id));
        throw err;
      }
      messageId = posted.id;
    }
    const [mem] = await db
      .update(memories)
      .set({ originMessageId: messageId })
      .where(eq(memories.id, lesson.id))
      .returning();
    if (mem) await publishMemory(deps, mem);
    const [row] = await db.select().from(schema.messages).where(eq(schema.messages.id, messageId));
    if (!row) throw notFound("Message not found");
    const posted: Message = await hydrateOne(db, row);
    return c.json(posted, 201);
  });

  // ---- reminders ----

  app.post(`${WORKSPACE}/reminders`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db } = deps;
    const input = await readJson(
      c,
      z
        .object({
          channelId: z.string().min(1).max(64),
          threadId: z.string().min(1).max(64).optional(),
          agentId: z.string().min(1).max(64).optional(),
          text: z.string().trim().min(1).max(REMINDER_TEXT_MAX),
          at: z.string().datetime({ offset: true }),
        })
        .strict(),
    );
    const viewer = { workspaceId: me.workspaceId, userId: me.userId, channelId: input.channelId };
    // The right to write is checked here; joining a public channel (an effect) waits until nothing can reject it.
    const { channel } = await readableChannel(db, viewer);
    const at = new Date(input.at);
    const nowMs = deps.now().getTime();
    if (at.getTime() <= nowMs) throw badRequest("Pick a time in the future", { field: "at" });
    if (at.getTime() > nowMs + REMINDER_HORIZON_MS)
      throw badRequest("Pick a time within a year", { field: "at" });
    if (input.threadId) {
      const root = await messageInWorkspace(db, me.workspaceId, input.threadId);
      if (!root || root.channelId !== channel.id || root.threadId !== null) {
        throw badRequest("Thread not found in this channel", { field: "threadId" });
      }
    }
    if (input.agentId) {
      const agent = await agentInWorkspace(db, me.workspaceId, input.agentId);
      if (agent.archivedAt) throw notFound("Agent not found");
    }
    await writableChannel(db, viewer);
    const [row] = await db
      .insert(reminders)
      .values({
        id: newId("rem"),
        workspaceId: me.workspaceId,
        agentId: input.agentId ?? null,
        channelId: channel.id,
        threadId: input.threadId ?? null,
        text: input.text,
        at,
        createdByType: "person",
        createdById: me.userId,
      })
      .returning();
    if (!row) throw new Error("reminder insert returned nothing");
    return c.json(toReminder(row), 201);
  });

  // The reminders the person created and the agents' ones in the conversations they read.
  app.get(`${WORKSPACE}/reminders`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const rows = await db
      .select()
      .from(reminders)
      .where(
        and(
          eq(reminders.workspaceId, me.workspaceId),
          or(
            and(eq(reminders.createdByType, "person"), eq(reminders.createdById, me.userId)),
            eq(reminders.createdByType, "agent"),
          ),
        ),
      )
      .orderBy(asc(reminders.at))
      .limit(REMINDER_LIST_LIMIT);
    const visible = await readableIds(db, me, [...new Set(rows.map((r) => r.channelId))]);
    return c.json({
      reminders: rows.filter((r) => r.createdByType === "person" || visible.has(r.channelId)).map(toReminder),
    });
  });

  app.delete(`${WORKSPACE}/reminders/:reminderId`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const [row] = await db
      .select()
      .from(reminders)
      .where(and(eq(reminders.id, param(c, "reminderId")), eq(reminders.workspaceId, me.workspaceId)));
    if (!row) throw notFound("Reminder not found");
    const mine = row.createdByType === "person" && row.createdById === me.userId;
    if (!mine) {
      if (row.createdByType === "person") throw forbidden();
      await readableChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId: row.channelId });
    }
    if (row.status !== "scheduled") return c.json(toReminder(row));
    const [updated] = await db
      .update(reminders)
      .set({ status: "canceled" })
      .where(and(eq(reminders.id, row.id), eq(reminders.status, "scheduled")))
      .returning();
    return c.json(toReminder(updated ?? row));
  });
}

async function readableIds(db: Db, me: WorkspaceMember, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const channelId of ids) {
    if (await canReadChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId }))
      out.add(channelId);
  }
  return out;
}
