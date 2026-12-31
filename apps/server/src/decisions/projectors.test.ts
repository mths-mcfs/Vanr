import { describe, expect, test } from "bun:test";
import type { DecisionBrief } from "@vanr/contract";
import type { schema } from "@vanr/engine/db";
import { buildDecisionBrief } from "./brief";
import {
  fromApproval,
  fromCrossSectorDebate,
  fromDeskHandoff,
  fromKnowledgeGap,
  fromPremiseChallenged,
  fromProcessAsk,
  fromWikiPromoteConflict,
} from "./projectors";

type ApprovalRow = typeof schema.approvals.$inferSelect;

const sampleApproval = (overrides: Partial<ApprovalRow> = {}): ApprovalRow => ({
  id: "apr_1",
  workspaceId: "ws",
  agentId: "agt_1",
  channelId: "ch_1",
  threadId: null,
  messageId: null,
  runId: null,
  tool: "mail_send",
  scope: "mail",
  title: "Send email",
  detail: "Send quarterly update to Acme",
  params: {},
  why: "",
  issue: null,
  connector: null,
  linkedAccount: null,
  status: "pending",
  effect: "K2",
  gateReason: null,
  flags: [],
  preview: null,
  input: null,
  originalInput: null,
  payloadHash: "hash_1",
  editable: [],
  edited: false,
  ruleKey: null,
  ruleLabel: null,
  requesterUserId: "usr_1",
  createdAt: new Date("2026-12-30T00:00:00.000Z"),
  expiresAt: new Date("2026-12-31T00:00:00.000Z"),
  decidedAt: null,
  deciderUserId: null,
  reason: null,
  appliedAt: null,
  result: null,
  trail: [],
  sectorId: "sec_ops",
  ...overrides,
});

describe("buildDecisionBrief", () => {
  test("merges non-empty overrides, keeps defaults for blanks, and allows clearing recommendation", () => {
    const defaults: DecisionBrief = {
      question: "Ship?",
      whyNow: "Waiting on lead",
      ifIgnored: "Stays paused",
      options: [{ choice: "yes", label: "Yes", consequence: "Ships now" }],
      recommendation: "yes",
      evidence: [{ kind: "process_run", label: "Step s1", refId: "prun_1" }],
    };
    const merged = buildDecisionBrief(defaults, {
      question: "   ",
      whyNow: "Customer deadline today",
      options: [],
      recommendation: null,
      evidence: [{ kind: "channel", label: " ", refId: "ch_1" }],
    });
    expect(merged).toEqual({
      question: "Ship?",
      whyNow: "Customer deadline today",
      ifIgnored: "Stays paused",
      options: [{ choice: "yes", label: "Yes", consequence: "Ships now" }],
      recommendation: null,
      evidence: [{ kind: "process_run", label: "Step s1", refId: "prun_1" }],
    });
  });
});

describe("a process step's items (G13)", () => {
  test("a step's objection is a process_step item, one per attempt, naming the process", () => {
    const of = (attempt: number) =>
      fromCrossSectorDebate({
        subjectKind: "process_step",
        workspaceId: "ws",
        sectorId: "sec_sales",
        processRunId: "prun_1",
        processId: "prc_1",
        stepId: "check",
        attempt,
        question: "Ship the discount?",
        synthesis: "Sales yes, Finance gap",
        objection: "Margin",
        sectors: ["sec_sales", "sec_fin"],
      });
    expect(of(1)).toMatchObject({
      kind: "cross_sector_debate",
      processRunId: "prun_1",
      subjectKind: "process_step",
      subjectId: "check",
      dedupeKey: "debate:prun_1:check:1",
      payload: {
        objection: "Margin",
        sectors: ["sec_sales", "sec_fin"],
        processId: "prc_1",
        stepId: "check",
        attempt: 1,
        brief: {
          question: "Ship the discount?",
          whyNow: "Sales yes, Finance gap",
          options: [
            { choice: "approve", label: "Approve" },
            { choice: "reject", label: "Reject" },
          ],
          recommendation: null,
          evidence: [
            { kind: "objection", label: "Objection", excerpt: "Margin" },
            { kind: "process_run", label: "Step check", refId: "prun_1" },
          ],
        },
      },
    });
    expect(of(2).dedupeKey).toBe("debate:prun_1:check:2");
  });

  test("a debate of its own keeps its subject and key and uses debate options", () => {
    expect(
      fromCrossSectorDebate({
        workspaceId: "ws",
        sectorId: null,
        debateId: "deb_1",
        processRunId: "prun_9",
        question: "Q",
        synthesis: "S",
        objection: "O",
        sectors: [],
      }),
    ).toMatchObject({
      subjectKind: "debate",
      subjectId: "deb_1",
      dedupeKey: "debate:deb_1",
      processRunId: "prun_9",
      payload: {
        brief: {
          question: "Q",
          whyNow: "S",
          options: [
            { choice: "accept_synthesis", label: "Accept synthesis" },
            { choice: "uphold_objection", label: "Uphold objection" },
          ],
          evidence: [
            { kind: "objection", label: "Objection", excerpt: "O" },
            { kind: "debate", label: "Cross-sector debate", refId: "deb_1" },
            { kind: "process_run", label: "Process run", refId: "prun_9" },
          ],
        },
      },
    });
  });

  test("a step's gap is keyed per attempt; an agent call's keeps its key and populates brief evidence", () => {
    const step = fromKnowledgeGap({
      workspaceId: "ws",
      sectorId: "sec_ops",
      processRunId: "prun_1",
      processId: "prc_1",
      gap: "gap_criterion",
      question: "CI: no policy decides this",
      subjectKind: "process_step",
      subjectId: "ci",
      attempt: 3,
    });
    expect(step).toMatchObject({
      dedupeKey: "gap:prun_1:process_step:ci:3",
      payload: {
        gap: "gap_criterion",
        processId: "prc_1",
        attempt: 3,
        brief: {
          question: "CI: no policy decides this",
          options: [
            { choice: "approve", label: "Approve" },
            { choice: "reject", label: "Reject" },
          ],
          evidence: [{ kind: "process_run", label: "Process run", refId: "prun_1" }],
        },
      },
    });
    const call = fromKnowledgeGap({
      workspaceId: "ws",
      sectorId: "sec_ops",
      gap: "gap_evidence",
      question: "Q",
      detail: "Missing customer invoice",
      channelId: "ch_1",
      subjectKind: "desk_conversation",
      subjectId: "conv_1",
    });
    expect(call.dedupeKey).toBe("gap:desk_conversation:conv_1");
    expect(call.payload).toMatchObject({
      gap: "gap_evidence",
      channelId: "ch_1",
      brief: {
        question: "Q",
        whyNow: "Missing customer invoice",
        options: [],
        evidence: [
          { kind: "channel", label: "Channel", refId: "ch_1" },
          {
            kind: "desk_conversation",
            label: "Desk conversation",
            refId: "conv_1",
            excerpt: "Missing customer invoice",
          },
        ],
      },
    });
  });
});

describe("structured DecisionBrief across all projectors (G4-3)", () => {
  test("fromProcessAsk builds a complete brief with and without explicit brief override", () => {
    const legacy = fromProcessAsk({
      workspaceId: "ws",
      sectorId: "sec_ops",
      processRunId: "prun_1",
      stepId: "carrier",
      attempt: 1,
      question: "Which carrier?",
      options: ["UPS", "FedEx"],
    });
    expect(legacy.payload?.brief).toMatchObject({
      question: "Which carrier?",
      options: [
        { choice: "UPS", label: "UPS" },
        { choice: "FedEx", label: "FedEx" },
      ],
      recommendation: null,
      evidence: [{ kind: "process_run", label: "Step carrier", refId: "prun_1" }],
    });

    const explicit = fromProcessAsk({
      workspaceId: "ws",
      sectorId: "sec_ops",
      processRunId: "prun_1",
      stepId: "carrier",
      attempt: 2,
      question: "Which carrier?",
      options: ["UPS", "FedEx"],
      brief: {
        whyNow: "SLA expires in 2 hours",
        ifIgnored: "Order misses Friday pickup",
        recommendation: "UPS",
        options: [
          { choice: "UPS", label: "UPS Express", consequence: "Arrives tomorrow", recommended: true },
          { choice: "FedEx", label: "FedEx Ground", consequence: "Arrives Monday" },
        ],
      },
    });
    expect(explicit.payload?.brief).toEqual({
      question: "Which carrier?",
      whyNow: "SLA expires in 2 hours",
      ifIgnored: "Order misses Friday pickup",
      recommendation: "UPS",
      options: [
        { choice: "UPS", label: "UPS Express", consequence: "Arrives tomorrow", recommended: true },
        { choice: "FedEx", label: "FedEx Ground", consequence: "Arrives Monday" },
      ],
      evidence: [{ kind: "process_run", label: "Step carrier", refId: "prun_1" }],
    });
  });

  test("fromWikiPromoteConflict never leaks conflicting page titles into brief text or evidence", () => {
    const projected = fromWikiPromoteConflict({
      workspaceId: "ws",
      sectorId: "sec_ops",
      pageId: "pg_open",
      pageTitle: "Refund Policy",
      version: 2,
      conflicts: [{ pageId: "pg_secret", title: "Executive Salaries", reason: "secret rule" }],
    });
    const brief = projected.payload?.brief as DecisionBrief;
    expect(brief).toMatchObject({
      question: "Refund Policy",
      recommendation: "revise",
      options: [
        { choice: "promote", label: "Promote anyway" },
        { choice: "revise", label: "Revise draft", recommended: true },
      ],
      evidence: [{ kind: "wiki_page", label: "Refund Policy", refId: "pg_open" }],
    });
    expect(JSON.stringify(brief)).not.toContain("Executive Salaries");
    expect(JSON.stringify(brief)).not.toContain("pg_secret");
    expect(JSON.stringify(brief)).not.toContain("secret rule");

    const promoted = fromWikiPromoteConflict({
      workspaceId: "ws",
      sectorId: "sec_ops",
      pageId: "pg_open",
      pageTitle: "Refund Policy",
      version: 2,
      conflicts: [],
      brief: { recommendation: "promote" },
    }).payload?.brief as DecisionBrief;
    expect(promoted.recommendation).toBe("promote");
    expect(promoted.options.filter((o) => o.recommended === true).map((o) => o.choice)).toEqual(["promote"]);

    const cleared = fromWikiPromoteConflict({
      workspaceId: "ws",
      sectorId: "sec_ops",
      pageId: "pg_open",
      pageTitle: "Refund Policy",
      version: 2,
      conflicts: [],
      brief: { recommendation: null },
    }).payload?.brief as DecisionBrief;
    expect(cleared.recommendation).toBeNull();
    expect(cleared.options.some((o) => o.recommended === true)).toBe(false);
  });

  test("fromPremiseChallenged, fromDeskHandoff, and fromApproval emit and override briefs", () => {
    const premise = fromPremiseChallenged({
      workspaceId: "ws",
      sectorId: "sec_ops",
      watcherId: "wat_1",
      pageId: "pg_1",
      title: "Shipping cutoff",
      observed: "Cutoff moved to 16:00",
      eventId: "evt_1",
      brief: { recommendation: "update_page" },
    });
    expect(premise.payload?.brief).toMatchObject({
      question: "Shipping cutoff",
      whyNow: "Cutoff moved to 16:00",
      recommendation: "update_page",
      options: [
        { choice: "update_page", label: "Update page" },
        { choice: "keep_page", label: "Keep page" },
      ],
      evidence: [
        { kind: "wiki_page", label: "Shipping cutoff", refId: "pg_1", excerpt: "Cutoff moved to 16:00" },
      ],
    });

    const handoff = fromDeskHandoff({
      workspaceId: "ws",
      sectorId: "sec_ops",
      bridgeId: "br_1",
      conversationId: "conv_1",
      reason: "Customer asked for manager",
      title: "VIP escalation",
    });
    expect(handoff.payload?.brief).toMatchObject({
      question: "VIP escalation",
      whyNow: "Customer asked for manager",
      recommendation: "taken",
      options: [{ choice: "taken", label: "Take over conversation", recommended: true }],
      evidence: [
        {
          kind: "desk_conversation",
          label: "Desk conversation",
          refId: "conv_1",
          excerpt: "Customer asked for manager",
        },
      ],
    });

    const approval = fromApproval(sampleApproval(), "prun_42", {
      ifIgnored: "Quarterly report waits until Monday",
    });
    expect(approval.payload?.brief).toMatchObject({
      question: "Send email",
      whyNow: "Send quarterly update to Acme",
      ifIgnored: "Quarterly report waits until Monday",
      options: [
        { choice: "approve", label: "Approve" },
        { choice: "reject", label: "Reject" },
      ],
      evidence: [
        { kind: "channel", label: "Channel", refId: "ch_1" },
        { kind: "process_run", label: "Process run", refId: "prun_42" },
      ],
    });
  });
});
