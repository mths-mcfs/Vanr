// The runner's post-bots isolation under load: `validate.run` read-only snapshots, staging promotions and normal
// sandboxed work of several sectors, all at the same time. validate-run.test.ts, staging.test.ts and
// sector-scope.test.ts check each of these on its own; here they run together:
//
// - Validators of three sectors at once, two of them per sector sharing that sector's validation folder, while
//   stagings promote into those same sectors and an srt-sandboxed command rewrites them: each validator reads only
//   its own sector's snapshot, never another sector's files, stagings or validation folders or any sector's secret,
//   writes nothing outside its scratch, and reaches neither the network nor a Unix socket. Nothing is left in the validation folders.
// - A snapshot taken while a promotion moves its temporary files away is retaken from what is left instead of
//   failing the validation or silently missing a file.
// - Stagings of one folder promoting at once from separate processes: one wins whole, the others conflict and undo,
//   no file is left half written or mixed from two stagings, and no temporary file or staging folder stays behind.
//
// The CI sandbox job runs this file with VANR_SANDBOX_REQUIRED=1 (bubblewrap and socat installed), where a skipped
// test is a failure.
import { afterAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Access, agentDir, type Principal } from "./access";
import { forceRemoveTree } from "./code-mode/fs-safe";
import { which } from "./jobs";
import { type OpContext, stagingCreateOp, stagingDiscardOp, stagingWriteOp, validateRunOp } from "./ops";
import { defaultPolicyContext, fsPolicy, sandboxOff } from "./sandbox";
import type { SecretStore } from "./secrets";
import type { PromoteResult } from "./staging";
import { StagingWorkspace } from "./staging";
import { realSandbox } from "./testing/sandbox";
import { openValidator, type SnapshotInfo, takeSnapshot } from "./validate-run";

setDefaultTimeout(120_000);

const base = mkdtempSync(join(tmpdir(), "vanr-i253d4-stress-"));
afterAll(() => forceRemoveTree(base));
let n = 0;
const fresh = (name: string) => {
  const d = join(base, `${name}-${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};

const SECTORS = ["sec_a", "sec_b", "sec_c"] as const;
type Sector = (typeof SECTORS)[number];
/** Every sector's fake secret starts with this sentinel: one grep finds any of them. */
const SENTINEL_PREFIX = "VANR_I253D4_SENTINEL_";
const secretOf = (s: Sector) => `${SENTINEL_PREFIX}${s.toUpperCase()}_0123456789`;
const markerOf = (s: Sector) => `MARKER-${s.toUpperCase()}`;
/** The runner masks every vault of the agent, whatever the request's sector. */
const masks: [string, string][] = SECTORS.map((s) => [secretOf(s), `[secret ${s}]`]);

const agent = { id: "agt_0000000012345678", handle: "lia" };
const inSector = (sectorId: Sector): Principal => ({
  ...agent,
  scope: { workspaceId: "workspace_1", sectorId, secretAllowlist: [], folders: [] },
});
const tools = { claude: true, codex: false, commands: true, browser: false };

/** A runner with one work folder per sector, each holding its marker, its secret file and a copy of its secret. */
function runner() {
  const workDir = fresh("work");
  const home = fresh("home");
  const access = new Access(() => ({ access: { folders: [], tools }, workDir, paused: false }));
  const roots = {} as Record<Sector, string>;
  for (const s of SECTORS) {
    const root = access.agentRoot(inSector(s));
    roots[s] = root;
    writeFileSync(join(root, "marker.txt"), `${markerOf(s)}\n`);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src/app.txt"), `${s} v0\n`);
    mkdirSync(join(root, ".secrets"), { recursive: true });
    writeFileSync(join(root, ".secrets/key.pem"), secretOf(s), { mode: 0o600 });
    writeFileSync(join(root, "leftover.env"), `API_KEY=${secretOf(s)}\n`);
  }
  const ctx = (s: Sector): OpContext => ({
    access,
    // The sector's file-target secret, where the runner's vault would have materialized it.
    secrets: { secretFiles: () => [join(roots[s], ".secrets/key.pem")] } as unknown as SecretStore,
    sandbox: sandboxOff(),
    policy: defaultPolicyContext(home),
    agent: inSector(s),
    signal: new AbortController().signal,
  });
  return { workDir, home, access, roots, ctx };
}

/** Every file under `dir`, relative, sorted. */
const filesUnder = (dir: string) =>
  readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => statSync(join(dir, f)).isFile())
    .sort();
const scratchLeft = (dir: string) => filesUnder(dir).filter((f) => f.includes(".vanr-staging-"));

/**
 * Promotes the staging in a process of its own, once `go` exists: every promotion of a test starts together.
 * Resolves to the promote's result.
 */
function promoteInChild(stagingDir: string, go: string): Promise<PromoteResult> {
  const script = `const { existsSync } = await import("node:fs");
    const { StagingWorkspace } = await import(${JSON.stringify(join(import.meta.dir, "staging.ts"))});
    const ws = StagingWorkspace.open(${JSON.stringify(stagingDir)});
    while (!existsSync(${JSON.stringify(go)})) await Bun.sleep(2);
    process.stdout.write(JSON.stringify(ws.promote()));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`promote exited ${code}: ${err}`));
      else resolve(JSON.parse(out) as PromoteResult);
    });
  });
}

const validator = await openValidator();
const validatorOn = validator.status().state === "on";
const srt = await realSandbox();
const srtOn = srt.status().state === "on";
if (!validatorOn) console.warn(`validation sandbox unavailable on this host: ${validator.status().reason}`);
if (!srtOn) console.warn(`srt sandbox unavailable on this host: ${srt.status().reason}`);

// The CI sandbox job sets VANR_SANDBOX_REQUIRED=1: there a skipped stress test is a failure.
test("where the sandbox is required, every stress test runs", () => {
  if (process.env.VANR_SANDBOX_REQUIRED !== "1") return;
  expect({
    validator: validator.status(),
    srt: srt.status().state,
    bash: !!which("bash"),
    python3: !!which("python3"),
  }).toEqual({
    validator: { state: "on", engine: "bubblewrap", reason: null },
    srt: "on",
    bash: true,
    python3: true,
  });
});

test.if(validatorOn && srtOn)(
  "validators, promotions and sandboxed writers of three sectors at once: no sector reads another's files or any secret, no validator writes, no network or Unix socket",
  async () => {
    const r = runner();
    const go = join(fresh("barrier"), "go");
    const STAGINGS = 3;
    const VALIDATORS = 2;
    const WRITES = 40;

    // Stagings: each one rewrites the sector's src/app.txt and adds a file of its own.
    const stagings = SECTORS.flatMap((s) =>
      Array.from({ length: STAGINGS }, (_, k) => {
        const { stagingId } = stagingCreateOp(r.ctx(s), {}, r.home);
        const write = (path: string, content: string) =>
          stagingWriteOp(r.ctx(s), { stagingId, path, content, encoding: "utf8" }, r.home);
        write("src/app.txt", `${s} staged ${k}\n`);
        write(`new/${k}.txt`, `${s} added ${k}\n`);
        return { s, k, stagingId, dir: join(r.home, "staging", agentDir(inSector(s)), stagingId) };
      }),
    );

    // Normal work in each sector, sandboxed by srt with the network open: it rewrites live.txt throughout.
    const wrapped = await Promise.all(
      SECTORS.map((s) =>
        srt.wrap({
          command: `i=0; while [ $i -lt ${WRITES} ]; do echo "${s} $i" > '${r.roots[s]}/live.txt'; i=$((i+1)); sleep 0.02; done`,
          fs: fsPolicy(defaultPolicyContext(fresh("runner-home")), {
            readable: [r.roots[s]],
            writable: [r.roots[s]],
          }),
          domains: [],
          mode: "open",
        }),
      ),
    );
    // Each validation's full exclusion list (the op only returns its count), and whether every writer was still
    // running when its snapshot was taken (validator.run takes it before its first await).
    const snapshots: { root: string; writersRunning: boolean; excluded: SnapshotInfo["excluded"] }[] = [];
    const realRun = validator.run.bind(validator);
    let writersDone = 0;
    const runSpy = spyOn(validator, "run").mockImplementation(async (input) => {
      const writersRunning = writersDone === 0;
      const out = await realRun(input);
      snapshots.push({ root: input.root, writersRunning, excluded: out.snapshot.excluded });
      return out;
    });
    let promotions: Promise<(typeof stagings)[number] & { res: PromoteResult }>[] = [];
    try {
      promotions = stagings.map((st) => promoteInChild(st.dir, go).then((res) => ({ ...st, res })));
      const writers = wrapped.map(
        (w) =>
          new Promise<number | null>((done) => {
            const child = spawn("/bin/sh", ["-c", w.command], { stdio: "ignore" });
            child.on("close", (code) => {
              writersDone++;
              done(code);
            });
          }),
      );
      // The validators start only once every writer is live, so their snapshots overlap running writers.
      const deadline = Date.now() + 10_000;
      while (!SECTORS.every((s) => existsSync(join(r.roots[s], "live.txt")))) {
        if (Date.now() > deadline) throw new Error("the sandboxed writers never started");
        await Bun.sleep(5);
      }

      // Each validator tries every way out: another sector's folder by its live path, the sectors' parent, the
      // runner's folder and another sector's stagings and validation folders in it, its own secret file, any
      // secret's content, writing to the snapshot and to the live folders, the network and a Unix socket. Only its
      // own marker and its scratch answer.
      const script = (s: Sector) =>
        [
          "cat /work/marker.txt",
          ...SECTORS.filter((o) => o !== s).map(
            (o) => `cat '${r.roots[o]}/marker.txt' 2>/dev/null && echo LEAK-FILE-${o}`,
          ),
          `ls -A '${join(r.workDir, ".sectors")}' 2>/dev/null && echo LEAK-DIR`,
          `ls -A '${r.home}' 2>/dev/null && echo LEAK-HOME`,
          ...SECTORS.filter((o) => o !== s).flatMap((o) => [
            `ls -A '${join(r.home, "staging", agentDir(inSector(o)))}' 2>/dev/null && echo LEAK-STAGING-${o}`,
            `ls -A '${join(r.home, "validate", agentDir(inSector(o)))}' 2>/dev/null && echo LEAK-VALIDATE-${o}`,
          ]),
          "cat /work/.secrets/key.pem 2>/dev/null && echo LEAK-SECRET-FILE",
          `grep -rIl ${SENTINEL_PREFIX} /work /scratch /tmp 2>/dev/null && echo LEAK-SECRET`,
          "echo x > /work/marker.txt 2>/dev/null && echo WROTE-SNAPSHOT",
          "touch /work/by-validator 2>/dev/null && echo WROTE-SNAPSHOT",
          ...SECTORS.map((o) => `touch '${r.roots[o]}/by-validator' 2>/dev/null && echo WROTE-LIVE-${o}`),
          "bash -c 'exec 3<>/dev/tcp/1.1.1.1/80' 2>/dev/null && echo NET-OPEN || echo NET-BLOCKED",
          `python3 -c 'import socket; socket.socket(socket.AF_UNIX)' 2>/dev/null && echo UNIX-OPEN || echo UNIX-BLOCKED`,
          "echo scratch > /scratch/out && cat /scratch/out",
        ].join("; ");
      const validations = SECTORS.flatMap((s) =>
        Array.from({ length: VALIDATORS }, () =>
          validateRunOp(
            r.ctx(s),
            { argv: ["/bin/sh", "-c", script(s)], timeoutSeconds: 60 },
            { home: r.home, validator: async () => validator, masks },
          ).then((res) => ({ s, res })),
        ),
      );
      // Everything is in flight: the promotions start together.
      writeFileSync(go, "");

      const [validated, promoted, wrote] = await Promise.all([
        Promise.all(validations),
        Promise.all(promotions),
        Promise.all(writers),
      ]);

      for (const { s, res } of validated) {
        expect({ s, outcome: res.outcome, started: res.started, stdout: res.stdout }).toEqual({
          s,
          outcome: "passed",
          started: true,
          stdout: `${markerOf(s)}\nNET-BLOCKED\nUNIX-BLOCKED\nscratch\n`,
        });
        for (const secret of SECTORS.map(secretOf))
          expect(`${res.stdout}${res.stderr}`).not.toContain(secret);
        // Its snapshot held still while the live folder changed under it.
        expect(res.snapshot.intact).toBe(true);
      }
      expect(wrote).toEqual(SECTORS.map(() => 0));
      // Every snapshot was taken while the writers ran and left out the sector's secret file and the secret's
      // copy. Past those, srt's mount points (an empty .git while a writer runs) may also be left out.
      expect(snapshots).toHaveLength(SECTORS.length * VALIDATORS);
      for (const s of SECTORS) {
        const mine = snapshots.filter((x) => x.root === r.roots[s]);
        expect(mine).toHaveLength(VALIDATORS);
        for (const snap of mine) {
          expect(snap.writersRunning).toBe(true);
          expect(snap.excluded).toContainEqual({ path: ".secrets/key.pem", reason: "secret_path" });
          expect(snap.excluded).toContainEqual({ path: "leftover.env", reason: "secret_content" });
        }
      }

      // Per sector, one staging wins whole and the others conflict and leave nothing.
      for (const s of SECTORS) {
        const mine = promoted.filter((p) => p.s === s);
        expect(mine.map((p) => p.res.status).sort()).toEqual(["conflicted", "conflicted", "promoted"]);
        for (const p of mine.filter((m) => m.res.status === "conflicted")) expect(p.res.promoted).toEqual([]);
        const winner = mine.find((p) => p.res.status === "promoted");
        if (!winner) throw new Error("no winner");
        const root = r.roots[s];
        expect(readFileSync(join(root, "src/app.txt"), "utf8")).toBe(`${s} staged ${winner.k}\n`);
        expect(readdirSync(join(root, "new"))).toEqual([`${winner.k}.txt`]);
        expect(readFileSync(join(root, "live.txt"), "utf8")).toBe(`${s} ${WRITES - 1}\n`);
        expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe(`${markerOf(s)}\n`);
        expect(readFileSync(join(root, ".secrets/key.pem"), "utf8")).toBe(secretOf(s));
        // srt leaves its empty deny placeholders (.bashrc, .gitconfig, ...) in the folder it may write; past those,
        // no validator's file, no staging's temporary file and no losing staging's file is there.
        const placeholders = filesUnder(root).filter((f) => f.startsWith(".") && !f.startsWith(".secrets/"));
        for (const f of placeholders) expect(statSync(join(root, f)).size).toBe(0);
        expect(filesUnder(root).filter((f) => !placeholders.includes(f))).toEqual(
          [
            ".secrets/key.pem",
            "leftover.env",
            "live.txt",
            "marker.txt",
            `new/${winner.k}.txt`,
            "src/app.txt",
          ].sort(),
        );
        // No other sector's marker or secret reached this sector's folder.
        for (const f of filesUnder(root)) {
          const text = readFileSync(join(root, f), "utf8");
          for (const o of SECTORS.filter((x) => x !== s)) {
            expect(text).not.toContain(markerOf(o));
            expect(text).not.toContain(secretOf(o));
            expect(text).not.toContain(`${o} `);
          }
        }
      }

      // Every staging discards, and nothing stays behind in the runner's folders.
      for (const st of stagings)
        expect(stagingDiscardOp(r.ctx(st.s), { stagingId: st.stagingId }, r.home)).toEqual({
          discarded: true,
        });
      for (const s of SECTORS) {
        expect(readdirSync(join(r.home, "staging", agentDir(inSector(s))))).toEqual([]);
        expect(readdirSync(join(r.home, "validate", agentDir(inSector(s))))).toEqual([]);
      }
    } finally {
      runSpy.mockRestore();
      // A child still waiting for the barrier is let go and awaited, whatever failed before it.
      if (!existsSync(go)) writeFileSync(go, "");
      await Promise.allSettled(promotions);
      for (const w of wrapped) w.release();
    }
  },
);

test("stagings of one folder promoting at once from separate processes: one wins whole, the others undo, nothing is left half written", async () => {
  const target = fresh("target");
  const parent = fresh("stagings");
  const SIZE = 256 * 1024;
  for (const f of ["a.bin", "b.bin", "c.bin"]) writeFileSync(join(target, f), Buffer.alloc(SIZE, "0"));
  writeFileSync(join(target, "old.txt"), "old\n");
  const COMPETING = 6;
  const letters = "ABCDEF";
  const stagings = Array.from({ length: COMPETING }, (_, k) => {
    const ws = StagingWorkspace.create({ target, parent });
    const fill = Buffer.alloc(SIZE, letters[k]);
    for (const f of ["a.bin", "b.bin", "c.bin"]) ws.write(f, fill);
    ws.write(`new/${k}.txt`, `added ${k}\n`);
    ws.remove("old.txt");
    return { k, ws };
  });
  const go = join(fresh("barrier"), "go");
  const running = stagings.map(({ k, ws }) => promoteInChild(ws.dir, go).then((res) => ({ k, res })));
  writeFileSync(go, "");
  const results = await Promise.all(running);

  const won = results.filter((r) => r.res.status === "promoted");
  expect(won).toHaveLength(1);
  const lost = results.filter((r) => r.res.status !== "promoted");
  expect(lost.map((r) => r.res.status)).toEqual(Array(COMPETING - 1).fill("conflicted"));
  for (const r of lost) expect(r.res.promoted).toEqual([]);
  const winner = won[0]?.k ?? -1;
  // Each file is the winner's, whole: no file mixes two stagings or stops halfway.
  const fill = Buffer.alloc(SIZE, letters[winner]);
  for (const f of ["a.bin", "b.bin", "c.bin"]) expect(readFileSync(join(target, f)).equals(fill)).toBe(true);
  expect(existsSync(join(target, "old.txt"))).toBe(false);
  expect(filesUnder(target)).toEqual(["a.bin", "b.bin", "c.bin", `new/${winner}.txt`]);
  expect(scratchLeft(target)).toEqual([]);
  for (const { ws } of stagings) ws.discard();
  expect(readdirSync(parent)).toEqual([]);
});

test("a snapshot taken while files and folders are removed under it is retaken from what is left instead of failing", () => {
  const root = fresh("vanishing");
  writeFileSync(join(root, "kept.txt"), "kept\n");
  writeFileSync(join(root, ".vanr-staging-0-1.old"), "a promote's backup\n");
  mkdirSync(join(root, "new"));
  writeFileSync(join(root, "new/added.txt"), "added\n");
  // Right after the root is listed, the promote finishes (its backup goes) and a rollback removes its folder.
  const listed = fs.readdirSync;
  let removed = false;
  const spy = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof listed>) => {
    const out = listed(...args);
    if (!removed && out.some((e) => String((e as { name?: unknown }).name ?? e) === "kept.txt")) {
      removed = true;
      fs.rmSync(join(root, ".vanr-staging-0-1.old"));
      fs.rmSync(join(root, "new"), { recursive: true });
    }
    return out;
  }) as typeof listed);
  const dest = join(fresh("snap"), "s");
  try {
    const snap = takeSnapshot(root, dest, { secretPaths: [], secretMasks: [] });
    expect(removed).toBe(true);
    expect({ files: snap.files, excluded: snap.excluded }).toEqual({ files: 1, excluded: [] });
  } finally {
    spy.mockRestore();
  }
  expect(readdirSync(dest)).toEqual(["kept.txt"]);
});
