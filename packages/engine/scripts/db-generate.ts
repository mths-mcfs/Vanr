// Runs `drizzle-kit generate` forwarding CLI flags, then compacts generated `meta/*_snapshot.json` files.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { compactSnapshots } from "./compact-snapshots.ts";

const ENGINE_DIR = join(import.meta.dir, "..");
const LOCAL_BIN = join(ENGINE_DIR, "node_modules", ".bin", "drizzle-kit");
const ROOT_BIN = join(ENGINE_DIR, "..", "..", "node_modules", ".bin", "drizzle-kit");

const bin = existsSync(LOCAL_BIN) ? LOCAL_BIN : existsSync(ROOT_BIN) ? ROOT_BIN : "drizzle-kit";

const proc = Bun.spawn([bin, "generate", ...process.argv.slice(2)], {
  cwd: ENGINE_DIR,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
const code = await proc.exited;
if (code !== 0) process.exit(code);

const changed = compactSnapshots();
if (changed.length > 0) {
  console.log(`compacted ${changed.length} snapshot(s): ${changed.join(", ")}`);
}
