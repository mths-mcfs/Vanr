// The wiki's tree helpers:
// 1. `treeLines`: flat folder/page rows used by the virtualized index.
// 2. `buildPageTree`, `canMoveUnder`, `filterPageTree`, `findPageAncestorIds`, `planSiblingReorder`:
//    Notion-style nested page hierarchy built from `parentId` (with `folder` fallback for root
//    pages), deterministic `sortOrder` + title sorting, cycle guards, and quick filtering.

export type TreeLine<P> =
  | { kind: "folder"; path: string; name: string; depth: number; open: boolean }
  | { kind: "page"; page: P; depth: number };

type Node<P> = { folders: Map<string, Node<P>>; pages: P[] };

const node = <P>(): Node<P> => ({ folders: new Map(), pages: [] });

/** The rows of the tree, top to bottom. The pages of a closed folder, and what it holds, are left out. */
export function treeLines<P extends { folder: string }>(
  pages: readonly P[],
  closed: ReadonlySet<string> = new Set(),
): TreeLine<P>[] {
  const root = node<P>();
  for (const page of pages) {
    let at = root;
    for (const part of page.folder.split("/").filter((each) => each.trim() !== "")) {
      const next = at.folders.get(part) ?? node<P>();
      at.folders.set(part, next);
      at = next;
    }
    at.pages.push(page);
  }
  const lines: TreeLine<P>[] = [];
  const walk = (at: Node<P>, prefix: string, depth: number) => {
    for (const [name, inner] of [...at.folders].sort(([a], [b]) => a.localeCompare(b))) {
      const path = prefix === "" ? name : `${prefix}/${name}`;
      const open = !closed.has(path);
      lines.push({ kind: "folder", path, name, depth, open });
      if (open) walk(inner, path, depth + 1);
    }
    for (const page of at.pages) lines.push({ kind: "page", page, depth });
  };
  walk(root, "", 0);
  return lines;
}

export type PageTreeInput = {
  readonly id?: string;
  readonly slug: string;
  readonly title: string;
  readonly folder: string;
  readonly altTitles?: readonly string[];
  readonly parentId?: string | null;
  readonly sortOrder?: number | null;
};

export type PageTreePageNode<P extends PageTreeInput = PageTreeInput> = {
  readonly kind: "page";
  /** Stable identifier: `page.id ?? page.slug`. */
  readonly id: string;
  readonly page: P;
  readonly children: readonly PageTreeNode<P>[];
};

export type PageTreeFolderNode<P extends PageTreeInput = PageTreeInput> = {
  readonly kind: "folder";
  /** Stable identifier: `folder:<path>`. */
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly children: readonly PageTreeNode<P>[];
};

export type PageTreeNode<P extends PageTreeInput = PageTreeInput> =
  | PageTreePageNode<P>
  | PageTreeFolderNode<P>;

/** Stable identifier for a wiki page in tree operations. */
export function pageIdOf(page: Pick<PageTreeInput, "id" | "slug">): string {
  return page.id ?? page.slug;
}

/** Stable identifier for a virtual folder node in the sidebar tree. */
export function folderNodeId(path: string): string {
  return `folder:${path}`;
}

/**
 * Deterministic sibling comparison: finite `sortOrder` ascending first, then title
 * (case-insensitive, then exact), then stable page id/slug fallback.
 */
export function comparePages(a: PageTreeInput, b: PageTreeInput): number {
  const aHas = typeof a.sortOrder === "number" && Number.isFinite(a.sortOrder);
  const bHas = typeof b.sortOrder === "number" && Number.isFinite(b.sortOrder);
  if (aHas && bHas && a.sortOrder !== b.sortOrder) {
    return (a.sortOrder as number) - (b.sortOrder as number);
  }
  if (aHas !== bHas) return aHas ? -1 : 1;
  const byTitle = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
  if (byTitle !== 0) return byTitle;
  const byExact = a.title.localeCompare(b.title);
  if (byExact !== 0) return byExact;
  return pageIdOf(a).localeCompare(pageIdOf(b));
}

/**
 * Resolves each visible page's effective parent id so the resulting graph is always a
 * cycle-free forest and no page is ever dropped:
 * - Missing or invisible `parentId` becomes `null`.
 * - Self-parent or back-edges that would close a cycle are deterministically broken to `null`.
 */
export function resolveEffectiveParents<P extends PageTreeInput>(
  pages: readonly P[],
): Map<string, string | null> {
  const byId = new Map<string, P>();
  for (const page of pages) byId.set(pageIdOf(page), page);

  const effective = new Map<string, string | null>();
  const orderedIds = [...byId.keys()].sort((a, b) => a.localeCompare(b));
  for (const id of orderedIds) {
    const page = byId.get(id);
    const rawParent = page?.parentId ?? null;
    if (rawParent === null || rawParent === id || !byId.has(rawParent)) {
      effective.set(id, null);
      continue;
    }
    let cursor: string | null | undefined = rawParent;
    let createsCycle = false;
    const seen = new Set<string>([id]);
    while (cursor != null) {
      if (seen.has(cursor)) {
        createsCycle = true;
        break;
      }
      seen.add(cursor);
      cursor = effective.get(cursor);
    }
    effective.set(id, createsCycle ? null : rawParent);
  }
  return effective;
}

type FolderBucket<P extends PageTreeInput> = {
  folders: Map<string, FolderBucket<P>>;
  pages: P[];
};

const folderBucket = <P extends PageTreeInput>(): FolderBucket<P> => ({
  folders: new Map(),
  pages: [],
});

/**
 * Builds a Notion-style hierarchical tree from `WikiPageSummary[]`:
 * - Pages whose `parentId` is visible nest directly under that parent page.
 * - Root pages (no visible parent, or promoted to break a cycle) group under `folder` segments
 *   when `folder` is non-empty, or sit directly at root when `folder` is empty.
 * - Siblings are sorted deterministically by `sortOrder`, then title, then id/slug.
 */
export function buildPageTree<P extends PageTreeInput>(pages: readonly P[]): PageTreeNode<P>[] {
  const effectiveParent = resolveEffectiveParents(pages);
  const childrenByParent = new Map<string, P[]>();
  const rootPages: P[] = [];

  for (const page of pages) {
    const id = pageIdOf(page);
    const parentId = effectiveParent.get(id) ?? null;
    if (parentId === null) {
      rootPages.push(page);
    } else {
      const list = childrenByParent.get(parentId);
      if (list === undefined) childrenByParent.set(parentId, [page]);
      else list.push(page);
    }
  }

  const buildPageNode = (page: P): PageTreePageNode<P> => {
    const id = pageIdOf(page);
    const kids = [...(childrenByParent.get(id) ?? [])].sort(comparePages);
    return {
      kind: "page",
      id,
      page,
      children: kids.map(buildPageNode),
    };
  };

  const rootBucket = folderBucket<P>();
  for (const page of rootPages) {
    let at = rootBucket;
    for (const part of page.folder.split("/").filter((each) => each.trim() !== "")) {
      const next = at.folders.get(part) ?? folderBucket<P>();
      at.folders.set(part, next);
      at = next;
    }
    at.pages.push(page);
  }

  const buildBucket = (bucket: FolderBucket<P>, prefix: string): PageTreeNode<P>[] => {
    const folders: PageTreeFolderNode<P>[] = [...bucket.folders]
      .sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: "base" }) || a.localeCompare(b))
      .map(([name, inner]) => {
        const path = prefix === "" ? name : `${prefix}/${name}`;
        return {
          kind: "folder",
          id: folderNodeId(path),
          path,
          name,
          children: buildBucket(inner, path),
        };
      });
    const sortedPages = [...bucket.pages].sort(comparePages).map(buildPageNode);
    return [...folders, ...sortedPages];
  };

  return buildBucket(rootBucket, "");
}

/**
 * Returns `false` if moving `draggedId` under `targetParentId` would move a page into itself,
 * into any of its descendants, or into an unknown/invisible page. Moving to root (`null`) is
 * always allowed for a non-empty `draggedId`.
 */
export function canMoveUnder<P extends Pick<PageTreeInput, "id" | "slug" | "parentId">>(
  pages: readonly P[],
  draggedId: string,
  targetParentId: string | null,
): boolean {
  if (draggedId === "") return false;
  if (targetParentId === null) return true;
  if (targetParentId === draggedId) return false;

  const parentById = new Map<string, string | null>();
  for (const page of pages) {
    parentById.set(pageIdOf(page), page.parentId ?? null);
  }
  if (!parentById.has(targetParentId)) return false;

  const seen = new Set<string>();
  let cursor: string | null = targetParentId;
  while (cursor !== null) {
    if (cursor === draggedId) return false;
    if (seen.has(cursor)) break;
    seen.add(cursor);
    cursor = parentById.get(cursor) ?? null;
  }
  return true;
}

/**
 * Filters a page tree by `query`, keeping every matching node and all ancestors leading to any
 * matching descendant so nested results remain reachable in context.
 */
export function filterPageTree<P extends PageTreeInput>(
  nodes: readonly PageTreeNode<P>[],
  query: string,
): PageTreeNode<P>[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...nodes];

  const matchNode = (item: PageTreeNode<P>): PageTreeNode<P> | null => {
    const matchedChildren = item.children
      .map(matchNode)
      .filter((child): child is PageTreeNode<P> => child !== null);
    const selfMatches =
      item.kind === "page"
        ? item.page.title.toLowerCase().includes(needle) ||
          item.page.slug.toLowerCase().includes(needle) ||
          (item.page.altTitles ?? []).some((alias) => alias.toLowerCase().includes(needle))
        : item.name.toLowerCase().includes(needle);
    if (!selfMatches && matchedChildren.length === 0) return null;
    if (item.kind === "folder") {
      return {
        ...item,
        children: selfMatches && matchedChildren.length === 0 ? item.children : matchedChildren,
      };
    }
    return { ...item, children: matchedChildren };
  };

  return nodes.map(matchNode).filter((item): item is PageTreeNode<P> => item !== null);
}

/**
 * Finds the ancestor node ids (folders and parent pages, outermost first) of the page with
 * `targetSlug` in `nodes`, so the sidebar can auto-expand the path to the active page.
 */
export function findPageAncestorIds<P extends PageTreeInput>(
  nodes: readonly PageTreeNode<P>[],
  targetSlug: string,
): string[] {
  const walk = (list: readonly PageTreeNode<P>[], trail: string[]): string[] | null => {
    for (const item of list) {
      if (item.kind === "page" && item.page.slug === targetSlug) return trail;
      if (item.children.length > 0) {
        const found = walk(item.children, [...trail, item.id]);
        if (found !== null) return found;
      }
    }
    return null;
  };
  return walk(nodes, []) ?? [];
}

export type FlatTreeRow<P extends PageTreeInput = PageTreeInput> =
  | {
      readonly kind: "folder";
      readonly id: string;
      readonly node: PageTreeFolderNode<P>;
      readonly depth: number;
      readonly isOpen: boolean;
    }
  | {
      readonly kind: "page";
      readonly id: string;
      readonly node: PageTreePageNode<P>;
      readonly depth: number;
      readonly hasChildren: boolean;
      readonly isOpen: boolean;
    };

/**
 * Flattens the currently visible (expanded) page tree into a linear list of rows with depth,
 * suitable for virtualized rendering in the sidebar without mounting collapsed subtrees.
 */
export function flattenVisibleTree<P extends PageTreeInput>(
  nodes: readonly PageTreeNode<P>[],
  expanded: ReadonlySet<string>,
  forceExpanded = false,
): FlatTreeRow<P>[] {
  const rows: FlatTreeRow<P>[] = [];
  const walk = (list: readonly PageTreeNode<P>[], depth: number) => {
    for (const item of list) {
      if (item.kind === "folder") {
        const isOpen = forceExpanded || expanded.has(item.id);
        rows.push({ kind: "folder", id: item.id, node: item, depth, isOpen });
        if (isOpen && item.children.length > 0) walk(item.children, depth + 1);
      } else {
        const hasChildren = item.children.length > 0;
        const isOpen = hasChildren && (forceExpanded || expanded.has(item.id));
        rows.push({ kind: "page", id: item.id, node: item, depth, hasChildren, isOpen });
        if (isOpen) walk(item.children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return rows;
}

const ORDER_STEP = 1000;
const ORDER_EPSILON = 1e-6;

export type SortOrderUpdate = { readonly id: string; readonly slug: string; readonly sortOrder: number };

/**
 * Computes deterministic finite `sortOrder` assignments to place `dragged` at `targetIndex`
 * among `siblings` (excluding `dragged` itself if already present).
 *
 * Returns the primary `sortOrder` for `dragged` plus any sibling updates needed when
 * predecessors still have `sortOrder === null` or adjacent orders are too close to bisect.
 */
export function planSiblingReorder<P extends PageTreeInput>(
  siblings: readonly P[],
  dragged: P,
  targetIndex: number,
): { readonly sortOrder: number; readonly siblingUpdates: readonly SortOrderUpdate[] } {
  const draggedId = pageIdOf(dragged);
  const others = siblings.filter((each) => pageIdOf(each) !== draggedId).sort(comparePages);
  const clamped = Math.max(0, Math.min(targetIndex, others.length));
  const prev = clamped > 0 ? others[clamped - 1] : undefined;
  const next = clamped < others.length ? others[clamped] : undefined;

  const prevOrder =
    prev !== undefined && typeof prev.sortOrder === "number" && Number.isFinite(prev.sortOrder)
      ? prev.sortOrder
      : null;
  const nextOrder =
    next !== undefined && typeof next.sortOrder === "number" && Number.isFinite(next.sortOrder)
      ? next.sortOrder
      : null;

  if (prev === undefined) {
    return {
      sortOrder: nextOrder !== null ? nextOrder - ORDER_STEP : 0,
      siblingUpdates: [],
    };
  }

  if (prevOrder !== null) {
    if (nextOrder === null) {
      return { sortOrder: prevOrder + ORDER_STEP, siblingUpdates: [] };
    }
    if (nextOrder - prevOrder > ORDER_EPSILON) {
      return { sortOrder: (prevOrder + nextOrder) / 2, siblingUpdates: [] };
    }
    // Precision exhausted between two adjacent finite sortOrders: reindex all siblings cleanly.
    const nextList = [...others.slice(0, clamped), dragged, ...others.slice(clamped)];
    const updates: SortOrderUpdate[] = [];
    let draggedOrder = (clamped + 1) * ORDER_STEP;
    nextList.forEach((item, index) => {
      const value = (index + 1) * ORDER_STEP;
      if (pageIdOf(item) === draggedId) draggedOrder = value;
      else updates.push({ id: pageIdOf(item), slug: item.slug, sortOrder: value });
    });
    return { sortOrder: draggedOrder, siblingUpdates: updates };
  }

  // `prev` has `sortOrder === null`: number unnumbered predecessors up to `clamped` so `dragged`
  // sorts strictly after `prev` (finite numbers always sort before `null`).
  const updates: SortOrderUpdate[] = [];
  let lastOrder = 0;
  for (let i = 0; i < clamped; i += 1) {
    const item = others[i];
    if (item === undefined) continue;
    if (typeof item.sortOrder === "number" && Number.isFinite(item.sortOrder)) {
      lastOrder = item.sortOrder;
    } else {
      lastOrder += ORDER_STEP;
      updates.push({ id: pageIdOf(item), slug: item.slug, sortOrder: lastOrder });
    }
  }
  return { sortOrder: lastOrder + ORDER_STEP, siblingUpdates: updates };
}
