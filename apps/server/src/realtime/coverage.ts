import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const FILE = join(import.meta.dir, "../../../../.coverage/ws-emitted.txt");
const seen = new Set<string>();

export function recordEmitted(type: string): void {
  if (process.env.COVERAGE !== "1" || seen.has(type)) return;
  seen.add(type);
  mkdirSync(dirname(FILE), { recursive: true });
  appendFileSync(FILE, `${type}\n`);
}
