// The tree of the index: folders before pages, a folder inside another one step further in, and a
// closed folder hides all it holds.
import { describe, expect, test } from "bun:test";
import { treeLines } from "./tree.ts";

const page = (title: string, folder = "") => ({ title, folder });
const read = (lines: ReturnType<typeof treeLines<{ title: string; folder: string }>>) =>
  lines.map((line) =>
    line.kind === "folder"
      ? `${"  ".repeat(line.depth)}${line.name}/`
      : `${"  ".repeat(line.depth)}${line.page.title}`,
  );

describe("the wiki's tree", () => {
  const pages = [
    page("Holidays"),
    page("Onboarding", "Guides/People"),
    page("Press checklist", "Print"),
    page("Style", "Guides"),
    page("Ink suppliers", "Print"),
  ];

  test("folders come first by name, each page one step inside its folder, in the server's order", () => {
    expect(read(treeLines(pages))).toEqual([
      "Guides/",
      "  People/",
      "    Onboarding",
      "  Style",
      "Print/",
      "  Press checklist",
      "  Ink suppliers",
      "Holidays",
    ]);
  });

  test("a closed folder hides its pages and the folders inside it", () => {
    expect(read(treeLines(pages, new Set(["Guides"])))).toEqual([
      "Guides/",
      "Print/",
      "  Press checklist",
      "  Ink suppliers",
      "Holidays",
    ]);
  });

  test("stray slashes and spaces around a folder make no empty folder", () => {
    expect(read(treeLines([page("Note", "/Print/ ")]))).toEqual(["Print/", "  Note"]);
  });
});
