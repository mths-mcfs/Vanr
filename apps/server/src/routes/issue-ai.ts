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
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, Ctx, WorkspaceMember } from "../context";
import { fileFor } from "../drive";
import { notFound, param, readJson } from "../http";
import { checkCriteria, draftSpec, requireIssueAiAgent, suggestTriage } from "../issue-ai";
import { type IssueRow, logEvent, publishIssue, toIssue } from "../issues";
import { requireTaskAccess } from "../work-access";
import { requireMember, WORKSPACE } from "../workspace-scope";

const { issues } = schema;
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
const issueOf = async (c: Ctx, me: WorkspaceMember) =>
  (await requireTaskAccess(c.get("deps").db, me, param(c, "issueId"), "edit")).issue;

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

async function save(c: Ctx, me: WorkspaceMember, row: IssueRow, set: Partial<typeof issues.$inferInsert>) {
  const deps = c.get("deps");
  const [updated] = await deps.db
    .update(issues)
    .set({ ...set, updatedAt: deps.now() })
    .where(eq(issues.id, row.id))
    .returning();
  if (!updated) throw notFound("Issue not found");
  await publishIssue(deps, row.id);
  return c.json(await toIssue(deps, me, updated));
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
    const row = await issueOf(c, me);
    const { agentId } = await readJson(c, agentBody);
    await requireIssueAiAgent(deps, me, row, agentId);
    if (row.criteria.length === 0) return c.json(await toIssue(deps, me, row));
    const checked = await checkCriteria(deps, me, row, agentId);
    // Still allowed to read the issue after the model answered: otherwise nothing is saved or returned.
    await issueOf(c, me);
    const byId = new Map(checked.map((x) => [x.id, x]));
    const asAsked = new Map(row.criteria.map((x) => [x.id, JSON.stringify([x.text, x.evidence ?? []])]));
    let total = 0;
    let passed = 0;
    // A criterion edited while the model thought doesn't get the check of the old text.
    const saved = await editCriteria(c, row, (criteria) => {
      total = 0;
      passed = 0;
      return criteria.map((x) => {
        const v = byId.get(x.id);
        if (!v || asAsked.get(x.id) !== JSON.stringify([x.text, x.evidence ?? []])) return x;
        total += 1;
        if (v.done) passed += 1;
        return { ...x, done: v.done, check: v.check };
      });
    });
    await logEvent(deps, {
      issueId: row.id,
      author: { type: "agent", id: agentId },
      event: "criteria_checked",
      text: `checked the criteria: ${passed} of ${total} pass`,
      vars: { passed, total },
    });
    return c.json(await toIssue(deps, me, saved.row));
  });

  app.post(`${WORKSPACE}/issues/:issueId/triage`, async (c) => {
    const me = requireMember(c);
    const row = await issueOf(c, me);
    const { agentId } = await readJson(c, agentBody);
    const triage = await suggestTriage(c.get("deps"), me, row, agentId);
    await issueOf(c, me);
    return save(c, me, row, { triage });
  });
}
