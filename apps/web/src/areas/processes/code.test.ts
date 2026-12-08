import { describe, expect, test } from "bun:test";
import { lineOf, locateJson, readCode, spanOf, specToCode } from "./code.ts";
import { invoiceSpec } from "./testing.test.ts";

describe("reading the code view's text", () => {
  test("the spec's own text reads back as the same spec, with nothing to report", () => {
    const reading = readCode(specToCode(invoiceSpec()));
    expect(reading).toEqual({ ok: true, spec: invoiceSpec(), problems: [] });
  });

  test("broken JSON keeps the working copy and says where it broke", () => {
    const text = specToCode(invoiceSpec()).replace('"Check the invoice",', '"Check the invoice"');
    const reading = readCode(text);
    expect(reading.ok).toBe(false);
    const [problem] = reading.problems;
    expect(problem?.kind).toBe("syntax");
    if (problem?.kind !== "syntax") throw new Error("expected a syntax problem");
    expect(problem.error.kind).toBe("unexpected");
    expect(text.slice(problem.from).startsWith('"config"')).toBe(true);
    expect(lineOf(text, problem.from)).toBe(text.slice(0, problem.from).split("\n").length);
  });

  test("a text cut short, or with more after it, is not a spec", () => {
    expect(readCode('{ "version": 1').problems[0]).toMatchObject({ kind: "syntax", error: { kind: "end" } });
    expect(readCode("{} x").problems[0]).toMatchObject({ kind: "syntax", error: { kind: "trailing" } });
    expect(readCode("").ok).toBe(false);
  });

  test("a field of the wrong shape is placed on that field and keeps the working copy", () => {
    const spec = invoiceSpec();
    const broken = {
      ...spec,
      steps: spec.steps.map((step, i) => (i === 0 ? { ...step, kind: "teleport" } : step)),
    };
    const text = JSON.stringify(broken, null, 2);
    const reading = readCode(text);
    expect(reading.ok).toBe(false);
    const problem = reading.problems[0];
    expect(problem?.kind).toBe("issue");
    expect(text.slice(problem?.from, problem?.to)).toBe('"teleport"');
  });

  test("a spec that breaks a graph rule replaces the working copy, its issue placed on the step", () => {
    const spec = { ...invoiceSpec(), edges: [...invoiceSpec().edges, { from: "pay", to: "check" }] };
    const text = JSON.stringify(spec, null, 2);
    const reading = readCode(text);
    expect(reading.ok).toBe(true);
    if (!reading.ok) throw new Error("expected a spec");
    expect(reading.spec.edges).toHaveLength(3);
    const problem = reading.problems[0];
    expect(problem?.kind === "issue" && problem.issue.code).toBe("entry_has_incoming");
    expect(text.slice(problem?.from, problem?.to).startsWith("{")).toBe(true);
    expect(text.slice(problem?.from, problem?.to)).toContain('"id": "check"');
  });
});

describe("locating JSON values", () => {
  test("every value is found by its path; a path not there falls back to its deepest part", () => {
    const text = '{"a": [1, {"b": "x"}], "c": null}';
    const located = locateJson(text);
    if (!located.ok) throw new Error("expected valid JSON");
    const at = (path: (string | number)[]) => {
      const span = spanOf(located.spans, path, text.length);
      return text.slice(span.from, span.to);
    };
    expect(at(["a", 1, "b"])).toBe('"x"');
    expect(at(["a", 0])).toBe("1");
    expect(at(["c"])).toBe("null");
    expect(at(["a", 1, "missing"])).toBe('{"b": "x"}');
    expect(at([])).toBe(text);
  });

  test("it rejects what JSON rejects", () => {
    for (const bad of ["{'a': 1}", "[1,]", '{"a" 1}', '"\\x"', "01", "tru", "-", '{"a":1,}'])
      expect(locateJson(bad).ok, bad).toBe(false);
    for (const good of ['"\\u00e9"', "-1.5e3", "[]", "{}", " true ", '{"a":[{"b":[]}]}'])
      expect(locateJson(good).ok, good).toBe(true);
  });
});
