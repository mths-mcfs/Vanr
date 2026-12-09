// Processes: a sector's reusable method. This module holds the CRUD, the immutable versions and the reads of runs;
// the durable motor (motor.ts) runs them.
//
// Who may do what: a workspace admin, or a member of the process's sector, reads it and its runs (anyone else gets
// 404, as for a process that doesn't exist); the sector's lead or an admin creates, edits, publishes, restores,
// pauses, resumes, archives, deletes and launches. The unpublished draft is shown only to those who may change it.
// The same split as the decision queue and the coordinator's view of sectors.
//
// Versions: publishing validates the draft (`validateProcessSpec`) and writes the next `process_versions.n` with the
// SHA-256 of the canonical spec; restoring an old version publishes it again as a new one. A version never changes,
// and a run pins the one it started with.
//
// Locks: every write takes the sector's row `FOR SHARE` and then the process's `FOR UPDATE`, the order a launch takes
// them in (sector, process, then the run it inserts) and the one the sector's own writes start from. Two publishes
// of one process number their versions one after the other, and a pause, an archive or a delete either commits
// before a launch reads the process or waits for the launch's run to commit. A publish, a restore and an HTTP launch
// then read the person's roles again `FOR SHARE` (`stillManages`): a lead removed after the request's check changes
// nothing.
//
// Deleting: runs keep their process (`ON DELETE RESTRICT`), so a process that ran is archived, never deleted.
import {
  type ActorRef,
  can,
  type Process,
  type ProcessRun,
  type ProcessRunStep,
  type ProcessSpecDocument,
  type ProcessVersion,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { canonicalJson } from "@vanr/engine/effects";
import { newId, sha256Hex } from "@vanr/engine/ids";
import {
  type ProcessSpec,
  type ProcessSpecIssue,
  processSpecSchema,
  validateProcessSpec,
} from "@vanr/engine/process-spec";
import { and, desc, eq, inArray, lt, max, or, type SQL, sql } from "drizzle-orm";
import type { WorkspaceMember } from "../context";
import { pgCode } from "../db-errors";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../http";

const { processes, processVersions, processRuns, processRunSteps, sectors, sectorMembers, members } = schema;

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type ProcessRow = typeof processes.$inferSelect;
export type ProcessVersionRow = typeof processVersions.$inferSelect;
export type ProcessRunRow = typeof processRuns.$inferSelect;
export type ProcessRunStepRow = typeof processRunSteps.$inferSelect;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

// ---- Projections ----

/** `manage`: whoever may change the process also sees its draft. */
export function toProcess(row: ProcessRow, manage: boolean): Process {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    description: row.description,
    draftSpec: manage ? (row.draftSpec ?? null) : null,
    name: row.name,
    pausedReason: row.pausedReason,
    sectorId: row.sectorId,
    status: row.status,
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
  };
}

export function toVersion(row: ProcessVersionRow): ProcessVersion {
  return {
    author: row.author,
    createdAt: row.createdAt.toISOString(),
    n: row.n,
    note: row.note,
    processId: row.processId,
    restoredFrom: row.restoredFrom,
    spec: row.spec,
    specHash: row.specHash,
  };
}

export function toRun(row: ProcessRunRow): ProcessRun {
  return {
    id: row.id,
    costUsd: row.costUsd,
    createdAt: row.createdAt.toISOString(),
    error: row.error,
    errorCode: row.errorCode,
    finishedAt: iso(row.finishedAt),
    input: row.input,
    mode: row.mode,
    output: row.output ?? null,
    processId: row.processId,
    routineId: row.routineId,
    sectorId: row.sectorId,
    startedAt: iso(row.startedAt),
    startedBy: row.startedBy ?? null,
    status: row.status,
    trigger: row.trigger,
    version: row.version,
    wait: row.wait ?? null,
    wouldDo: row.wouldDo ?? null,
  };
}

export function toStep(row: ProcessRunStepRow): ProcessRunStep {
  return {
    id: row.id,
    agentRunId: row.agentRunId,
    attempt: row.attempt,
    costUsd: row.costUsd,
    decisionItemId: row.decisionItemId,
    error: row.error,
    finishedAt: iso(row.finishedAt),
    input: row.input ?? null,
    kind: row.kind,
    output: row.output ?? null,
    runId: row.runId,
    startedAt: iso(row.startedAt),
    status: row.status,
    stepId: row.stepId,
  };
}

/** SHA-256 (hex) of the spec as canonical JSON: the same spec always hashes the same, whatever its key order. */
export const specHash = (spec: ProcessSpecDocument | ProcessSpec) =>
  sha256Hex(`process-spec/v1\n${canonicalJson(spec)}`);

// ---- Access ----

const processNotFound = () => notFound("Process not found");
const sectorNotFound = () => notFound("Sector not found");
const sectorArchived = () => conflict("sector.archived", "The sector is archived");
const processArchived = () => conflict("process.archived", "The process is archived");

/** What the member may do with the sector's processes. */
export interface SectorProcessAccess {
  sectorId: string;
  workspaceId: string;
  /** Workspace admin or owner. */
  admin: boolean;
  /** The sector's lead, or an admin: changes and launches. */
  manage: boolean;
}

export interface ProcessAccess extends SectorProcessAccess {
  process: ProcessRow;
}

/** The member's access to a sector, or 404 when they may not see it (another workspace's, or not their sector). */
export async function sectorProcessAccess(
  db: Db,
  me: WorkspaceMember,
  sectorId: string,
): Promise<SectorProcessAccess> {
  const [sector] = await db
    .select({ id: sectors.id })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, me.workspaceId), eq(sectors.id, sectorId)));
  if (!sector) throw sectorNotFound();
  const admin = can(me.role, "configure");
  if (admin) return { sectorId, workspaceId: me.workspaceId, admin, manage: true };
  const [m] = await db
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, me.workspaceId),
        eq(sectorMembers.sectorId, sectorId),
        eq(sectorMembers.userId, me.userId),
      ),
    );
  if (!m) throw sectorNotFound();
  return { sectorId, workspaceId: me.workspaceId, admin, manage: m.role === "lead" };
}

/** The process as the member may see it: 404 for another workspace's or one outside their sectors. */
export async function processAccess(db: Db, me: WorkspaceMember, processId: string): Promise<ProcessAccess> {
  const [process] = await db
    .select()
    .from(processes)
    .where(and(eq(processes.workspaceId, me.workspaceId), eq(processes.id, processId)));
  if (!process) throw processNotFound();
  try {
    return { ...(await sectorProcessAccess(db, me, process.sectorId)), process };
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw processNotFound();
    throw err;
  }
}

const requireManage = (access: SectorProcessAccess) => {
  if (!access.manage) throw forbidden("Only the sector's leads and workspace admins change its processes");
};

/**
 * The person's roles read again inside a write's transaction, `FOR SHARE` until it commits: one who left the
 * workspace or the sector since the request's check gets 404, one who is no longer a lead 403. Taken after the
 * process's row, so a removal either commits first or waits for the write.
 */
export async function stillManages(
  tx: Tx,
  workspaceId: string,
  sectorId: string,
  userId: string,
): Promise<void> {
  const [member] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)))
    .for("share");
  if (!member) throw processNotFound();
  if (can(member.role, "configure")) return;
  const [m] = await tx
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, workspaceId),
        eq(sectorMembers.sectorId, sectorId),
        eq(sectorMembers.userId, userId),
      ),
    )
    .for("share");
  if (!m) throw processNotFound();
  if (m.role !== "lead") throw forbidden("Only the sector's leads and workspace admins change its processes");
}

// ---- Reading ----

export async function listProcesses(
  db: Db,
  me: WorkspaceMember,
  filter: { sectorId?: string; archived?: boolean } = {},
): Promise<{ row: ProcessRow; manage: boolean }[]> {
  const admin = can(me.role, "configure");
  const roles = admin
    ? new Map<string, string>()
    : new Map(
        (
          await db
            .select({ sectorId: sectorMembers.sectorId, role: sectorMembers.role })
            .from(sectorMembers)
            .where(and(eq(sectorMembers.workspaceId, me.workspaceId), eq(sectorMembers.userId, me.userId)))
        ).map((r) => [r.sectorId, r.role]),
      );
  if (!admin && roles.size === 0) return [];
  const rows = await db
    .select()
    .from(processes)
    .where(
      and(
        eq(processes.workspaceId, me.workspaceId),
        filter.sectorId ? eq(processes.sectorId, filter.sectorId) : undefined,
        admin ? undefined : inArray(processes.sectorId, [...roles.keys()]),
        filter.archived ? undefined : sql`${processes.status} <> 'archived'`,
      ),
    )
    .orderBy(processes.name, processes.id);
  return rows.map((row) => ({ row, manage: admin || roles.get(row.sectorId) === "lead" }));
}

export async function listVersions(db: Db, access: ProcessAccess): Promise<ProcessVersionRow[]> {
  return db
    .select()
    .from(processVersions)
    .where(
      and(
        eq(processVersions.workspaceId, access.workspaceId),
        eq(processVersions.processId, access.process.id),
      ),
    )
    .orderBy(desc(processVersions.n));
}

export async function versionOf(db: Db | Tx, workspaceId: string, processId: string, n: number) {
  const [row] = await db
    .select()
    .from(processVersions)
    .where(
      and(
        eq(processVersions.workspaceId, workspaceId),
        eq(processVersions.processId, processId),
        eq(processVersions.n, n),
      ),
    );
  return row ?? null;
}

export async function getVersion(db: Db, access: ProcessAccess, n: number): Promise<ProcessVersionRow> {
  const row = await versionOf(db, access.workspaceId, access.process.id, n);
  if (!row) throw notFound("Version not found");
  return row;
}

/** The runs of the process, newest first. `before`: the `createdAt|id` cursor of the last run of a page. */
export async function listRuns(
  db: Db,
  access: ProcessAccess,
  filter: { status?: ProcessRun["status"]; limit?: number; before?: string } = {},
): Promise<{ runs: ProcessRunRow[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
  let cursor: SQL | undefined;
  if (filter.before) {
    const [at, id] = Buffer.from(filter.before, "base64url").toString("utf8").split("|");
    const date = new Date(at ?? "");
    if (!id || Number.isNaN(date.getTime())) throw badRequest("Invalid cursor", { field: "cursor" });
    cursor = or(
      lt(processRuns.createdAt, date),
      and(eq(processRuns.createdAt, date), lt(processRuns.id, id)),
    );
  }
  const rows = await db
    .select()
    .from(processRuns)
    .where(
      and(
        eq(processRuns.workspaceId, access.workspaceId),
        eq(processRuns.processId, access.process.id),
        filter.status ? eq(processRuns.status, filter.status) : undefined,
        cursor,
      ),
    )
    .orderBy(desc(processRuns.createdAt), desc(processRuns.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    runs: page,
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString("base64url")
        : null,
  };
}

export async function getRun(db: Db, access: ProcessAccess, runId: string): Promise<ProcessRunRow> {
  const [row] = await db
    .select()
    .from(processRuns)
    .where(
      and(
        eq(processRuns.workspaceId, access.workspaceId),
        eq(processRuns.processId, access.process.id),
        eq(processRuns.id, runId),
      ),
    );
  if (!row) throw notFound("Run not found");
  return row;
}

export async function runSteps(db: Db, run: ProcessRunRow): Promise<ProcessRunStepRow[]> {
  return db
    .select()
    .from(processRunSteps)
    .where(and(eq(processRunSteps.workspaceId, run.workspaceId), eq(processRunSteps.runId, run.id)))
    .orderBy(processRunSteps.createdAt, processRunSteps.stepId, processRunSteps.attempt);
}

// ---- Writing ----

/** A draft keeps the spec's shape; its graph may still be incomplete, and `issues` says what publishing needs. */
function draftOf(spec: unknown): { draft: ProcessSpecDocument; issues: ProcessSpecIssue[] } {
  const shape = processSpecSchema.safeParse(spec);
  if (!shape.success) {
    const issues = validateProcessSpec(spec);
    throw new HttpError(400, "process.invalid_spec", "The process spec is malformed", {
      issues: issues.ok ? [] : issues.issues,
    });
  }
  const result = validateProcessSpec(shape.data);
  return result.ok
    ? { draft: result.spec as ProcessSpecDocument, issues: [] }
    : { draft: shape.data as ProcessSpecDocument, issues: result.issues };
}

/**
 * The sector's row `FOR SHARE` and then the process's `FOR UPDATE`, in the global order. `live`: the sector must not
 * be archived (edits and publishes); a pause, an archive or a delete still work on an archived sector.
 */
export async function lockProcess(
  tx: Tx,
  workspaceId: string,
  sectorId: string,
  processId: string,
  opts: { live: boolean },
): Promise<ProcessRow> {
  const [sector] = await tx
    .select({ archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, sectorId)))
    .for("share");
  if (!sector) throw processNotFound();
  if (opts.live && sector.archivedAt) throw sectorArchived();
  const [row] = await tx
    .select()
    .from(processes)
    .where(and(eq(processes.workspaceId, workspaceId), eq(processes.id, processId)))
    .for("update");
  if (!row) throw processNotFound();
  return row;
}

const emptySpec = (name: string): ProcessSpecDocument => ({
  version: 1,
  name,
  triggers: [{ kind: "manual" }],
  steps: [],
  edges: [],
});

export interface CreateProcessInput {
  sectorId: string;
  name: string;
  description?: string;
  spec?: unknown;
}

export async function createProcess(
  db: Db,
  access: SectorProcessAccess,
  input: CreateProcessInput & { by: string; at: Date },
): Promise<{ row: ProcessRow; issues: ProcessSpecIssue[] }> {
  requireManage(access);
  const { draft, issues } = draftOf(input.spec ?? emptySpec(input.name));
  const row = await db.transaction(async (tx) => {
    const [sector] = await tx
      .select({ archivedAt: sectors.archivedAt })
      .from(sectors)
      .where(and(eq(sectors.workspaceId, access.workspaceId), eq(sectors.id, input.sectorId)))
      .for("share");
    if (!sector) throw sectorNotFound();
    if (sector.archivedAt) throw sectorArchived();
    const [row] = await tx
      .insert(processes)
      .values({
        id: newId("prc"),
        workspaceId: access.workspaceId,
        sectorId: input.sectorId,
        name: input.name,
        description: input.description ?? "",
        status: "draft",
        draftSpec: draft,
        createdBy: input.by,
        createdAt: input.at,
        updatedAt: input.at,
      })
      .returning();
    if (!row) throw new Error("process insert returned nothing");
    return row;
  });
  return { row, issues };
}

export interface ProcessPatch {
  name?: string;
  description?: string;
  /** The new draft; null drops the draft. */
  draftSpec?: unknown;
}

export async function updateProcess(
  db: Db,
  access: ProcessAccess,
  patch: ProcessPatch,
  at: Date,
): Promise<{ row: ProcessRow; issues: ProcessSpecIssue[] }> {
  requireManage(access);
  const checked = patch.draftSpec === undefined || patch.draftSpec === null ? null : draftOf(patch.draftSpec);
  const row = await db.transaction(async (tx) => {
    const locked = await lockProcess(tx, access.workspaceId, access.sectorId, access.process.id, {
      live: true,
    });
    if (locked.status === "archived") throw processArchived();
    const set: Partial<typeof processes.$inferInsert> = { updatedAt: at };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.draftSpec === null) set.draftSpec = null;
    else if (checked) set.draftSpec = checked.draft;
    const [row] = await tx.update(processes).set(set).where(eq(processes.id, locked.id)).returning();
    if (!row) throw processNotFound();
    return row;
  });
  return { row, issues: checked?.issues ?? [] };
}

/**
 * Writes the next version under the process's row lock: the highest `n` read here is still the highest when the
 * insert commits, so two publishes get consecutive numbers. A draft process becomes active; a paused one stays
 * paused until someone resumes it.
 */
async function writeVersion(
  tx: Tx,
  locked: ProcessRow,
  spec: ProcessSpec,
  meta: { author: ActorRef; note: string | null; restoredFrom: number | null; at: Date },
): Promise<{ row: ProcessRow; version: ProcessVersionRow }> {
  const [top] = await tx
    .select({ n: max(processVersions.n) })
    .from(processVersions)
    .where(
      and(eq(processVersions.workspaceId, locked.workspaceId), eq(processVersions.processId, locked.id)),
    );
  const n = (top?.n ?? 0) + 1;
  const [version] = await tx
    .insert(processVersions)
    .values({
      id: newId("prv"),
      workspaceId: locked.workspaceId,
      processId: locked.id,
      n,
      spec: spec as ProcessSpecDocument,
      specHash: specHash(spec),
      author: meta.author,
      note: meta.note,
      restoredFrom: meta.restoredFrom,
      createdAt: meta.at,
    })
    .returning();
  if (!version) throw new Error("process version insert returned nothing");
  const [row] = await tx
    .update(processes)
    .set({
      version: n,
      draftSpec: null,
      status: locked.status === "draft" ? "active" : locked.status,
      updatedAt: meta.at,
    })
    .where(eq(processes.id, locked.id))
    .returning();
  if (!row) throw processNotFound();
  return { row, version };
}

const invalidForPublish = (issues: ProcessSpecIssue[]) =>
  new HttpError(400, "process.invalid_spec", "The process can't be published yet", { issues });

/**
 * Publishes the draft as the next version. A draft equal to the published version answers 409. `expect` pins what an
 * approval covered: the draft's hash and the version it was written over, checked under the row lock (409
 * `process.changed` when either moved).
 */
export async function publishProcess(
  db: Db,
  access: ProcessAccess,
  input: {
    by: string;
    note: string | null;
    at: Date;
    expect?: { specHash: string; version: number | null };
  },
): Promise<{ row: ProcessRow; version: ProcessVersionRow }> {
  requireManage(access);
  return db.transaction(async (tx) => {
    const locked = await lockProcess(tx, access.workspaceId, access.sectorId, access.process.id, {
      live: true,
    });
    if (locked.status === "archived") throw processArchived();
    await stillManages(tx, access.workspaceId, access.sectorId, input.by);
    if (!locked.draftSpec) throw conflict("process.no_draft", "There is no draft to publish");
    const result = validateProcessSpec(locked.draftSpec);
    if (!result.ok) throw invalidForPublish(result.issues);
    if (
      input.expect &&
      (input.expect.version !== locked.version || input.expect.specHash !== specHash(result.spec))
    )
      throw conflict("process.changed", "The process changed since this publish was planned");
    if (locked.version !== null) {
      const current = await versionOf(tx, locked.workspaceId, locked.id, locked.version);
      if (current?.specHash === specHash(result.spec))
        throw conflict("process.unchanged", "The draft is the published version");
    }
    return writeVersion(tx, locked, result.spec, {
      author: { type: "person", id: input.by },
      note: input.note,
      restoredFrom: null,
      at: input.at,
    });
  });
}

/** Publishes an old version's spec again, as a new version that says where it came from. */
export async function restoreProcessVersion(
  db: Db,
  access: ProcessAccess,
  input: { n: number; by: string; note: string | null; at: Date },
): Promise<{ row: ProcessRow; version: ProcessVersionRow }> {
  requireManage(access);
  return db.transaction(async (tx) => {
    const locked = await lockProcess(tx, access.workspaceId, access.sectorId, access.process.id, {
      live: true,
    });
    if (locked.status === "archived") throw processArchived();
    await stillManages(tx, access.workspaceId, access.sectorId, input.by);
    const old = await versionOf(tx, locked.workspaceId, locked.id, input.n);
    if (!old) throw notFound("Version not found");
    if (locked.version === input.n) throw conflict("process.unchanged", "That version is the published one");
    const result = validateProcessSpec(old.spec);
    if (!result.ok) throw invalidForPublish(result.issues);
    return writeVersion(tx, locked, result.spec, {
      author: { type: "person", id: input.by },
      note: input.note,
      restoredFrom: input.n,
      at: input.at,
    });
  });
}

/** The process's kill switch. Pausing a paused process keeps the first reason. */
export async function pauseProcess(
  db: Db,
  access: ProcessAccess,
  input: { reason: string | null; at: Date },
): Promise<ProcessRow> {
  requireManage(access);
  return db.transaction(async (tx) => {
    const locked = await lockProcess(tx, access.workspaceId, access.sectorId, access.process.id, {
      live: false,
    });
    if (locked.status === "archived") throw processArchived();
    if (locked.status === "paused") return locked;
    if (locked.status === "draft") throw conflict("process.not_published", "Publish the process first");
    const [row] = await tx
      .update(processes)
      .set({ status: "paused", pausedReason: input.reason, updatedAt: input.at })
      .where(eq(processes.id, locked.id))
      .returning();
    if (!row) throw processNotFound();
    return row;
  });
}

export async function resumeProcess(db: Db, access: ProcessAccess, at: Date): Promise<ProcessRow> {
  requireManage(access);
  return db.transaction(async (tx) => {
    const locked = await lockProcess(tx, access.workspaceId, access.sectorId, access.process.id, {
      live: true,
    });
    if (locked.status === "archived") throw processArchived();
    if (locked.status !== "paused") return locked;
    const [row] = await tx
      .update(processes)
      .set({ status: locked.version === null ? "draft" : "active", pausedReason: null, updatedAt: at })
      .where(eq(processes.id, locked.id))
      .returning();
    if (!row) throw processNotFound();
    return row;
  });
}

/** Archiving keeps the versions and the runs; runs still in flight end canceled at their next step. */
export async function archiveProcess(db: Db, access: ProcessAccess, at: Date): Promise<ProcessRow> {
  requireManage(access);
  return db.transaction(async (tx) => {
    const locked = await lockProcess(tx, access.workspaceId, access.sectorId, access.process.id, {
      live: false,
    });
    if (locked.status === "archived") return locked;
    const [row] = await tx
      .update(processes)
      .set({ status: "archived", updatedAt: at })
      .where(eq(processes.id, locked.id))
      .returning();
    if (!row) throw processNotFound();
    return row;
  });
}

const hasHistory = () => conflict("process.has_history", "This process has runs: archive it instead");

/**
 * Deletes a process that never ran, with its versions. Under the process's row lock a launch either committed its
 * run (409 here) or waits and then finds no process.
 */
export async function deleteProcess(db: Db, access: ProcessAccess): Promise<void> {
  requireManage(access);
  try {
    await db.transaction(async (tx) => {
      const locked = await lockProcess(tx, access.workspaceId, access.sectorId, access.process.id, {
        live: false,
      });
      const [run] = await tx
        .select({ id: processRuns.id })
        .from(processRuns)
        .where(and(eq(processRuns.workspaceId, locked.workspaceId), eq(processRuns.processId, locked.id)))
        .limit(1);
      if (run) throw hasHistory();
      await tx.delete(processes).where(eq(processes.id, locked.id));
    });
  } catch (err) {
    // RESTRICT (23001) when a run slipped in; NO ACTION (23503) from any FK a later migration adds.
    const code = pgCode(err);
    if (code === "23001" || code === "23503") throw hasHistory();
    throw err;
  }
}
