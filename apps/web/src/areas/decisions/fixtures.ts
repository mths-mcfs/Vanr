// Items of every kind and sectors, as the server would send them, for the area's tests.
import type { DecisionItem, Sector } from "@vanr/contract";

const AT = "2026-11-14T10:00:00.000Z";

export function sector(id: string, name: string, extra: Partial<Sector> = {}): Sector {
  return {
    id,
    archivedAt: null,
    budgetPerMonthUsd: null,
    createdAt: AT,
    description: "",
    executionProfile: {},
    name,
    pausedAt: null,
    pausedReason: null,
    policy: {},
    slug: id,
    status: "active",
    updatedAt: AT,
    ...extra,
  };
}

export function item(
  id: string,
  kind: DecisionItem["kind"],
  extra: Partial<DecisionItem> = {},
): DecisionItem {
  return {
    id,
    approvalId: null,
    createdAt: AT,
    createdBy: null,
    dueAt: null,
    effect: null,
    kind,
    payload: {},
    processRunId: null,
    resolution: null,
    resolvedAt: null,
    resolvedBy: null,
    sectorId: "sec_print",
    status: "pending",
    subjectId: null,
    subjectKind: null,
    summary: "",
    title: id,
    updatedAt: AT,
    ...extra,
  };
}

/** One item of every kind, newest first, as the server would queue them. */
export function seedItems(): DecisionItem[] {
  return [
    item("dec_approval", "action_approval", {
      title: "Post in #print-queue",
      summary: "The Hartley proofs are ready for pickup.",
      approvalId: "apr_post",
      effect: "K2",
      subjectKind: "approval",
      subjectId: "apr_post",
      payload: { tool: "post_message", agentId: "agt_scout" },
    }),
    item("dec_gap", "knowledge_gap", {
      title: "Do we refund a misprinted rush order?",
      summary: "The refund policy says nothing about rush orders.",
      payload: { gap: "gap_criterion", channelId: "ch_general" },
      processRunId: "prun_1",
      subjectKind: "process_step",
      subjectId: "step_refund",
      createdAt: "2026-11-14T09:00:00.000Z",
    }),
    item("dec_ask", "process_ask", {
      title: "Which paper for the Hartley job?",
      processRunId: "prun_2",
      subjectKind: "process_step",
      subjectId: "step_paper",
      payload: { stepId: "step_paper", attempt: 1, options: ["Matte", "Gloss"], allowFreeText: false },
      dueAt: "2026-11-14T18:00:00.000Z",
      createdAt: "2026-11-14T08:00:00.000Z",
    }),
    item("dec_debate", "cross_sector_debate", {
      title: "Do we take weekend rush jobs?",
      summary: "Take them, with a 30% surcharge.",
      subjectKind: "debate",
      subjectId: "deb_rush",
      effect: "K1",
      payload: { objection: "The night crew is already short.", sectors: ["sec_print", "sec_sales"] },
      createdAt: "2026-11-14T07:00:00.000Z",
    }),
    item("dec_premise", "premise_challenged", {
      title: "Ink suppliers",
      summary: "Tinta Sul stopped selling cyan in October.",
      subjectKind: "page",
      subjectId: "pg_ink",
      payload: { watcherId: "kw_1", eventId: "evt_1" },
      createdAt: "2026-11-14T06:00:00.000Z",
    }),
    item("dec_promote", "wiki_promote_conflict", {
      title: "Press checklist",
      subjectKind: "page",
      subjectId: "pg_press",
      sectorId: null,
      payload: {
        version: 2,
        conflicts: [{ pageId: "pg_old", title: "Old press rules", reason: "Says to oil the rollers daily" }],
      },
      createdAt: "2026-11-14T05:00:00.000Z",
    }),
    item("dec_handoff", "desk_handoff", {
      title: "Customer wants to talk about an invoice",
      summary: "Asked for a person twice.",
      subjectKind: "desk_conversation",
      subjectId: "dconv_1",
      payload: { bridgeId: "br_1" },
      createdAt: "2026-11-14T04:00:00.000Z",
    }),
  ];
}
