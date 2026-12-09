// The wiki's tree as the rows of one list: a folder, then what is inside it one step further in. A
// folder path "Guides/Onboarding" is two folders, the second inside the first, and a folder with no
// page of its own still shows when a folder under it has one. Folders come first, by name; pages
// keep the order the server gave.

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
