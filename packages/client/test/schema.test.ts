// The validators: they accept exactly what the contract describes, strip what it doesn't, say where a value
// went wrong, and the generated file is what the generator makes from today's contract.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DEFAULT_MCP_SCOPES } from "@vanr/contract";
import { CONTRACT_DIR, generate, OUTPUT } from "../scripts/gen-schemas.ts";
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
