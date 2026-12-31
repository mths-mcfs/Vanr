import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MCP_SCOPES } from "@vanr/contract";
import { CONTRACT_DIR, exportedTypes, generate, OUTPUT } from "../scripts/gen-schemas.ts";
import { integrations } from "../src/api/integrations.ts";
import * as C from "../src/contract-schemas.ts";
import * as s from "../src/schema.ts";

describe("combinators", () => {
  test("object keeps declared keys only and leaves absent optional keys out", () => {
    const schema = s.object({ a: s.string, b: s.optional(s.number) });
    expect(s.parse(schema, { a: "x", extra: 1 })).toEqual({ a: "x" });
    expect(Object.keys(s.parse(schema, { a: "x" }))).toEqual(["a"]);
  });

  test("an index signature keeps the other keys, checked by the rest schema", () => {
    const schema = s.object({ a: s.number }, s.number);
    expect(s.parse(schema, { a: 0, n: 1 })).toEqual({ a: 0, n: 1 });
    expect(schema.check({ a: 0, n: "1" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.n", expected: "number" },
    });
  });

  test("the failure names the deepest path", () => {
    const schema = s.object({ list: s.array(s.object({ id: s.string })) });
    const r = schema.check({ list: [{ id: "1" }, { id: 2 }] }, "$");
    expect(r).toEqual({ ok: false, issue: { path: "$.list[1].id", expected: "string" } });
  });

  test("numbers must be finite; literals must be in the set", () => {
    expect(s.number.check(Number.NaN, "$").ok).toBe(false);
    expect(s.number.check(Number.POSITIVE_INFINITY, "$").ok).toBe(false);
    expect(s.literal("a", "b").check("c", "$").ok).toBe(false);
  });

  test("a closed-key map drops keys it doesn't know instead of failing", () => {
    const schema = s.partialRecord(s.literal("a", "b"), s.boolean);
    expect(s.parse(schema, { a: true, z: false })).toEqual({ a: true });
  });

  test("a union tells which member got furthest", () => {
    const schema = s.union(
      s.object({ kind: s.literal("x"), n: s.number }),
      s.object({ kind: s.literal("y") }),
    );
    expect(schema.check({ kind: "x", n: "1" }, "$")).toEqual({
      ok: false,
      issue: { path: "$.n", expected: "number" },
    });
  });

  test("tuples check length and each slot", () => {
    const schema = s.tuple(s.number, s.number);
    expect(s.parse(schema, [1, 2])).toEqual([1, 2]);
    expect(schema.check([1], "$").ok).toBe(false);
  });
});

describe("contract schemas", () => {
  test("the generated file matches the contract today", () => {
    expect(readFileSync(OUTPUT, "utf8")).toBe(generate(CONTRACT_DIR));
  });

  test("a recursive or forward reference resolves", () => {
    const pin = {
      channelId: "ch_1",
      pinnedAt: "2026-11-02T09:00:00.000Z",
      pinnedBy: { id: "user_ada", type: "person" },
    };
    // MessagePin refers to Message, which refers to types the generated file declares after it.
    expect(C.MessagePin.check(pin, "$")).toEqual({
      ok: false,
      issue: { path: "$.message", expected: "object" },
    });
  });

  test("a domain event keeps its workspace, which routes an event with no sector", () => {
    const event = {
      id: "evt_1",
      actor: null,
      occurredAt: "2026-12-07T09:00:00.000Z",
      payload: { rowId: "row_1" },
      sectorId: null,
      source: null,
      subjectId: "row_1",
      subjectKind: "row",
      type: "base.row_updated",
      untrusted: false,
      workspaceId: "w1",
    };
    expect(s.parse(C.DomainEvent, event)).toEqual(event);
    const { workspaceId: _, ...noWorkspace } = event;
    expect(C.DomainEvent.check(noWorkspace, "$")).toEqual({
      ok: false,
      issue: { path: "$.workspaceId", expected: "string" },
    });
  });

  test("a file's content is a union discriminated by kind", () => {
    expect(s.parse(C.FileContent, { kind: "diagram", mermaid: "graph TD" })).toEqual({
      kind: "diagram",
      mermaid: "graph TD",
    });
    expect(C.FileContent.check({ kind: "diagram" }, "$").ok).toBe(false);
  });

  test("MCP token wire decoders default missing scopes for rolling-upgrade compatibility", () => {
    const listReply = integrations.listMcpTokens.reply;
    const createReply = integrations.createMcpToken.reply;
    if (listReply.kind !== "json" || createReply.kind !== "json") throw new Error("expected json replies");
    const legacy = {
      id: "mcpt_legacy",
      name: "Old token",
      hint: "1234",
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2027-01-30T00:00:00.000Z",
      lastUsedAt: null,
    };
    expect(s.parse(listReply.schema, [legacy])).toEqual([{ ...legacy, scopes: [...DEFAULT_MCP_SCOPES] }]);
    expect(s.parse(createReply.schema, { ...legacy, token: "example-a" })).toEqual({
      ...legacy,
      scopes: [...DEFAULT_MCP_SCOPES],
      token: "example-a",
    });
    expect(
      s.parse(createReply.schema, {
        ...legacy,
        scopes: ["bases", "calendar"],
        token: "example-b",
      }),
    ).toEqual({
      ...legacy,
      scopes: ["bases", "calendar"],
      token: "example-b",
    });
    expect(listReply.schema.check([{ ...legacy, scopes: ["unknown"] }], "$").ok).toBe(false);
  });

  test("project-management contract extensions accept legacy payloads and preserve new fields", () => {
    const legacyIssue = {
      id: "iss_1",
      assignee: null,
      blockedBy: [],
      blocks: [],
      boardPosition: 0,
      channelId: null,
      columnId: "col_1",
      createdAt: "2026-12-01T00:00:00.000Z",
      createdBy: { id: "u1", type: "person" as const },
      criteria: [],
      debates: [],
      delegate: null,
      delegation: null,
      description: "",
      dueDate: "2026-12-10",
      fields: {},
      files: [],
      labels: [],
      number: 1,
      parent: null,
      priority: "high" as const,
      pullRequests: [],
      session: null,
      sessionCapUsd: null,
      source: null,
      status: "todo" as const,
      subIssues: [],
      title: "Ship",
      triage: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
      work: null,
    };
    expect(s.parse(C.Issue, legacyIssue)).toEqual(legacyIssue);
    const enrichedIssue = {
      ...legacyIssue,
      archivedAt: null,
      completedAt: null,
      delegatedSectorId: "sec_1",
      projectId: "prj_1",
      startDate: "2026-12-02",
      subtaskPosition: 2,
    };
    expect(s.parse(C.Issue, enrichedIssue)).toEqual(enrichedIssue);
    expect(s.parse(C.Issue, { ...legacyIssue, subtaskPosition: null })).toEqual({
      ...legacyIssue,
      subtaskPosition: null,
    });
    expect(C.IssuePatch.check({ subtaskPosition: null }, "$")).toEqual({
      ok: true,
      value: { subtaskPosition: null },
    });
    expect(C.IssueInput.check({ title: "Sub", subtaskPosition: null }, "$")).toEqual({
      ok: true,
      value: { title: "Sub", subtaskPosition: null },
    });

    const legacyDue = {
      assignee: null,
      date: "2026-12-10",
      delegate: null,
      issueId: "iss_1",
      number: 1,
      title: "Ship",
    };
    const enrichedDue = {
      ...legacyDue,
      priority: "high" as const,
      projectId: "prj_1",
      startDate: "2026-12-02",
    };
    const range = {
      busy: [],
      dueItems: [legacyDue, enrichedDue],
      eventRoutines: [],
      events: [],
      proposals: [],
      routines: [],
      sessions: [],
    };
    expect(s.parse(C.CalendarRange, range).dueItems).toEqual([legacyDue, enrichedDue]);

    const comment = {
      id: "iac_1",
      attachments: [],
      author: { id: "u1", type: "person" as const },
      auto: false,
      createdAt: "2026-12-01T00:00:00.000Z",
      event: null,
      kind: "comment" as const,
      pageRefs: [{ pageId: "pg_1", slug: "spec", title: "Spec" }],
      text: "Check spec",
      textKey: null,
      textVars: null,
    };
    expect(s.parse(C.IssueActivity, comment)).toEqual(comment);
  });

  test("Wave 0 shared contracts validate trust, inference, browser profiles, processes and decisions", () => {
    const provenance = {
      trust: "untrusted" as const,
      originKind: "desk" as const,
      originRef: "conv_1",
      reason: "customer_input",
      markedAt: "2026-12-30T10:00:00.000Z",
      promotion: null,
    };
    expect(s.parse(C.TrustProvenance, provenance)).toEqual(provenance);
    expect(C.TrustProvenance.check({ trust: "invalid" }, "$").ok).toBe(false);

    const sectorActor = {
      sectorId: "sec_1",
      publishedByUserId: "u_1",
      processId: "proc_1",
      version: 2,
    };
    expect(s.parse(C.SectorServiceActor, sectorActor)).toEqual(sectorActor);
    expect(s.parse(C.ProcessActorRef, { id: "sec_1", type: "sector" })).toEqual({
      id: "sec_1",
      type: "sector",
    });

    const route = {
      purpose: "process" as const,
      sectorId: "sec_1",
      allowPaidFallback: false,
      lanes: [
        {
          kind: "harness" as const,
          priority: 1,
          accountId: "acc_1",
          executor: "codex" as const,
          mode: "harness_managed_loop" as const,
          model: "openai/gpt-5.4",
          effort: "high" as const,
        },
      ],
    };
    expect(s.parse(C.AiRoute, route)).toEqual(route);
    expect(C.InferenceFailureClass.check("refused", "$").ok).toBe(true);
    expect(C.InferenceFailureClass.check("transient", "$").ok).toBe(false);

    const interventionPayload = {
      interventionId: "int_1",
      profileId: "prof_1",
      leaseId: "lease_1",
      generation: 3,
      runnerId: "run_1",
      kind: "login" as const,
      instructions: "Sign in to portal",
      url: "https://portal.internal.test",
      pageFingerprint: "sha256:abc",
      processRunId: "pr_1",
      stepId: "step_browser",
      effectClass: "K3" as const,
      actionLabel: "Submit invoice",
    };
    expect(s.parse(C.BrowserInterventionDecisionPayload, interventionPayload)).toEqual(interventionPayload);

    const customerReturn = {
      kind: "reply" as const,
      text: { fromStep: "draft_reply", path: "body", default: "Received" },
    };
    expect(s.parse(C.ProcessCustomerReturn, customerReturn)).toEqual(customerReturn);

    const deliverable = {
      key: "summary_doc",
      title: "Customer Summary",
      kind: "wiki_page" as const,
      destinationId: "folder_sales",
      required: true,
    };
    expect(s.parse(C.ProcessDeliverableDecl, deliverable)).toEqual(deliverable);

    const brief = {
      question: "Approve invoice payment?",
      whyNow: "Due in 2 hours",
      recommendation: "Approve after confirming PO match",
      options: [{ choice: "approve", label: "Approve", consequence: "Releases funds", recommended: true }],
      evidence: [{ kind: "base_row", label: "PO #42", refId: "row_42" }],
      ifIgnored: "Vendor shipment pauses automatically",
    };
    expect(s.parse(C.DecisionBrief, brief)).toEqual(brief);

    const summary = {
      total: 4,
      overdue: 1,
      groupCount: 2,
      byKind: { action_approval: 3, desk_handoff: 1 },
      bySector: [{ sectorId: "sec_1", count: 4 }],
      updatedAt: "2026-12-30T10:00:00.000Z",
    };
    expect(s.parse(C.ActionableDecisionsSummary, summary)).toEqual(summary);
  });

  test("ValueBinding enforces mutually exclusive input vs step sources", () => {
    expect(s.parse(C.ValueBinding, { fromInput: "customer" })).toEqual({ fromInput: "customer" });
    expect(s.parse(C.ValueBinding, { fromInput: "customer", default: "fallback" })).toEqual({
      fromInput: "customer",
      default: "fallback",
    });
    expect(s.parse(C.ValueBinding, { fromStep: "draft", path: "body" })).toEqual({
      fromStep: "draft",
      path: "body",
    });
    expect(C.ValueBinding.check({ fromInput: "customer", fromStep: "draft", path: "body" }, "$").ok).toBe(
      false,
    );
    expect(C.ValueBinding.check({ fromInput: "customer", path: "body" }, "$").ok).toBe(false);
    expect(C.ValueBinding.check({ fromStep: "draft" }, "$").ok).toBe(false);
  });

  test("exportedTypes handles nested barrels, cycles, aliases, and star re-exported declarations", () => {
    const dir = mkdtempSync(join(tmpdir(), "vanr-exported-types-"));
    try {
      mkdirSync(join(dir, "nested"));
      writeFileSync(
        join(dir, "index.ts"),
        'export type * from "./nested/barrel.ts";\nexport * from "./a.ts";\n',
      );
      writeFileSync(join(dir, "nested", "barrel.ts"), 'export type * from "../leaf.ts";\n');
      writeFileSync(
        join(dir, "leaf.ts"),
        "export interface LeafInterface { id: string; }\nexport type LeafAlias = string;\nexport type { InternalA, InternalB as AliasedB };\n",
      );
      writeFileSync(join(dir, "a.ts"), 'export * from "./b.ts";\nexport interface CycleA { a: string; }\n');
      writeFileSync(join(dir, "b.ts"), 'export * from "./a.ts";\nexport type CycleB = number;\n');
      const found = exportedTypes(dir);
      expect([...found].sort()).toEqual([
        "AliasedB",
        "CycleA",
        "CycleB",
        "InternalA",
        "LeafAlias",
        "LeafInterface",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("keys from outside", () => {
  const tricky = '{"__proto__":{"injected":true},"constructor":"c","toString":"t","plain":1}';
  const row = (props: unknown) => ({
    id: "r",
    computed: {},
    createdAt: "x",
    createdBy: { id: "p", type: "person" },
    databaseId: "d",
    editedAt: "x",
    editedBy: { id: "p", type: "person" },
    hasBody: false,
    position: "x",
    props,
    tableId: "t",
    version: 1,
  });

  test("a map keeps __proto__, constructor and toString as its own keys and its prototype stays put", () => {
    const out = s.parse(s.record(s.unknown), JSON.parse(tricky));
    expect(Object.keys(out)).toEqual(["__proto__", "constructor", "toString", "plain"]);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect((out as { injected?: unknown }).injected).toBeUndefined();
  });

  test("a contract map (BaseRow.props) does the same", () => {
    const out = s.parse(C.BaseRow, row(JSON.parse(tricky)));
    expect(Object.hasOwn(out.props, "__proto__")).toBe(true);
    expect((out.props as { injected?: unknown }).injected).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(out.props, "toString")?.value).toBe("t");
  });

  test("merged objects (BaseRowDetail) and index signatures (MessageMeta) keep them too", () => {
    const detail = s.parse(C.BaseRow, row(JSON.parse(tricky)));
    expect(Object.hasOwn(detail.props, "constructor")).toBe(true);
    const meta = s.parse(C.MessageMeta, JSON.parse('{"toString":"x","__proto__":{"injected":true}}'));
    expect(Object.keys(meta)).toEqual(["toString", "__proto__"]);
    expect(Object.getPrototypeOf(meta)).toBe(Object.prototype);
  });

  test("a declared field is never read from Object.prototype", () => {
    const schema = s.object({ toString: s.optional(s.string) });
    expect(Object.keys(s.parse(schema, {}))).toEqual([]);
  });
});
