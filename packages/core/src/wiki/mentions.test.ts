import { describe, expect, test } from "bun:test";
import {
  extractWikiMentions,
  formatWikiMention,
  isValidMentionId,
  isWikiMentionKind,
  matchWikiMentionAt,
  parseWikiMention,
  stripWikiMentions,
  WIKI_MENTION_KINDS,
} from "./mentions";

describe("wiki opaque entity mentions", () => {
  test("parses and formats all supported entity kinds without storing titles", () => {
    for (const kind of WIKI_MENTION_KINDS) {
      const formatted = formatWikiMention({ kind, id: `id_${kind}-01.a:b` });
      expect(formatted).toBe(`@(vanr:${kind}:id_${kind}-01.a:b)`);
      expect(parseWikiMention(formatted)).toEqual({ kind, id: `id_${kind}-01.a:b` });
      expect(isWikiMentionKind(kind)).toBe(true);
    }
  });

  test("rejects unknown kinds, unsafe characters, empty IDs, and oversized IDs", () => {
    for (const bad of [
      "@(vanr:page:pg_1)",
      "@(vanr:unknown:id_1)",
      "@(vanr:person:)",
      "@(vanr:person:usr 1)",
      "@(vanr:person:usr(1))",
      "@(vanr:person:usr[1])",
      "@(vanr:person:usr<1>)",
      "@(vanr:person:usr\u00001)",
      `@(vanr:person:${"a".repeat(129)})`,
      "@(vanr:person:usr_1",
      "(vanr:person:usr_1)",
      "@[Ana](vanr:person:usr_1)",
    ]) {
      expect(parseWikiMention(bad)).toBeNull();
    }
    expect(isWikiMentionKind("page")).toBe(false);
    expect(isValidMentionId("")).toBe(false);
    expect(isValidMentionId("a".repeat(129))).toBe(false);
    expect(() => formatWikiMention({ kind: "person", id: "bad id" })).toThrow(RangeError);
    expect(() => formatWikiMention({ kind: "page" as never, id: "pg_1" })).toThrow(RangeError);
  });

  test("extracts mentions while skipping code spans, fenced code blocks, and backslash escapes", () => {
    const md = [
      "Assign @(vanr:person:usr_1) and @(vanr:agent:agt_2).",
      "Escaped \\@(vanr:issue:iss_9) stays text, double \\\\@(vanr:sector:sec_3) parses.",
      "Inline code `@(vanr:base:bas_4)` is ignored.",
      "",
      "```md",
      "@(vanr:row:row_5)",
      "```",
      "",
      "Normal link [docs](https://example.com) and @(vanr:issue:iss_6).",
    ].join("\n");

    const found = extractWikiMentions(md);
    expect(found.map(({ kind, id, raw }) => ({ kind, id, raw }))).toEqual([
      { kind: "person", id: "usr_1", raw: "@(vanr:person:usr_1)" },
      { kind: "agent", id: "agt_2", raw: "@(vanr:agent:agt_2)" },
      { kind: "sector", id: "sec_3", raw: "@(vanr:sector:sec_3)" },
      { kind: "issue", id: "iss_6", raw: "@(vanr:issue:iss_6)" },
    ]);
    for (const m of found) {
      expect(md.slice(m.start, m.end)).toBe(m.raw);
      expect(matchWikiMentionAt(md, m.start)).toEqual(m);
    }
  });

  test("strips opaque mentions cleanly for excerpts without mangling normal text", () => {
    expect(
      stripWikiMentions("Owner @(vanr:person:usr_1), task @(vanr:issue:iss_secret), email a@b.com"),
    ).toBe("Owner  , task  , email a@b.com");
    expect(stripWikiMentions("Nothing to strip here")).toBe("Nothing to strip here");
  });
});
