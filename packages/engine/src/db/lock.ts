// Two PGlite instances on one directory corrupt it silently.
import { lstatSync, mkdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function errorCode(e: unknown): unknown {
  return e instanceof Error && "code" in e ? e.code : undefined;
}

/** Resolves symlinks even when trailing path segments do not exist yet. */
function realPath(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  for (let hops = 0; hops < 64; ) {
    try {
      return join(realpathSync(current), ...missing.toReversed());
    } catch (e) {
      if (errorCode(e) !== "ENOENT") throw e;
    }
    let link: string | null = null;
    try {
      if (lstatSync(current).isSymbolicLink()) link = readlinkSync(current);
    } catch (e) {
      if (errorCode(e) !== "ENOENT") throw e;
    }
    if (link !== null) {
      current = resolve(dirname(current), link);
      hops++;
      continue;
    }
    const parent = dirname(current);
    if (parent === current) break;
    missing.push(basename(current));
    current = parent;
  }
  return resolve(path);
}

/** Exclusive `<real>.lock`; empty files also reject, stale locks need manual removal, release is idempotent. */
export function lockDataDir(dataDir: string): () => void {
  const dir = realPath(dataDir);
  mkdirSync(dirname(dir), { recursive: true });
  const lock = `${dir}.lock`;
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch (e) {
    if (errorCode(e) !== "EEXIST") throw e;
    throw new Error(`database directory ${dir} is already open or has an unreleased lock at ${lock}`);
  }
  let released = false;
  return () => {
    if (released) return;
    rmSync(lock);
    released = true;
  };
}
