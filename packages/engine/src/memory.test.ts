import { describe, expect, test } from "bun:test";
import { RiskTracker } from "./effects";
import {
  contentSha256,
  detectMemoryContradiction,
  isUnder,
  isVirtualMemoryScope,
  MemoryPathError,
  memoryWriteNeedsReview,
  normalizeMemorySubject,
  normalizeMemoryText,
  numberLines,
  parseMemoryPath,
  untrustedSources,
  virtualPath,
} from "./memory";

describe("memory tool paths", () => {
  test("reads the three stores and the root", () => {
    expect(parseMemoryPath("/memories")).toEqual({ kind: "root" });
    expect(parseMemoryPath("/memories/")).toEqual({ kind: "root" });
    expect(parseMemoryPath("/memories/agent")).toEqual({ kind: "store", scope: "agent", path: "" });
    expect(parseMemoryPath("/memories/you/preferencias.md")).toEqual({
      kind: "store",
      scope: "person",
      path: "preferencias.md",
    });
    expect(parseMemoryPath("/memories/workspace/clientes/Ação (BR).md")).toEqual({
      kind: "store",
      scope: "workspace",
      path: "clientes/Ação (BR).md",
    });
    expect(virtualPath("person", "a/b.md")).toBe("/memories/you/a/b.md");
  });

  test("sector and process precedents are stored memories with no folder in the tree", () => {
    expect(isVirtualMemoryScope("agent")).toBe(true);
    expect(isVirtualMemoryScope("sector")).toBe(false);
    expect(isVirtualMemoryScope("process")).toBe(false);
    expect(() => virtualPath("sector", "rules.md")).toThrow(MemoryPathError);
    expect(() => virtualPath("process", "")).toThrow(MemoryPathError);
    expect(() => parseMemoryPath("/memories/sector/rules.md")).toThrow(MemoryPathError);
    expect(() => parseMemoryPath("/memories/process/x.md")).toThrow(MemoryPathError);
  });

  // Attack: leaving the agent's store to read or write another one, or outside /memories.
  test.each([
    "/memories/agent/../you/x.md",
    "/memories/agent/../../etc/passwd",
    "/memories/agent/./x.md",
    "/memories/agent//x.md",
    "/memories/agent/%2e%2e/x.md",
    "/memories/agent/..%2fx.md",
    "/memories/agent\\..\\x.md",
    "/memories/agent/x\u0000.md",
    "/memories/agent/.hidden",
    "/memories/other-agent/x.md",
    "/memoriesx/agent/x.md",
    "memories/agent/x.md",
    "agent/x.md",
    "/etc/passwd",
    "",
    `/memories/agent/${"a/".repeat(9)}x.md`,
    `/memories/agent/${"a".repeat(101)}`,
  ])("rejects %p", (raw) => {
    expect(() => parseMemoryPath(raw)).toThrow(MemoryPathError);
  });

  test("a folder contains the item; a similar prefix does not", () => {
    expect(isUnder("clientes/acme.md", "clientes")).toBe(true);
    expect(isUnder("clientes2/acme.md", "clientes")).toBe(false);
    expect(isUnder("x.md", "")).toBe(true);
  });
});

describe("writes under flag A", () => {
  test("a run without A writes directly; with A it goes to review, with the sources", () => {
    const risk = new RiskTracker();
    expect(memoryWriteNeedsReview(risk)).toBe(false);
    risk.raise({ flag: "B", source: "request_secret X" });
    expect(memoryWriteNeedsReview(risk)).toBe(false);
    risk.raise({ flag: "A", source: "mail_read caixa/INBOX/42" });
    expect(memoryWriteNeedsReview(risk)).toBe(true);
    expect(untrustedSources(risk)).toEqual(["mail_read caixa/INBOX/42"]);
  });
});

test("hash and numbered lines in the memory tool format", () => {
  expect(contentSha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  expect(numberLines("a\nb\nc")).toBe("     1\ta\n     2\tb\n     3\tc");
  expect(numberLines("a\nb\nc", [2, -1])).toBe("     2\tb\n     3\tc");
  expect(numberLines("a\nb\nc", [1, 2])).toBe("     1\ta\n     2\tb");
});

describe("normalization and contradiction detection", () => {
  test("normalizes text and subjects consistently, including residual spaces", () => {
    expect(normalizeMemoryText("  The office opens at 9.  ")).toBe("the office opens at 9");
    expect(normalizeMemoryText("THE   OFFICE OPENS AT 9!")).toBe("the office opens at 9");
    expect(normalizeMemoryText("Fact .")).toBe("fact");
    expect(normalizeMemoryText("Fact . !  ")).toBe("fact");
    expect(normalizeMemorySubject("  @Acme  ")).toBe("acme");
    expect(normalizeMemorySubject("@ Acme")).toBe("acme");
    expect(normalizeMemorySubject("#  billing  ")).toBe("billing");
    expect(normalizeMemorySubject("   ")).toBeNull();
  });

  test("flags incompatible single-valued replacements, opposing polarity, and explicit replacement markers", () => {
    expect(
      detectMemoryContradiction(
        { about: "office", text: "Office opens at 9am." },
        { about: "office", text: "Office opens at 10am." },
      ).contradicts,
    ).toBe(true);
    expect(
      detectMemoryContradiction(
        { about: "deploy", text: "Always deploy on Fridays." },
        { about: "deploy", text: "Never deploy on Fridays." },
      ).contradicts,
    ).toBe(true);
    expect(
      detectMemoryContradiction(
        { about: null, text: "Billing currency is USD" },
        { about: null, text: "Billing currency is EUR" },
      ).contradicts,
    ).toBe(true);
    expect(
      detectMemoryContradiction(
        { about: "paper", text: "The shop orders paper on Mondays." },
        { about: "paper", text: "The shop orders paper on Tuesdays." },
      ).contradicts,
    ).toBe(true);
    expect(
      detectMemoryContradiction(
        { about: "cliente", text: "O cliente prefere e-mail." },
        { about: "cliente", text: "O cliente prefere telefone." },
      ).contradicts,
    ).toBe(true);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "Acme uses Stripe for billing." },
        { about: "acme", text: "Acme switched to Adyen for billing." },
      ).contradicts,
    ).toBe(true);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "A equipe usa Jira." },
        { about: "acme", text: "A equipe mudou para Linear em vez de Jira." },
      ).contradicts,
    ).toBe(true);
    expect(
      detectMemoryContradiction(
        { about: "deploy", text: "Deploy window is Friday and Saturday." },
        { about: "deploy", text: "Deploy window is only Friday." },
      ).contradicts,
    ).toBe(true);
    // Portuguese accented separator `é` and `abre às` must match Unicode word boundaries.
    expect(
      detectMemoryContradiction(
        { about: null, text: "Moeda de cobrança é real" },
        { about: null, text: "Moeda de cobrança é dólar" },
      ).contradicts,
    ).toBe(true);
    expect(
      detectMemoryContradiction(
        { about: null, text: "O escritório abre às 8h." },
        { about: null, text: "O escritório abre às 9h." },
      ).contradicts,
    ).toBe(true);
    // Prefix letters like `E` glued onto `123` must NOT be mistaken for Portuguese connector `e` ("and").
    expect(
      detectMemoryContradiction(
        { about: null, text: "Account code is 123" },
        { about: null, text: "Account code is E123" },
      ).contradicts,
    ).toBe(true);
  });

  test("does not flag exact duplicates, compatible multi-valued facts, or additive extensions", () => {
    expect(
      detectMemoryContradiction(
        { about: "office", text: "Office opens at 9am." },
        { about: "office", text: "  office opens at 9am  " },
      ).contradicts,
    ).toBe(false);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "Acme uses Stripe for billing." },
        { about: "acme", text: "Acme uses Slack for support." },
      ).contradicts,
    ).toBe(false);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "Acme supports Linux." },
        { about: "acme", text: "Acme supports Linux and Windows." },
      ).contradicts,
    ).toBe(false);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "Supported platforms: Linux." },
        { about: "acme", text: "Supported platforms: Linux and Windows." },
      ).contradicts,
    ).toBe(false);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "Supported platforms: Windows and Linux." },
        { about: "acme", text: "Supported platforms: Linux." },
      ).contradicts,
    ).toBe(false);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "Acme uses Slack for support." },
        { about: "acme", text: "Acme switched to Adyen for billing." },
      ).contradicts,
    ).toBe(false);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "Acme headquarters is in Austin." },
        { about: "acme", text: "Acme uses Stripe for billing." },
      ).contradicts,
    ).toBe(false);
    expect(
      detectMemoryContradiction(
        { about: "ops", text: "Deploy pipeline uses Docker." },
        { about: "billing", text: "Invoices are sent monthly." },
      ).contradicts,
    ).toBe(false);
  });

  test("preserves predicate, separator, newline, Unicode, and linear-time edge cases", () => {
    const bang = `${"!".repeat(16_000)}x`;
    expect(normalizeMemoryText(bang)).toBe(bang);
    expect(normalizeMemoryText("!".repeat(16_000))).toBe("");

    expect(
      detectMemoryContradiction({ text: "A orders tea on Monday" }, { text: "A orders tea on Tuesday" }),
    ).toEqual({ contradicts: true, detail: 'conflicting value for "a orders tea on"' });
    expect(
      detectMemoryContradiction({ text: "A orders 3 on 4 on Mon" }, { text: "A orders 3 on 5 on Tue" }),
    ).toEqual({ contradicts: true, detail: 'conflicting value for "a orders 3 on"' });
    expect(
      detectMemoryContradiction({ text: "A orders x is y on Mon" }, { text: "A orders x is y on Tue" }),
    ).toEqual({ contradicts: true, detail: 'conflicting value for "a orders x is y on"' });
    expect(detectMemoryContradiction({ text: "A orders x is y" }, { text: "A orders x is z" })).toEqual({
      contradicts: true,
      detail: 'conflicting value for "a orders x is"',
    });

    // Mandatory space after `:` / `=` and Unicode word boundaries.
    expect(detectMemoryContradiction({ text: "X:1" }, { text: "X:2" }).contradicts).toBe(false);
    expect(detectMemoryContradiction({ text: "X=1" }, { text: "X=2" }).contradicts).toBe(false);
    expect(detectMemoryContradiction({ text: "caféis ótimo" }, { text: "caféis péssimo" }).contradicts).toBe(
      false,
    );
    expect(detectMemoryContradiction({ text: "😀: alpha" }, { text: "😀: beta" })).toEqual({
      contradicts: true,
      detail: 'conflicting value for "😀 :"',
    });

    // Replacement markers inspect raw text (`.` does not cross newlines), unlike normalized predicates.
    expect(
      detectMemoryContradiction({ text: "a switched from x\ny to z" }, { text: "a switched from x\ny to y" })
        .contradicts,
    ).toBe(false);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "acme uses stripe" },
        { about: "acme", text: "acme switched\nfrom stripe\nto adyen" },
      ).contradicts,
    ).toBe(true);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "acme uses stripe" },
        { about: "acme", text: "acme replaced   with adyen stripe" },
      ).contradicts,
    ).toBe(true);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "acme uses stripe" },
        { about: "acme", text: "acme replaced  with adyen stripe" },
      ).contradicts,
    ).toBe(false);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "acme uses stripe" },
        { about: "acme", text: "acme replaced \n with adyen stripe" },
      ).contradicts,
    ).toBe(false);

    // Long inputs are not truncated: a conflict after >18 KB still matches.
    const prefix = `a ${"orders x ".repeat(2_000)}is `;
    expect(detectMemoryContradiction({ text: `${prefix}alpha` }, { text: `${prefix}beta` }).contradicts).toBe(
      true,
    );

    // Long whitespace runs without a closing marker stay linear and do not break valid matches.
    const longSpaces = `Acme replaced Stripe${" ".repeat(16_000)}yesterday`;
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "Acme uses Stripe for billing." },
        { about: "acme", text: longSpaces },
      ).contradicts,
    ).toBe(false);
    expect(
      detectMemoryContradiction(
        { about: "acme", text: "Acme uses Stripe for billing." },
        { about: "acme", text: `Acme replaced Stripe${" ".repeat(1_000)}\n  with Adyen` },
      ).contradicts,
    ).toBe(true);
  });
});
