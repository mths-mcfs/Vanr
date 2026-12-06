// Minifies Drizzle's generated meta/*_snapshot.json files to a single line so migration PRs
// don't add ~19k lines of indented JSON to GitHub's line counter.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SNAPSHOT_SUFFIX = "_snapshot.json";
export const META_DIR = join(import.meta.dir, "..", "drizzle", "meta");

export function isSnapshotFile(name: string): boolean {
  return name.endsWith(SNAPSHOT_SUFFIX);
}

export function compactSnapshotText(raw: string): string {
  return `${JSON.stringify(JSON.parse(raw))}\n`;
}

/** Rewrites every expanded `*_snapshot.json` in `metaDir` to one line and returns the changed filenames. */
export function compactSnapshots(metaDir: string = META_DIR): string[] {
  const changed: string[] = [];
  for (const name of readdirSync(metaDir).filter(isSnapshotFile).sort()) {
    const path = join(metaDir, name);
    const raw = readFileSync(path, "utf8");
    const compacted = compactSnapshotText(raw);
    if (raw !== compacted) {
      writeFileSync(path, compacted, "utf8");
      changed.push(name);
    }
  }
  return changed;
}

if (import.meta.main) {
  const changed = compactSnapshots();
  if (changed.length === 0) console.log("snapshots: already compact");
  else console.log(`snapshots: compacted ${changed.length} file(s): ${changed.join(", ")}`);
}
