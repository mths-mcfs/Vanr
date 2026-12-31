import { type ActorRef, can, type SectorServiceActor, type WikiDocKind } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq, isNull } from "drizzle-orm";
import { canReadDatabase } from "../bases/access";
import type { AppDeps } from "../context";
import { HttpError, notFound } from "../http";
import { sectorStopped } from "../sectors";
import { MAX_UNTRUSTED_REASON } from "../wiki/trust";
import {
  afterWrite,
  checkVersion,
  type DocFields,
  insertPage,
  isGovernedStatus,
  livePage,
  MAX_BODY,
  writeVersion,
} from "../wiki/wiki";
import { type StepContext, StepError } from "./motor";
import type { Tx } from "./service";

const {
  agents,
  channels,
  dbDatabases,
  files,
  knowledgePages,
  members,
  processes,
  processVersions,
  projects,
  sectorGrants,
  sectorMembers,
  sectors,
  workspaces,
} = schema;

async function actorActive(tx: Tx, workspaceId: string, actor: ActorRef): Promise<boolean> {
  if (actor.type === "person") {
    await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for("key share");
    const [m] = await tx
      .select({ id: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, actor.id)))
      .for("share");
    return !!m;
  }
  const [a] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, actor.id), isNull(agents.archivedAt)))
    .for("share");
  return !!a;
}

export async function requireActiveActor(tx: Tx, ctx: StepContext, actor: ActorRef): Promise<void> {
  if (!(await actorActive(tx, ctx.workspaceId, actor))) {
    throw new StepError("process.mutation_actor", "Whoever started the run is no longer in the workspace");
  }
}

function assertSectorOperationAllowed(target: string, operation: string): void {
  if (operation === "delete") {
    throw new StepError(
      "process.sector_actor_denied",
      "Sector service actor cannot delete workspace resources",
    );
  }
  if ((target === "wiki_page" || target === "base_row") && (operation === "create" || operation === "update"))
    return;
  throw new StepError(
    "process.sector_actor_denied",
    `Sector service actor cannot ${operation} ${target.replace("_", " ")}`,
  );
}

async function resolveSectorServiceActor(tx: Tx, ctx: StepContext): Promise<SectorServiceActor> {
  await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, ctx.workspaceId))
    .for("key share");

  const [sector] = await tx
    .select({ status: sectors.status, archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, ctx.workspaceId), eq(sectors.id, ctx.sectorId)))
    .for("share");
  if (!sector || sectorStopped(sector)) {
    throw new StepError("process.sector_actor_denied", "The sector is paused, archived, or missing");
  }

  const [process] = await tx
    .select({ status: processes.status, version: processes.version })
    .from(processes)
    .where(
      and(
        eq(processes.workspaceId, ctx.workspaceId),
        eq(processes.id, ctx.processId),
        eq(processes.sectorId, ctx.sectorId),
      ),
    )
    .for("share");
  if (process?.status !== "active" || process.version === null) {
    throw new StepError("process.sector_actor_denied", "The process is not active or published");
  }

  const [pinned] = await tx
    .select({ author: processVersions.author })
    .from(processVersions)
    .where(
      and(
        eq(processVersions.workspaceId, ctx.workspaceId),
        eq(processVersions.processId, ctx.processId),
        eq(processVersions.n, ctx.version),
      ),
    )
    .for("share");
  if (pinned?.author.type !== "person" || !pinned.author.id.trim()) {
    throw new StepError(
      "process.sector_actor_denied",
      "The pinned process version has no valid human publisher",
    );
  }
  const publishedByUserId = pinned.author.id;

  const [member] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.userId, publishedByUserId)))
    .for("share");
  if (!member) {
    throw new StepError(
      "process.sector_actor_denied",
      "The person who published this process version is no longer in the workspace",
    );
  }
  if (!can(member.role, "configure")) {
    const [sm] = await tx
      .select({ role: sectorMembers.role })
      .from(sectorMembers)
      .where(
        and(
          eq(sectorMembers.workspaceId, ctx.workspaceId),
          eq(sectorMembers.sectorId, ctx.sectorId),
          eq(sectorMembers.userId, publishedByUserId),
        ),
      )
      .for("share");
    if (sm?.role !== "lead") {
      throw new StepError(
        "process.sector_actor_denied",
        "The person who published this process version no longer manages this sector",
      );
    }
  }

  return {
    sectorId: ctx.sectorId,
    processId: ctx.processId,
    version: ctx.version,
    publishedByUserId,
  };
}

function sectorAuditActor(actor: SectorServiceActor): ActorRef {
  return { type: "person", id: actor.publishedByUserId };
}

function sectorAttributionNote(actor: SectorServiceActor, runId: string): string {
  return `sector:${actor.sectorId} process:${actor.processId}@v${actor.version} publishedBy:${actor.publishedByUserId} run:${runId}`;
}

function mutationUntrustedReason(ctx: StepContext): string {
  const sources = [
    ...new Set(ctx.risk.reasons.filter((r) => r.flag === "A" && r.source).map((r) => r.source)),
  ];
  const origin = `process:${ctx.processId}:${ctx.runId}:${ctx.stepId}`;
  const raw = sources.length ? `${origin} (${sources.join("; ")})` : `${origin} (${ctx.trigger})`;
  return raw.slice(0, MAX_UNTRUSTED_REASON);
}

export function wikiTrustFields(
  ctx: StepContext,
): { untrusted: true; untrustedReason: string } | Record<string, never> {
  if (!ctx.untrusted) return {};
  return { untrusted: true, untrustedReason: mutationUntrustedReason(ctx) };
}

export async function baseWritable(
  tx: Tx,
  where: { workspaceId: string; sectorId: string },
  databaseId: string,
): Promise<boolean> {
  const [peek] = await tx
    .select({ sectorId: dbDatabases.sectorId })
    .from(dbDatabases)
    .where(and(eq(dbDatabases.workspaceId, where.workspaceId), eq(dbDatabases.id, databaseId)));
  if (!peek) return false;
  if (peek.sectorId !== null) {
    await tx
      .select({ id: sectors.id })
      .from(sectors)
      .where(and(eq(sectors.workspaceId, where.workspaceId), eq(sectors.id, peek.sectorId)))
      .for("share");
  }
  const [base] = await tx
    .select({
      id: dbDatabases.id,
      workspaceId: dbDatabases.workspaceId,
      sectorId: dbDatabases.sectorId,
      pageId: dbDatabases.pageId,
      sourceFileId: dbDatabases.sourceFileId,
    })
    .from(dbDatabases)
    .where(and(eq(dbDatabases.workspaceId, where.workspaceId), eq(dbDatabases.id, databaseId)))
    .for("share");
  if (!base || base.sectorId !== peek.sectorId) return false;
  if (base.pageId) {
    await tx
      .select({ id: knowledgePages.id })
      .from(knowledgePages)
      .where(and(eq(knowledgePages.workspaceId, where.workspaceId), eq(knowledgePages.id, base.pageId)))
      .for("share");
  }
  if (base.sourceFileId) {
    const [file] = await tx
      .select({ channelId: files.channelId, projectId: files.projectId })
      .from(files)
      .where(and(eq(files.workspaceId, where.workspaceId), eq(files.id, base.sourceFileId)))
      .for("share");
    if (file?.channelId) {
      await tx
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.workspaceId, where.workspaceId), eq(channels.id, file.channelId)))
        .for("share");
    }
    if (file?.projectId) {
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.workspaceId, where.workspaceId), eq(projects.id, file.projectId)))
        .for("share");
    }
  }
  const readable = await canReadDatabase(
    tx,
    { workspaceId: where.workspaceId, sectorIds: [where.sectorId], requireActiveSector: true },
    base,
  );
  if (!readable) return false;
  if (base.sectorId === where.sectorId) return true;
  const [grant] = await tx
    .select({ id: sectorGrants.id })
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, where.workspaceId),
        eq(sectorGrants.sectorId, where.sectorId),
        eq(sectorGrants.resourceKind, "database"),
        eq(sectorGrants.resourceId, databaseId),
        eq(sectorGrants.mode, "write"),
        isNull(sectorGrants.revokedAt),
      ),
    )
    .limit(1)
    .for("share");
  return !!grant;
}

interface SectorWikiInput {
  pageId?: string;
  title: string;
  body: string;
  docKind?: WikiDocKind;
  version?: number;
}

async function sectorWriteWikiPage(
  tx: Tx,
  deps: AppDeps,
  ctx: StepContext,
  serviceActor: SectorServiceActor,
  operation: "create" | "update",
  input: SectorWikiInput,
) {
  if (input.body.length > MAX_BODY) {
    throw new HttpError(400, "wiki.too_large", `The page would pass ${MAX_BODY} characters`, {
      max: MAX_BODY,
    });
  }
  const author = sectorAuditActor(serviceActor);
  const note = sectorAttributionNote(serviceActor, ctx.runId);
  const trust = wikiTrustFields(ctx);
  const at = deps.now();
  if (operation === "create") {
    const doc: DocFields = {
      docStatus: "draft",
      sectorId: serviceActor.sectorId,
      ...(input.docKind ? { docKind: input.docKind } : {}),
    };
    checkVersion(
      { author, canBypassLock: false, body: input.body, title: input.title, doc, note },
      { title: "" },
    );
    const written = await insertPage(
      tx,
      {
        workspaceId: ctx.workspaceId,
        title: input.title,
        body: input.body,
        author,
        note,
        doc,
        ...trust,
      },
      at,
    );
    return {
      output: { pageId: written.id, version: written.version },
      afterCommit: async () => {
        await afterWrite(deps, written, "api");
        await deps.wikiLive.recheckPage(written);
      },
    };
  }
  if (!input.pageId) throw new StepError("process.mutation_invalid", "Missing pageId");
  const current = await livePage(tx, input.pageId);
  if (current.workspaceId !== ctx.workspaceId) throw notFound("Page not found");
  if (current.access !== null) {
    throw new StepError("process.sector_actor_denied", "Sector service actor cannot edit restricted pages");
  }
  if (current.sectorId !== serviceActor.sectorId) {
    throw new StepError(
      "process.sector_actor_denied",
      "Sector service actor may only edit pages in its own sector",
    );
  }
  if (current.locked) {
    throw new StepError("process.sector_actor_denied", "Sector service actor cannot edit a locked page");
  }
  if (isGovernedStatus(current)) {
    throw new StepError(
      "process.sector_actor_denied",
      "Sector service actor cannot edit official or archived pages",
    );
  }
  if (current.agentEdits === "propose") {
    throw new StepError(
      "process.sector_actor_denied",
      "Sector service actor cannot directly edit propose-only pages",
    );
  }
  const doc: DocFields = input.docKind ? { docKind: input.docKind } : {};
  checkVersion({ author, canBypassLock: false, body: input.body, title: input.title, doc, note }, current);
  const saved = await writeVersion(
    tx,
    current.id,
    input.version ?? current.version,
    {
      author,
      canBypassLock: false,
      body: input.body,
      title: input.title,
      doc,
      note,
      ...trust,
    },
    at,
  );
  return {
    output: { pageId: saved.row.id, version: saved.row.version },
    afterCommit: async () => {
      await afterWrite(deps, saved.row, "api");
      if (doc.docKind !== undefined) await deps.wikiLive.recheckPage(saved.row);
    },
  };
}

type RowMutationHandler = (
  tx: Tx,
  deps: AppDeps,
  ctx: StepContext,
  actor: ActorRef,
  skipActorCheck: boolean,
) => Promise<{ output: Record<string, unknown>; afterCommit?: () => Promise<void> }>;

export async function applySectorMutation(
  tx: Tx,
  deps: AppDeps,
  ctx: StepContext & { target: string; operation: string; input: Record<string, unknown> },
  handlers: {
    parseWiki: (operation: "create" | "update", input: unknown) => SectorWikiInput;
    createRow: RowMutationHandler;
    updateRow: RowMutationHandler;
  },
) {
  assertSectorOperationAllowed(ctx.target, ctx.operation);
  const serviceActor = await resolveSectorServiceActor(tx, ctx);
  if (ctx.target === "wiki_page" && (ctx.operation === "create" || ctx.operation === "update")) {
    const input = handlers.parseWiki(ctx.operation, ctx.input);
    return sectorWriteWikiPage(tx, deps, ctx, serviceActor, ctx.operation, input);
  }
  if (ctx.target === "base_row") {
    const auditActor = sectorAuditActor(serviceActor);
    if (ctx.operation === "create") return handlers.createRow(tx, deps, ctx, auditActor, true);
    if (ctx.operation === "update") return handlers.updateRow(tx, deps, ctx, auditActor, true);
  }
  throw new StepError("process.sector_actor_denied", "Sector service actor cannot run this mutation");
}
