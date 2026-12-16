// The wiki's tree helpers: flat index rows (`treeLines`) and the Notion-style nested page tree
// (`buildPageTree`, `canMoveUnder`, `filterPageTree`, `findPageAncestorIds`, `planSiblingReorder`).
import { describe, expect, test } from "bun:test";
import {
  buildPageTree,
  canMoveUnder,
  comparePages,
  filterPageTree,
  findPageAncestorIds,
  flattenVisibleTree,
  folderNodeId,
  type PageTreeInput,
  type PageTreeNode,
  planSiblingReorder,
  treeLines,
} from "./tree.ts";

const page = (title: string, folder = "") => ({ title, folder });
const read = (lines: ReturnType<typeof treeLines<{ title: string; folder: string }>>) =>
  lines.map((line) =>
    line.kind === "folder"
      ? `${"  ".repeat(line.depth)}${line.name}/`
      : `${"  ".repeat(line.depth)}${line.page.title}`,
  );

const item = (
  overrides: Partial<PageTreeInput> & { slug: string; title: string },
): PageTreeInput & { id: string } => ({
  id: overrides.id ?? `pg_${overrides.slug}`,
  folder: overrides.folder ?? "",
  parentId: overrides.parentId ?? null,
  sortOrder: overrides.sortOrder ?? null,
  altTitles: overrides.altTitles ?? [],
  ...overrides,
});

const outline = (nodes: readonly PageTreeNode<PageTreeInput>[], depth = 0): string[] =>
  nodes.flatMap((node) => [
    `${"  ".repeat(depth)}${node.kind === "folder" ? `${node.name}/` : node.page.title}`,
    ...outline(node.children, depth + 1),
  ]);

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

describe("buildPageTree", () => {
  test("nests pages by parentId, groups foldered roots as fallback, and sorts siblings by sortOrder then title", () => {
    const pages = [
      item({ slug: "zeta", title: "Zeta", sortOrder: 10 }),
      item({ slug: "alpha", title: "Alpha", sortOrder: 20 }),
      item({ slug: "beta", title: "Beta" }),
      item({ slug: "child-b", title: "Child B", parentId: "pg_zeta", sortOrder: 2 }),
      item({ slug: "child-a", title: "Child A", parentId: "pg_zeta", sortOrder: 1 }),
      item({ slug: "grandchild", title: "Grandchild", parentId: "pg_child-a" }),
      item({ slug: "press", title: "Press checklist", folder: "Print" }),
      item({ slug: "press-child", title: "Press notes", folder: "Print", parentId: "pg_press" }),
    ];

    expect(outline(buildPageTree(pages))).toEqual([
      "Print/",
      "  Press checklist",
      "    Press notes",
      "Zeta",
      "  Child A",
      "    Grandchild",
      "  Child B",
      "Alpha",
      "Beta",
    ]);
  });

  test("promotes pages whose parentId is missing or invisible to root or their folder fallback", () => {
    const pages = [
      item({ slug: "orphan-root", title: "Orphan root", parentId: "pg_restricted" }),
      item({ slug: "orphan-folder", title: "Orphan folder", folder: "Ops", parentId: "pg_purged" }),
    ];

    expect(outline(buildPageTree(pages))).toEqual(["Ops/", "  Orphan folder", "Orphan root"]);
  });

  test("handles self-cycles and multi-node cycles without infinite loops or dropping pages", () => {
    const pages = [
      item({ id: "p1", slug: "one", title: "One", parentId: "p1" }),
      item({ id: "p2", slug: "two", title: "Two", parentId: "p3" }),
      item({ id: "p3", slug: "three", title: "Three", parentId: "p2" }),
      item({ id: "p4", slug: "four", title: "Four", parentId: "p5" }),
      item({ id: "p5", slug: "five", title: "Five", parentId: "p6" }),
      item({ id: "p6", slug: "six", title: "Six", parentId: "p4" }),
      item({ id: "p7", slug: "seven", title: "Seven", parentId: "p4" }),
    ];

    const tree = buildPageTree(pages);
    const seenTitles = outline(tree).map((line) => line.trim());
    expect(seenTitles.sort()).toEqual(["Five", "Four", "One", "Seven", "Six", "Three", "Two"]);
  });

  test("sorts tied sortOrders and duplicate titles deterministically by id/slug", () => {
    const pages = [
      item({ id: "p_b", slug: "same-b", title: "Same", sortOrder: 5 }),
      item({ id: "p_a", slug: "same-a", title: "Same", sortOrder: 5 }),
    ];
    const tree = buildPageTree(pages);
    expect(tree.map((node) => node.id)).toEqual(["p_a", "p_b"]);
  });
});

describe("canMoveUnder", () => {
  const pages = [
    item({ id: "a", slug: "a", title: "A" }),
    item({ id: "b", slug: "b", title: "B", parentId: "a" }),
    item({ id: "c", slug: "c", title: "C", parentId: "b" }),
    item({ id: "d", slug: "d", title: "D" }),
  ];

  test("blocks moving a page into itself or any descendant", () => {
    expect(canMoveUnder(pages, "a", "a")).toBe(false);
    expect(canMoveUnder(pages, "a", "b")).toBe(false);
    expect(canMoveUnder(pages, "a", "c")).toBe(false);
    expect(canMoveUnder(pages, "b", "c")).toBe(false);
  });

  test("allows moving to root, sibling, or ancestor and blocks missing target", () => {
    expect(canMoveUnder(pages, "c", null)).toBe(true);
    expect(canMoveUnder(pages, "c", "a")).toBe(true);
    expect(canMoveUnder(pages, "c", "d")).toBe(true);
    expect(canMoveUnder(pages, "a", "d")).toBe(true);
    expect(canMoveUnder(pages, "a", "missing")).toBe(false);
    expect(canMoveUnder(pages, "", null)).toBe(false);
  });

  test("terminates safely when input already contains a cycle", () => {
    const cyclic = [
      item({ id: "x", slug: "x", title: "X", parentId: "y" }),
      item({ id: "y", slug: "y", title: "Y", parentId: "x" }),
      item({ id: "z", slug: "z", title: "Z" }),
    ];
    expect(canMoveUnder(cyclic, "x", "y")).toBe(false);
    expect(canMoveUnder(cyclic, "z", "x")).toBe(true);
  });
});

describe("filterPageTree and findPageAncestorIds", () => {
  const pages = [
    item({ id: "p_root", slug: "handbook", title: "Handbook", folder: "Company" }),
    item({ id: "p_child", slug: "benefits", title: "Benefits", parentId: "p_root" }),
    item({
      id: "p_leaf",
      slug: "dental",
      title: "Dental plan",
      altTitles: ["Tooth care"],
      parentId: "p_child",
    }),
    item({ id: "p_other", slug: "press", title: "Press checklist", folder: "Print" }),
  ];
  const tree = buildPageTree(pages);

  test("keeps ancestors visible when a deeply nested subpage matches", () => {
    expect(outline(filterPageTree(tree, "dental"))).toEqual([
      "Company/",
      "  Handbook",
      "    Benefits",
      "      Dental plan",
    ]);
    expect(outline(filterPageTree(tree, "tooth"))).toEqual([
      "Company/",
      "  Handbook",
      "    Benefits",
      "      Dental plan",
    ]);
  });

  test("returns the full tree for empty queries and empty array when nothing matches", () => {
    expect(outline(filterPageTree(tree, "   "))).toEqual(outline(tree));
    expect(filterPageTree(tree, "nonexistent")).toEqual([]);
  });

  test("finds ancestor folder and page ids for auto-expanding the active page", () => {
    expect(findPageAncestorIds(tree, "dental")).toEqual([folderNodeId("Company"), "p_root", "p_child"]);
    expect(findPageAncestorIds(tree, "press")).toEqual([folderNodeId("Print")]);
    expect(findPageAncestorIds(tree, "missing")).toEqual([]);
  });
});

describe("planSiblingReorder", () => {
  test("computes sortOrder before, between, and after numbered siblings in one write", () => {
    const a = item({ id: "a", slug: "a", title: "A", sortOrder: 1000 });
    const b = item({ id: "b", slug: "b", title: "B", sortOrder: 2000 });
    const c = item({ id: "c", slug: "c", title: "C", sortOrder: 3000 });

    const toStart = planSiblingReorder([a, b, c], c, 0);
    expect(toStart).toEqual({ sortOrder: 0, siblingUpdates: [] });

    const between = planSiblingReorder([a, b, c], c, 1);
    expect(between).toEqual({ sortOrder: 1500, siblingUpdates: [] });

    const toEnd = planSiblingReorder([a, b, c], a, 2);
    expect(toEnd).toEqual({ sortOrder: 4000, siblingUpdates: [] });
  });

  test("numbers unnumbered predecessors when dropping after a page with sortOrder null", () => {
    const a = item({ id: "a", slug: "a", title: "A", sortOrder: null });
    const b = item({ id: "b", slug: "b", title: "B", sortOrder: null });
    const c = item({ id: "c", slug: "c", title: "C", sortOrder: null });

    const plan = planSiblingReorder([a, b, c], a, 1);
    expect(plan.sortOrder).toBe(2000);
    expect(plan.siblingUpdates).toEqual([{ id: "b", slug: "b", sortOrder: 1000 }]);

    const updated = [{ ...a, sortOrder: plan.sortOrder }, { ...b, sortOrder: 1000 }, c].sort(comparePages);
    expect(updated.map((each) => each.id)).toEqual(["b", "a", "c"]);
  });
});

describe("flattenVisibleTree", () => {
  const pages = [
    item({ id: "p_root", slug: "handbook", title: "Handbook", folder: "Company" }),
    item({ id: "p_child", slug: "benefits", title: "Benefits", parentId: "p_root" }),
    item({ id: "p_leaf", slug: "dental", title: "Dental plan", parentId: "p_child" }),
    item({ id: "p_other", slug: "holidays", title: "Holidays" }),
  ];
  const tree = buildPageTree(pages);

  test("omits descendants of collapsed folders and pages and emits depths in display order", () => {
    const collapsed = flattenVisibleTree(tree, new Set());
    expect(collapsed.map((row) => [row.kind, row.id, row.depth])).toEqual([
      ["folder", folderNodeId("Company"), 0],
      ["page", "p_other", 0],
    ]);

    const partial = flattenVisibleTree(tree, new Set([folderNodeId("Company"), "p_root"]));
    expect(partial.map((row) => [row.kind, row.id, row.depth])).toEqual([
      ["folder", folderNodeId("Company"), 0],
      ["page", "p_root", 1],
      ["page", "p_child", 2],
      ["page", "p_other", 0],
    ]);

    const forced = flattenVisibleTree(tree, new Set(), true);
    expect(forced.map((row) => [row.kind, row.id, row.depth])).toEqual([
      ["folder", folderNodeId("Company"), 0],
      ["page", "p_root", 1],
      ["page", "p_child", 2],
      ["page", "p_leaf", 3],
      ["page", "p_other", 0],
    ]);
  });
});
