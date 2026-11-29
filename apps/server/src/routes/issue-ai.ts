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
import { checkCriteria, draftSpec, suggestTriage } from "../issue-ai";
import { type IssueRow, issueById, issueSeenBy, logEvent, publishIssue, toIssue } from "../issues";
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

/** The issue in the path, if the person sees it: one of a channel they don't read is the same 404 as a missing one. */
const issueOf = (c: Ctx, me: WorkspaceMember) => issueSeenBy(c.get("deps").db, me, param(c, "issueId"));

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
    const next: CriterionEvidence[] = evidence.map((e) =>
      e.kind === "image" ? { kind: "image", text: e.text, fileId: e.fileId } : { kind: e.kind, text: e.text },
    );
    if (JSON.stringify(next) === JSON.stringify(crit.evidence ?? []))
      return c.json(await toIssue(deps, me, row));
    const { check: _old, ...rest } = crit;
    await logEvent(deps, {
      issueId: row.id,
      author: me$(me),
      event: "evidence",
      text: `attached evidence to "${crit.text}"`,
      vars: { text: crit.text },
    });
    return save(c, me, row, {
      criteria: row.criteria.map((x) => (x.id === id ? { ...rest, evidence: next } : x)),
    });
  });

  app.post(`${WORKSPACE}/issues/:issueId/criteria/check`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await issueOf(c, me);
    const { agentId } = await readJson(c, agentBody);
    if (row.criteria.length === 0) return c.json(await toIssue(deps, me, row));
    const checked = await checkCriteria(deps, me, row, agentId);
    // Read again: a criterion edited while the model thought doesn't get the check of the old text.
    const now = await issueById(deps.db, me.workspaceId, row.id);
    const byId = new Map(checked.map((x) => [x.id, x]));
    const asAsked = new Map(row.criteria.map((x) => [x.id, JSON.stringify([x.text, x.evidence ?? []])]));
    let total = 0;
    let passed = 0;
    const criteria = now.criteria.map((x) => {
      const v = byId.get(x.id);
      if (!v || asAsked.get(x.id) !== JSON.stringify([x.text, x.evidence ?? []])) return x;
      total += 1;
      if (v.done) passed += 1;
      return { ...x, done: v.done, check: v.check };
    });
    await logEvent(deps, {
      issueId: row.id,
      author: { type: "agent", id: agentId },
      event: "criteria_checked",
      text: `checked the criteria: ${passed} of ${total} pass`,
      vars: { passed, total },
    });
    return save(c, me, now, { criteria });
  });

  app.post(`${WORKSPACE}/issues/:issueId/triage`, async (c) => {
    const me = requireMember(c);
    const row = await issueOf(c, me);
    const { agentId } = await readJson(c, agentBody);
    const triage = await suggestTriage(c.get("deps"), me, row, agentId);
    return save(c, me, row, { triage });
  });
}
