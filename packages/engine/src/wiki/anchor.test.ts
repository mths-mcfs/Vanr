import { describe, expect, test } from "bun:test";
import { anchorAt, LOCATE_CANDIDATES, locate, locateAnchor, locateTextQuote } from "./anchor.ts";

describe("wiki anchor TextQuoteSelector locator", () => {
  test("resolves a unique occurrence directly with or without surrounding context", () => {
    const text = "Check the pressure gauge before starting the press.";
    const start = text.indexOf("pressure gauge");
    expect(locateTextQuote(text, { quote: "pressure gauge", prefix: "", suffix: "" })).toEqual({
      start,
      end: start + "pressure gauge".length,
    });
    expect(locateTextQuote(text, anchorAt(text, start, "pressure gauge".length))).toEqual({
      start,
      end: start + "pressure gauge".length,
    });
  });

  test("disambiguates 1st, 2nd, and 3rd repeated occurrences by prefix and suffix", () => {
    const text =
      "Step 1: check the valve on the left.\nStep 2: check the valve in the center.\nStep 3: check the valve on the right.";
    const first = text.indexOf("valve");
    const second = text.indexOf("valve", first + 1);
    const third = text.indexOf("valve", second + 1);

    const a1 = { quote: "valve", prefix: "Step 1: check the ", suffix: " on the left." };
    const a2 = { quote: "valve", prefix: "Step 2: check the ", suffix: " in the center." };
    const a3 = { quote: "valve", prefix: "Step 3: check the ", suffix: " on the right." };

    expect(locateTextQuote(text, a1)).toEqual({ start: first, end: first + 5 });
    expect(locateTextQuote(text, a2)).toEqual({ start: second, end: second + 5 });
    expect(locateTextQuote(text, a3)).toEqual({ start: third, end: third + 5 });
  });

  test("disambiguates repeated occurrences when one side of context was edited", () => {
    const before = "Morning shift: clean the roller carefully.\nEvening shift: clean the roller quickly.";
    const second = before.lastIndexOf("roller");
    const anchor = anchorAt(before, second, "roller".length);
    const { position: _pos, ...withoutPos } = anchor;

    // Prefix changed slightly, suffix still uniquely identifies the 2nd occurrence.
    const edited = "Morning shift: clean the roller carefully.\nNight shift: clean the roller quickly.";
    const expected = edited.lastIndexOf("roller");
    expect(locateTextQuote(edited, withoutPos)).toEqual({ start: expected, end: expected + 6 });
  });

  test("returns null for ambiguous ties without enough disambiguating context", () => {
    // Repeated word with empty context and no position.
    expect(
      locateTextQuote("alpha target beta and gamma target delta", {
        quote: "target",
        prefix: "",
        suffix: "",
      }),
    ).toBeNull();

    // Two occurrences with identical whole context and no position.
    const twins = "Section A: repeat target here.\nSection B: repeat target here.";
    expect(
      locateTextQuote(twins, {
        quote: "target",
        prefix: "repeat ",
        suffix: " here.",
      }),
    ).toBeNull();

    // Two occurrences tying on partial context without position.
    expect(
      locateTextQuote(twins, {
        quote: "target",
        prefix: "zzz repeat ",
        suffix: " here. zzz",
      }),
    ).toBeNull();

    // Two identical contexts equidistant from a stale position.
    const symmetric = "aa target bb || aa target bb";
    const first = symmetric.indexOf("target");
    const second = symmetric.lastIndexOf("target");
    const midpoint = (first + second) / 2;
    expect(Number.isInteger(midpoint)).toBe(true);
    expect(
      locateTextQuote(symmetric, {
        quote: "target",
        prefix: "aa ",
        suffix: " bb",
        position: midpoint,
      }),
    ).toBeNull();
  });

  test("uses stored position to disambiguate identical contexts when exact or strictly closer", () => {
    const block = "abcdefghijklmnopqrstuvwxyz123456" + "2 days" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
    const twins = `Finance\n${block}\n\nSupport\n${block}`;
    const second = twins.lastIndexOf("2 days");
    const anchor = anchorAt(twins, second, "2 days".length);

    expect(locateTextQuote(twins, anchor)).toEqual({ start: second, end: second + 6 });
    // Shifted by a small prefix added at the top of the document: still strictly closer to the 2nd twin.
    const shifted = `Intro\n${twins}`;
    const shiftedSecond = shifted.lastIndexOf("2 days");
    expect(locateTextQuote(shifted, anchor)).toEqual({ start: shiftedSecond, end: shiftedSecond + 6 });
  });

  test("returns null when quote is missing, empty, or context drifted below threshold", () => {
    expect(locateTextQuote("Hello world", { quote: "", prefix: "", suffix: "" })).toBeNull();
    expect(locateTextQuote("Hello world", { quote: "missing", prefix: "Hello ", suffix: "" })).toBeNull();
    expect(locateTextQuote("Costs anything", { quote: "(.*)", prefix: "", suffix: "" })).toBeNull();

    // Same words elsewhere with unrelated surrounding context -> orphan.
    const before = "Finance deadline: 2 days.\n\nSupport deadline: 2 days!";
    const firstAnchor = anchorAt(before, before.indexOf("2 days"), "2 days".length);
    expect(locateTextQuote("Support deadline: 2 days!", firstAnchor)).toBeNull();
  });

  test("handles multiline passages, accents, CJK, and emoji (surrogate pairs)", () => {
    const text =
      "# Política de revisão\n\nPrimeiro: café ☕ e revisão rápida.\n\nSegundo: café ☕ e revisão detalhada.\n\n日本語テスト 🎉 fim.";
    const secondCafe = text.lastIndexOf("café ☕");
    const anchorCafe = anchorAt(text, secondCafe, "café ☕".length);
    expect(locateTextQuote(text, anchorCafe)).toEqual({
      start: secondCafe,
      end: secondCafe + "café ☕".length,
    });

    const multi = "revisão rápida.\n\nSegundo: café";
    const multiStart = text.indexOf(multi);
    expect(locateTextQuote(text, anchorAt(text, multiStart, multi.length))).toEqual({
      start: multiStart,
      end: multiStart + multi.length,
    });

    const cjk = "日本語テスト 🎉";
    const cjkStart = text.indexOf(cjk);
    expect(locateTextQuote(text, anchorAt(text, cjkStart, cjk.length))).toEqual({
      start: cjkStart,
      end: cjkStart + cjk.length,
    });
  });

  test("enforces LOCATE_CANDIDATES ceiling on hostile repetitive text", () => {
    const text = "e ".repeat(50_000);
    const hostile = { quote: "e", prefix: `x${" e".repeat(31)} `, suffix: ` ${"e ".repeat(31)}y` };
    const stats = { checked: 0 };
    expect(locate(text, hostile, stats)).not.toBeNull();
    expect(stats.checked).toBe(LOCATE_CANDIDATES);

    // Under unique mode, the tied candidates are rejected while still respecting the ceiling.
    const uniqueStats = { checked: 0 };
    expect(locateTextQuote(text, hostile, uniqueStats)).toBeNull();
    expect(uniqueStats.checked).toBe(LOCATE_CANDIDATES);
  });

  test("S7/A4: locateTextQuote returns null when the candidate cap truncates remaining occurrences, while locate stays unchanged", () => {
    const text1 = `section 1 done? ${"1 ".repeat(499)}section 1 done?`;
    const anchor1 = { quote: "1", prefix: "section ", suffix: " done!" };
    expect(locateTextQuote(text1, anchor1)).toBeNull();
    expect(locate(text1, anchor1)).toBe(text1.indexOf("1"));

    const text2 = `abcdefghX.${"X ".repeat(499)}abcdefghX.`;
    const anchor2 = { quote: "X", prefix: "abcdefgh", suffix: "!" };
    expect(locateTextQuote(text2, anchor2)).toBeNull();
    expect(locate(text2, anchor2)).toBe(text2.indexOf("X"));
  });

  test("A2: isValidCandidate skips structurally invalid matches without leaking into atoms", () => {
    const atomText = "[[target|Other]] and target";
    const insideAtomEnd = "[[target|Other]]".length;
    const onlyOutside = (start: number, end: number) => start >= insideAtomEnd || end <= 0;
    const found = locateAnchor(
      atomText,
      { quote: "target", prefix: "", suffix: "" },
      { requireUnique: true, isValidCandidate: onlyOutside },
    );
    expect(found).toBe(atomText.lastIndexOf("target"));

    const onlyAtom = "[[target|Other]]";
    expect(
      locateAnchor(
        onlyAtom,
        { quote: "target", prefix: "", suffix: "" },
        {
          requireUnique: true,
          isValidCandidate: (start, end) =>
            !(start > 0 && start < onlyAtom.length) && !(end > 0 && end < onlyAtom.length),
        },
      ),
    ).toBeNull();
  });

  test("A3: unique mode without position short-circuits on the 2nd valid match while preserving the 501-candidate cap", () => {
    const repeated = "word\n\n".repeat(3000);
    const sample = anchorAt(repeated, 200 * 6, 4);
    const { position: _pos, ...withoutPos } = sample;

    // Whole-context loop: returns null immediately on the 2nd valid match instead of validating ~3000 candidates.
    let wholeCalls = 0;
    expect(
      locateAnchor(repeated, withoutPos, {
        requireUnique: true,
        isValidCandidate: () => {
          wholeCalls++;
          return true;
        },
      }),
    ).toBeNull();
    expect(wholeCalls).toBe(2);

    // Invalid candidates before the 2nd valid match are skipped, stopping as soon as 2 valid matches are found.
    let skippedCalls = 0;
    expect(
      locateAnchor(repeated, withoutPos, {
        requireUnique: true,
        isValidCandidate: () => {
          skippedCalls++;
          return skippedCalls > 3;
        },
      }),
    ).toBeNull();
    expect(skippedCalls).toBe(5);

    // Non-unique mode without position returns immediately on the 1st valid match.
    let nonUniqueCalls = 0;
    expect(
      locateAnchor(repeated, withoutPos, {
        requireUnique: false,
        isValidCandidate: () => {
          nonUniqueCalls++;
          return true;
        },
      }),
    ).toBe(
      repeated.indexOf(withoutPos.prefix + withoutPos.quote + withoutPos.suffix) + withoutPos.prefix.length,
    );
    expect(nonUniqueCalls).toBe(1);

    // Partial-context loop: avoids validating candidates that cannot beat or break the top tie,
    // while keeping LOCATE_CANDIDATES and the 501-candidate truncation rule intact.
    const partialHostile = "e ".repeat(1000);
    const partialAnchor = { quote: "e", prefix: `x${" e".repeat(15)} `, suffix: ` ${"e ".repeat(15)}y` };
    let partialValidCalls = 0;
    const partialStats = { checked: 0 };
    expect(
      locateAnchor(partialHostile, partialAnchor, {
        requireUnique: true,
        stats: partialStats,
        isValidCandidate: () => {
          partialValidCalls++;
          return true;
        },
      }),
    ).toBeNull();
    expect(partialStats.checked).toBe(LOCATE_CANDIDATES);
    expect(partialValidCalls).toBeLessThanOrEqual(20);

    // 501-candidate cap (S7/A4) still rejects under requireUnique with isValidCandidate and resolves under locate().
    const cappedText = `section 1 done? ${"1 ".repeat(499)}section 1 done?`;
    const cappedAnchor = { quote: "1", prefix: "section ", suffix: " done!" };
    expect(
      locateAnchor(cappedText, cappedAnchor, {
        requireUnique: true,
        isValidCandidate: () => true,
      }),
    ).toBeNull();
    expect(locate(cappedText, cappedAnchor)).toBe(cappedText.indexOf("1"));
  });
});
