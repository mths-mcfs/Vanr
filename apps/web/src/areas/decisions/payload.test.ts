import { describe, expect, test } from "bun:test";
import { diffLines, diffStats } from "./diff.ts";
import { seedItems } from "./fixtures.ts";
import {
  answerFits,
  batchCompatibilityKey,
  batchIneligibleReason,
  captureProblem,
  DECISION_KINDS,
  isDeskEffectApprovalItem,
  readBrief,
  readPayload,
  resolveBody,
} from "./payload.ts";

describe("reading an item's payload", () => {
  test("every kind of the contract has its view, and the seed has one item of each", () => {
    const kinds = seedItems().map((item) => readPayload(item).kind);
    expect([...kinds].sort()).toEqual([...DECISION_KINDS].sort());
  });

  test("a process question keeps its options and whether it takes a free answer", () => {
    const view = readPayload({
      kind: "process_ask",
      payload: { stepId: "s", attempt: 2, options: ["A", "", 3, "B"], allowFreeText: "yes" },
    });
    expect(view).toEqual({
      kind: "process_ask",
      stepId: "s",
      attempt: 2,
      options: ["A", "B"],
      allowFreeText: false,
    });
  });

  test("junk in a payload reads as nothing instead of breaking the page", () => {
    expect(readPayload({ kind: "knowledge_gap", payload: { gap: "other", channelId: 4 } })).toEqual({
      kind: "knowledge_gap",
      gap: null,
      channelId: null,
    });
    expect(
      readPayload({ kind: "wiki_promote_conflict", payload: { conflicts: [null, { title: "x" }] } }),
    ).toEqual({
      kind: "wiki_promote_conflict",
      version: null,
      conflicts: [],
    });
  });
});

describe("an answer", () => {
  const ask = (allowFreeText: boolean) =>
    readPayload({ kind: "process_ask", payload: { options: ["Matte", "Gloss"], allowFreeText } });

  test("a question with options takes one of them, unless it also takes a free answer", () => {
    expect(answerFits(ask(false), "Gloss")).toBe(true);
    expect(answerFits(ask(false), "Linen")).toBe(false);
    expect(answerFits(ask(true), "Linen")).toBe(true);
  });

  test("a desk effect approval reads preview details and accepts only approve or reject", () => {
    const item = {
      kind: "desk_handoff" as const,
      subjectKind: "desk_conversation",
      payload: {
        tool: "desk.send_message",
        payloadHash: "abc123",
        bridgeId: "br_1",
        destination: "desk:br_1:e1:chat",
        reason: "rule_of_two",
        preview: { title: "Send desk message", body: "Hello customer", recipients: ["5511900000001"] },
      },
    };
    expect(isDeskEffectApprovalItem(item)).toBe(true);
    expect(isDeskEffectApprovalItem({ ...item, payload: { bridgeId: "br_1" } })).toBe(false);
    const view = readPayload(item);
    expect(view).toEqual({
      kind: "desk_handoff",
      bridgeId: "br_1",
      effectApproval: {
        payloadHash: "abc123",
        destination: "desk:br_1:e1:chat",
        reason: "rule_of_two",
        previewBody: "Hello customer",
        body: "Hello customer",
        attachments: [],
        recipients: ["5511900000001"],
      },
    });
    expect(answerFits(view, "approve")).toBe(true);
    expect(answerFits(view, "reject")).toBe(true);
    expect(answerFits(view, "taken")).toBe(false);
    expect(answerFits(view, "free answer")).toBe(false);
  });

  test("a desk effect approval keeps full body over 600 chars and parses attachments", () => {
    const longBody = `${"A".repeat(690)}END-MARKER`;
    const view = readPayload({
      kind: "desk_handoff",
      payload: {
        tool: "desk.send_message",
        payloadHash: "hash_long",
        bridgeId: "br_1",
        destination: "desk:br_1:e1:chat",
        reason: "rule_of_two",
        body: longBody,
        attachments: [
          {
            kind: "file",
            name: "contract.pdf",
            mimeType: "application/pdf",
            size: 4096,
            url: "https://files.example/contract.pdf",
          },
          null,
          { name: "missing-kind" },
        ],
        preview: { title: "Send desk message", body: longBody, recipients: ["5511900000001"] },
      },
    });
    expect(view).toEqual({
      kind: "desk_handoff",
      bridgeId: "br_1",
      effectApproval: {
        payloadHash: "hash_long",
        destination: "desk:br_1:e1:chat",
        reason: "rule_of_two",
        previewBody: longBody,
        body: longBody,
        attachments: [
          {
            kind: "file",
            name: "contract.pdf",
            mimeType: "application/pdf",
            url: "https://files.example/contract.pdf",
            size: 4096,
          },
        ],
        recipients: ["5511900000001"],
      },
    });
  });

  test("is never empty nor longer than the server takes", () => {
    const gap = readPayload({ kind: "knowledge_gap", payload: {} });
    expect(answerFits(gap, "   ")).toBe(false);
    expect(answerFits(gap, "x".repeat(200))).toBe(true);
    expect(answerFits(gap, "x".repeat(201))).toBe(false);
  });
});

describe("the body of a resolution", () => {
  test("deciding once sends the answer, the note and nothing else", () => {
    expect(
      resolveBody({ choice: " Refund ", note: "  ", payloadHash: null, precedent: null, wiki: null }),
    ).toEqual({
      choice: "Refund",
    });
  });

  test("an approval carries the hash of the effect the person saw", () => {
    expect(
      resolveBody({ choice: "approve", note: "ok", payloadHash: "hash_1", precedent: null, wiki: null }),
    ).toEqual({ choice: "approve", note: "ok", payloadHash: "hash_1" });
  });

  test("a precedent and a page go together with the decision", () => {
    expect(
      resolveBody({
        choice: "Refund",
        note: "",
        payloadHash: null,
        precedent: { text: " Refund misprints. ", kind: "lesson", path: " ", scope: "process" },
        wiki: { pageId: "refunds", title: " Refunds ", body: "Body", docKind: "policy", version: 4 },
      }),
    ).toEqual({
      choice: "Refund",
      precedent: { text: "Refund misprints.", kind: "lesson", path: null, scope: "process" },
      wiki: { pageId: "refunds", title: "Refunds", body: "Body", docKind: "policy", version: 4 },
    });
  });

  test("a new page sends no version", () => {
    const body = resolveBody({
      choice: "x",
      note: "",
      payloadHash: null,
      precedent: null,
      wiki: { pageId: null, title: "New", body: "", docKind: "doc", version: 3 },
    });
    expect(body.wiki).toEqual({ pageId: null, title: "New", body: "", docKind: "doc" });
  });

  test("what is missing before a precedent or a page can go", () => {
    const wiki = { pageId: null, title: "T", body: "", docKind: "doc" as const, version: null };
    const precedent = { text: "Rule", kind: "decision" as const, path: "", scope: "sector" as const };
    expect(captureProblem(null, null)).toBe(null);
    expect(captureProblem({ ...precedent, text: " " }, null)).toBe("precedent");
    expect(captureProblem(precedent, { ...wiki, title: "" })).toBe("wikiTitle");
    expect(captureProblem(precedent, { ...wiki, pageId: "" })).toBe("wikiPage");
    expect(captureProblem(precedent, wiki)).toBe(null);
  });
});

describe("the wiki diff", () => {
  test("keeps what stays and marks what is added and removed", () => {
    const lines = diffLines("a\nb\nc", "a\nB\nc\nd");
    expect(lines).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "B" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ]);
    expect(diffStats(lines)).toEqual({ added: 2, removed: 1 });
  });

  test("a new page is all added, and the same text has no changes", () => {
    expect(diffLines("", "one\ntwo")).toEqual([
      { kind: "add", text: "one" },
      { kind: "add", text: "two" },
    ]);
    expect(diffStats(diffLines("x\r\ny", "x\ny"))).toEqual({ added: 0, removed: 0 });
  });

  test("a text too big for the table reads as replaced whole", () => {
    const before = Array.from({ length: 2100 }, (_, i) => `a${i}`).join("\n");
    const after = Array.from({ length: 2100 }, (_, i) => `b${i}`).join("\n");
    expect(diffStats(diffLines(before, after))).toEqual({ added: 2100, removed: 2100 });
  });
});

describe("batch eligibility and compatibility", () => {
  test("blocks process_ask with payloadHash and distinguishes step checks from free-text items", () => {
    expect(
      batchIneligibleReason({
        kind: "process_ask",
        subjectKind: "process_step",
        effect: "K2",
        payload: { options: ["approve", "reject"], allowFreeText: false, payloadHash: "hash_1" },
      }),
    ).toBe("approval_hash_required");

    const gapKey = batchCompatibilityKey(
      { kind: "knowledge_gap", sectorId: "sec_1", subjectKind: null, payload: {} },
      false,
    );
    const gapStepKey = batchCompatibilityKey(
      { kind: "knowledge_gap", sectorId: "sec_1", subjectKind: "process_step", payload: {} },
      false,
    );
    const debateKey = batchCompatibilityKey(
      { kind: "cross_sector_debate", sectorId: "sec_1", subjectKind: "debate", payload: {} },
      false,
    );
    const debateStepKey = batchCompatibilityKey(
      { kind: "cross_sector_debate", sectorId: "sec_1", subjectKind: "process_step", payload: {} },
      false,
    );
    expect(gapKey).not.toBe(gapStepKey);
    expect(debateKey).not.toBe(debateStepKey);
  });
});

describe("decision brief parsing and legacy fallback", () => {
  test("reads structured brief from payload and ignores empty or malformed entries", () => {
    const brief = readBrief({
      title: "Approve discount",
      payload: {
        brief: {
          question: "Approve 25% discount?",
          whyNow: "Deal closes today.",
          ifIgnored: "Quote expires.",
          recommendation: "approve",
          options: [
            { choice: "approve", label: "Approve", consequence: "Books revenue.", recommended: true },
            { choice: "", label: "Invalid" },
          ],
          evidence: [
            { kind: "wiki_page", label: "Pricing", refId: "pg_1", excerpt: "Max 20%" },
            { kind: "broken" },
          ],
        },
      },
    });
    expect(brief).toEqual({
      question: "Approve 25% discount?",
      whyNow: "Deal closes today.",
      ifIgnored: "Quote expires.",
      recommendation: "approve",
      options: [{ choice: "approve", label: "Approve", consequence: "Books revenue.", recommended: true }],
      evidence: [{ kind: "wiki_page", label: "Pricing", refId: "pg_1", excerpt: "Max 20%" }],
    });
  });

  test("returns null cleanly for legacy items without payload.brief or with empty brief", () => {
    expect(readBrief({ title: "Pick finish", payload: { options: ["Matte", "Gloss"] } })).toBeNull();
    expect(readBrief({ title: "Empty", payload: { brief: { question: "Q" } } })).toBeNull();
  });
});
