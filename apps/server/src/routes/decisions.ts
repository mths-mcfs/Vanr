import { can, type DecisionItem, type DecisionOutcomeRecord, type KnowledgeCoverage } from "@vanr/contract";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, Ctx } from "../context";
import {
  type ActionableDecisionSummary,
  getActionableDecisionSummary,
} from "../decisions/actionable-summary";
import { type BatchResolveResult, batchResolveDecisions } from "../decisions/batch";
import { coverageFor } from "../decisions/coverage";
import { listDecisionOutcomes } from "../decisions/outcomes";
import {
  type DecisionPorts,
  getDecision,
  listDecisions,
  resolveDecision,
  seesSector,
} from "../decisions/service";
import { forbidden, param, readJson, readQuery } from "../http";
import { log } from "../logger";
import { decisionChanged } from "../realtime/signals";
import { requireMember, WORKSPACE } from "../workspace-scope";

const KINDS = [
  "action_approval",
  "cross_sector_debate",
  "desk_handoff",
  "knowledge_gap",
  "premise_challenged",
  "process_ask",
  "wiki_promote_conflict",
] as const;

const id = z.string().trim().min(1).max(64);

const listQuery = z.object({
  status: z.enum(["open", "closed"]).optional(),
  sectorId: id.optional(),
  kind: z.enum(KINDS).optional(),
  order: z.enum(["oldest", "newest"]).optional(),
  urgent: z.enum(["1", "true"]).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const coverageQuery = z.object({
  window: z.enum(["7d", "30d"]).default("7d"),
  sectorId: id.optional(),
});

const resolveBody = z
  .object({
    choice: z.string().trim().min(1).max(200),
    note: z.string().trim().max(2000).optional(),
    payloadHash: z.string().trim().min(1).max(128).optional(),
    wiki: z
      .object({
        pageId: id.nullable(),
        title: z.string().trim().min(1).max(300),
        body: z.string().max(200_000),
        docKind: z.enum(["doc", "faq_external", "policy"]).optional(),
        version: z.number().int().min(0).optional(),
      })
      .strict()
      .optional(),
    precedent: z
      .object({
        text: z.string().trim().min(1).max(4000),
        kind: z.enum(["decision", "fact", "lesson", "preference"]).default("decision"),
        path: z.string().trim().max(300).nullable().optional(),
        supersedes: id.nullable().optional(),
        scope: z.enum(["sector", "process"]).default("sector"),
      })
      .strict()
      .optional(),
    desk: z
      .object({
        replyCustomer: z
          .object({
            text: z.string().trim().min(1).max(16_000),
          })
          .strict()
          .nullable()
          .optional(),
        knowledgeAction: z.enum(["none", "base_record", "faq_external", "policy"]).optional(),
        baseRecord: z
          .object({
            databaseId: id.nullable().optional(),
            rowId: id.nullable().optional(),
            summary: z.string().trim().max(1000).nullable().optional(),
          })
          .strict()
          .nullable()
          .optional(),
        resumeAi: z.boolean().optional(),
        overrideOperatorPause: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const dismissBody = z.object({ note: z.string().trim().max(2000).optional() }).strict();

const batchResolveBody = z
  .object({
    items: z.array(z.object({ id, updatedAt: z.iso.datetime() }).strict()),
    outcome: z.enum(["resolved", "dismissed"]),
    choice: z.string().trim().min(1).max(200),
    note: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();

async function notifyDecision(
  c: Ctx,
  workspaceId: string,
  item: Pick<DecisionItem, "id" | "sectorId">,
): Promise<void> {
  try {
    await decisionChanged(c.get("deps"), workspaceId, { decisionId: item.id, sectorId: item.sectorId });
  } catch (err) {
    log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: item.id, err });
  }
}

export function registerDecisions(app: Hono<AppEnv>, ports: DecisionPorts) {
  app.get(`${WORKSPACE}/decisions`, async (c) => {
    const me = requireMember(c);
    const { db, now } = c.get("deps");
    const { urgent, ...rest } = readQuery(c, listQuery);
    return c.json(
      (await listDecisions(db, me, {
        ...rest,
        ...(urgent !== undefined ? { urgent: true } : {}),
        now: now(),
      })) satisfies {
        decisions: DecisionItem[];
        nextCursor: string | null;
      },
    );
  });

  app.get(`${WORKSPACE}/decisions/actionable-summary`, async (c) => {
    const me = requireMember(c);
    const { db, now } = c.get("deps");
    return c.json((await getActionableDecisionSummary(db, me, now())) satisfies ActionableDecisionSummary);
  });
  app.get(`${WORKSPACE}/decisions/coverage`, async (c) => {
    const me = requireMember(c);
    const { db, now } = c.get("deps");
    const { window, sectorId } = readQuery(c, coverageQuery);
    const allowed = sectorId ? await seesSector(db, me, sectorId) : false;
    if (!allowed && !can(me.role, "view_usage")) throw forbidden();
    const out = await coverageFor(db, me).coverage({
      workspaceId: me.workspaceId,
      sectorId: sectorId ?? null,
      window,
      at: now(),
    });
    return c.json(out satisfies KnowledgeCoverage);
  });

  app.post(`${WORKSPACE}/decisions/batch-resolve`, async (c) => {
    const me = requireMember(c);
    const body = await readJson(c, batchResolveBody);
    return c.json((await batchResolveDecisions(c.get("deps"), ports, me, body)) satisfies BatchResolveResult);
  });

  app.get(`${WORKSPACE}/decisions/:decisionId`, async (c) => {
    const me = requireMember(c);
    return c.json((await getDecision(c.get("deps").db, me, param(c, "decisionId"))) satisfies DecisionItem);
  });

  app.get(`${WORKSPACE}/decisions/:decisionId/outcomes`, async (c) => {
    const me = requireMember(c);
    return c.json(
      (await listDecisionOutcomes(
        c.get("deps").db,
        me,
        param(c, "decisionId"),
      )) satisfies DecisionOutcomeRecord[],
    );
  });

  app.post(`${WORKSPACE}/decisions/:decisionId/resolve`, async (c) => {
    const me = requireMember(c);
    const body = await readJson(c, resolveBody);
    const item = await resolveDecision(c.get("deps"), ports, me, param(c, "decisionId"), {
      outcome: "resolved",
      choice: body.choice,
      note: body.note ?? null,
      ...(body.payloadHash ? { payloadHash: body.payloadHash } : {}),
      ...(body.wiki ? { wiki: body.wiki } : {}),
      ...(body.precedent ? { precedent: body.precedent } : {}),
      ...(body.desk ? { desk: body.desk } : {}),
    });
    await notifyDecision(c, me.workspaceId, item);
    return c.json(item satisfies DecisionItem);
  });

  app.post(`${WORKSPACE}/decisions/:decisionId/dismiss`, async (c) => {
    const me = requireMember(c);
    const body = await readJson(c, dismissBody);
    const item = await resolveDecision(c.get("deps"), ports, me, param(c, "decisionId"), {
      outcome: "dismissed",
      choice: "dismiss",
      note: body.note ?? null,
    });
    await notifyDecision(c, me.workspaceId, item);
    return c.json(item satisfies DecisionItem);
  });
}
