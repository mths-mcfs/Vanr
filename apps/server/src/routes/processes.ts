// Processes over HTTP: CRUD, versions, the kill switch, archive and delete, runs (launch, list, read, cancel,
// resume), the dry-run simulator and the natural-language drafter. Who may do what lives in processes/service.ts:
// readers are the sector's members and workspace admins, the sector's leads and admins change and launch. A process
// the caller may not see answers 404, like one that doesn't exist.
import type { ProcessLaunchResult } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { validateProcessSpec } from "@vanr/engine/process-spec";
import { and, eq, isNull, or } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, Ctx } from "../context";
import { badRequest, conflict, forbidden, HttpError, notFound, param, readJson, readQuery } from "../http";
import { log } from "../logger";
import { type BuilderCompleter, type BuilderContext, draftProcess } from "../processes/builder";
import {
  allowedServicesFor,
  effectTools,
  type ProcessMotor,
  policiesFor,
  toolPoliciesFor,
} from "../processes/motor";
import {
  archiveProcess,
  createProcess,
  deleteProcess,
  getRun,
  getVersion,
  listProcesses,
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
  toRun,
  toStep,
  toVersion,
  updateProcess,
} from "../processes/service";
import { MAX_INPUT_BYTES, simulateProcess } from "../processes/simulate";
import { processChanged, processRunChanged } from "../realtime/signals";
import { canReadPage } from "../wiki-access";
import { requireMember, WORKSPACE } from "../workspace-scope";

const PROCESS = `${WORKSPACE}/processes/:processId`;
const RUN = `${PROCESS}/runs/:runId`;

export interface ProcessRoutePorts {
  /** The motor that launches and controls runs; null until the server binds one (launches answer 503). */
  motor: () => ProcessMotor | null;
  /** The model behind the drafter; without one the deterministic reader drafts. */
  completer?: BuilderCompleter | null;
}

const id = z.string().trim().min(1).max(64);
const name = z.string().trim().min(1).max(200);
const description = z.string().max(4000);
const note = z.string().trim().max(2000).nullable().optional();
const input = z.record(z.string(), z.unknown());

/** A launch's or a simulation's input past `MAX_INPUT_BYTES` answers 413 before anything runs. */
function boundedInput(value: Record<string, unknown>): Record<string, unknown> {
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_INPUT_BYTES)
    throw new HttpError(413, "process.input_too_large", `The input passes ${MAX_INPUT_BYTES} bytes`, {
      field: "input",
    });
  return value;
}

const access = (c: Ctx) => processAccess(c.get("deps").db, requireMember(c), param(c, "processId"));
const versionParam = (c: Ctx) => {
  const n = Number(param(c, "n"));
  if (!Number.isInteger(n) || n < 1) throw badRequest("Invalid version", { field: "n" });
  return n;
};

/** A launch's refusal as HTTP: a missing process is 404, anything else 409 with its reason. */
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

/** Tells the sector's members and workspace admins the process changed, without failing a committed write. */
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
    const rows = await listProcesses(c.get("deps").db, me, {
      ...(q.sectorId ? { sectorId: q.sectorId } : {}),
      archived: q.archived === "1",
    });
    return c.json({ processes: rows.map((r) => toProcess(r.row, r.manage)) });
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

  // The drafter writes nothing: the person reviews the spec and creates the process with it.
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
      context: await builderContext(c, body.sectorId),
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

  // Only a process that never ran deletes (409 `process.has_history`): archive keeps it.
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
    // Runs the pause stopped look again now instead of at their next check; a wake that fails only logs (the
    // resume committed), and the run looks again at its next check.
    await ports.motor()?.resumePaused(a.workspaceId, a.process.id);
    return c.json({ process: toProcess(await changed(c, row), true) });
  });

  app.post(`${PROCESS}/archive`, async (c) => {
    const a = await access(c);
    const { db, now } = c.get("deps");
    return c.json({ process: toProcess(await changed(c, await archiveProcess(db, a, now())), true) });
  });

  // A dry run of the draft or of a version: nothing is written, called or sent.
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
    const { db } = c.get("deps");
    const me = requireMember(c);
    boundedInput(body.input);
    if (body.draft && !a.manage) throw forbidden("Only those who may change the process see its draft");
    const raw = body.draft
      ? a.process.draftSpec
      : (await getVersion(db, a, body.version ?? a.process.version ?? 0).catch(() => null))?.spec;
    if (!raw)
      throw conflict("process.not_published", body.draft ? "There is no draft" : "Publish the process first");
    const checked = validateProcessSpec(raw);
    if (!checked.ok)
      throw new HttpError(400, "process.invalid_spec", "The process can't run yet", {
        issues: checked.issues,
      });
    // The caller's own reading of the policies: a page they can't read is checked only in a live run.
    const scope = { workspaceId: a.workspaceId, sectorId: a.sectorId };
    const viewer = { workspaceId: me.workspaceId, userId: me.userId };
    return c.json({
      simulation: simulateProcess({
        spec: checked.spec,
        input: body.input,
        policies: await policiesFor(db, scope, checked.spec, viewer),
        toolPolicies: await toolPoliciesFor(db, scope, effectTools(checked.spec), viewer),
        allowedServices: await allowedServicesFor(db, scope),
        trigger: "manual",
        ...(body.answers ? { answers: body.answers } : {}),
      }),
    });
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
      // The client's key lives in its own namespace: it can't collide with a routine's, the coordinator's or the
      // other mode's.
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

/**
 * What the drafter may use from the sector: its Bases, the official policy pages of the sector and of the workspace
 * the caller can read (a restricted page's title never reaches the model), its granted agents and connections.
 */
async function builderContext(c: Ctx, sectorId: string): Promise<BuilderContext> {
  const { db } = c.get("deps");
  const me = requireMember(c);
  const { dbDatabases, knowledgePages, sectorGrants, connections, agents } = schema;
  const [bases, pages, grants, granted] = await Promise.all([
    db
      .select({ id: dbDatabases.id, name: dbDatabases.title })
      .from(dbDatabases)
      .where(and(eq(dbDatabases.workspaceId, me.workspaceId), eq(dbDatabases.sectorId, sectorId)))
      .limit(50),
    db
      .select({ id: knowledgePages.id, title: knowledgePages.title, access: knowledgePages.access })
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.workspaceId, me.workspaceId),
          or(isNull(knowledgePages.sectorId), eq(knowledgePages.sectorId, sectorId)),
          eq(knowledgePages.docKind, "policy"),
          eq(knowledgePages.docStatus, "official"),
          isNull(knowledgePages.deletedAt),
        ),
      )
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
    db
      .select({ id: agents.id, name: agents.name })
      .from(sectorGrants)
      .innerJoin(agents, and(eq(agents.id, sectorGrants.resourceId), eq(agents.workspaceId, me.workspaceId)))
      .where(
        and(
          eq(sectorGrants.workspaceId, me.workspaceId),
          eq(sectorGrants.sectorId, sectorId),
          eq(sectorGrants.resourceKind, "agent"),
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
    agents: granted,
    connectors: [...new Set(grants.map((g) => g.connector))],
  };
}
