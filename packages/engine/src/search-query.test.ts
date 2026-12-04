import { describe, expect, test } from "bun:test";
import { chunkText, parseQuery } from "./search-query";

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
});
