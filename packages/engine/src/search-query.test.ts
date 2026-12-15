import { describe, expect, test } from "bun:test";
import { chunkText, parseQuery, snippetFor } from "./search-query";
import { fold } from "./text";

describe("kind operators", () => {
  test("English words pick the source kind with is: and type:", () => {
    expect(parseQuery("plano is:message").kinds).toEqual(["message"]);
    expect(parseQuery("plano type:files").kinds).toEqual(["file"]);
    expect(parseQuery("is:page is:issues is:debate is:row is:event").kinds).toEqual([
      "wiki",
      "issue",
      "debate",
      "db_row",
      "event",
    ]);
  });

  test("pt-BR words pick the same kinds, with or without accents and in any case", () => {
    expect(parseQuery("plano is:mensagem").kinds).toEqual(["message"]);
    expect(
      parseQuery("is:mensagens type:Página is:arquivos is:tarefa type:tópico is:linha is:eventos").kinds,
    ).toEqual(["message", "wiki", "file", "issue", "debate", "db_row", "event"]);
    expect(parseQuery("is:TAREFAS is:tarefa is:issue").kinds).toEqual(["issue"]);
  });

  test("an unknown kind word is a warning, and state facets still work", () => {
    const q = parseQuery("plano is:folder type:poll is:pinned");
    expect(q.kinds).toEqual([]);
    expect(q.is).toEqual(["pinned"]);
    expect(q.warnings).toEqual(["is:folder", "type:poll"]);
    expect(q.terms).toEqual(["plano"]);
  });
});

describe("kind words from the query", () => {
  test("names inherited by every object are unknown words, not kinds", () => {
    for (const word of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      for (const op of ["is", "type"]) {
        const q = parseQuery(`deploy ${op}:${word}`);
        expect(q.kinds).toEqual([]);
        expect(q.is).toEqual([]);
        expect(q.warnings).toEqual([`${op}:${word}`]);
        expect(q.terms).toEqual(["deploy"]);
      }
    }
  });
});

describe("smart Markdown and code chunking", () => {
  test("preserves Markdown heading breadcrumbs across splits", () => {
    const md = [
      "# Architecture",
      "",
      "## Authentication",
      "",
      "### Token Refresh",
      "",
      "First paragraph explains how refresh tokens rotate on every single request and revoke old chains.",
      "",
      "Second paragraph covers clock skew handling, retry backoff windows, and session cleanup routines.",
      "",
      "Third paragraph details audit logging for revoked refresh tokens across every active region.",
    ].join("\n");

    const chunks = chunkText([{ text: md }], 180);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    // Continuation chunks carry the active heading breadcrumb path.
    for (const c of chunks.slice(1)) {
      expect(c.text).toContain("Architecture > Authentication > Token Refresh");
    }
  });

  test("never splits a fenced code block that fits under the chunk cap", () => {
    const codeBlock = [
      "```ts",
      "export function verifyToken(raw: string): boolean {",
      "  return raw.startsWith('vr_') && raw.length > 16;",
      "}",
      "```",
    ].join("\n");
    const md = [
      "# Auth Guide",
      "",
      "This introductory paragraph takes up enough room that appending the code block would cross the chunk limit.",
      "",
      codeBlock,
      "",
      "Closing note after the code block.",
    ].join("\n");

    const chunks = chunkText([{ text: md }], 220);
    const withCode = chunks.filter((c) => c.text.includes("verifyToken"));
    expect(withCode).toHaveLength(1);
    expect(withCode[0]?.text).toContain(codeBlock);
    expect(withCode[0]?.text).toContain("Auth Guide");
  });

  test("splits oversized code blocks on function and blank-line boundaries with balanced fences", () => {
    const md = [
      "# Engine",
      "",
      "## Helpers",
      "",
      "```ts",
      "export function alphaStep(x: number) {",
      "  const first = x + 1;",
      "  return first * 2;",
      "}",
      "",
      "export function betaStep(y: number) {",
      "  const second = y + 3;",
      "  return second * 4;",
      "}",
      "",
      "export function gammaStep(z: number) {",
      "  const third = z + 5;",
      "  return third * 6;",
      "}",
      "```",
    ].join("\n");

    const chunks = chunkText([{ text: md }], 180);
    const codeChunks = chunks.filter((c) => c.text.includes("```ts"));
    expect(codeChunks.length).toBeGreaterThanOrEqual(2);
    for (const c of codeChunks) {
      // Every split chunk preserves the heading breadcrumb and has balanced opening/closing fences.
      expect(c.text).toContain("Engine > Helpers");
      const fences = c.text.match(/^```/gm) ?? [];
      expect(fences.length).toBe(2);
    }
    // Function bodies are not cut in half across the boundary between alphaStep and betaStep.
    const betaChunk = codeChunks.find((c) => c.text.includes("export function betaStep"));
    expect(betaChunk?.text).toContain("const second = y + 3;");
    expect(betaChunk?.text).toContain("return second * 4;");
  });

  test("preserves page numbers per part", () => {
    const chunks = chunkText(
      [
        { text: "# Page One\n\nAlpha content here.", page: 1 },
        { text: "# Page Two\n\nBeta content here.", page: 2 },
      ],
      3000,
    );
    expect(chunks.map((c) => c.page)).toEqual([1, 2]);
  });

  test("strictly enforces the max cap across oversized headings, prose with breadcrumbs, and code blocks", () => {
    // Long single heading exceeding default cap (3000).
    const longHeadingChunks = chunkText([{ text: `# ${"a".repeat(4000)}` }]);
    expect(longHeadingChunks.length).toBeGreaterThanOrEqual(2);
    for (const c of longHeadingChunks) expect(c.text.length).toBeLessThanOrEqual(3000);

    // Prose after a heading breadcrumb at minimum cap (32).
    const tightProseChunks = chunkText([{ text: `# A\n\n${"x".repeat(40)}` }], 32);
    expect(tightProseChunks.length).toBeGreaterThanOrEqual(2);
    for (const c of tightProseChunks) expect(c.text.length).toBeLessThanOrEqual(32);

    // Fenced code block at minimum cap (32).
    const tightCodeChunks = chunkText([{ text: `\`\`\`ts\n${"x".repeat(40)}\n\`\`\`` }], 32);
    expect(tightCodeChunks.length).toBeGreaterThanOrEqual(2);
    for (const c of tightCodeChunks) expect(c.text.length).toBeLessThanOrEqual(32);

    // Fenced code block with oversized info metadata exceeding cap (32).
    const hugeMetaChunks = chunkText([{ text: `\`\`\`${"lang".repeat(20)}\n${"x".repeat(40)}\n\`\`\`` }], 32);
    expect(hugeMetaChunks.length).toBeGreaterThanOrEqual(2);
    for (const c of hugeMetaChunks) expect(c.text.length).toBeLessThanOrEqual(32);
  });

  test("chooses a longer fence delimiter when slicing a long line containing backtick runs", () => {
    const md = `\`\`\`ts\n${"x".repeat(2990)}\`\`\`\n\`\`\``;
    const chunks = chunkText([{ text: md }]);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(3000);
      const lines = c.text.split("\n");
      const open = /^(`{3,}|~{3,})/.exec(lines[0] ?? "")?.[1] ?? "";
      expect(open.length).toBeGreaterThanOrEqual(4);
      expect(lines.at(-1)).toBe(open);
      // No interior line can close the chosen fence delimiter.
      const interior = lines.slice(1, -1);
      for (const line of interior) {
        const closing = new RegExp(`^ {0,3}${open[0]}{${open.length},}[ \\t]*$`);
        expect(closing.test(line)).toBe(false);
      }
    }
  });

  test("separates widened fence marker from info metadata starting with the fence char", () => {
    const md = `~~~ ~lang\n${"x".repeat(22)}~~~\n~~~`;
    const chunks = chunkText([{ text: md }], 32);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(32);
      const lines = c.text.split("\n");
      expect(lines[0]).toBe("~~~~ ~lang");
      expect(lines.at(-1)).toBe("~~~~");
    }
  });

  test("preserves a code fence intact without breadcrumb when it fits cap but not cap minus breadcrumb", () => {
    const code = `\`\`\`ts\n${"x".repeat(2989)}\n\`\`\``;
    expect(code.length).toBe(2999);
    const chunks = chunkText([{ text: `# A\n\n${code}` }]);
    const withCode = chunks.filter((c) => c.text.includes("```ts"));
    expect(withCode).toHaveLength(1);
    expect(withCode[0]?.text).toBe(code);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(3000);
  });

  test("S6: 650-section Markdown upload with 3000-char paragraphs avoids heading-only chunks and preserves tail marker", () => {
    const para = "alpha beta gamma delta ".repeat(130).slice(0, 3000);
    const sections = Array.from({ length: 650 }, (_, i) => `## Section ${i + 1}\n\n${para}`);
    sections[sections.length - 1] += " TAIL_MARKER_650";
    const md = sections.join("\n\n");
    const chunks = chunkText([{ text: md }]);
    expect(chunks.length).toBeLessThan(900);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(3000);
      // Never emits a heading-only chunk like "## Section 1".
      expect(/^#{1,6}\s+Section \d+$/.test(c.text.trim())).toBe(false);
    }
    expect(chunks.some((c) => c.text.includes("TAIL_MARKER_650"))).toBe(true);
  });

  test("preserves pending headings omitted by an oversized code block breadcrumb while eliding fully represented ones", () => {
    const md = `# UNINDEXED_TOPIC\n\n# API\n\n\`\`\`ts\n${"x".repeat(3100)}\n\`\`\``;
    const chunks = chunkText([{ text: md }]);
    expect(chunks.some((c) => c.text.includes("UNINDEXED_TOPIC"))).toBe(true);
    expect(chunks.some((c) => c.text.includes("# API"))).toBe(true);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(3000);

    // Single heading represented by the code breadcrumb still avoids emitting a heading-only chunk.
    const single = chunkText([{ text: `# API\n\n\`\`\`ts\n${"x".repeat(3100)}\n\`\`\`` }]);
    expect(single.some((c) => c.text.trim() === "# API")).toBe(false);
    expect(single.every((c) => c.text.startsWith("# API\n\n"))).toBe(true);
  });

  test("honors tiny max caps without clamping up to 32", () => {
    for (const cap of [1, 8, 16, 24]) {
      const prose = chunkText([{ text: `# Heading\n\n${"alpha beta gamma delta ".repeat(6)}` }], cap);
      expect(prose.length).toBeGreaterThan(1);
      for (const c of prose) expect(c.text.length).toBeLessThanOrEqual(cap);

      const code = chunkText([{ text: `\`\`\`ts\n${"const x = 1;\n".repeat(8)}\`\`\`` }], cap);
      expect(code.length).toBeGreaterThan(1);
      for (const c of code) expect(c.text.length).toBeLessThanOrEqual(cap);
    }
  });

  test("handles pathological 700+ and 1500+ backtick fences and interior backtick runs within cap", () => {
    // 700-backtick opening & closing fence around ordinary oversized code shrinks to safe short fences.
    const bt700 = "`".repeat(700);
    const md700 = `${bt700} ts\n${"const step = 1;\n".repeat(260)}${bt700}`;
    const chunks700 = chunkText([{ text: md700 }], 3000);
    expect(chunks700.length).toBeGreaterThanOrEqual(2);
    expect(chunks700.length).toBeLessThan(10);
    for (const c of chunks700) {
      expect(c.text.length).toBeLessThanOrEqual(3000);
      expect(c.text.startsWith("``` ts\n")).toBe(true);
      expect(c.text.endsWith("\n```")).toBe(true);
    }

    // 1500-backtick interior run inside a backtick code block switches cleanly to tilde fences without exceeding cap.
    const bt1500 = "`".repeat(1500);
    const md1500 = `\`\`\`ts\nconst s = "${bt1500}";\n${"x".repeat(2000)}\n\`\`\``;
    const chunks1500 = chunkText([{ text: md1500 }], 3000);
    expect(chunks1500.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks1500) {
      expect(c.text.length).toBeLessThanOrEqual(3000);
      expect(c.text.startsWith("~~~ ts\n")).toBe(true);
      expect(c.text.endsWith("\n~~~")).toBe(true);
    }

    // Both 1500+ backticks and 1500+ tildes in body fall back cleanly to prose slicing under cap.
    const both1500 = `\`\`\`\nconst a = "${"`".repeat(1500)}";\nconst b = "${"~".repeat(1500)}";\n\`\`\``;
    const chunksBoth = chunkText([{ text: both1500 }], 3000);
    expect(chunksBoth.length).toBeGreaterThanOrEqual(2);
    for (const c of chunksBoth) expect(c.text.length).toBeLessThanOrEqual(3000);
  });

  test("never splits UTF-16 surrogate pairs in headings, prose, code chunks, or snippets", () => {
    const hasLoneSurrogate = (s: string) => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    expect(chunkText([{ text: "😀" }], 1).map((c) => c.text)).toEqual(["😀"]);
    expect(chunkText([{ text: "a😀b" }], 1).map((c) => c.text)).toEqual(["a", "😀", "b"]);
    expect(chunkText([{ text: "abc" }], 1).map((c) => c.text)).toEqual(["a", "b", "c"]);

    const emojiHeading = `# ${"😀".repeat(20)}`;
    const emojiProse = `a${"🚀".repeat(30)}`;
    const emojiCode = `\`\`\`\n${"a"}${"🎉".repeat(30)}\n\`\`\``;

    for (const cap of [1, 7, 15, 31]) {
      for (const input of [emojiHeading, emojiProse, `${emojiHeading}\n\n${emojiProse}`, emojiCode]) {
        const chunks = chunkText([{ text: input }], cap);
        expect(chunks.length).toBeGreaterThan(0);
        for (const c of chunks) {
          expect(hasLoneSurrogate(c.text)).toBe(false);
          expect(c.text.length <= cap || (cap === 1 && c.text.length === 2 && [...c.text].length === 1)).toBe(
            true,
          );
        }
      }
    }

    const snipText = `a${"😀".repeat(40)} target ${"🚀".repeat(40)}`;
    const snip = snippetFor(snipText, parseQuery("target"), 21);
    expect(hasLoneSurrogate(snip)).toBe(false);
  });
});

describe("fold and snippetFor ASCII fast path + Unicode parity", () => {
  const refFold = (s: string) =>
    s
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase();

  test("fold matches NFD + diacritic stripping across all ASCII code points and mixed Unicode strings", () => {
    for (let c = 0; c < 128; c++) {
      const ch = String.fromCharCode(c);
      expect(fold(ch)).toBe(refFold(ch));
    }
    const samples = [
      "",
      "plain ascii",
      "MixedCase ASCII 123!",
      "code `inline` and x^2",
      "Ação Rápida",
      "cafe\u0301",
      "😀 Café 🚀",
      `${"Long ASCII ".repeat(20)}End`,
      `${"Long `code` ^caret^ ".repeat(10)}End`,
      `${"Texto português com acentuação ".repeat(10)}Fim`,
    ];
    for (const s of samples) {
      expect(fold(s)).toBe(refFold(s));
    }
  });

  test("snippetFor maps indices accurately across ASCII, backticks/carets, accented text, and surrogate pairs", () => {
    const hasLoneSurrogate = (s: string) => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    // Pure ASCII text longer than snippet size.
    const asciiText = `${"alpha beta gamma delta ".repeat(20)}TargetMatch ${"omega ".repeat(20)}`;
    const asciiSnip = snippetFor(asciiText, parseQuery("targetmatch"), 80);
    expect(asciiSnip).toContain("TargetMatch");
    expect(asciiSnip.startsWith("…")).toBe(true);
    expect(asciiSnip.endsWith("…")).toBe(true);

    // ASCII text with many backticks and carets (which fold to length 0).
    const codeText = `${"```code^2``` ".repeat(40)}TargetCode ${"trailing ".repeat(20)}`;
    const codeSnip = snippetFor(codeText, parseQuery("targetcode"), 80);
    expect(codeSnip).toContain("TargetCode");

    // Precomposed and decomposed accented text (NFD changes code-unit length for combining marks).
    const accentedText = `${"Ação rápida e cafe\u0301 com revisão ".repeat(15)}Orçamento ${"final ".repeat(20)}`;
    const accentedSnip = snippetFor(accentedText, parseQuery("orcamento"), 80);
    expect(accentedSnip).toContain("Orçamento");

    // Characters whose NFD decomposition expands code-unit length (Arabic alef madda آ -> ا + combining madda).
    const expandingText = `${"آ ".repeat(150)}NeedleWord ${"after ".repeat(30)}`;
    const expandingSnip = snippetFor(expandingText, parseQuery("needleword"), 80);
    expect(expandingSnip).toContain("NeedleWord");

    // Surrogate pairs mixed with accented text around match and slice boundaries.
    const emojiAccented = `${"🚀 Ação 😀 cafe\u0301 ".repeat(25)}Encontrado ${"🎉 fim ".repeat(25)}`;
    const emojiSnip = snippetFor(emojiAccented, parseQuery("encontrado"), 61);
    expect(emojiSnip).toContain("Encontrado");
    expect(hasLoneSurrogate(emojiSnip)).toBe(false);
  });
});
