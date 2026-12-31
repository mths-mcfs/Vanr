import type { ProcessLaunchResult } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { readableDatabasesSql, viewerOfMember } from "../bases/access";
import type { AppEnv, Ctx, WorkspaceMember } from "../context";
import { badRequest, conflict, forbidden, HttpError, notFound, param, readJson, readQuery } from "../http";
import { log } from "../logger";
import { type BuilderCompleter, type BuilderContext, draftProcess } from "../processes/builder";
import type { ProcessMotor } from "../processes/motor";
import {
  archiveProcess,
  createProcess,
  deleteProcess,
  getRun,
  getVersion,
  listProcesses,
  listRunArtifacts,
  listRuns,
  listVersions,
  pauseProcess,
  processAccess,
  publishProcess,
  restoreProcessVersion,
  resumeProcess,
  runSteps,
  sectorProcessAccess,
  toProcess,
  toProcessListItem,
  toRun,
  toStep,
  toVersion,
  updateProcess,
} from "../processes/service";
import { boundedInput, simulateFor } from "../processes/simulate-service";
import { processChanged, processRunChanged } from "../realtime/signals";
import { canReadPage } from "../wiki/access";
import {
  hasActiveOfficialSql,
  officialColumns,
  officialDocKindIs,
  officialRev,
  officialRevisionJoinOn,
  officialSectorScope,
} from "../wiki/wiki";
import { requireMember, WORKSPACE } from "../workspace-scope";

const PROCESS = `${WORKSPACE}/processes/:processId`;
const RUN = `${PROCESS}/runs/:runId`;

export interface ProcessRoutePorts {
  motor: () => ProcessMotor | null;
  completer?: BuilderCompleter | null;
}

const id = z.string().trim().min(1).max(64);
const name = z.string().trim().min(1).max(200);
const description = z.string().max(4000);
const note = z.string().trim().max(2000).nullable().optional();
const input = z.record(z.string(), z.unknown());

const access = (c: Ctx) => processAccess(c.get("deps").db, requireMember(c), param(c, "processId"));
const versionParam = (c: Ctx) => {
  const n = Number(param(c, "n"));
  if (!Number.isInteger(n) || n < 1) throw badRequest("Invalid version", { field: "n" });
  return n;
};

function launchError(result: Extract<ProcessLaunchResult, { ok: false }>): HttpError {
  if (result.reason === "not_found") return notFound("Process not found");
  const text: Record<typeof result.reason, string> = {
    budget: "The sector's monthly budget is used up",
    not_published: "Publish the process first",
    process_paused: "The process is paused",
    sector_paused: "The sector is paused",
  };
  return conflict(`process.${result.reason}`, text[result.reason]);
}

type Row = { id: string; workspaceId: string; sectorId: string };
type RunRef = { id: string; workspaceId: string; processId: string; sectorId: string; status: string };

async function changed<R extends Row>(c: Ctx, row: R): Promise<R> {
  try {
    await processChanged(c.get("deps"), row.workspaceId, { processId: row.id, sectorId: row.sectorId });
  } catch (err) {
    log.warn("realtime.signal_failed", { type: "process.updated", processId: row.id, err });
  }
  return row;
}

async function runChanged<R extends RunRef>(c: Ctx, run: R): Promise<R> {
  try {
    await processRunChanged(c.get("deps"), run.workspaceId, {
      processId: run.processId,
      runId: run.id,
      sectorId: run.sectorId,
      status: run.status,
    });
  } catch (err) {
    log.warn("realtime.signal_failed", { type: "process.run_updated", runId: run.id, err });
  }
  return run;
}

export function registerProcesses(app: Hono<AppEnv>, ports: ProcessRoutePorts) {
  const motor = () => {
    const m = ports.motor();
    if (!m) throw new HttpError(503, "process.unavailable", "This server can't run processes yet");
    return m;
  };

  app.get(`${WORKSPACE}/processes`, async (c) => {
    const me = requireMember(c);
    const q = readQuery(c, z.object({ sectorId: id.optional(), archived: z.enum(["0", "1"]).optional() }));
    const { db, now } = c.get("deps");
    const rows = await listProcesses(db, me, {
      ...(q.sectorId ? { sectorId: q.sectorId } : {}),
      archived: q.archived === "1",
      at: now(),
    });
    return c.json({ processes: rows.map(toProcessListItem) });
  });

  app.post(`${WORKSPACE}/processes`, async (c) => {
    const me = requireMember(c);
    const body = await readJson(
      c,
      z
        .object({ sectorId: id, name, description: description.optional(), spec: z.unknown().optional() })
        .strict(),
    );
    const { db, now } = c.get("deps");
    const a = await sectorProcessAccess(db, me, body.sectorId);
    const { row, issues } = await createProcess(db, a, { ...body, by: me.userId, at: now() });
    return c.json({ process: toProcess(await changed(c, row), true), issues }, 201);
  });

  app.post(`${WORKSPACE}/processes/draft`, async (c) => {
    const me = requireMember(c);
    const body = await readJson(
      c,
      z
        .object({
          sectorId: id,
          description: z.string().trim().min(3).max(8000),
          name: name.optional(),
          language: z.enum(["en", "pt"]).optional(),
        })
        .strict(),
    );
    const { db } = c.get("deps");
    const a = await sectorProcessAccess(db, me, body.sectorId);
    if (!a.manage) throw forbidden("Only the sector's leads and workspace admins draft its processes");
    const result = await draftProcess({
      description: body.description,
      ...(body.name ? { name: body.name } : {}),
      ...(body.language ? { language: body.language } : {}),
      context: await builderContext(db, me, body.sectorId),
      completer: ports.completer ?? null,
      caller: {
        workspaceId: me.workspaceId,
        sectorId: body.sectorId,
        actor: { type: "person", id: me.userId },
      },
    });
    return c.json(result);
  });

  app.get(PROCESS, async (c) => {
    const a = await access(c);
    return c.json({ process: toProcess(a.process, a.manage) });
  });

  app.patch(PROCESS, async (c) => {
    const a = await access(c);
    const patch = await readJson(
      c,
      z
        .object({
          name: name.optional(),
          description: description.optional(),
          draftSpec: z.unknown().optional(),
        })
        .strict(),
    );
    const { db, now } = c.get("deps");
    const { row, issues } = await updateProcess(db, a, patch, now());
    return c.json({ process: toProcess(await changed(c, row), true), issues });
  });

  app.delete(PROCESS, async (c) => {
    const a = await access(c);
    await deleteProcess(c.get("deps").db, a);
    await changed(c, a.process);
    return c.body(null, 204);
  });

  app.post(`${PROCESS}/publish`, async (c) => {
    const a = await access(c);
    const me = requireMember(c);
    const body = await readJson(c, z.object({ note }).strict());
    const { db, now } = c.get("deps");
    const { row, version } = await publishProcess(db, a, {
      by: me.userId,
      note: body.note ?? null,
      at: now(),
    });
    return c.json({ process: toProcess(await changed(c, row), true), version: toVersion(version) }, 201);
  });

  app.get(`${PROCESS}/versions`, async (c) => {
    const a = await access(c);
    return c.json({ versions: (await listVersions(c.get("deps").db, a)).map(toVersion) });
  });

  app.get(`${PROCESS}/versions/:n`, async (c) => {
    const a = await access(c);
    return c.json({ version: toVersion(await getVersion(c.get("deps").db, a, versionParam(c))) });
  });

  app.post(`${PROCESS}/versions/:n/restore`, async (c) => {
    const a = await access(c);
    const me = requireMember(c);
    const body = await readJson(c, z.object({ note }).strict());
    const { db, now } = c.get("deps");
    const { row, version } = await restoreProcessVersion(db, a, {
      n: versionParam(c),
      by: me.userId,
      note: body.note ?? null,
      at: now(),
    });
    return c.json({ process: toProcess(await changed(c, row), true), version: toVersion(version) }, 201);
  });

  app.post(`${PROCESS}/pause`, async (c) => {
    const a = await access(c);
    const { reason } = await readJson(
      c,
      z.object({ reason: z.string().trim().max(500).nullable().optional() }).strict(),
    );
    const { db, now } = c.get("deps");
    return c.json({
      process: toProcess(
        await changed(c, await pauseProcess(db, a, { reason: reason || null, at: now() })),
        true,
      ),
    });
  });

  app.post(`${PROCESS}/resume`, async (c) => {
    const a = await access(c);
    const { db, now } = c.get("deps");
    const row = await resumeProcess(db, a, now());
    await ports.motor()?.resumePaused(a.workspaceId, a.process.id);
    return c.json({ process: toProcess(await changed(c, row), true) });
  });

  app.post(`${PROCESS}/archive`, async (c) => {
    const a = await access(c);
    const { db, now } = c.get("deps");
    return c.json({ process: toProcess(await changed(c, await archiveProcess(db, a, now())), true) });
  });

  app.post(`${PROCESS}/simulate`, async (c) => {
    const a = await access(c);
    const body = await readJson(
      c,
      z
        .object({
          input: input.default({}),
          version: z.number().int().min(1).optional(),
          draft: z.boolean().optional(),
          answers: z.record(z.string(), z.string().max(200)).optional(),
        })
        .strict(),
    );
    return c.json({ simulation: await simulateFor(c.get("deps").db, a, requireMember(c), body) });
  });

  app.post(`${PROCESS}/runs`, async (c) => {
    const a = await access(c);
    const me = requireMember(c);
    if (!a.manage) throw forbidden("Only the sector's leads and workspace admins start its processes");
    const body = await readJson(
      c,
      z
        .object({
          input: input.default({}),
          mode: z.enum(["live", "dry_run"]).optional(),
          dedupeKey: z.string().trim().min(1).max(200).optional(),
        })
        .strict(),
    );
    const mode = body.mode ?? "live";
    const result = await motor().launch({
      workspaceId: me.workspaceId,
      processId: a.process.id,
      input: boundedInput(body.input),
      mode,
      dedupeKey: body.dedupeKey ? `http:${mode}:${body.dedupeKey}` : null,
      trigger: "manual",
      startedBy: { type: "person", id: me.userId },
      authorize: { userId: me.userId },
    });
    if (!result.ok) throw launchError(result);
    const run = await runChanged(c, await getRun(c.get("deps").db, a, result.run.id));
    return c.json({ run: toRun(run), duplicate: result.duplicate }, result.duplicate ? 200 : 201);
  });

  app.get(`${PROCESS}/runs`, async (c) => {
    const a = await access(c);
    const q = readQuery(
      c,
      z.object({
        status: z
          .enum(["queued", "running", "waiting", "paused", "succeeded", "failed", "canceled"])
          .optional(),
        cursor: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      }),
    );
    const page = await listRuns(c.get("deps").db, a, {
      limit: q.limit,
      ...(q.status ? { status: q.status } : {}),
      ...(q.cursor ? { before: q.cursor } : {}),
    });
    return c.json({ runs: page.runs.map(toRun), nextCursor: page.nextCursor });
  });

  app.get(RUN, async (c) => {
    const a = await access(c);
    return c.json({ run: toRun(await getRun(c.get("deps").db, a, param(c, "runId"))) });
  });

  app.get(`${RUN}/steps`, async (c) => {
    const a = await access(c);
    const { db } = c.get("deps");
    const run = await getRun(db, a, param(c, "runId"));
    return c.json({ steps: (await runSteps(db, run)).map(toStep) });
  });

  app.get(`${RUN}/artifacts`, async (c) => {
    const a = await access(c);
    const { db } = c.get("deps");
    const run = await getRun(db, a, param(c, "runId"));
    return c.json({ artifacts: await listRunArtifacts(db, run.workspaceId, run.id) });
  });

  app.post(`${RUN}/cancel`, async (c) => {
    const a = await access(c);
    const me = requireMember(c);
    if (!a.manage) throw forbidden("Only the sector's leads and workspace admins stop its processes");
    const run = await getRun(c.get("deps").db, a, param(c, "runId"));
    return c.json({
      run: toRun(await runChanged(c, await motor().cancel(run, { type: "person", id: me.userId }))),
    });
  });

  app.post(`${RUN}/resume`, async (c) => {
    const a = await access(c);
    if (!a.manage) throw forbidden("Only the sector's leads and workspace admins resume its processes");
    const run = await getRun(c.get("deps").db, a, param(c, "runId"));
    return c.json({ run: toRun(await runChanged(c, await motor().resume(run))) });
  });
}

export async function builderContext(db: Db, me: WorkspaceMember, sectorId: string): Promise<BuilderContext> {
  const { dbDatabases, knowledgePages, sectorGrants, connections } = schema;
  const [bases, pages, grants] = await Promise.all([
    db
      .select({ id: dbDatabases.id, name: dbDatabases.title })
      .from(dbDatabases)
      .where(
        and(
          eq(dbDatabases.workspaceId, me.workspaceId),
          eq(dbDatabases.sectorId, sectorId),
          readableDatabasesSql(viewerOfMember(me)),
        ),
      )
      .limit(50),
    db
      .select({ id: knowledgePages.id, title: officialColumns.title, access: knowledgePages.access })
      .from(knowledgePages)
      .leftJoin(officialRev, officialRevisionJoinOn())
      .where(
        and(
          eq(knowledgePages.workspaceId, me.workspaceId),
          officialSectorScope(sectorId),
          officialDocKindIs("policy"),
          hasActiveOfficialSql(),
          isNull(knowledgePages.deletedAt),
        ),
      )
      .orderBy(asc(officialColumns.title), asc(knowledgePages.id))
      .limit(100),
    db
      .select({ connector: connections.connector })
      .from(sectorGrants)
      .innerJoin(connections, eq(connections.id, sectorGrants.resourceId))
      .where(
        and(
          eq(sectorGrants.workspaceId, me.workspaceId),
          eq(sectorGrants.sectorId, sectorId),
          eq(sectorGrants.resourceKind, "connection"),
          isNull(sectorGrants.revokedAt),
        ),
      )
      .limit(50),
  ]);
  const viewer = { workspaceId: me.workspaceId, userId: me.userId };
  const policies: { id: string; title: string }[] = [];
  for (const p of pages)
    if (await canReadPage(db, viewer, { workspaceId: me.workspaceId, access: p.access ?? null }))
      policies.push({ id: p.id, title: p.title });
  return {
    bases,
    policies: policies.slice(0, 50),
    connectors: [...new Set(grants.map((g) => g.connector))],
    runners: await sectorRunners(db, me.workspaceId, sectorId),
  };
}

async function sectorRunners(db: Db, workspaceId: string, sectorId: string) {
  const { sectorGrants, runners } = schema;
  const grants = await db
    .select({ kind: sectorGrants.resourceKind, resourceId: sectorGrants.resourceId })
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, workspaceId),
        eq(sectorGrants.sectorId, sectorId),
        inArray(sectorGrants.resourceKind, ["runner", "runner_folder"]),
        inArray(sectorGrants.mode, ["use", "write"]),
        isNull(sectorGrants.revokedAt),
      ),
    );
  const ids = grants.filter((g) => g.kind === "runner").map((g) => g.resourceId);
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: runners.id, name: runners.name })
    .from(runners)
    .where(
      and(
        eq(runners.workspaceId, workspaceId),
        inArray(runners.id, ids),
        isNull(runners.revokedAt),
        isNull(runners.removedAt),
      ),
    )
    .limit(20);
  return rows.map((r) => ({
    ...r,
    folders: grants
      .filter((g) => g.kind === "runner_folder" && g.resourceId.startsWith(`${r.id}:`))
      .map((g) => g.resourceId.slice(r.id.length + 1))
      .slice(0, 50),
  }));
}
