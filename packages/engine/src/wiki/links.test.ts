import { describe, expect, test } from "bun:test";
import {
  blockIds,
  bodyTags,
  cleanHeading,
  codeRanges,
  createTargetIndex,
  headings,
  type LinkPage,
  parseWikiLinks,
  resolveTarget,
  rewriteLinks,
  slugify,
} from "./links";
import { VAULT_NOTES } from "./vault-fixture";

describe("parseWikiLinks", () => {
  test("target, heading, block, link text and embed", () => {
    const md = "See [[A]], [[Folder/B|bé]], [[C#Section 2]], [[D#^block-1|here]] and ![[img.png|300]].";
    expect(
      parseWikiLinks(md).map(({ target, anchor, linkText, embed }) => ({ target, anchor, linkText, embed })),
    ).toEqual([
      { target: "A", anchor: null, linkText: null, embed: false },
      { target: "Folder/B", anchor: null, linkText: "bé", embed: false },
      { target: "C", anchor: "Section 2", linkText: null, embed: false },
      { target: "D", anchor: "^block-1", linkText: "here", embed: false },
      { target: "img.png", anchor: null, linkText: "300", embed: true },
    ]);
  });

  test("code, backticks, comments and escapes do not count", () => {
    const md = [
      "```ts",
      "const x = '[[Inside the block]]';",
      "```",
      "",
      "Text `[[in backticks]]` and %% [[commented]] %% and \\[[escaped]] and [[Outside]].",
      "~~~",
      "[[another block]]",
      "~~~",
    ].join("\n");
    expect(parseWikiLinks(md).map((l) => l.target)).toEqual(["Outside"]);
  });

  test("the position matches the text", () => {
    const md = "x [[Target|y]] z";
    const [l] = parseWikiLinks(md);
    expect(l && md.slice(l.start, l.end)).toBe("[[Target|y]]");
  });

  test("finds the links of the onboarding note in the test vault", () => {
    const note = VAULT_NOTES.find((n) => n.path === "Processes/Onboarding.md");
    expect(parseWikiLinks(note?.text ?? "").map((l) => l.raw)).toEqual([
      "[[Values]]",
      "![[attachments/contract.pdf]]",
      "[[People/Bruno|Bruno]]",
    ]);
  });
});

describe("rewriteLinks", () => {
  test("replaces the target and keeps anchor, link text and embed; code stays", () => {
    const md = "[[Old]] [[old#T|a]] ![[Old#^b]] `[[Old]]` [[Other]]";
    const out = rewriteLinks(md, (l) => (l.target.toLowerCase() === "old" ? { target: "New" } : null));
    expect(out).toEqual({ md: "[[New]] [[New#T|a]] ![[New#^b]] `[[Old]]` [[Other]]", count: 3 });
    // New link text only when asked for; null removes the link text.
    expect(rewriteLinks("[[Old]] [[Old|a]]", () => ({ target: "x", linkText: "New" })).md).toBe(
      "[[x|New]] [[x|New]]",
    );
    expect(rewriteLinks("[[Old|a]]", () => ({ target: "x", linkText: null })).md).toBe("[[x]]");
  });
});

describe("resolveTarget", () => {
  test("an alternate title also answers under the page's folder", () => {
    const pages = [{ slug: "database", title: "Postgres", folder: "Architecture", aliases: ["Database"] }];
    expect(resolveTarget("Architecture/Database", pages)?.slug).toBe("database");
    expect(resolveTarget("Elsewhere/Database", pages)).toBeUndefined();
  });

  const page = (slug: string, title: string, folder = "", aliases: string[] = []) => ({
    slug,
    title,
    folder,
    aliases,
  });

  test("slug, title, folder/title, alias and slug of the text, in that order; without .md", () => {
    const pages = [
      page("plan", "Other"),
      page("x", "Plan", "a"),
      page("y", "Target", "b", ["Goal"]),
      page("meeting-notes", "Notes", "c"),
    ];
    expect(resolveTarget("Plan", pages)?.slug).toBe("plan");
    expect(resolveTarget("a/Plan.md", pages)?.slug).toBe("x");
    expect(resolveTarget("goal", pages)?.slug).toBe("y");
    expect(resolveTarget("Meeting Notés", pages)?.slug).toBe("meeting-notes");
    expect(resolveTarget("  ", pages)).toBeUndefined();
  });

  test("tie: shortest folder and then the slug, whatever the list order", () => {
    const pages = [
      page("meeting-2", "Meeting", "bb"),
      page("meeting", "Meeting", "aa"),
      page("r3", "Meeting", "a/b"),
    ];
    for (let i = 0; i < 20; i++) {
      const shuffled = [...pages].sort(() => Math.random() - 0.5);
      expect(resolveTarget("Meeting", shuffled)?.slug).toBe("meeting");
    }
    expect(slugify("Réunion Agenda!")).toBe("reunion-agenda");
  });

  test("tie: a page the whole workspace reads wins over a restricted one, even with a shorter folder", () => {
    const pages = [
      { ...page("plan-restricted", "Plan", ""), restricted: true },
      page("plan", "Plan", "deep/folder"),
    ];
    expect(resolveTarget("Plan", pages)?.slug).toBe("plan");
    expect(resolveTarget("Plan", [pages[0] as (typeof pages)[0]])?.slug).toBe("plan-restricted");
  });

  test("createTargetIndex matches resolveTarget across all stages, ties and edge cases", () => {
    const pages: (LinkPage & { id: string })[] = [
      // Restricted earlier stage must still beat public later stage.
      { id: "r-slug", slug: "stage-key", title: "Other 1", folder: "deep/a", restricted: true },
      { id: "p-title", slug: "other-title", title: "Stage-Key", folder: "", restricted: false },
      { id: "r-title", slug: "r-title-slug", title: "Title-Key", folder: "deep/b", restricted: true },
      { id: "p-ft", slug: "p-ft-slug", title: "Key", folder: "Dir", restricted: false },
      { id: "r-ft", slug: "r-ft-slug", title: "Item", folder: "A/B", restricted: true },
      {
        id: "p-alias",
        slug: "p-alias-slug",
        title: "Alias Owner",
        folder: "",
        aliases: ["A/B/Item", "Dup", "dup"],
      },
      {
        id: "r-alias",
        slug: "r-alias-slug",
        title: "Restricted Alias",
        folder: "x",
        aliases: ["Alias-Key"],
        restricted: true,
      },
      { id: "p-fa", slug: "p-fa-slug", title: "Folder Alias", folder: "F", aliases: ["Alias-Key", "Sub"] },
      // Ties within title stage: public > restricted, then folder.length, then lexical slug, then input order.
      { id: "tie-restricted", slug: "a-tie", title: "Tie", folder: "", restricted: true },
      { id: "tie-long-folder", slug: "a-tie-2", title: "Tie", folder: "longer", restricted: false },
      { id: "tie-slug-b", slug: "b-tie", title: "Tie", folder: "aa", restricted: false },
      { id: "tie-slug-a", slug: "a-tie-3", title: "Tie", folder: "bb", restricted: false },
      // Exact tie on restricted + folder.length + slug: first entry in input list wins.
      { id: "dup-first", slug: "same-slug", title: "Same", folder: "x", restricted: false },
      { id: "dup-second", slug: "same-slug", title: "Same", folder: "y", restricted: false },
      // Stage 6 slugify fallback & uppercase slug non-match & prototype keys.
      { id: "slugify-hit", slug: "reunion-notes", title: "Unrelated", folder: "z", aliases: null },
      { id: "upper-slug", slug: "UpperSlug", title: "Different", folder: "" },
      { id: "proto-key", slug: "tostring", title: "constructor", folder: "proto", aliases: ["__proto__"] },
    ];

    const queries = [
      "stage-key",
      "STAGE-KEY.md",
      "title-key",
      "Dir/Key",
      "A/B/Item",
      "alias-key",
      "F/Alias-Key",
      "F/Sub.md",
      "Dup",
      "Tie",
      "same-slug",
      "Same",
      "Réunion Notes!",
      "upperslug",
      "toString",
      "constructor",
      "__proto__",
      "proto/constructor",
      "proto/__proto__",
      "   ",
      ".md",
      "missing-target",
    ];

    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };

    for (let trial = 0; trial < 25; trial++) {
      const list = trial === 0 ? pages : [...pages].sort(() => rand() - 0.5);
      const index = createTargetIndex(list);
      for (const q of queries) {
        expect(index.resolve(q)).toBe(resolveTarget(q, list));
      }
    }

    // Explicit stage-order assertions: restricted slug beats public title; restricted folder/title beats public alias.
    const index = createTargetIndex(pages);
    expect(index.resolve("stage-key")?.id).toBe("r-slug");
    expect(index.resolve("A/B/Item")?.id).toBe("r-ft");
    expect(index.resolve("Tie")?.id).toBe("tie-slug-a");
    expect(index.resolve("same-slug")?.id).toBe("dup-first");
    expect(index.resolve("upperslug")).toBeUndefined();
    expect(index.resolve("Réunion Notes!")?.id).toBe("slugify-hit");
  });
});

describe("blocks, headings and tags", () => {
  test("block ids at the end of a line and alone", () => {
    expect(blockIds("Line ^abc\n\n| a |\n|---|\n\n^table-1\n\n`x ^notone`\n")).toEqual(["abc", "table-1"]);
  });

  test("ATX and setext headings, outside code, without markup", () => {
    const md = "Heading\n===\n\n## With **bold** and [[A|link]]\n\n```\n# not\n```\nSub\n---\n";
    expect(headings(md).map((h) => [h.level, h.text])).toEqual([
      [1, "Heading"],
      [2, "With bold and link"],
      [2, "Sub"],
    ]);
  });

  test("body tags: nested, no digits only, no headings and no code", () => {
    const md = "# Heading\n\nText #Project and #team/product, (#between) not #123 nor a#b.\n\n`#code`";
    expect(bodyTags(md).sort()).toEqual(["between", "project", "team/product"]);
  });
});

test("table aliases resolve and keep their escaped delimiter when renamed", () => {
  const md = "| [[Page\\|Label]] | Keep |";
  const page = { slug: "page-2", title: "Page", folder: "" };
  expect(resolveTarget(parseWikiLinks(md)[0]?.target ?? "", [page])).toEqual(page);
  expect(rewriteLinks(md, () => ({ target: "New" }))).toEqual({ md: "| [[New\\|Label]] | Keep |", count: 1 });
});

test("fences in list and quote containers end before outside links", () => {
  for (const [open, body, close] of [
    ["- ```md", "  ", "  ```"],
    ["> ```md", "> ", "> ```"],
    ["- ~~~", "  ", "  ~~~"],
    ["```md", "> ", "```"],
    ["> ```md", "> > ", "> ```"],
  ]) {
    const md = `${open}\n${body}[[Old]]\n${body}\n${body}# Not a heading\n${body}\n${close}\n\n[[Old]]\n`;
    expect(rewriteLinks(md, () => ({ target: "New" }))).toEqual({
      md: `${md.slice(0, md.lastIndexOf("[[Old]]"))}[[New]]\n`,
      count: 1,
    });
    expect(headings(md)).toEqual([]);
  }
});

test("long unmatched delimiter runs stay literal and preserve following links", () => {
  for (const source of [`x ${"`".repeat(40000)}x`, `${"[".repeat(40000)}x`]) {
    expect(parseWikiLinks(`${source}\n\n[[Outside]]`).map((l) => l.target)).toEqual(["Outside"]);
  }
  expect(parseWikiLinks("`` unmatched `[[Hidden]]` [[Visible]]").map((l) => l.target)).toEqual(["Visible"]);
});

test("CRLF headings and literal underscores keep their anchor text", () => {
  expect(headings("# Main\r\n\r\nSub\r\n---\r\n")).toEqual([
    { level: 1, text: "Main", line: 0 },
    { level: 2, text: "Sub", line: 2 },
  ]);
  expect(headings("## API_key and `a_b` with **bold** and _italic_")[0]?.text).toBe(
    "API_key and a_b with bold and italic",
  );
});

test("comments can surround fences without exposing links, headings or tags", () => {
  for (const fence of ["```md", "~~~md"]) {
    const comment = `%%\n## Hidden [[Old]] #hidden\n${fence}\nexample\n${fence.slice(0, 3)}\n## Hidden [[Old]] #hidden\n%%\n\n`;
    const source = `${comment}## Visible\n[[Old]] #visible\n`;
    expect(parseWikiLinks(source).map((link) => link.start)).toEqual([source.lastIndexOf("[[Old]]")]);
    expect(rewriteLinks(source, () => ({ target: "New" }))).toEqual({
      md: `${comment}## Visible\n[[New]] #visible\n`,
      count: 1,
    });
    expect(headings(source).map((heading) => heading.text)).toEqual(["Visible"]);
    expect(bodyTags(source)).toEqual(["visible"]);
  }
});

test("overlapping comment enclosing tilde fence hides trailing links, block ids, headings and tags", () => {
  const hiddenOnly = "%%\n~~~\ncode\n~~~\n[[private]]\n%%";
  expect(parseWikiLinks(hiddenOnly)).toEqual([]);
  // codeRanges still keeps the enclosed fence entry for callers that filter fences by opening marker.
  expect(codeRanges(hiddenOnly).length).toBe(2);

  const mixed = [
    "%%",
    "~~~",
    "code",
    "~~~",
    "[[private]]",
    "hidden line ^secret-id",
    "## Secret Heading",
    "#secret-tag",
    "%%",
    "",
    "[[public]]",
    "visible line ^public-id",
    "## Public Heading",
    "#public-tag",
  ].join("\n");
  expect(parseWikiLinks(mixed).map((l) => l.target)).toEqual(["public"]);
  expect(blockIds(mixed)).toEqual(["public-id"]);
  expect(headings(mixed).map((h) => h.text)).toEqual(["Public Heading"]);
  expect(bodyTags(mixed)).toEqual(["public-tag"]);
});

test.each([
  ["***Important***", "Important"],
  ["___Important___", "Important"],
  ["**bold *italic***", "bold italic"],
  ["__bold _italic___", "bold italic"],
  ["*italic **bold***", "italic bold"],
  ["_italic __bold___", "italic bold"],
  ["API_key and `***a_b***` with **_nested_**", "API_key and ***a_b*** with nested"],
  ["Literal \\*stars\\* and under_score", "Literal *stars* and under_score"],
])("nested emphasis is omitted from heading anchors: %s", (markup, text) => {
  expect(headings(`## ${markup}`)[0]?.text).toBe(text);
  expect(headings(`${markup}\n---\n`)[0]?.text).toBe(text);
});

describe("cleanHeading", () => {
  test("preserves ~~ and == inside inline code spans while stripping them outside", () => {
    expect(cleanHeading("`~~foo~~`")).toBe("~~foo~~");
    expect(cleanHeading("`==bar==`")).toBe("==bar==");
    expect(cleanHeading("~~outer~~ and `~~inner~~` and ==outer== and `==inner==`")).toBe(
      "outer and ~~inner~~ and outer and ==inner==",
    );
    expect(cleanHeading("`` `~~nested~~` `` and `` `==nested==` ``")).toBe("`~~nested~~` and `==nested==`");
    expect(cleanHeading("~~strike **bold**~~ and ==hi *em*==")).toBe("strike bold and hi em");
    expect(cleanHeading("~~a `b` c~~")).toBe("~~a b c~~");
    expect(cleanHeading("**`~~code~~`** and _`==code==`_")).toBe("~~code~~ and ==code==");
  });

  test.each([
    ["`` `code` ``", "`code`"],
    ["x ``  `code`  `` y", "x  `code`  y"],
    ["` a ` and `  a  ` y", "a and  a  y"],
    ["x ` ` y", "x   y"],
    ["\\`foo`", "`foo`"],
    ["\\``bar`", "`bar"],
    ["foo_bar_baz and a__b__c and a*b*c", "foo_bar_baz and a__b__c and abc"],
    ["foo*bar**baz*qux** and a**b*c**d", "foobar**bazqux** and ab*cd"],
    ["**a***b** and *foo _bar* baz_", "a*b** and foo _bar baz_"],
    ["a—_b_—c and a€_b_€c and a😀_b_😀c", "a—b—c and a€b€c and a😀_b_😀c"],
    ["[[Folder/Page|Alias]] and ![[img.png|300]] and [link](https://example.com)", "Alias and 300 and link"],
    ["[a [b *c*](u1) *d*](u2) and ![![x](y)](z)", "a b c d and !"],
    ["<https://example.com> and <user@example.com>", "https://example.com and user@example.com"],
    ['<span title="*a*">*b*</span> and <!-- *c* -->', '<span title="*a*">b</span> and <!-- *c* -->'],
    ["&amp; &mdash; &#65; &#x21; &#0; &constructor; &toString;", "& — A ! \ufffd &constructor; &toString;"],
    ["Heading   ^block-1  ", "Heading"],
    ["Heading ^block-1 ` `", "Heading ^block-1"],
    ["# Hash and > quote and - list", "# Hash and > quote and - list"],
    ["[a[b]](a\\ `~~z~~`/`==q==`)", "[a[b]](a\\ ~~z~~/==q==)"],
    ["<x\u00a0a='`~~z~~ ==q==`'>", "<x\u00a0a='~~z~~ ==q=='>"],
    [`[a[b]](${"(".repeat(32)}x${")".repeat(33)}`, "a[b]"],
    [`[a[b]](${"(".repeat(33)}x${")".repeat(34)}`, `[a[b]](${"(".repeat(33)}x${")".repeat(34)}`],
    ["Caf&eacute; &tilde; &#128; &#x9f; &#xfdd0; &#xffff;", "Caf\u00e9 \u02dc \ufffd \ufffd \ufffd \ufffd"],
    ["_**a****b*_", "a*b"],
    ["**a****b*", "**a***b"],
    ["_a**b*******c***_", "ab**c"],
    ["a\v_b_", "a\vb"],
    ["<dev!ops@example.com> and <abc:foo\u007fbar>", "<dev!ops@example.com> and <abc:foo\u007fbar>"],
    ['[a[b]](<[c[d]](u "title")> "bad)', '[a[b]](<c[d]> "bad)'],
    ["[a[b]](<[c[d]](u 'title')> 'bad)", "[a[b]](<c[d]> 'bad)"],
  ])("matches CommonMark inline stripping for %s", (input, expected) => {
    expect(cleanHeading(input)).toBe(expected);
  });

  test("runs in linear time on adversarial delimiter and link inputs", () => {
    // Warm up JIT once before timing linear-time bounds.
    cleanHeading("*a ".repeat(64) + " b*".repeat(64));

    const inputs = [
      "[[".repeat(25000),
      "[".repeat(40000),
      "[a](".repeat(20000),
      `${"[a[b]c](".repeat(8000)})`,
      '[a[b]]("'.repeat(8000),
      `${"[\\]".repeat(2000)}${"[a[b]c](d)".repeat(2000)}`,
      "*a ".repeat(8000) + " b*".repeat(8000),
      "_a ".repeat(8000) + " b_".repeat(8000),
      "`".repeat(40000),
      "<!--".repeat(20000),
      "&".repeat(40000),
    ];
    for (const input of inputs) {
      const t0 = performance.now();
      const out = cleanHeading(input);
      const elapsed = performance.now() - t0;
      expect(out.length).toBeGreaterThan(0);
      expect(elapsed).toBeLessThan(100);
    }
  });
});
