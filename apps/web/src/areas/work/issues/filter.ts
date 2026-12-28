import type {
  Issue,
  IssueField,
  IssueFieldValue,
  IssueFilter,
  IssueFilterKey,
  IssueFilterOp,
  IssueFilterRule,
} from "@vanr/contract";

export const isBlocked = (issue: Issue) =>
  issue.blockedBy.some((blocker) => blocker.status !== "done" && blocker.status !== "canceled");

export const EMPTY_FILTER: IssueFilter = { match: "all", rules: [] };

export const FILTER_MAX_RULES = 30;

export const isGroup = (rule: IssueFilterRule | IssueFilter): rule is IssueFilter => "match" in rule;

export const ruleCount = (filter: IssueFilter): number =>
  filter.rules.reduce((count, rule) => count + (isGroup(rule) ? ruleCount(rule) : 1), 0);

function valuesOf(issue: Issue, key: IssueFilterKey): IssueFieldValue[] {
  switch (key) {
    case "status":
      return [issue.status];
    case "column":
      return [issue.columnId];
    case "priority":
      return [issue.priority];
    case "assignee":
      return issue.assignee === null ? [] : [issue.assignee.id];
    case "delegate":
      return issue.delegate === null ? [] : [issue.delegate.id];
    case "label":
      return issue.labels;
    case "due":
      return issue.dueDate === null ? [] : [issue.dueDate];
    case "blocked":
      return [isBlocked(issue)];
    case "title":
      return [issue.title];
    default: {
      const value = issue.fields[key.slice("field:".length)];
      return value === undefined ? [] : [value];
    }
  }
}

const norm = (value: IssueFieldValue | null | undefined) =>
  typeof value === "string" ? value.normalize("NFC").toLocaleLowerCase() : value;

function compare(a: IssueFieldValue, b: IssueFieldValue): number | null {
  if (typeof a === "number" && typeof b === "number") return a - b;
  // YYYY-MM-DD dates compare as text.
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return null;
}

export function ruleMatches(issue: Issue, rule: IssueFilterRule): boolean {
  const have = valuesOf(issue, rule.key);
  const want = rule.value ?? null;
  switch (rule.op) {
    case "empty":
      return have.length === 0 || have.every((value) => value === "" || value === false);
    case "not_empty":
      return have.some((value) => value !== "" && value !== false);
    case "is":
      return want !== null && have.some((value) => norm(value) === norm(want));
    case "is_not":
      return want === null || !have.some((value) => norm(value) === norm(want));
    case "contains": {
      const part = norm(want);
      return (
        typeof part === "string" &&
        have.some((value) => typeof value === "string" && String(norm(value)).includes(part))
      );
    }
    case "lt":
    case "gt":
      if (want === null) return false;
      return have.some((value) => {
        const order = compare(value, want);
        return order !== null && (rule.op === "lt" ? order < 0 : order > 0);
      });
  }
}

function groupMatches(issue: Issue, group: IssueFilter): boolean {
  const holds = (rule: IssueFilterRule | IssueFilter) =>
    isGroup(rule) ? groupMatches(issue, rule) : ruleMatches(issue, rule);
  return group.match === "all" ? group.rules.every(holds) : group.rules.some(holds);
}

export function matches(issue: Issue, filter: IssueFilter): boolean {
  return filter.rules.length === 0 || groupMatches(issue, filter);
}

export function completeFilter(filter: IssueFilter): IssueFilter {
  return {
    match: filter.match,
    rules: filter.rules.flatMap((rule): (IssueFilterRule | IssueFilter)[] => {
      if (isGroup(rule)) {
        const group = completeFilter(rule);
        return group.rules.length > 0 ? [group] : [];
      }
      const filled = rule.value !== null && rule.value !== undefined && rule.value !== "";
      return noValue(rule.op) || filled ? [rule] : [];
    }),
  };
}

export type ValueKind =
  | "stage"
  | "column"
  | "priority"
  | "person"
  | "agent"
  | "text"
  | "date"
  | "number"
  | "bool"
  | "select"
  | "url";

export const FIXED_KEYS = [
  "status",
  "column",
  "priority",
  "assignee",
  "delegate",
  "label",
  "due",
  "blocked",
  "title",
] as const;

export function valueKindOf(key: IssueFilterKey, fields: readonly IssueField[]): ValueKind {
  switch (key) {
    case "status":
      return "stage";
    case "column":
      return "column";
    case "priority":
      return "priority";
    case "assignee":
      return "person";
    case "delegate":
      return "agent";
    case "label":
    case "title":
      return "text";
    case "due":
      return "date";
    case "blocked":
      return "bool";
    default:
      switch (fields.find((field) => `field:${field.id}` === key)?.kind) {
        case "number":
          return "number";
        case "date":
          return "date";
        case "checkbox":
          return "bool";
        case "select":
          return "select";
        case "person":
          return "person";
        case "url":
          return "url";
        default:
          return "text";
      }
  }
}

export function opsFor(kind: ValueKind): IssueFilterOp[] {
  switch (kind) {
    case "text":
    case "url":
      return ["contains", "is", "is_not", "empty", "not_empty"];
    case "date":
    case "number":
      return ["is", "lt", "gt", "empty", "not_empty"];
    case "bool":
      return ["is"];
    default:
      return ["is", "is_not", "empty", "not_empty"];
  }
}

export const noValue = (op: IssueFilterOp) => op === "empty" || op === "not_empty";
