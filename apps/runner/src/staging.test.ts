import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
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

  test("a write that landed but whose record did not is recognized by the inode its intent named", () => {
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

/** Promotes in a child process that SIGKILLs itself right after `path` is reported. */
function crashAfter(ws: StagingWorkspace, path: string) {
  const r = spawnSync(process.execPath, [
    "-e",
    `const { StagingWorkspace } = await import(${JSON.stringify(join(import.meta.dir, "staging.ts"))});
     StagingWorkspace.open(${JSON.stringify(ws.dir)}).promote({
       progress: (s) => { if (s.path === ${JSON.stringify(path)}) process.kill(process.pid, "SIGKILL"); },
     });`,
  ]);
  expect(r.signal).toBe("SIGKILL");
}

const journalOf = (ws: StagingWorkspace) => join(ws.dir, "journal.jsonl");
const records = (ws: StagingWorkspace) =>
  readFileSync(journalOf(ws), "utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as { t: string; i?: number });
const scratchLeft = (target: string) =>
  readdirSync(target, { recursive: true }).filter((f) => String(f).includes(".vanr-staging-"));

describe("staging under faults", () => {
  test("a journal write failing right after a change landed rolls that change back too", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const real = fs.writeSync;
    const spy = spyOn(fs, "writeSync").mockImplementation(((
      fd: number,
      buf: Uint8Array,
      ...rest: never[]
    ) => {
      if (Buffer.from(buf).includes('"t":"done","i":1')) throw new Error("EIO");
      return (real as (...a: unknown[]) => number)(fd, buf, ...rest);
    }) as typeof fs.writeSync);
    let r: ReturnType<StagingWorkspace["promote"]>;
    try {
      r = ws.promote();
    } finally {
      spy.mockRestore();
    }
    expect(r.status).toBe("rolled_back");
    expect(r.conflicts[0]).toMatchObject({ path: "b.txt", reason: "io_error" });
    expect(r.rolledBack).toEqual(["b.txt", "a.txt"]);
    expect(untouched(target)).toEqual(ORIGINAL);
    expect(ws.recover()).toBeNull();
    expect(scratchLeft(target)).toEqual([]);
  });

  test("short journal writes are completed, and a torn tail is cut before the next record", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const real = fs.writeSync;
    const spy = spyOn(fs, "writeSync").mockImplementation(((
      fd: number,
      buf: Uint8Array,
      off?: number | null,
      len?: number | null,
      pos?: number | null,
    ) => {
      const from = off ?? 0;
      const want = len ?? buf.byteLength - from;
      return real(fd, buf, from, Math.max(1, Math.floor(want / 2)), pos ?? null);
    }) as typeof fs.writeSync);
    try {
      expect(ws.promote().status).toBe("promoted");
    } finally {
      spy.mockRestore();
    }
    expect(
      records(ws)
        .map((r) => r.t)
        .at(-1),
    ).toBe("end");
    expect(ws.recover()).toBeNull();

    const { target: t2, ws: w2 } = setup();
    stageAll(w2);
    crashAfter(w2, "b.txt");
    fs.appendFileSync(journalOf(w2), `{"t":"undo","i":1,"torn":"${"x".repeat(200)}`);
    expect(StagingWorkspace.open(w2.dir).recover()?.status).toBe("rolled_back");
    expect(records(w2).at(-1) as unknown).toEqual({ t: "end", status: "rolled_back" });
    expect(untouched(t2)).toEqual(ORIGINAL);
    expect(untouched(target)).toEqual({ a: "a2\n", b: "b2\n", c: "c2\n", old: null, added: "added\n" });
  });

  test("a progress callback that throws rolls back what was promoted", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const r = ws.promote({
      progress: (step) => {
        if (step.path === "b.txt") throw new Error("listener broke");
      },
    });
    expect(r.status).toBe("rolled_back");
    expect(r.conflicts[0]).toMatchObject({ path: "b.txt", reason: "interrupted" });
    expect(untouched(target)).toEqual(ORIGINAL);
  });

  test("recovery removes the folders an addition created, even when its done record was torn", () => {
    const { target, ws } = setup();
    stageAll(ws);
    crashAfter(ws, "new/dir/added.txt");
    const lines = readFileSync(journalOf(ws), "utf8").trimEnd().split("\n");
    expect(JSON.parse(lines.at(-1) as string)).toMatchObject({ t: "done", i: 3 });
    writeFileSync(journalOf(ws), `${lines.slice(0, -1).join("\n")}\n{"t":"don`);
    const r = StagingWorkspace.open(ws.dir).recover();
    expect(r?.status).toBe("rolled_back");
    expect(untouched(target)).toEqual(ORIGINAL);
    expect(existsSync(join(target, "new"))).toBe(false);
  });

  test("recovery never takes a file it cannot prove is the runner's: same content by someone else stays", () => {
    const { target, ws } = setup();
    stageAll(ws);
    crashAfter(ws, "b.txt");
    writeFileSync(join(target, "b.tmp"), "b2\n");
    renameSync(join(target, "b.tmp"), join(target, "b.txt"));
    const r = StagingWorkspace.open(ws.dir).recover();
    expect(r?.status).toBe("rolled_back_partial");
    expect(r?.conflicts.map((c) => [c.path, c.phase, c.reason])).toEqual([
      ["", "commit", "interrupted"],
      ["b.txt", "rollback", "modified"],
    ]);
    expect(untouched(target)).toEqual({ ...ORIGINAL, b: "b2\n" });
  });

  test("undo steps replay cleanly after a crash between a restore and its undo record", () => {
    const { target, ws } = setup();
    stageAll(ws);
    crashAfter(ws, "c.txt");
    const before = readFileSync(journalOf(ws), "utf8");
    expect(StagingWorkspace.open(ws.dir).recover()?.status).toBe("rolled_back");
    writeFileSync(journalOf(ws), before);
    const again = StagingWorkspace.open(ws.dir).recover();
    expect(again?.status).toBe("rolled_back");
    expect(again?.rolledBack).toEqual([]);
    expect(untouched(target)).toEqual(ORIGINAL);
    expect(scratchLeft(target)).toEqual([]);
  });

  test("a file that appears at an addition's path during the promote is kept: conflicted", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const r = ws.promote({
      progress: (step) => {
        if (step.path !== "c.txt") return;
        mkdirSync(join(target, "new/dir"), { recursive: true });
        writeFileSync(join(target, "new/dir/added.txt"), "theirs\n");
      },
    });
    expect(r.status).toBe("conflicted");
    expect(r.conflicts.map((c) => [c.path, c.phase, c.reason])).toEqual([
      ["new/dir/added.txt", "commit", "appeared"],
    ]);
    expect(untouched(target)).toEqual({ ...ORIGINAL, added: "theirs\n" });
  });

  test("a second handle cannot recover while a promote is running", () => {
    const { target, ws } = setup();
    stageAll(ws);
    let refused = "";
    const r = ws.promote({
      progress: (step) => {
        if (step.path !== "a.txt") return;
        try {
          StagingWorkspace.open(ws.dir).recover();
        } catch (err) {
          refused = (err as Error).message;
        }
      },
    });
    expect(refused).toContain("busy");
    expect(r.status).toBe("promoted");
    expect(untouched(target)).toEqual({ a: "a2\n", b: "b2\n", c: "c2\n", old: null, added: "added\n" });
  });

  test("a secret across lines is masked in the diff before it is split into lines", () => {
    const { ws } = setup();
    const pem = "-----BEGIN KEY-----\nAAAASECRETLINE1\nBBBBSECRETLINE2\n-----END KEY-----";
    ws.write("a.txt", `a1\n${pem}\n`);
    const diff = ws.diff([[pem, "[secret PEM]"]]);
    expect(diff).not.toContain("SECRETLINE");
    expect(diff).toContain("+[secret PEM]\n");
  });

  test("an addition under a path that became a file is a preflight conflict, not a crash", () => {
    const { target, ws } = setup();
    ws.write("parent/child.txt", "x");
    writeFileSync(join(target, "parent"), "a file now");
    const r = ws.promote();
    expect(r.status).toBe("conflicted");
    expect(r.conflicts.map((c) => [c.path, c.phase, c.reason])).toEqual([
      ["parent/child.txt", "preflight", "invalid_file"],
    ]);
  });
});

const failWrite = (marker: string) => {
  const real = fs.writeSync;
  return spyOn(fs, "writeSync").mockImplementation(((fd: number, buf: Uint8Array, ...rest: never[]) => {
    if (Buffer.from(buf).includes(marker)) throw new Error(`EIO on ${marker}`);
    return (real as (...a: unknown[]) => number)(fd, buf, ...rest);
  }) as typeof fs.writeSync);
};
const txnOf = (ws: StagingWorkspace) => (records(ws)[0] as unknown as { txn: string }).txn;
const PROMOTED = { a: "a2\n", b: "b2\n", c: "c2\n", old: null, added: "added\n" };

describe("staging, round 2", () => {
  test("a failed commit record rolls the promote back; a failed end record does not undo it", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const spy = failWrite('"t":"commit"');
    let r: ReturnType<StagingWorkspace["promote"]>;
    try {
      r = ws.promote();
    } finally {
      spy.mockRestore();
    }
    expect(r.status).toBe("rolled_back");
    expect(untouched(target)).toEqual(ORIGINAL);
    expect(scratchLeft(target)).toEqual([]);

    const { target: t2, ws: w2 } = setup();
    stageAll(w2);
    const endSpy = failWrite('"t":"end"');
    try {
      expect(w2.promote().status).toBe("promoted");
    } finally {
      endSpy.mockRestore();
    }
    expect(untouched(t2)).toEqual(PROMOTED);
    expect(scratchLeft(t2)).toEqual([]);
    expect(w2.recover()?.status).toBe("promoted");
    expect(w2.recover()).toBeNull();
  });

  test("a commit record whose fsync failed is never recovered as a commit, rolled back whole or in part", () => {
    for (const [cutFails, partial] of [
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ] as [boolean, boolean][]) {
      const { target, ws } = setup();
      stageAll(ws);
      const real = { write: fs.writeSync, fsync: fs.fsyncSync, cut: fs.ftruncateSync };
      let armed = false;
      let failCut = false;
      const spies = [
        spyOn(fs, "writeSync").mockImplementation(((fd: number, buf: Uint8Array, ...rest: never[]) => {
          if (!partial && Buffer.from(buf).includes('"t":"end"')) throw new Error("EIO on end");
          if (Buffer.from(buf).includes('"t":"commit"')) armed = true;
          return (real.write as (...a: unknown[]) => number)(fd, buf, ...rest);
        }) as typeof fs.writeSync),
        spyOn(fs, "fsyncSync").mockImplementation(((fd: number) => {
          if (!armed) return real.fsync(fd);
          armed = false;
          failCut = cutFails;
          if (partial) fs.appendFileSync(join(target, "a.txt"), "USER\n");
          throw new Error("EIO on fsync");
        }) as typeof fs.fsyncSync),
        spyOn(fs, "ftruncateSync").mockImplementation(((fd: number, len?: number) => {
          if (!failCut) return real.cut(fd, len);
          failCut = false;
          throw new Error("EIO on truncate");
        }) as typeof fs.ftruncateSync),
      ];
      let r: ReturnType<StagingWorkspace["promote"]>;
      try {
        r = ws.promote();
      } finally {
        for (const s of spies) s.mockRestore();
      }
      const expected = partial ? { ...ORIGINAL, a: "a2\nUSER\n" } : ORIGINAL;
      expect([r.status, untouched(target)]).toEqual([
        partial ? "rolled_back_partial" : "rolled_back",
        expected,
      ]);
      expect(records(ws).some((x) => x.t === "commit")).toBe(cutFails);
      const again = StagingWorkspace.open(ws.dir).recover();
      expect([again?.status, untouched(target)]).toEqual([
        partial ? "rolled_back_partial" : "rolled_back",
        expected,
      ]);
    }
  });

  test("an unterminated last record is not a record, for reading and for appending alike", () => {
    const { target, ws } = setup();
    stageAll(ws);
    crashAfter(ws, "a.txt");
    fs.appendFileSync(journalOf(ws), '{"t":"intent","i":1,"tmp":null}');
    writeFileSync(join(target, "b.new"), "user\n");
    renameSync(join(target, "b.new"), join(target, "b.txt"));
    const r = StagingWorkspace.open(ws.dir).recover();
    expect(r?.status).toBe("rolled_back");
    expect(StagingWorkspace.open(ws.dir).recover()).toBeNull();
    expect(untouched(target)).toEqual({ ...ORIGINAL, b: "user\n" });
    expect(scratchLeft(target)).toEqual([]);
  });

  test("a crash mid-rollback that left an in-place edit of the runner's file aside gives the edit back", () => {
    const { target, ws } = setup();
    stageAll(ws);
    crashAfter(ws, "a.txt");
    fs.appendFileSync(join(target, "a.txt"), "USER IN-PLACE EDIT\n");
    renameSync(join(target, "a.txt"), join(target, `.vanr-staging-${txnOf(ws)}-0.back`));
    const r = StagingWorkspace.open(ws.dir).recover();
    expect(r?.status).toBe("rolled_back_partial");
    expect(r?.conflicts.map((c) => [c.path, c.phase])).toContainEqual(["a.txt", "rollback"]);
    expect(live(target, "a.txt")).toBe("a2\nUSER IN-PLACE EDIT\n");
  });

  test("a folder that replaces a file mid-promote is never moved: conflicted, folder intact", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const r = ws.promote({
      progress: (step) => {
        if (step.path !== "b.txt") return;
        fs.rmSync(join(target, "c.txt"));
        mkdirSync(join(target, "c.txt"));
        writeFileSync(join(target, "c.txt/important.txt"), "keep me");
      },
    });
    expect(r.status).toBe("conflicted");
    expect(r.conflicts.map((c) => [c.path, c.phase, c.reason])).toEqual([["c.txt", "commit", "modified"]]);
    expect(live(target, "c.txt/important.txt")).toBe("keep me");
    expect([live(target, "a.txt"), live(target, "b.txt")]).toEqual(["a1\n", "b1\n"]);
    expect(scratchLeft(target)).toEqual([]);
  });

  test("a file at an addition's parent mid-promote is a clean conflict", () => {
    const { target, ws } = setup();
    stageAll(ws);
    const r = ws.promote({
      progress: (step) => {
        if (step.path === "a.txt") writeFileSync(join(target, "new"), "a file");
      },
    });
    expect(r.status).toBe("conflicted");
    expect(r.conflicts.map((c) => [c.path, c.phase, c.reason])).toEqual([
      ["new/dir/added.txt", "commit", "invalid_file"],
    ]);
    expect(untouched(target)).toMatchObject({ a: "a1\n", b: "b1\n", c: "c1\n" });
  });

  test("the lock: a dead or empty holder is taken over, a live one refuses, discard waits for it", () => {
    const { target, ws } = setup();
    stageAll(ws);
    writeFileSync(join(ws.dir, "lock"), "999999999:x");
    expect(ws.manifest().length).toBe(5);
    writeFileSync(join(ws.dir, "lock"), "");
    expect(ws.recover()).toBeNull();
    writeFileSync(join(ws.dir, "lock"), `${process.pid}:other`);
    expect(() => ws.recover()).toThrow("busy");
    expect(readFileSync(join(ws.dir, "lock"), "utf8")).toBe(`${process.pid}:other`);
    fs.rmSync(join(ws.dir, "lock"));

    let refused = "";
    const r = ws.promote({
      progress: (step) => {
        if (step.path !== "a.txt") return;
        try {
          StagingWorkspace.open(ws.dir).discard();
        } catch (err) {
          refused = (err as Error).message;
        }
      },
    });
    expect(refused).toContain("busy");
    expect(r.status).toBe("promoted");
    expect(untouched(target)).toEqual(PROMOTED);
    expect(readdirSync(ws.dir).filter((f) => f.startsWith("lock"))).toEqual([]);
    ws.discard();
    expect(existsSync(ws.dir)).toBe(false);
  });

  test("a dead lock is reaped only while it is the same file; a live lock is never moved", () => {
    const { ws } = setup();
    stageAll(ws);
    const lock = join(ws.dir, "lock");
    const locks = () => readdirSync(ws.dir).filter((f) => f.startsWith("lock"));
    const real = { link: fs.linkSync, unlink: fs.unlinkSync };

    // A dead reaper and a dead lock: both are cleared.
    writeFileSync(join(ws.dir, "lock.reap"), "999999999:reaper");
    writeFileSync(lock, "999999999:dead");
    expect(ws.recover()).toBeNull();

    // Someone else removes the dead lock first: its ENOENT is not an error.
    writeFileSync(lock, "999999999:dead");
    let raced = false;
    const unlinkSpy = spyOn(fs, "unlinkSync").mockImplementation(((path: fs.PathLike) => {
      if (!raced && String(path) === lock) {
        raced = true;
        real.unlink(path);
      }
      return real.unlink(path);
    }) as typeof fs.unlinkSync);
    try {
      expect(ws.recover()).toBeNull();
    } finally {
      unlinkSpy.mockRestore();
    }
    expect([raced, locks()]).toEqual([true, []]);

    // A live holder takes the lock while the dead one is being reaped: it keeps it, a third waits.
    writeFileSync(lock, "999999999:dead");
    let taken = false;
    const linkSpy = spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (!taken && String(to).endsWith("lock.reap")) {
        taken = true;
        fs.rmSync(lock);
        writeFileSync(lock, `${process.pid}:liveA`);
      }
      return real.link(from, to);
    }) as typeof fs.linkSync);
    try {
      expect(() => ws.recover()).toThrow("busy");
    } finally {
      linkSpy.mockRestore();
    }
    expect(() => StagingWorkspace.open(ws.dir).promote()).toThrow("busy");
    expect([taken, locks(), readFileSync(lock, "utf8")]).toEqual([true, ["lock"], `${process.pid}:liveA`]);
    fs.rmSync(lock);
    expect(ws.promote().status).toBe("promoted");
    expect(locks()).toEqual([]);
  });

  test("two handles on one staging see each other's changes", () => {
    const { target, ws } = setup();
    ws.write("a.txt", "a2\n");
    const reopened = StagingWorkspace.open(ws.dir);
    ws.remove("src/old.txt");
    ws.stage("b.txt");
    reopened.stage("c.txt");
    const r = reopened.promote();
    expect(r).toMatchObject({ status: "promoted", promoted: ["a.txt", "src/old.txt"] });
    expect(untouched(target)).toMatchObject({ a: "a2\n", old: null });
  });
});
