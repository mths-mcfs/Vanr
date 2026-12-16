// AI on issues: a spec from a conversation (it only answers the draft; the person creates through the usual
// routes), the evidence and the check of the criteria, and the triage's suggestion (accepting or dismissing it
// goes through the issue's PATCH, with the same checks as an edit).
import type {
  ActorRef,
  CriterionEvidence,
  CriterionEvidenceInput,
  IssueAgentInput,
  IssueSpecInput,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppDeps, AppEnv, Ctx, WorkspaceMember } from "../context";
import { fileFor } from "../drive";
import { conflict, notFound, param, readJson } from "../http";
import {
  checkCriteria,
  draftSpec,
  type IssueAiScopeSnapshot,
  readIssueAiScope,
  requireIssueAiAgent,
  sameIssueAiScope,
  suggestTriage,
} from "../issue-ai";
import { type IssueRow, logEvent, publishIssue, toIssue } from "../issues";
import { assertTaskAccess, requireTaskAccess } from "../work-access";
import { requireMember, WORKSPACE } from "../workspace-scope";

const { issues, projects } = schema;
const me$ = (me: WorkspaceMember): ActorRef => ({ type: "person", id: me.userId });
const id64 = z.string().min(1).max(64);

const specBody = z
  .object({
    agentId: id64,
    channelId: id64,
    threadId: id64.nullable().optional(),
    messageId: id64.nullable().optional(),
  })
  .strict() satisfies z.ZodType<IssueSpecInput>;

const evidenceBody = z
  .object({
    evidence: z
      .array(
        z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("link"), text: z.url({ protocol: /^https?$/ }).max(2000) }).strict(),
          z.object({ kind: z.literal("test"), text: z.string().trim().min(1).max(8000) }).strict(),
          z
            .object({ kind: z.literal("image"), text: z.string().trim().max(500).default(""), fileId: id64 })
            .strict(),
        ]),
      )
      .max(5),
  })
  .strict() satisfies z.ZodType<CriterionEvidenceInput, unknown>;

const agentBody = z.object({ agentId: id64 }).strict() satisfies z.ZodType<IssueAgentInput>;

/** The issue in the path, checked for visibility (404) and edit permission (403). */
const issueAccessOf = (c: Ctx, me: WorkspaceMember) =>
  requireTaskAccess(c.get("deps").db, me, param(c, "issueId"), "edit");
const issueOf = async (c: Ctx, me: WorkspaceMember) => (await issueAccessOf(c, me)).issue;

/**
 * Rewrites the criteria from the issue as it is now, locked, so an edit made while this request waited (on a file
 * check, on the model) isn't lost. `edit` answers null when there is nothing to change; the issue as read under
 * the lock comes back either way.
 */
async function editCriteria(
  c: Ctx,
  row: IssueRow,
  edit: (criteria: IssueRow["criteria"]) => IssueRow["criteria"] | null,
): Promise<{ row: IssueRow; changed: boolean }> {
  const deps = c.get("deps");
  const result = await deps.db.transaction(async (tx) => {
    const [current] = await tx.select().from(issues).where(eq(issues.id, row.id)).for("no key update");
    if (!current) throw notFound("Issue not found");
    const criteria = edit(current.criteria);
    if (criteria === null) return { row: current, changed: false };
    const [next] = await tx
      .update(issues)
      .set({ criteria, updatedAt: deps.now() })
      .where(eq(issues.id, row.id))
      .returning();
    if (!next) throw notFound("Issue not found");
    return { row: next, changed: true };
  });
  if (result.changed) await publishIssue(deps, row.id);
  return result;
}

class AiProjectLockRetryError extends Error {
  constructor(readonly projectId: string | null) {
    super("ai_project_lock_retry");
  }
}

/**
 * Locks the task's project (`FOR SHARE`, when set) before the task row (`FOR UPDATE`), preserving the
 * canonical `projects -> issues` lock order, revalidates person edit access and D4 executor access, and
 * verifies the live audience scope still matches `expectedScope` before writing any AI result or event
 * (S15, S24, S25).
 */
async function withLockedAiIssue<T>(
  deps: AppDeps,
  me: WorkspaceMember,
  row: Pick<IssueRow, "id" | "projectId">,
  agentId: string,
  expectedScope: IssueAiScopeSnapshot,
  fn: (tx: Db, current: IssueRow) => Promise<T>,
): Promise<T> {
  let hintProjectId: string | null | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    let candidateProjectId = hintProjectId;
    if (candidateProjectId === undefined) {
      const [probe] = await deps.db
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(and(eq(issues.id, row.id), eq(issues.workspaceId, me.workspaceId)));
      candidateProjectId = probe ? probe.projectId : row.projectId;
    }
    try {
      return await deps.db.transaction(async (tx) => {
        if (candidateProjectId !== null) {
          await tx
            .select({ id: projects.id })
            .from(projects)
            .where(and(eq(projects.workspaceId, me.workspaceId), eq(projects.id, candidateProjectId)))
            .for("share");
        }
        const [current] = await tx
          .select()
          .from(issues)
          .where(and(eq(issues.id, row.id), eq(issues.workspaceId, me.workspaceId)))
          .for("update");
        if (!current) throw notFound("Issue not found");
        if (current.projectId !== candidateProjectId) {
          throw new AiProjectLockRetryError(current.projectId);
        }
        const txDb = tx as unknown as Db;
        const projectAccess = await assertTaskAccess(
          txDb,
          { workspaceId: me.workspaceId, userId: me.userId },
          current,
          "edit",
        );
        await requireIssueAiAgent(deps, me, current, agentId, txDb);
        const liveScope = await readIssueAiScope(txDb, current, projectAccess?.project ?? null);
        if (!sameIssueAiScope(liveScope, expectedScope)) {
          throw conflict("version.stale", "This issue's scope changed while the AI action ran; try again");
        }
        return fn(txDb, current);
      });
    } catch (err) {
      if (err instanceof AiProjectLockRetryError) {
        hintProjectId = err.projectId;
        continue;
      }
      throw err;
    }
  }
  throw conflict("version.stale", "This issue changed concurrently; try again");
}

export function registerIssueAi(app: Hono<AppEnv>) {
  app.post(`${WORKSPACE}/issues/spec`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, specBody);
    return c.json({ spec: await draftSpec(c.get("deps"), me, input) });
  });

  // A criterion's evidence: changing it drops the earlier check (it held for the other evidence).
  app.put(`${WORKSPACE}/issues/:issueId/criteria/:criterionId/evidence`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await issueOf(c, me);
    const { evidence } = await readJson(c, evidenceBody);
    const id = param(c, "criterionId");
    const crit = row.criteria.find((x) => x.id === id);
    if (!crit) throw notFound("Criterion not found");
    // The screenshot has to be a file whoever attaches it sees.
    for (const e of evidence)
      if (e.kind === "image") await fileFor(deps.db, me.workspaceId, e.fileId, me$(me));
    const next: CriterionEvidence[] = evidence;
    const saved = await editCriteria(c, row, (criteria) => {
      const now = criteria.find((x) => x.id === id);
      if (!now) throw notFound("Criterion not found");
      if (JSON.stringify(next) === JSON.stringify(now.evidence ?? [])) return null;
      const { check: _old, ...rest } = now;
      return criteria.map((x) => (x.id === id ? { ...rest, evidence: next } : x));
    });
    if (!saved.changed) return c.json(await toIssue(deps, me, saved.row));
    await logEvent(deps, {
      issueId: row.id,
      author: me$(me),
      event: "evidence",
      text: `attached evidence to "${crit.text}"`,
      vars: { text: crit.text },
    });
    return c.json(await toIssue(deps, me, saved.row));
  });

  app.post(`${WORKSPACE}/issues/:issueId/criteria/check`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { issue: row, project: initialProject } = await issueAccessOf(c, me);
    const { agentId } = await readJson(c, agentBody);
    if (row.criteria.length === 0) {
      await requireIssueAiAgent(deps, me, row, agentId);
      return c.json(await toIssue(deps, me, row));
    }
    const { criteria: checked, scope } = await checkCriteria(
      deps,
      me,
      row,
      agentId,
      initialProject?.project ?? null,
    );
    const byId = new Map(checked.map((x) => [x.id, x]));
    const asAsked = new Map(row.criteria.map((x) => [x.id, JSON.stringify([x.text, x.evidence ?? []])]));
    // Revalidate person, executor, and scope under canonical lock order (`projects FOR SHARE -> issues FOR UPDATE`)
    // and write the criteria update + `criteria_checked` event atomically inside the same transaction (S15, S24).
    const saved = await withLockedAiIssue(deps, me, row, agentId, scope, async (txDb, current) => {
      let total = 0;
      let passed = 0;
      // A criterion edited while the model thought doesn't get the check of the old text.
      const nextCriteria = current.criteria.map((x) => {
        const v = byId.get(x.id);
        if (!v || asAsked.get(x.id) !== JSON.stringify([x.text, x.evidence ?? []])) return x;
        total += 1;
        if (v.done) passed += 1;
        return { ...x, done: v.done, check: v.check };
      });
      const [next] = await txDb
        .update(issues)
        .set({ criteria: nextCriteria, updatedAt: deps.now() })
        .where(eq(issues.id, current.id))
        .returning();
      if (!next) throw notFound("Issue not found");
      await logEvent(
        deps,
        {
          issueId: current.id,
          author: { type: "agent", id: agentId },
          event: "criteria_checked",
          text: `checked the criteria: ${passed} of ${total} pass`,
          vars: { passed, total },
        },
        txDb,
      );
      return next;
    });
    await publishIssue(deps, saved.id);
    return c.json(await toIssue(deps, me, saved));
  });

  app.post(`${WORKSPACE}/issues/:issueId/triage`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { issue: row, project: initialProject } = await issueAccessOf(c, me);
    const { agentId } = await readJson(c, agentBody);
    const { triage, scope } = await suggestTriage(deps, me, row, agentId, initialProject?.project ?? null);
    const updated = await withLockedAiIssue(deps, me, row, agentId, scope, async (txDb, current) => {
      const [next] = await txDb
        .update(issues)
        .set({ triage, updatedAt: deps.now() })
        .where(eq(issues.id, current.id))
        .returning();
      if (!next) throw notFound("Issue not found");
      return next;
    });
    await publishIssue(deps, updated.id);
    return c.json(await toIssue(deps, me, updated));
  });
}
