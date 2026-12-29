import { type Db, schema } from "@vanr/engine/db";
import { and, eq, sql } from "drizzle-orm";
import { isPublicChannel } from "../channels";
import type { BusEvent, Subscriber } from "../events/bus";
import type { ProcessMotor } from "./motor-runtime";

const { processRuns, issues, projects, debates, knowledgePages } = schema;
const PAGE_SUBJECTS = new Set(["page", "wiki_page", "knowledge_page"]);

async function reachesSectorRuns(
  db: Db,
  event: BusEvent,
): Promise<{ ok: true; allowedSectorId: string | null } | { ok: false }> {
  const p = event.payload;
  if (p.private === true || p.visibility === "private") return { ok: false };
  let channelId = typeof p.channelId === "string" ? p.channelId : null;
  let projectId = typeof p.projectId === "string" ? p.projectId : null;
  if (event.subjectId && event.subjectKind === "issue") {
    const [issue] = await db
      .select({ channelId: issues.channelId, projectId: issues.projectId })
      .from(issues)
      .where(and(eq(issues.workspaceId, event.workspaceId), eq(issues.id, event.subjectId)));
    if (issue) {
      if (!channelId) channelId = issue.channelId;
      if (issue.projectId) projectId = issue.projectId;
    }
  }
  let allowedSectorId: string | null = null;
  if (projectId) {
    const [project] = await db
      .select({ visibility: projects.visibility, sectorId: projects.sectorId })
      .from(projects)
      .where(and(eq(projects.workspaceId, event.workspaceId), eq(projects.id, projectId)));
    if (!project || project.visibility === "private") return { ok: false };
    if (project.visibility === "sector") {
      if (!project.sectorId) return { ok: false };
      allowedSectorId = project.sectorId;
    }
  }
  if (!channelId && event.subjectId && event.subjectKind === "debate") {
    const [debate] = await db
      .select({ channelId: debates.channelId })
      .from(debates)
      .where(and(eq(debates.workspaceId, event.workspaceId), eq(debates.id, event.subjectId)));
    channelId = debate?.channelId ?? null;
  }
  if (channelId && !(await isPublicChannel(db, event.workspaceId, channelId))) return { ok: false };
  if (event.subjectId && event.subjectKind && PAGE_SUBJECTS.has(event.subjectKind)) {
    const [page] = await db
      .select({ access: knowledgePages.access })
      .from(knowledgePages)
      .where(and(eq(knowledgePages.workspaceId, event.workspaceId), eq(knowledgePages.id, event.subjectId)));
    if (page?.access) return { ok: false };
  }
  return { ok: true, allowedSectorId };
}

export function processEventWaits(motor: ProcessMotor, db: () => Db): Subscriber {
  return {
    name: "process.event_waits",
    async handle(event) {
      if (event.untrusted) return;
      const waiting = await db()
        .select({ id: processRuns.id, sectorId: processRuns.sectorId })
        .from(processRuns)
        .where(
          and(
            eq(processRuns.workspaceId, event.workspaceId),
            event.sectorId ? eq(processRuns.sectorId, event.sectorId) : undefined,
            eq(processRuns.status, "waiting"),
            sql`${processRuns.wait}->>'kind' = 'event'`,
            sql`${processRuns.wait}->>'eventType' = ${event.type}`,
          ),
        );
      if (waiting.length === 0) return;
      const reach = await reachesSectorRuns(db(), event);
      if (!reach.ok) return;
      for (const run of waiting) {
        if (reach.allowedSectorId && run.sectorId !== reach.allowedSectorId) continue;
        await motor.wake(run.id, "event", {
          eventId: event.id,
          eventType: event.type,
          subjectKind: event.subjectKind,
          subjectId: event.subjectId,
          occurredAt: event.occurredAt,
          payload: event.payload,
        });
      }
    },
  };
}
