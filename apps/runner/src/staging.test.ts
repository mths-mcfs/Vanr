import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forceRemoveTree } from "./code-mode/fs-safe";
import { StagingWorkspace } from "./staging";

const base = mkdtempSync(join(tmpdir(), "vanr-i253a5-staging-"));
afterAll(() => forceRemoveTree(base));
let n = 0;

function setup() {
  const target = join(base, `target-${n}`);
  const parent = join(base, `staging-${n++}`);
  mkdirSync(join(target, "src"), { recursive: true });
  writeFileSync(join(target, "a.txt"), "a1\n");
  writeFileSync(join(target, "b.txt"), "b1\n");
  writeFileSync(join(target, "c.txt"), "c1\n");
  writeFileSync(join(target, "src/old.txt"), "old\n");
  const ws = StagingWorkspace.create({ target, parent });
  return { target, parent, ws };
}

const live = (target: string, rel: string) =>
  existsSync(join(target, rel)) ? readFileSync(join(target, rel), "utf8") : null;

/** The work folder as it was before staging, read back file by file. */
const untouched = (target: string) => ({
  a: live(target, "a.txt"),
  b: live(target, "b.txt"),
  c: live(target, "c.txt"),
  old: live(target, "src/old.txt"),
  added: live(target, "new/dir/added.txt"),
});
const ORIGINAL = { a: "a1\n", b: "b1\n", c: "c1\n", old: "old\n", added: null };

/** Three edits, a delete and a file in new folders: five writes in promote order. */
function stageAll(ws: StagingWorkspace) {
  ws.write("a.txt", "a2\n");
  ws.write("b.txt", "b2\n");
  ws.write("c.txt", "c2\n");
  ws.write("new/dir/added.txt", "added\n");
  ws.remove("src/old.txt");
}

describe("staging", () => {
  test("changes stay in the staging until promote; the manifest and the masked diff show them", () => {
    const { target, ws } = setup();
    stageAll(ws);
    writeFileSync(ws.stage("a.txt"), "a2\nsk_live_I253A5\n");
    expect(untouched(target)).toEqual(ORIGINAL);
    expect(ws.read("a.txt")?.toString()).toBe("a2\nsk_live_I253A5\n");
    expect(ws.read("src/old.txt")).toBeNull();
    expect(ws.manifest().map((m) => [m.path, m.change])).toEqual([
      ["a.txt", "modified"],
      ["b.txt", "modified"],
      ["c.txt", "modified"],
      ["new/dir/added.txt", "added"],
      ["src/old.txt", "deleted"],
    ]);
    const diff = ws.diff([["sk_live_I253A5", "[secret KEY]"]]);
    expect(diff).not.toContain("sk_live_I253A5");
    expect(diff).toContain("--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,2 @@\n-a1\n+a2\n+[secret KEY]\n");
    expect(diff).toContain("--- /dev/null\n+++ b/new/dir/added.txt\n@@ -0,0 +1,1 @@\n+added\n");
    expect(diff).toContain("--- a/src/old.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-old\n");
  });

  test("promote writes every change; discard removes the staging", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const r = ws.promote();
    expect(r).toEqual({
      status: "promoted",
      promoted: ["a.txt", "b.txt", "c.txt", "new/dir/added.txt", "src/old.txt"],
      rolledBack: [],
      conflicts: [],
    });
    expect(untouched(target)).toEqual({ a: "a2\n", b: "b2\n", c: "c2\n", old: null, added: "added\n" });
    ws.discard();
    expect(existsSync(ws.dir)).toBe(false);
  });

  test("an edit in the work folder after staging: conflicted at preflight, nothing written", () => {
    const { target, ws } = setup();
    stageAll(ws);
    writeFileSync(join(target, "c.txt"), "someone else\n");
    writeFileSync(join(target, "new-elsewhere.txt"), "x");
    const r = ws.promote();
    expect(r.status).toBe("conflicted");
    expect(r.conflicts.map((c) => [c.path, c.phase, c.reason])).toEqual([["c.txt", "preflight", "modified"]]);
    expect(untouched(target)).toEqual({ ...ORIGINAL, c: "someone else\n" });
  });

  test("a competing edit at commit time: the writes already made are undone, the edit is kept", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const r = ws.promote({
      progress: (step) => {
        if (step.path === "b.txt") writeFileSync(join(target, "c.txt"), "raced\n");
      },
    });
    expect(r.status).toBe("conflicted");
    expect(r.conflicts.map((c) => [c.path, c.phase, c.reason])).toEqual([["c.txt", "commit", "modified"]]);
    expect(r.rolledBack).toEqual(["b.txt", "a.txt"]);
    expect(untouched(target)).toEqual({ ...ORIGINAL, c: "raced\n" });
  });

  test("an interruption between two writes rolls every write back, then the promote can run again", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const stop = new AbortController();
    const r = ws.promote({
      signal: stop.signal,
      progress: (step) => {
        if (step.path === "new/dir/added.txt") stop.abort();
      },
    });
    expect(r.status).toBe("rolled_back");
    expect(r.conflicts.map((c) => [c.path, c.reason])).toEqual([["src/old.txt", "interrupted"]]);
    expect(r.rolledBack).toEqual(["new/dir/added.txt", "c.txt", "b.txt", "a.txt"]);
    expect(untouched(target)).toEqual(ORIGINAL);
    expect(existsSync(join(target, "new"))).toBe(false);
    expect(ws.promote().status).toBe("promoted");
    expect(untouched(target)).toEqual({ a: "a2\n", b: "b2\n", c: "c2\n", old: null, added: "added\n" });
  });

  test("a rollback that meets a file someone changed leaves it and says so: rolled_back_partial", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const r = ws.promote({
      progress: (step) => {
        if (step.path !== "b.txt") return;
        writeFileSync(join(target, "a.txt"), "edited after promote\n");
        writeFileSync(join(target, "c.txt"), "raced\n");
      },
    });
    expect(r.status).toBe("rolled_back_partial");
    expect(r.conflicts.map((c) => [c.path, c.phase, c.reason])).toEqual([
      ["c.txt", "commit", "modified"],
      ["a.txt", "rollback", "modified"],
    ]);
    expect(r.rolledBack).toEqual(["b.txt"]);
    expect(untouched(target)).toEqual({ ...ORIGINAL, a: "edited after promote\n", c: "raced\n" });
    expect(() => ws.discard()).toThrow("recover it first");
  });

  test("the process dies between two writes: recover() undoes from the journal", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const crash = spawnSync(
      process.execPath,
      [
        "-e",
        `const { StagingWorkspace } = await import(${JSON.stringify(join(import.meta.dir, "staging.ts"))});
         StagingWorkspace.open(${JSON.stringify(ws.dir)}).promote({
           progress: (s) => { if (s.path === "c.txt") process.kill(process.pid, "SIGKILL"); },
         });`,
      ],
      { encoding: "utf8" },
    );
    expect(crash.signal).toBe("SIGKILL");
    expect(untouched(target)).toEqual({ ...ORIGINAL, a: "a2\n", b: "b2\n", c: "c2\n" });

    const reopened = StagingWorkspace.open(ws.dir);
    expect(() => reopened.promote()).toThrow("recover it first");
    const r = reopened.recover();
    expect(r?.status).toBe("rolled_back");
    expect(r?.rolledBack).toEqual(["c.txt", "b.txt", "a.txt"]);
    expect(untouched(target)).toEqual(ORIGINAL);
    expect(reopened.recover()).toBeNull();
    expect(reopened.promote().status).toBe("promoted");
  });

  test("a write that landed but whose record did not is recognized by its content", () => {
    const { target, ws } = setup();
    stageAll(ws);
    spawnSync(process.execPath, [
      "-e",
      `const { StagingWorkspace } = await import(${JSON.stringify(join(import.meta.dir, "staging.ts"))});
       StagingWorkspace.open(${JSON.stringify(ws.dir)}).promote({
         progress: (s) => { if (s.path === "b.txt") process.kill(process.pid, "SIGKILL"); },
       });`,
    ]);
    const journal = join(ws.dir, "journal.jsonl");
    const lines = readFileSync(journal, "utf8").trimEnd().split("\n");
    expect(JSON.parse(lines.at(-1) as string)).toMatchObject({ t: "done", i: 1 });
    writeFileSync(journal, `${lines.slice(0, -1).join("\n")}\n{"t":"do`);
    const r = StagingWorkspace.open(ws.dir).recover();
    expect(r?.status).toBe("rolled_back");
    expect(r?.rolledBack).toEqual(["b.txt", "a.txt"]);
    expect(untouched(target)).toEqual(ORIGINAL);
  });

  test("a link or a hard link in the staging is refused before anything is written", () => {
    const { target, ws } = setup();
    ws.write("a.txt", "a2\n");
    const secret = join(base, `outside-${n}.key`);
    writeFileSync(secret, "TOP SECRET");
    symlinkSync(secret, join(ws.filesRoot, "leak.txt"));
    const r = ws.promote();
    expect(r.status).toBe("conflicted");
    expect(r.conflicts.map((c) => [c.path, c.reason])).toEqual([["leak.txt", "invalid_staged_file"]]);
    expect(untouched(target)).toEqual(ORIGINAL);
    expect(existsSync(join(target, "leak.txt"))).toBe(false);
  });

  test("a staging folder inside the work folder, or paths leaving it, are refused", () => {
    const { target, ws } = setup();
    expect(() => StagingWorkspace.create({ target, parent: join(target, "stg") })).toThrow(
      "must not contain",
    );
    expect(() => ws.write("../escape.txt", "x")).toThrow("Not a path inside");
    expect(() => ws.write("/etc/passwd", "x")).toThrow("Not a path inside");
  });

  test("a promoted file keeps the mode it had; a new one gets the staged mode", () => {
    const { target, ws } = setup();
    spawnSync("chmod", ["640", join(target, "a.txt")]);
    const fresh = StagingWorkspace.create({ target, parent: join(base, `staging-mode-${n}`) });
    fresh.write("a.txt", "a2\n");
    fresh.write("tool.sh", "#!/bin/sh\n", { mode: 0o755 });
    expect(fresh.promote().status).toBe("promoted");
    expect(statSync(join(target, "a.txt")).mode & 0o777).toBe(0o640);
    expect(statSync(join(target, "tool.sh")).mode & 0o777).toBe(0o755);
    ws.discard();
  });
});
