// What a process step's Business CI gap and `debate_check` objection put in the queue: an item of the step, one
// per attempt, that names the process so the queue links to the run instead of a debate page.
import { describe, expect, test } from "bun:test";
import { fromCrossSectorDebate, fromKnowledgeGap } from "./projectors";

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
      },
    });
    expect(of(2).dedupeKey).toBe("debate:prun_1:check:2");
  });

  test("a debate of its own keeps its subject and key", () => {
    expect(
      fromCrossSectorDebate({
        workspaceId: "ws",
        sectorId: null,
        debateId: "deb_1",
        question: "Q",
        synthesis: "S",
        objection: "O",
        sectors: [],
      }),
    ).toMatchObject({
      subjectKind: "debate",
      subjectId: "deb_1",
      dedupeKey: "debate:deb_1",
      processRunId: null,
    });
  });

  test("a step's gap is keyed per attempt; an agent call's keeps its key", () => {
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
      payload: { gap: "gap_criterion", processId: "prc_1", attempt: 3 },
    });
    const call = fromKnowledgeGap({
      workspaceId: "ws",
      sectorId: "sec_ops",
      gap: "gap_evidence",
      question: "Q",
      channelId: "ch_1",
      subjectKind: "agent_call",
      subjectId: "run_1:abc",
    });
    expect(call.dedupeKey).toBe("gap:agent_call:run_1:abc");
    expect(call.payload).toEqual({ gap: "gap_evidence", channelId: "ch_1" });
  });
});
