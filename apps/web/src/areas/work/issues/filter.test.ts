import { describe, expect, test } from "bun:test";
import type { Issue, IssueFilter, IssueFilterOp, IssueFilterRule } from "@vanr/contract";
import { completeFilter, matches, ruleCount, ruleMatches } from "./filter.ts";

const issue = (extra: Partial<Issue> = {}) =>
  ({
    id: "i",
    number: 1,
    title: "Checkout broke",
    status: "todo",
    columnId: "col_todo",
    priority: "high",
    assignee: { type: "person", id: "ana" },
    delegate: null,
    labels: ["bug", "Payments"],
    dueDate: "2026-11-03",
    blockedBy: [],
    fields: { pts: 5, client: "ACME Ltd", delivery: "2026-12-01", urgent: true, phase: "opt_b" },
    ...extra,
  }) as Issue;

describe("the issues' filter", () => {
  test("rules: a fixed key, a label, text without case, a number and a date", () => {
    const i = issue();
    expect(ruleMatches(i, { key: "status", op: "is", value: "todo" })).toBe(true);
    expect(ruleMatches(i, { key: "label", op: "is", value: "payments" })).toBe(true);
    expect(ruleMatches(i, { key: "label", op: "is_not", value: "bug" })).toBe(false);
    expect(ruleMatches(i, { key: "title", op: "contains", value: "BROK" })).toBe(true);
    expect(ruleMatches(i, { key: "field:pts", op: "gt", value: 3 })).toBe(true);
    expect(ruleMatches(i, { key: "field:pts", op: "lt", value: 3 })).toBe(false);
    expect(ruleMatches(i, { key: "due", op: "lt", value: "2026-11-10" })).toBe(true);
    expect(ruleMatches(i, { key: "field:delivery", op: "gt", value: "2026-11-30" })).toBe(true);
    expect(ruleMatches(i, { key: "field:urgent", op: "is", value: true })).toBe(true);
    expect(ruleMatches(i, { key: "field:phase", op: "is", value: "opt_b" })).toBe(true);
    // No value: empty holds, "is" doesn't and "is not" does.
    const bare = issue({ assignee: null, fields: {}, dueDate: null });
    expect(ruleMatches(bare, { key: "assignee", op: "empty" })).toBe(true);
    expect(ruleMatches(bare, { key: "field:pts", op: "is", value: 5 })).toBe(false);
    expect(ruleMatches(bare, { key: "field:pts", op: "is_not", value: 5 })).toBe(true);
    expect(ruleMatches(bare, { key: "due", op: "lt", value: "2030-01-01" })).toBe(false);
    // A kind that differs doesn't match by mistake ("5" text against the number 5).
    expect(ruleMatches(i, { key: "field:pts", op: "contains", value: "5" })).toBe(false);
    // A blocker still open blocks; a finished one doesn't.
    const open = { id: "b", number: 2, status: "in_progress", title: "B" } as const;
    expect(ruleMatches(issue({ blockedBy: [open] }), { key: "blocked", op: "is", value: true })).toBe(true);
    expect(
      ruleMatches(issue({ blockedBy: [{ ...open, status: "done" }] }), {
        key: "blocked",
        op: "is",
        value: true,
      }),
    ).toBe(false);
  });

  test("AND, OR and a group inside a group: (bug and high) or Beto's", () => {
    const filter: IssueFilter = {
      match: "any",
      rules: [
        {
          match: "all",
          rules: [
            { key: "label", op: "is", value: "bug" },
            { key: "priority", op: "is", value: "high" },
          ],
        },
        { key: "assignee", op: "is", value: "beto" },
      ],
    };
    expect(ruleCount(filter)).toBe(3);
    expect(matches(issue(), filter)).toBe(true);
    expect(matches(issue({ priority: "low" }), filter)).toBe(false);
    expect(matches(issue({ priority: "low", assignee: { type: "person", id: "beto" } }), filter)).toBe(true);
    expect(matches(issue(), { match: "all", rules: [] })).toBe(true);
    expect(matches(issue(), { match: "any", rules: [] })).toBe(true);
  });

  test("an empty OR group inside a filter holds for nothing; an empty filter is still no filter", () => {
    const done: IssueFilterRule = { key: "status", op: "is", value: "done" };
    const emptyOr: IssueFilter = { match: "any", rules: [] };
    expect(matches(issue(), { match: "any", rules: [done, emptyOr] })).toBe(false);
    expect(matches(issue({ status: "done" }), { match: "any", rules: [done, emptyOr] })).toBe(true);
    expect(matches(issue(), { match: "all", rules: [emptyOr] })).toBe(false);
    expect(matches(issue(), { match: "any", rules: [] })).toBe(true);
  });

  test("a rule still being filled in drops out, and a group left empty with it", () => {
    const filter: IssueFilter = {
      match: "any",
      rules: [
        { key: "label", op: "is", value: null },
        { key: "assignee", op: "empty" },
        { match: "all", rules: [{ key: "title", op: "contains", value: "" }] },
      ],
    };
    expect(completeFilter(filter)).toEqual({ match: "any", rules: [{ key: "assignee", op: "empty" }] });
  });

  test("fuzz: an OR of rules is the opposite of the AND of the rules negated (De Morgan)", () => {
    const flip: Record<IssueFilterOp, IssueFilterOp | null> = {
      is: "is_not",
      is_not: "is",
      empty: "not_empty",
      not_empty: "empty",
      contains: null,
      lt: null,
      gt: null,
    };
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const pick = <T>(items: readonly T[]) => items[rand(items.length)] as T;
    const keys = ["status", "priority", "label", "assignee", "field:pts", "field:phase"] as const;
    const values: Record<(typeof keys)[number], (string | number)[]> = {
      status: ["todo", "done"],
      priority: ["high", "low", "none"],
      label: ["bug", "idea", "payments"],
      assignee: ["ana", "beto"],
      "field:pts": [5, 8],
      "field:phase": ["opt_a", "opt_b"],
    };
    const ops = ["is", "is_not", "empty", "not_empty"] as const;
    for (let round = 0; round < 500; round++) {
      const i = issue({
        status: pick(["todo", "done"] as const),
        priority: pick(["high", "low", "none"] as const),
        labels: ["bug", "idea"].filter(() => rand(2) === 0),
        assignee: rand(3) === 0 ? null : { type: "person", id: pick(["ana", "beto"]) },
        fields: rand(2) === 0 ? {} : { pts: pick([5, 8]), phase: pick(["opt_a", "opt_b"]) },
      });
      const rules: IssueFilterRule[] = Array.from({ length: 1 + rand(4) }, () => {
        const key = pick(keys);
        return { key, op: pick(ops), value: pick(values[key]) };
      });
      const negated = rules.map((rule) => ({ ...rule, op: flip[rule.op] as IssueFilterOp }));
      expect(matches(i, { match: "any", rules })).toBe(!matches(i, { match: "all", rules: negated }));
      for (const rule of rules)
        expect(matches(i, { match: "all", rules: [rule] })).toBe(ruleMatches(i, rule));
    }
  });
});
