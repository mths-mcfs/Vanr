import { expect, test } from "bun:test";
import { HttpError } from "./http";
import { parseRecap, recapPointsOf } from "./recap";

test("each point keeps its text and only the sources that exist", () => {
  const points = parseRecap(
    [
      "Here is what happened:",
      "- Beto calls the tyre supplier tomorrow [2][3]",
      "* The price stays [9] [1]",
      "• Nobody answered Ana [3][3]",
      "- [2]",
      "- unsupported point [99]",
      "- no source at all",
      "not a point [1]",
    ].join("\n"),
    3,
  );
  expect(points).toEqual([
    { text: "Beto calls the tyre supplier tomorrow", sources: [2, 3] },
    { text: "The price stays", sources: [1] },
    { text: "Nobody answered Ana", sources: [3] },
  ]);
});

test("at most eight points, each at most 400 characters", () => {
  const text = Array.from({ length: 12 }, (_, i) => `- point ${i} ${"x".repeat(500)} [1]`).join("\n");
  const points = parseRecap(text, 1);
  expect(points).toHaveLength(8);
  expect(points.every((p) => p.text.length === 400)).toBe(true);
});

test("an answer without points gives none; a point citing nothing that exists isn't one", () => {
  expect(parseRecap("All quiet today.", 5)).toEqual([]);
  expect(parseRecap("- unsupported point [99]", 1)).toEqual([]);
});

test("an answer with text but no cited point fails instead of showing uncited text; no text is an empty recap", () => {
  expect(() => recapPointsOf("All quiet today.", 3)).toThrow(HttpError);
  expect(() => recapPointsOf("- unsupported point [99]", 1)).toThrow("could not be made");
  expect(recapPointsOf("", 3)).toEqual([]);
  expect(recapPointsOf("- Beto calls tomorrow [1]", 1)).toEqual([
    { text: "Beto calls tomorrow", sources: [1] },
  ]);
});
