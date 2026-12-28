import { type ProcessSpec, processSpecSchema } from "@vanr/engine/process-spec";
import { issuesOf, type ProcessSpecIssue } from "./spec.ts";

export type JsonSyntaxError = { kind: "end" | "unexpected" | "trailing"; at: number; char: string };
type Span = { from: number; to: number };
type Path = readonly (string | number)[];

export function locateJson(
  text: string,
): { ok: true; spans: Map<string, Span> } | { ok: false; error: JsonSyntaxError } {
  const spans = new Map<string, Span>();
  let at = 0;
  const fail = (kind: JsonSyntaxError["kind"]): never => {
    throw { kind, at, char: text[at] ?? "" } satisfies JsonSyntaxError;
  };
  const space = () => {
    while (at < text.length && " \t\n\r".includes(text[at] ?? "")) at++;
  };
  const expect = (char: string) => {
    if (at >= text.length) fail("end");
    if (text[at] !== char) fail("unexpected");
    at++;
  };
  const string = () => {
    expect('"');
    while (at < text.length && text[at] !== '"') {
      const char = text[at] ?? "";
      if (char < " ") fail("unexpected");
      if (char === "\\") {
        at++;
        const escaped = text[at] ?? "";
        if (escaped === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(at + 1, at + 5))) fail("unexpected");
          at += 4;
        } else if (!'"\\/bfnrt'.includes(escaped) || escaped === "")
          fail(at >= text.length ? "end" : "unexpected");
      }
      at++;
    }
    expect('"');
  };
  const literal = (word: string) => {
    for (const char of word) {
      if (at >= text.length) fail("end");
      if (text[at] !== char) fail("unexpected");
      at++;
    }
  };
  const number = () => {
    const match = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(at));
    if (match === null || match[0] === "" || match[0] === "-") fail(at >= text.length ? "end" : "unexpected");
    at += match?.[0].length ?? 0;
  };
  const value = (path: Path, depth: number) => {
    space();
    if (at >= text.length) fail("end");
    if (depth > 64) fail("unexpected");
    const from = at;
    const char = text[at];
    if (char === "{") {
      at++;
      space();
      if (text[at] === "}") at++;
      else
        for (;;) {
          space();
          const keyAt = at;
          string();
          const key = JSON.parse(text.slice(keyAt, at)) as string;
          space();
          expect(":");
          value([...path, key], depth + 1);
          space();
          if (text[at] === ",") {
            at++;
            continue;
          }
          expect("}");
          break;
        }
    } else if (char === "[") {
      at++;
      space();
      if (text[at] === "]") at++;
      else
        for (let index = 0; ; index++) {
          value([...path, index], depth + 1);
          space();
          if (text[at] === ",") {
            at++;
            continue;
          }
          expect("]");
          break;
        }
    } else if (char === '"') string();
    else if (char === "t") literal("true");
    else if (char === "f") literal("false");
    else if (char === "n") literal("null");
    else number();
    spans.set(JSON.stringify(path), { from, to: at });
  };
  try {
    value([], 0);
    space();
    if (at < text.length) fail("trailing");
    return { ok: true, spans };
  } catch (error) {
    if (typeof error === "object" && error !== null && "kind" in error)
      return { ok: false, error: error as JsonSyntaxError };
    throw error;
  }
}

export function spanOf(spans: ReadonlyMap<string, Span>, path: Path, length: number): Span {
  for (let end = path.length; end >= 0; end--) {
    const span = spans.get(JSON.stringify(path.slice(0, end)));
    if (span !== undefined) return span;
  }
  return { from: 0, to: length };
}

export type CodeProblem =
  | { kind: "syntax"; error: JsonSyntaxError; from: number; to: number }
  | { kind: "issue"; issue: ProcessSpecIssue; from: number; to: number };

export type CodeReading =
  | { ok: true; spec: ProcessSpec; problems: CodeProblem[] }
  | { ok: false; problems: CodeProblem[] };

export const specToCode = (spec: ProcessSpec) => `${JSON.stringify(spec, null, 2)}\n`;

export function readCode(text: string): CodeReading {
  const located = locateJson(text);
  if (!located.ok) {
    const from = Math.min(located.error.at, text.length);
    return {
      ok: false,
      problems: [{ kind: "syntax", error: located.error, from, to: Math.min(from + 1, text.length) }],
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    const error: JsonSyntaxError = { kind: "unexpected", at: 0, char: text[0] ?? "" };
    return { ok: false, problems: [{ kind: "syntax", error, from: 0, to: Math.min(1, text.length) }] };
  }
  const place = (issue: ProcessSpecIssue): CodeProblem => {
    const path = issue.path ?? stepPath(value, issue.stepIds[0]);
    return { kind: "issue", issue, ...spanOf(located.spans, path, text.length) };
  };
  const parsed = processSpecSchema.safeParse(value);
  if (!parsed.success) return { ok: false, problems: issuesOf(value).map(place) };
  return { ok: true, spec: parsed.data, problems: issuesOf(parsed.data).map(place) };
}

function stepPath(value: unknown, id: string | undefined): Path {
  if (id === undefined || typeof value !== "object" || value === null) return [];
  const steps = (value as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return [];
  const index = steps.findIndex(
    (step) => typeof step === "object" && step !== null && (step as { id?: unknown }).id === id,
  );
  return index < 0 ? [] : ["steps", index];
}

export const lineOf = (text: string, offset: number) => text.slice(0, offset).split("\n").length;
