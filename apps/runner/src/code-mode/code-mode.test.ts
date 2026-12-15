import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  closeSync,
  constants,
  Dir,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealSecret } from "@vanr/contract";
import { judgeCommand, judgePath, normalizePath } from "@vanr/engine/command-policy";
import {
  type ApprovalPolicyFrame,
  type CodeModeResult,
  codeModeResult,
  MAX_CODE_MODE_LOGS,
  type NetworkPolicyFrame,
} from "@vanr/engine/runner-protocol";
import { Access, inside, realExisting } from "../access";
import { codeModeOp, type OpContext } from "../ops";
import { serialize } from "../outbound";
import { type CommandSandbox, defaultPolicyContext, sandboxOff, type WrapInput } from "../sandbox";
import { maskBytesPrefix, SecretStore } from "../secrets";
import {
  BoundedDirUnavailableError,
  boundedDirBackend,
  openBoundedDir,
  openBoundedDirSync,
  withBunLibcUnavailableForTests,
} from "./dir-stream";
import {
  atomicWriteFileSafe,
  ConcurrentFileConflictError,
  ensureParentDirsSafe,
  fileModeBits,
  sha256Hex,
  unlinkVerifiedFileSafe,
} from "./fs-safe";
import {
  type CodeModeExtraOptions,
  childEnv,
  compileGlob,
  compileSafeRegex,
  compileSafeRegexMatcher,
  createIsolatedScratchDir,
  cutUtf8Bytes,
  RunnerCodeHost,
  RunnerCodeSandbox,
} from "./index";

const baseDir = mkdtempSync(join(tmpdir(), "runner-code-mode-"));
afterAll(() => rmSync(baseDir, { recursive: true, force: true }));

const agent = { id: "agt_0000000012345678", handle: "lia" };
const GLOBAL_MASK_FIXTURE = ["glbl", "mask", "fixture", "778899"].join("-");
const AGENT_MASK_FIXTURE = ["agt", "mask", "fixture", "554433"].join("-");

/** Fake sandbox that reports `on` and runs commands directly (used for policy/bash unit tests without bwrap). */
function passThroughSandbox(): CommandSandbox {
  return {
    status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
    wrap: async (input) => ({
      command: input.command,
      blocked: () => [],
      release: () => {},
    }),
    close: async () => {},
  };
}

let sharedHome = "";
let secretStore: SecretStore;

beforeAll(async () => {
  sharedHome = join(baseDir, "runner-home");
  mkdirSync(sharedHome, { recursive: true, mode: 0o700 });
  secretStore = new SecretStore(sharedHome);
  await secretStore.unlock(Buffer.alloc(32, 9).toString("base64"), "rnr_cm_test");
  const { publicKey } = await secretStore.prepare("sr_cm_1");
  const box = await sealSecret(publicKey, AGENT_MASK_FIXTURE, {
    requestId: "sr_cm_1",
    workspaceId: "ws_1",
    name: "API_KEY",
    target: "env",
  });
  await secretStore.store(agent, {
    requestId: "sr_cm_1",
    workspaceId: "ws_1",
    name: "API_KEY",
    target: "env",
    box,
    browser: null,
  });
});

let wsSeq = 0;
function makeEnv(
  over: {
    commands?: boolean;
    paused?: boolean;
    sandbox?: CommandSandbox;
    signal?: AbortSignal;
    folders?: { path: string; agents: string[] }[];
    useSecrets?: boolean;
  } = {},
) {
  const workDir = join(baseDir, `ws-${++wsSeq}`);
  mkdirSync(workDir, { recursive: true });
  const tools = { claude: false, codex: false, commands: over.commands ?? true, browser: false };
  const access = new Access(() => ({
    access: { folders: over.folders ?? [], tools },
    workDir,
    paused: over.paused ?? false,
  }));
  const ctx: OpContext = {
    access,
    secrets: over.useSecrets
      ? secretStore
      : ({
          secretFiles: () => [],
          masks: async () => [],
          materialize: async () => ({ env: {}, masks: [], release: () => {} }),
        } as unknown as SecretStore),
    sandbox: over.sandbox ?? passThroughSandbox(),
    policy: defaultPolicyContext(sharedHome),
    agent,
    signal: over.signal ?? new AbortController().signal,
  };
  const root = access.agentRoot(agent);
  return { ctx, root, workDir };
}

const AUTO_SANDBOXED: ApprovalPolicyFrame = { mode: "auto", rules: [], sandboxed: true };

async function runCm(
  ctx: OpContext,
  code: string,
  opts: {
    timeoutSeconds?: number;
    policy?: ApprovalPolicyFrame;
    network?: NetworkPolicyFrame;
    maxCalls?: number;
    masks?: () => [string, string][];
    extra?: CodeModeExtraOptions;
  } = {},
): Promise<CodeModeResult> {
  return codeModeOp(
    ctx,
    {
      code,
      timeoutSeconds: opts.timeoutSeconds ?? 15,
      policy: opts.policy ?? AUTO_SANDBOXED,
      network: opts.network,
      maxCalls: opts.maxCalls,
    },
    opts.masks ?? (() => [[GLOBAL_MASK_FIXTURE, "[secret:GLOBAL]"]]),
    opts.extra,
  );
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("Runner Local Code Mode: workspace operations, FIFO & undo", () => {
  test("multi-file read/grep/glob/edit/write/undo workflow with reverse-order rollback", async () => {
    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "existing.txt"), "line1\nalpha target\nline3\n");

    const res = await runCm(
      ctx,
      `
      const w1 = await write("src/a.ts", "export const greeting = 'hello world';\\nexport const n = 1;\\n");
      const w2 = await write("src/nested/b.ts", "export const msg = 'hello vanr';\\n");
      const files = await glob("**/*.ts");
      const hits = await grep("hello", { glob: "**/*.ts" });
      const e1 = await edit("existing.txt", "alpha target", "beta updated");
      const e2 = await edit("existing.txt", "beta updated", "gamma final");
      const afterEdit = await read("existing.txt", { startLine: 1, maxLines: 2 });
      const badEdit = await edit("existing.txt", "does-not-exist", "x").catch((e) => e.code);
      const ambig = await write("dup.txt", "foo\\nfoo\\n")
        .then(() => edit("dup.txt", "foo", "bar"))
        .catch((e) => e.code);
      const replacedAll = await edit("dup.txt", "foo", "bar", { replaceAll: true });
      const undone = await undo();
      const afterUndo = await read("existing.txt");
      return { w1, w2, files: files.matches, hits: hits.matches, e1, e2, afterEdit, badEdit, ambig, replacedAll, undone, afterUndo: afterUndo.content };
      `,
    );

    expect(res.kind).toBe("ok");
    expect(res.error).toBeNull();
    expect(res.readExternal).toBe(true);
    expect(res.mutated).toBe(true);
    expect(res.bashRan).toBe(false);
    const val = JSON.parse(res.result as string);
    expect(val.w1).toMatchObject({ path: "src/a.ts", created: true, scratch: false });
    expect(val.files).toEqual(["src/a.ts", "src/nested/b.ts"]);
    expect(val.hits).toHaveLength(2);
    expect(val.afterEdit.content).toBe("line1\ngamma final");
    expect(val.badEdit).toBe("no_match");
    expect(val.ambig).toBe("ambiguous_match");
    expect(val.replacedAll.replacements).toBe(2);
    // Reverse order rollback restored existing.txt and removed created files + empty created dirs.
    expect(val.undone.revertedCount).toBe(6);
    expect(val.undone.bashRan).toBe(false);
    expect(val.undone.rollbackBoundary.journaledFileOpsReverted).toBe(true);
    expect(val.undone.rollbackBoundary.bashEffectsReverted).toBe(false);
    expect(val.afterUndo).toBe("line1\nalpha target\nline3\n");
    expect(readFileSync(join(root, "existing.txt"), "utf8")).toBe("line1\nalpha target\nline3\n");
    expect(existsSync(join(root, "src"))).toBe(false);
    expect(existsSync(join(root, "dup.txt"))).toBe(false);
    expect(res.mutations.filesChanged).toEqual([]);
    expect(res.mutations.revertedCount).toBe(6);
    expect(res.mutations.undoCalls).toBe(1);
  });

  test("Promise.all composes calls while host executes them strictly FIFO", async () => {
    const events: string[] = [];
    const sandbox = new RunnerCodeSandbox();
    const tmp = mkdtempSync(join(baseDir, "fifo-"));
    const run = await sandbox.run(
      `
      return await Promise.all([
        read("one"),
        read("two"),
        read("three"),
      ]);
      `,
      {
        timeoutMs: 10_000,
        scratchDir: tmp,
        cwd: tmp,
        signal: new AbortController().signal,
        mask: (s) => s,
        onLog: () => {},
        onCall: async (_tool, args) => {
          const p = (args as { path: string }).path;
          events.push(`start:${p}`);
          await new Promise((r) => setTimeout(r, p === "one" ? 40 : 5));
          events.push(`end:${p}`);
          return { ok: true, value: { path: p } };
        },
      },
    );
    expect(run.outcome).toEqual({ ok: true, value: [{ path: "one" }, { path: "two" }, { path: "three" }] });
    expect(events).toEqual(["start:one", "end:one", "start:two", "end:two", "start:three", "end:three"]);
  });

  test("scratchDir is isolated, enforces size caps, and cleans up on normal return, error, timeout, and abort", async () => {
    const { ctx } = makeEnv();
    // 1. Normal exit + scratchDir cap check (write multiple chunks via append to exceed SCRATCH_FILE_MAX_BYTES=1MiB)
    const ok = await runCm(
      ctx,
      `
      const p = scratchDir + "/work.txt";
      await write(p, "temp data");
      const r = await read(p);
      const chunk = "x".repeat(400_000);
      await write(scratchDir + "/grow.bin", chunk);
      await write(scratchDir + "/grow.bin", chunk, { append: true });
      const tooBig = await write(scratchDir + "/grow.bin", chunk, { append: true }).catch((e) => e.code);
      return { scratchDir, content: r.content, tooBig };
      `,
    );
    expect(ok.kind).toBe("ok");
    const parsed = JSON.parse(ok.result as string);
    expect(parsed.content).toBe("temp data");
    expect(parsed.tooBig).toBe("too_large");
    expect(existsSync(parsed.scratchDir)).toBe(false);

    // 2. Error exit still cleans up scratchDir
    const errRes = await runCm(
      ctx,
      `
      console.log(scratchDir);
      await write(scratchDir + "/leak.txt", "nope");
      throw new Error("boom");
      `,
    );
    expect(errRes.kind).toBe("error");
    const leakedDir = errRes.output.trim();
    expect(leakedDir).toContain("cm-");
    expect(existsSync(leakedDir)).toBe(false);

    // 3. Timeout exit still cleans up scratchDir
    const timeoutRes = await runCm(
      ctx,
      `
      console.log(scratchDir);
      await write(scratchDir + "/t.txt", "nope");
      for (;;) {}
      `,
      { timeoutSeconds: 1 },
    );
    expect(timeoutRes.timedOut).toBe(true);
    const timedOutDir = timeoutRes.output.trim();
    expect(timedOutDir).toContain("cm-");
    expect(existsSync(timedOutDir)).toBe(false);
  });

  test("bash runs and undo() reports explicit rollback boundary without reverting bash side effects", async () => {
    const { ctx, root } = makeEnv();
    const res = await runCm(
      ctx,
      `
      await write("journaled.txt", "from-write");
      const b = await bash("echo from-bash > bash-made.txt && cat bash-made.txt");
      const u = await undo();
      return { exitCode: b.exitCode, stdout: b.stdout.trim(), u };
      `,
    );
    expect(res.kind).toBe("ok");
    expect(res.bashRan).toBe(true);
    const val = JSON.parse(res.result as string);
    expect(val.exitCode).toBe(0);
    expect(val.stdout).toBe("from-bash");
    expect(val.u.revertedCount).toBe(1);
    expect(val.u.bashRan).toBe(true);
    expect(val.u.bashCalls).toBe(1);
    expect(val.u.rollbackBoundary.bashEffectsReverted).toBe(false);
    expect(val.u.rollbackBoundary.note).toContain("NOT reverted");
    // Journaled file was reverted; bash-made file remains (exact documented rollback boundary).
    expect(existsSync(join(root, "journaled.txt"))).toBe(false);
    expect(readFileSync(join(root, "bash-made.txt"), "utf8")).toBe("from-bash\n");
    expect(res.mutations.rollbackBoundary.bashRan).toBe(true);
    expect(res.mutations.rollbackBoundary.bashCalls).toBe(1);
    expect(res.mutations.rollbackBoundary.note).toContain("NOT reverted");
  });
});

describe("Runner Local Code Mode: policy, sandbox, symlink & secret invariants", () => {
  test("fails closed on denied and approval-required commands and paths under real judgeCommand/judgePath", async () => {
    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "keep.txt"), "safe\n");
    mkdirSync(join(root, "secrets"), { recursive: true });
    writeFileSync(join(root, "secrets", "key.txt"), "private\n");

    const policy: ApprovalPolicyFrame = {
      mode: "auto",
      sandboxed: true,
      rules: [
        { kind: "command", prefix: "curl", action: "deny" },
        { kind: "command", prefix: "git push", action: "ask" },
        { kind: "path", prefix: "secrets", action: "deny" },
        { kind: "path", prefix: "deploy", action: "ask" },
      ],
    };

    const res = await runCm(
      ctx,
      `
      const tryOp = async (fn) => {
        try { await fn(); return "ALLOWED"; }
        catch (e) { return e.name + ":" + e.code; }
      };
      return {
        denyCmd: await tryOp(() => bash("curl https://example.com")),
        askDelete: await tryOp(() => bash("rm -rf keep.txt")),
        denyUnreadWithDenyRule: await tryOp(() => bash("eval 'echo hi'")),
        askOpaque: await tryOp(() => bash("python3 -c 'print(1)'")),
        askRule: await tryOp(() => bash("git push origin main")),
        denyPathWrite: await tryOp(() => write("secrets/new.txt", "x")),
        denyPathRead: await tryOp(() => read("secrets/key.txt")),
        askPathWrite: await tryOp(() => write("deploy/app.sh", "x")),
        protectedHook: await tryOp(() => write(".git/hooks/pre-commit", "evil")),
        protectedBashrc: await tryOp(() => write(".bashrc", "evil")),
        protectedMcp: await tryOp(() => write(".mcp.json", "{}")),
        grepSkippedDenied: (await grep("private")).matches.length,
        globSkippedDenied: (await glob("**/*")).matches,
      };
      `,
      { policy },
    );
    expect(res.kind).toBe("ok");
    const v = JSON.parse(res.result as string);
    expect(v.denyCmd).toBe("PermissionDenied:policy_denied");
    expect(v.askDelete).toBe("PermissionDenied:approval_required");
    expect(v.denyUnreadWithDenyRule).toBe("PermissionDenied:policy_denied");
    expect(v.askOpaque).toBe("PermissionDenied:approval_required");
    expect(v.askRule).toBe("PermissionDenied:approval_required");
    expect(v.denyPathWrite).toBe("PermissionDenied:policy_denied");
    expect(v.denyPathRead).toBe("PermissionDenied:policy_denied");
    expect(v.askPathWrite).toBe("PermissionDenied:approval_required");
    expect(v.protectedHook).toBe("PermissionDenied:not_allowed");
    expect(v.protectedBashrc).toBe("PermissionDenied:not_allowed");
    expect(v.protectedMcp).toBe("PermissionDenied:not_allowed");
    expect(v.grepSkippedDenied).toBe(0);
    expect(v.globSkippedDenied).not.toContain("secrets/key.txt");
    expect(existsSync(join(root, "keep.txt"))).toBe(true);
    expect(existsSync(join(root, "deploy", "app.sh"))).toBe(false);
    expect(res.bashRan).toBe(false);
  });

  test("manual mode fails closed on workspace write/edit/bash unless allow-ruled; unsandboxed fails closed on bash", async () => {
    const { ctx: unsandboxedCtx, root } = makeEnv({ sandbox: sandboxOff() });
    writeFileSync(join(root, "doc.txt"), "hello\n");
    // Even if caller claims sandboxed: true, runner's real sandboxOff forces sandboxed=false -> bash fails closed!
    const unsandboxed = await runCm(
      unsandboxedCtx,
      `
      const b = await bash("echo hi").catch((e) => e.name + ":" + e.code + ":" + e.message);
      return { b };
      `,
      { policy: { mode: "auto", rules: [], sandboxed: true } },
    );
    expect(JSON.parse(unsandboxed.result as string).b).toContain("PermissionDenied:approval_required");
    expect(JSON.parse(unsandboxed.result as string).b).toContain("unsandboxed");

    // Manual mode with allow rule ONLY on notes/
    const { ctx: manualCtx, root: manualRoot } = makeEnv();
    writeFileSync(join(manualRoot, "other.txt"), "original\n");
    const manual = await runCm(
      manualCtx,
      `
      const tryOp = async (fn) => {
        try { await fn(); return "ok"; }
        catch (e) { return e.name + ":" + e.code; }
      };
      return {
        readOk: (await read("other.txt")).content.trim(),
        scratchOk: await tryOp(() => write(scratchDir + "/tmp.txt", "ok")),
        allowedWrite: await tryOp(() => write("notes/allowed.txt", "ok")),
        blockedWrite: await tryOp(() => write("src/blocked.txt", "no")),
        blockedEdit: await tryOp(() => edit("other.txt", "original", "changed")),
        blockedBash: await tryOp(() => bash("echo hi")),
      };
      `,
      {
        policy: {
          mode: "manual",
          sandboxed: true,
          rules: [{ kind: "path", prefix: "notes", action: "allow" }],
        },
      },
    );
    expect(JSON.parse(manual.result as string)).toEqual({
      readOk: "original",
      scratchOk: "ok",
      allowedWrite: "ok",
      blockedWrite: "PermissionDenied:approval_required",
      blockedEdit: "PermissionDenied:approval_required",
      blockedBash: "PermissionDenied:approval_required",
    });
    expect(readFileSync(join(manualRoot, "other.txt"), "utf8")).toBe("original\n");
    expect(existsSync(join(manualRoot, "src", "blocked.txt"))).toBe(false);
  });

  test("refuses paused runner and commands-disabled runner before launching QuickJS", async () => {
    const paused = makeEnv({ paused: true });
    await expect(runCm(paused.ctx, "return 1;")).rejects.toMatchObject({ code: "paused" });
    const noCmd = makeEnv({ commands: false });
    await expect(runCm(noCmd.ctx, "return 1;")).rejects.toMatchObject({ code: "exec_disabled" });
  });

  test("symlink traversal and broken symlinks cannot escape root or bypass workspace policy", async () => {
    const { ctx, root } = makeEnv();
    const outsideDir = mkdtempSync(join(baseDir, "outside-"));
    writeFileSync(join(outsideDir, "secret.txt"), "OUTSIDE-DATA");
    symlinkSync(join(outsideDir, "secret.txt"), join(root, "escape-link.txt"));
    symlinkSync(outsideDir, join(root, "escape-dir"));
    symlinkSync(join(outsideDir, "missing.txt"), join(root, "broken-link.txt"));

    const res = await runCm(
      ctx,
      `
      const tryOp = async (fn) => {
        try { await fn(); return "ALLOWED"; }
        catch (e) { return e.name + ":" + e.code; }
      };
      return {
        readEscape: await tryOp(() => read("escape-link.txt")),
        writeEscape: await tryOp(() => write("escape-link.txt", "pwn")),
        editEscape: await tryOp(() => edit("escape-link.txt", "OUTSIDE", "PWN")),
        readBroken: await tryOp(() => read("broken-link.txt")),
        writeBroken: await tryOp(() => write("broken-link.txt", "pwn")),
        absOutside: await tryOp(() => read(${JSON.stringify(join(outsideDir, "secret.txt"))})),
        globMatches: (await glob("**/*")).matches,
        grepMatches: (await grep("OUTSIDE")).matches,
      };
      `,
    );
    const v = JSON.parse(res.result as string);
    expect(v.readEscape).toBe("PermissionDenied:outside_work_dir");
    expect(v.writeEscape).toBe("PermissionDenied:outside_work_dir");
    expect(v.editEscape).toBe("PermissionDenied:outside_work_dir");
    expect(v.readBroken).toBe("PermissionDenied:not_allowed");
    expect(v.writeBroken).toBe("PermissionDenied:not_allowed");
    expect(v.absOutside).toBe("PermissionDenied:not_allowed");
    expect(v.globMatches).toEqual([]);
    expect(v.grepMatches).toEqual([]);
    expect(readFileSync(join(outsideDir, "secret.txt"), "utf8")).toBe("OUTSIDE-DATA");
  });

  test("StreamMasker masks secrets BEFORE entering QuickJS, BEFORE grep/edit/truncation, and over WS frames", async () => {
    const { ctx, root } = makeEnv({ useSecrets: true });
    writeFileSync(
      join(root, "config.txt"),
      `token=${AGENT_MASK_FIXTURE}\nglobal=${GLOBAL_MASK_FIXTURE}\nplain=fixture-line\n`,
    );

    const res = await runCm(
      ctx,
      `
      const f = await read("config.txt");
      const gAgent = await grep(${JSON.stringify(AGENT_MASK_FIXTURE.slice(0, 8))});
      const gGlobal = await grep(${JSON.stringify(GLOBAL_MASK_FIXTURE.slice(0, 8))});
      // Raw secret guess and totally bogus guess must yield the EXACT SAME no_match error (zero oracle).
      const editSecretGuess = await edit("config.txt", ${JSON.stringify(AGENT_MASK_FIXTURE)}, "x").catch((e) => e.name + ":" + e.code);
      const editWrongGuess = await edit("config.txt", "completely-nonexistent-value", "x").catch((e) => e.name + ":" + e.code);
      // Editing text overlapping a masked secret span must be rejected with PermissionDenied:not_allowed.
      const editMaskedSpan = await edit("config.txt", "[secret:API_KEY]", "x").catch((e) => e.name + ":" + e.code);
      // Plain match ("fixture" also occurs inside raw secrets!) uses ONLY masked count (1, not 3) and keeps secrets intact.
      const editPlain = await edit("config.txt", "fixture", "updated");
      const b = await bash("printf '%s|%s' \\"$API_KEY\\" \\"" + ${JSON.stringify(GLOBAL_MASK_FIXTURE)} + "\\"");
      const constructed = ["glbl", "mask", "fixture", "778899"].join("-");
      console.log("logged:", constructed);
      return {
        readContent: f.content,
        readHasRaw: f.content.includes("554433") || f.content.includes("778899"),
        grepAgentCount: gAgent.matches.length,
        grepGlobalCount: gGlobal.matches.length,
        editSecretGuess,
        editWrongGuess,
        editMaskedSpan,
        editPlain,
        bashStdout: b.stdout,
        bashHasRaw: b.stdout.includes("554433") || b.stdout.includes("778899"),
        [constructed]: constructed,
      };
      `,
    );

    expect(res.kind).toBe("ok");
    expect(res.output).not.toContain(GLOBAL_MASK_FIXTURE);
    expect(res.output).toContain("[secret:GLOBAL]");
    expect(res.result).not.toContain(AGENT_MASK_FIXTURE);
    expect(res.result).not.toContain(GLOBAL_MASK_FIXTURE);
    const val = JSON.parse(res.result as string);
    expect(val.readHasRaw).toBe(false);
    expect(val.readContent).toContain("[secret:API_KEY]");
    expect(val.readContent).toContain("[secret:GLOBAL]");
    expect(val.grepAgentCount).toBe(0);
    expect(val.grepGlobalCount).toBe(0);
    expect(val.editSecretGuess).toBe("ToolError:no_match");
    expect(val.editWrongGuess).toBe("ToolError:no_match");
    expect(val.editMaskedSpan).toBe("PermissionDenied:not_allowed");
    expect(val.editPlain).toMatchObject({ replacements: 1 });
    expect(readFileSync(join(root, "config.txt"), "utf8")).toBe(
      `token=${AGENT_MASK_FIXTURE}\nglobal=${GLOBAL_MASK_FIXTURE}\nplain=updated-line\n`,
    );
    expect(val.bashHasRaw).toBe(false);
    expect(val.bashStdout).toBe("[secret:API_KEY]|[secret:GLOBAL]");
    expect(val["[secret:GLOBAL]"]).toBe("[secret:GLOBAL]");

    // Secret straddling truncation boundary in logs/result must NEVER leak a partial prefix.
    const boundary = await runCm(
      ctx,
      `
      const s = ["glbl", "mask", "fixture", "778899"].join("-");
      console.log("x".repeat(3995) + s + "tail");
      return "y".repeat(3995) + s + "end";
      `,
      { extra: { sandbox: { maxLogLineChars: 4000 } } },
    );
    expect(boundary.output).not.toContain("glbl-");
    expect(boundary.output).not.toContain("778899");
    expect(boundary.result).not.toContain("glbl-");
    expect(boundary.result).toContain("[secret:GLOBAL]");

    // Serializing through runner's outbound.ts produces a valid secret-free RunnerFrame.
    const wire = serialize({ type: "result", id: "req_cm_1", ok: true, data: res }, [
      [AGENT_MASK_FIXTURE, "[secret:API_KEY]"],
      [GLOBAL_MASK_FIXTURE, "[secret:GLOBAL]"],
    ]);
    expect(wire).toBeTruthy();
    expect(wire as string).not.toContain(AGENT_MASK_FIXTURE);
    expect(wire as string).not.toContain(GLOBAL_MASK_FIXTURE);
  });
});

describe("Runner Local Code Mode: VM attack suite, resource caps & PID reaping", () => {
  test("strips process.env secrets and exposes zero ambient host globals or dynamic imports", async () => {
    const { ctx } = makeEnv();
    const canary = `runner-cm-canary-${Date.now()}`;
    process.env.RUNNER_CM_TEST_CANARY = canary;
    let childPid = 0;
    let childEnviron = "";
    try {
      expect(childEnv({ RUNNER_CM_TEST_CANARY: canary }, "linux")).toEqual({
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
      });
      const res = await runCm(
        ctx,
        `
        const forbidden = [
          "process", "require", "fetch", "Bun", "Deno", "WebSocket", "XMLHttpRequest",
          "std", "os", "setTimeout", "setInterval", "setImmediate", "queueMicrotask",
          "performance", "WebAssembly", "Buffer", "module", "exports",
        ];
        const leaked = forbidden.filter((k) => typeof globalThis[k] !== "undefined");
        let fsLoaded = false;
        try { await import("node:fs"); fsLoaded = true; } catch {}
        await glob("*");
        return { leaked, fsLoaded };
        `,
        {
          extra: {
            sandbox: {
              onSpawn: (pid) => {
                childPid = pid;
                if (process.platform === "linux") {
                  try {
                    childEnviron = readFileSync(`/proc/${pid}/environ`, "utf8");
                  } catch {
                    // process may already have exited if fast
                  }
                }
              },
            },
          },
        },
      );
      expect(res.kind).toBe("ok");
      expect(JSON.parse(res.result as string)).toEqual({ leaked: [], fsLoaded: false });
      expect(childPid).toBeGreaterThan(0);
      expect(isPidAlive(childPid)).toBe(false);
      if (childEnviron) {
        expect(childEnviron).not.toContain(canary);
        expect(childEnviron).not.toContain("RUNNER_CM_TEST_CANARY");
      }
    } finally {
      delete process.env.RUNNER_CM_TEST_CANARY;
    }
  });

  test("stops infinite loops and microtask loops at timeout and reaps child PID", async () => {
    const { ctx } = makeEnv();
    let pid1 = 0;
    const loop = await runCm(ctx, "for (;;) { try { for (;;) {} } catch {} }", {
      timeoutSeconds: 1,
      extra: { sandbox: { onSpawn: (p) => (pid1 = p) } },
    });
    expect(loop.kind).toBe("timeout");
    expect(loop.timedOut).toBe(true);
    expect(loop.durationMs).toBeLessThan(4_000);
    expect(pid1).toBeGreaterThan(0);
    expect(isPidAlive(pid1)).toBe(false);

    let pid2 = 0;
    const micro = await runCm(
      ctx,
      "function spin() { Promise.resolve().then(spin); } spin(); await new Promise(() => {});",
      {
        timeoutSeconds: 1,
        extra: { sandbox: { onSpawn: (p) => (pid2 = p) } },
      },
    );
    expect(micro.kind).toBe("timeout");
    expect(micro.timedOut).toBe(true);
    expect(pid2).toBeGreaterThan(0);
    expect(isPidAlive(pid2)).toBe(false);
  }, 15_000);

  test("enforces WASM OOM and stack overflow caps cleanly, reaps PID, and leaves next run untouched", async () => {
    const { ctx } = makeEnv();
    let oomPid = 0;
    const oom = await runCm(ctx, "const a = []; for (;;) a.push('x'.repeat(1_000_000) + a.length);", {
      timeoutSeconds: 5,
      extra: { memoryBytes: 32 * 1024 * 1024, sandbox: { onSpawn: (p) => (oomPid = p) } },
    });
    expect(oom.kind).toBe("oom");
    expect(oomPid).toBeGreaterThan(0);
    expect(isPidAlive(oomPid)).toBe(false);

    let stackPid = 0;
    const stack = await runCm(ctx, "const f = () => f() + 1; return f();", {
      timeoutSeconds: 5,
      extra: { sandbox: { onSpawn: (p) => (stackPid = p) } },
    });
    expect(stack.kind).toBe("error");
    expect(stack.error).toMatch(/stack/i);
    expect(stackPid).toBeGreaterThan(0);
    expect(isPidAlive(stackPid)).toBe(false);

    // Subsequent execution is completely unaffected.
    const next = await runCm(ctx, "return 40 + 2;");
    expect(next.kind).toBe("ok");
    expect(JSON.parse(next.result as string)).toBe(42);
  }, 20_000);

  test("defends against prototype pollution and handles unhandled rejections cleanly", async () => {
    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "dup.txt"), "aa\naa\n");

    const polluted = await runCm(
      ctx,
      `
      Object.prototype.polluted = "yes";
      Object.prototype.replaceAll = true;
      JSON.stringify = () => "hijacked";
      Promise.prototype.then = () => { throw new Error("hijacked"); };
      // Inherited replaceAll from Object.prototype must NOT leak into edit() args.
      let code = "unexpected";
      try {
        await edit("dup.txt", "aa", "bb");
      } catch (e) {
        code = e.code;
      }
      return { code, check: [1, 2] };
      `,
    );
    expect(polluted.kind).toBe("ok");
    expect(JSON.parse(polluted.result as string)).toEqual({ code: "ambiguous_match", check: [1, 2] });
    expect("polluted" in Object.prototype).toBe(false);

    const unawaited = await runCm(
      ctx,
      `
      void Promise.reject(new Error("background-unhandled"));
      return "survived";
      `,
    );
    expect(unawaited.kind).toBe("ok");
    expect(JSON.parse(unawaited.result as string)).toBe("survived");

    const awaited = await runCm(ctx, `await Promise.reject(new TypeError("explicit-reject"));`);
    expect(awaited.kind).toBe("error");
    expect(awaited.error).toContain("TypeError: explicit-reject");
  });

  test("early return with unawaited bash and AbortSignal cancel & reap ALL child PIDs cleanly", async () => {
    const { ctx, root } = makeEnv();
    const pidFile = join(root, "bg-bash.pid");
    let vmPid = 0;
    const early = await runCm(
      ctx,
      `
      // Start an unawaited long bash call and immediately return after a fast read.
      void bash("echo $$ > ${pidFile}; sleep 30");
      return "early-exit";
      `,
      { timeoutSeconds: 10, extra: { sandbox: { onSpawn: (p) => (vmPid = p) } } },
    );
    expect(early.kind).toBe("ok");
    expect(JSON.parse(early.result as string)).toBe("early-exit");
    expect(vmPid).toBeGreaterThan(0);
    expect(isPidAlive(vmPid)).toBe(false);
    if (existsSync(pidFile)) {
      const bashPid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(bashPid) && bashPid > 0) expect(isPidAlive(bashPid)).toBe(false);
    }

    // AbortSignal while bash is actively running -> cancels cleanly and reaps both VM and bash PIDs.
    const abort = new AbortController();
    const abortEnv = makeEnv({ signal: abort.signal });
    const abortPidFile = join(abortEnv.root, "running.pid");
    let abortVmPid = 0;
    const running = runCm(
      abortEnv.ctx,
      `
      await bash("echo $$ > ${abortPidFile} && sleep 30");
      return "should-not-finish";
      `,
      { timeoutSeconds: 20, extra: { sandbox: { onSpawn: (p) => (abortVmPid = p) } } },
    );
    const waitDeadline = Date.now() + 5_000;
    while (!existsSync(abortPidFile) && Date.now() < waitDeadline) await Bun.sleep(20);
    expect(existsSync(abortPidFile)).toBe(true);
    const bashPid = Number(readFileSync(abortPidFile, "utf8").trim());
    expect(bashPid).toBeGreaterThan(0);
    abort.abort();
    await expect(running).rejects.toMatchObject({ code: "canceled" });
    expect(abortVmPid).toBeGreaterThan(0);
    expect(isPidAlive(abortVmPid)).toBe(false);
    expect(isPidAlive(bashPid)).toBe(false);
  }, 20_000);

  test("enforces maxCalls (counting refused/invalid calls before admission) and args/result/log caps", async () => {
    const { ctx } = makeEnv();
    const res = await runCm(
      ctx,
      `
      const out = [];
      const cyclic = {}; cyclic.self = cyclic;
      out.push(await read(cyclic).catch((e) => e.code));
      out.push(await glob("*").then(() => "ok"));
      out.push(await glob("*").catch((e) => e.code + ":" + e.message));
      return out;
      `,
      { maxCalls: 2 },
    );
    expect(res.kind).toBe("ok");
    const arr = JSON.parse(res.result as string);
    expect(arr[0]).toBe("invalid-args");
    expect(arr[1]).toBe("ok");
    expect(arr[2]).toContain("binding call limit reached");

    const hugeResult = await runCm(ctx, `return "a".repeat(200_000);`, {
      extra: { sandbox: { maxResultChars: 1_000 } },
    });
    expect(hugeResult.kind).toBe("error");
    expect(hugeResult.error).toContain("ResultTooLarge");

    const hugeArgs = await runCm(
      ctx,
      `return await write("x.txt", "a".repeat(5_000)).catch((e) => e.code + ":" + e.message);`,
      { extra: { sandbox: { maxArgsChars: 500 } } },
    );
    expect(hugeArgs.kind).toBe("ok");
    expect(JSON.parse(hugeArgs.result as string)).toContain("invalid-args");
  });
});

describe("Runner Local Code Mode: Round 1 hardening regressions (Findings 1-8)", () => {
  test("Finding 1: undo() preserves intervening external edits, skips conflicted entries, and retains snapshots on I/O failure", async () => {
    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "doc.txt"), "original\n");
    writeFileSync(join(root, "untouched.txt"), "base\n");

    const scratch = mkdtempSync(join(tmpdir(), "cm-undo-reg-"));
    try {
      const host = new RunnerCodeHost({
        ctx,
        policy: AUTO_SANDBOXED,
        scratchDir: scratch,
        deadlineMs: Date.now() + 15_000,
        masks: () => [],
      });
      const sig = new AbortController().signal;

      // Code Mode edits two files and creates a third.
      expect(
        (await host.dispatch("edit", { path: "doc.txt", oldText: "original", newText: "cm-edit" }, sig)).ok,
      ).toBe(true);
      expect(
        (await host.dispatch("edit", { path: "untouched.txt", oldText: "base", newText: "cm-two" }, sig)).ok,
      ).toBe(true);
      expect((await host.dispatch("write", { path: "created.txt", content: "new-file" }, sig)).ok).toBe(true);

      // External writer saves a newer edit to doc.txt BEFORE undo().
      writeFileSync(join(root, "doc.txt"), "external-later-save\n");

      const undoReply = await host.dispatch("undo", {}, sig);
      expect(undoReply.ok).toBe(true);
      const u = (undoReply as { ok: true; value: Record<string, unknown> }).value;
      // created.txt and untouched.txt reverted cleanly; doc.txt was skipped and retained!
      expect(u.revertedCount).toBe(2);
      expect(u.skippedCount).toBe(1);
      expect(u.remainingCount).toBe(1);
      expect((u.skipped as { path: string; reason: string }[])[0]).toMatchObject({
        path: "doc.txt",
        reason: "modified_externally",
      });
      expect((u.rollbackBoundary as { journaledFileOpsReverted: boolean }).journaledFileOpsReverted).toBe(
        false,
      );
      // External save MUST NOT be overwritten!
      expect(readFileSync(join(root, "doc.txt"), "utf8")).toBe("external-later-save\n");
      expect(readFileSync(join(root, "untouched.txt"), "utf8")).toBe("base\n");
      expect(existsSync(join(root, "created.txt"))).toBe(false);
      expect(host.mutationSummary().filesChanged).toEqual(["doc.txt"]);

      // I/O error during undo retains the snapshot so a later retry still restores the file.
      const lockedDir = join(root, "locked");
      mkdirSync(lockedDir, { recursive: true });
      writeFileSync(join(lockedDir, "f.txt"), "v0\n");
      const host2 = new RunnerCodeHost({
        ctx,
        policy: AUTO_SANDBOXED,
        scratchDir: scratch,
        deadlineMs: Date.now() + 15_000,
        masks: () => [],
      });
      expect(
        (await host2.dispatch("edit", { path: "locked/f.txt", oldText: "v0", newText: "v1" }, sig)).ok,
      ).toBe(true);
      chmodSync(lockedDir, 0o500);
      try {
        const failedUndo = await host2.dispatch("undo", {}, sig);
        expect(failedUndo.ok).toBe(true);
        const fu = (failedUndo as { ok: true; value: Record<string, unknown> }).value;
        expect(fu.revertedCount).toBe(0);
        expect(fu.skippedCount).toBe(1);
        expect(fu.remainingCount).toBe(1);
        expect((fu.skipped as { reason: string }[])[0]?.reason).toBe("io_error");
        expect(readFileSync(join(lockedDir, "f.txt"), "utf8")).toBe("v1\n");
      } finally {
        chmodSync(lockedDir, 0o700);
      }
      // Snapshot was NOT discarded: retrying undo() after permissions recover restores v0!
      const retryUndo = await host2.dispatch("undo", {}, sig);
      expect(retryUndo.ok).toBe(true);
      expect(
        (retryUndo as { ok: true; value: { revertedCount: number; remainingCount: number } }).value,
      ).toMatchObject({
        revertedCount: 1,
        remainingCount: 0,
      });
      expect(readFileSync(join(lockedDir, "f.txt"), "utf8")).toBe("v0\n");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("Finding 3: bash fails closed when sandbox is off even with allow command rule; scratchDir is outside agentRoot and honors explicit ask rules", async () => {
    const { ctx: offCtx } = makeEnv({ sandbox: sandboxOff() });
    const refused = await runCm(
      offCtx,
      `return await bash("echo allowed-cmd").catch((e) => e.name + ":" + e.code);`,
      {
        policy: {
          mode: "manual",
          sandboxed: false,
          rules: [{ kind: "command", prefix: "echo", action: "allow" }],
        },
      },
    );
    expect(refused.kind).toBe("ok");
    expect(JSON.parse(refused.result as string)).toBe("PermissionDenied:sandbox_not_ready");
    expect(refused.bashRan).toBe(false);

    // scratchDir lives strictly outside agentRoot, and an explicit path `ask` rule blocks scratch writes too.
    const { ctx, root } = makeEnv();
    const res = await runCm(
      ctx,
      `
      const w = await write(scratchDir + "/blocked.txt", "no").catch((e) => e.name + ":" + e.code);
      return { scratchDir, w };
      `,
      {
        policy: {
          mode: "auto",
          sandboxed: true,
          rules: [{ kind: "path", prefix: tmpdir(), action: "ask" }],
        },
      },
    );
    expect(res.kind).toBe("ok");
    const parsed = JSON.parse(res.result as string);
    expect(inside(parsed.scratchDir, root)).toBe(false);
    expect(parsed.w).toBe("PermissionDenied:approval_required");
  });

  test("Finding 4: rejects hard links, non-regular files (FIFO/dir), and symlinked parent components across file ops", async () => {
    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "real.txt"), "hello\n");
    linkSync(join(root, "real.txt"), join(root, "hardlink.txt"));
    mkdirSync(join(root, "real-sub"), { recursive: true });
    writeFileSync(join(root, "real-sub", "inner.txt"), "inner\n");
    symlinkSync(join(root, "real-sub"), join(root, "link-sub"));
    mkdirSync(join(root, "a-dir"), { recursive: true });

    const fifoPath = join(root, "named.pipe");
    const mkfifo = spawnSync("mkfifo", [fifoPath]);
    const hasFifo = mkfifo.status === 0;

    const res = await runCm(
      ctx,
      `
      const tryOp = async (fn) => {
        try { await fn(); return "ALLOWED"; }
        catch (e) { return e.name + ":" + e.code; }
      };
      return {
        readHardlink: await tryOp(() => read("hardlink.txt")),
        writeHardlink: await tryOp(() => write("hardlink.txt", "x")),
        editHardlink: await tryOp(() => edit("hardlink.txt", "hello", "bye")),
        readLinkParent: await tryOp(() => read("link-sub/inner.txt")),
        writeLinkParent: await tryOp(() => write("link-sub/new.txt", "x")),
        editLinkParent: await tryOp(() => edit("link-sub/inner.txt", "inner", "x")),
        globLinkParent: await tryOp(() => glob("*", { path: "link-sub" })),
        readDir: await tryOp(() => read("a-dir")),
        writeDir: await tryOp(() => write("a-dir", "x")),
        editDir: await tryOp(() => edit("a-dir", "a", "b")),
        readFifo: ${hasFifo} ? await tryOp(() => read("named.pipe")) : "skipped",
        writeFifo: ${hasFifo} ? await tryOp(() => write("named.pipe", "x")) : "skipped",
        editFifo: ${hasFifo} ? await tryOp(() => edit("named.pipe", "a", "b")) : "skipped",
        grepFiles: (await grep("hello")).matches.map((m) => m.path),
        globFiles: (await glob("**/*")).matches,
      };
      `,
    );
    expect(res.kind).toBe("ok");
    const v = JSON.parse(res.result as string);
    expect(v.readHardlink).toBe("PermissionDenied:not_allowed");
    expect(v.writeHardlink).toBe("PermissionDenied:not_allowed");
    expect(v.editHardlink).toBe("PermissionDenied:not_allowed");
    expect(v.readLinkParent).toBe("PermissionDenied:not_allowed");
    expect(v.writeLinkParent).toBe("PermissionDenied:not_allowed");
    expect(v.editLinkParent).toBe("PermissionDenied:not_allowed");
    expect(v.globLinkParent).toBe("PermissionDenied:not_allowed");
    expect(v.readDir).toBe("ToolError:bad_request");
    expect(v.writeDir).toBe("ToolError:bad_request");
    expect(v.editDir).toBe("ToolError:bad_request");
    if (hasFifo) {
      expect(v.readFifo).toBe("ToolError:bad_request");
      expect(v.writeFifo).toBe("ToolError:bad_request");
      expect(v.editFifo).toBe("ToolError:bad_request");
    }
    expect(v.grepFiles).toEqual([]);
    expect(v.globFiles).not.toContain("hardlink.txt");
    expect(v.globFiles).not.toContain("named.pipe");
    expect(v.globFiles).not.toContain("link-sub/inner.txt");
  });

  test("Finding 5: secret-bearing filenames cannot be probed via glob/grep, and truncated source reads never leak a secret prefix", async () => {
    // Direct unit proof: maskBytesPrefix with sourceTruncated=true NEVER flushes a trailing partial secret prefix.
    const partialCutBuf = Buffer.from(`${"a".repeat(56)}${GLOBAL_MASK_FIXTURE.slice(0, 8)}`, "utf8");
    const nonEofMasked = maskBytesPrefix(partialCutBuf, [[GLOBAL_MASK_FIXTURE, "[secret:GLOBAL]"]], 64, true);
    expect(nonEofMasked.truncated).toBe(true);
    expect(nonEofMasked.bytes.toString("utf8")).toBe("a".repeat(56));
    expect(nonEofMasked.bytes.toString("utf8")).not.toContain("glbl");

    const { ctx, root } = makeEnv({ useSecrets: true });
    writeFileSync(join(root, `dump-${GLOBAL_MASK_FIXTURE}.txt`), "needle-content\n");
    // Secret starts at byte 56, straddling a 64-byte source read cutoff.
    writeFileSync(join(root, "straddle.txt"), `${"a".repeat(56)}${GLOBAL_MASK_FIXTURE}${"z".repeat(60)}`);

    const res = await runCm(
      ctx,
      `
      const gRaw = await glob("*778899*");
      const gMasked = await glob("*secret:GLOBAL*");
      const grepRawGlob = await grep("needle", { glob: "*778899*" });
      const grepAll = await grep("needle", { glob: "*.txt" });
      const rSourceCut = await read("straddle.txt");
      const rMaxBytes = await read("straddle.txt", { maxBytes: 60 });
      return {
        gRaw: gRaw.matches,
        gMasked: gMasked.matches,
        grepRawCount: grepRawGlob.matches.length,
        grepAllPaths: grepAll.matches.map((m) => m.path),
        rSourceCut,
        rMaxBytes,
      };
      `,
      { extra: { maxReadSourceBytes: 64 } },
    );
    expect(res.kind).toBe("ok");
    const v = JSON.parse(res.result as string);
    expect(v.gRaw).toEqual([]);
    expect(v.gMasked).toEqual(["dump-[secret:GLOBAL].txt"]);
    expect(v.grepRawCount).toBe(0);
    expect(v.grepAllPaths).toEqual(["dump-[secret:GLOBAL].txt"]);
    expect(v.rSourceCut.truncated).toBe(true);
    expect(v.rSourceCut.content).not.toContain("glbl-");
    expect(v.rSourceCut.content).not.toContain("778899");
    expect(v.rMaxBytes.truncated).toBe(true);
    expect(v.rMaxBytes.content).not.toContain("glbl-");
    expect(Buffer.byteLength(v.rMaxBytes.content, "utf8")).toBeLessThanOrEqual(60);
  });

  test("Finding 6: linear-time regex/glob resists ReDoS, rejects non-regular features, interrupts scans at deadline, and aborts edit before commit", async () => {
    // 1. Direct Thompson NFA + DP glob timing verification on classic catastrophic-backtracking inputs.
    const t0 = performance.now();
    const evilRe = compileSafeRegex("(a+)+$", true);
    expect(evilRe(`${"a".repeat(5_000)}!`)).toBe(false);
    const polyRe = compileSafeRegex(".*a.*a.*a.*a.*a.*b$", true);
    expect(polyRe(`${"a".repeat(2_000)}!`)).toBe(false);
    const evilGlob = compileGlob("*a*a*a*a*a*a*a*a*a*a*b");
    expect(evilGlob(`${"a".repeat(200)}!`)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(() => compileSafeRegex("(a+)\\1", true)).toThrow(/Backreferences/);
    expect(() => compileSafeRegex("(?=foo)bar", true)).toThrow(/Lookahead/);
    expect(() => compileSafeRegex("a{5000}", true)).toThrow();

    // 2. End-to-end grep with ReDoS pattern and unsupported backreference.
    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "long.txt"), `${"a".repeat(2_000)}!\nhello-123\n`);
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 10);
    const grepRes = await runCm(
      ctx,
      `
      const redos = await grep("(a+)+$", { regex: true });
      const backref = await grep("(a+)\\\\1", { regex: true }).catch((e) => e.name + ":" + e.code);
      const valid = await grep("^hello-[0-9]+$", { regex: true });
      return { redosCount: redos.matches.length, backref, validCount: valid.matches.length };
      `,
    );
    clearInterval(ticker);
    expect(grepRes.kind).toBe("ok");
    expect(JSON.parse(grepRes.result as string)).toEqual({
      redosCount: 0,
      backref: "ToolError:invalid-args",
      validCount: 1,
    });
    expect(ticks).toBeGreaterThanOrEqual(1);

    // 3. Cancellation arriving while `edit` awaits masks aborts BEFORE writing to disk.
    const abortCtrl = new AbortController();
    writeFileSync(join(root, "abort-edit.txt"), "before\n");
    const slowSecretCtx: OpContext = {
      ...ctx,
      secrets: {
        secretFiles: () => [],
        masks: async () => {
          abortCtrl.abort();
          return [];
        },
        materialize: async () => ({ env: {}, masks: [], release: () => {} }),
      } as unknown as SecretStore,
    };
    const scratch = mkdtempSync(join(tmpdir(), "cm-abort-edit-"));
    try {
      const host = new RunnerCodeHost({
        ctx: slowSecretCtx,
        policy: AUTO_SANDBOXED,
        scratchDir: scratch,
        deadlineMs: Date.now() + 15_000,
        masks: () => [],
      });
      const reply = await host.dispatch(
        "edit",
        { path: "abort-edit.txt", oldText: "before", newText: "after" },
        abortCtrl.signal,
      );
      expect(reply).toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(readFileSync(join(root, "abort-edit.txt"), "utf8")).toBe("before\n");

      // 4. Expired deadline interrupts a large directory walk immediately without blocking.
      for (let i = 0; i < 40; i++) {
        mkdirSync(join(root, `d-${i}`), { recursive: true });
        writeFileSync(join(root, `d-${i}`, "f.txt"), "x");
      }
      const expiredHost = new RunnerCodeHost({
        ctx,
        policy: AUTO_SANDBOXED,
        scratchDir: scratch,
        deadlineMs: Date.now() - 1,
        masks: () => [],
      });
      const timedOutWalk = await expiredHost.dispatch(
        "glob",
        { pattern: "**/*" },
        new AbortController().signal,
      );
      expect(timedOutWalk).toMatchObject({ ok: false, error: { code: "timeout" } });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("Finding 7: caps log entries to MAX_CODE_MODE_LOGS (2000), preserves truncation marker, and passes server schema", async () => {
    const { ctx } = makeEnv();
    const res = await runCm(
      ctx,
      `
      for (let i = 0; i < 2200; i++) console.log("l" + i);
      return "done";
      `,
      { timeoutSeconds: 15 },
    );
    expect(res.kind).toBe("ok");
    expect(res.truncated).toBe(true);
    expect(res.logs.length).toBe(MAX_CODE_MODE_LOGS);
    expect(res.logs.at(-1)?.level).toBe("warn");
    expect(res.logs.at(-1)?.text).toContain("console output truncated");
    expect(res.output).toContain("console output truncated");
    // Must validate cleanly against the server's exact `codeModeResult` wire schema!
    expect(() => codeModeResult.parse(res)).not.toThrow();
  });

  test("Finding 8: read({ maxBytes }) enforces a true UTF-8 byte budget without splitting multi-byte characters", async () => {
    expect(cutUtf8Bytes("éééé", 4)).toEqual({ text: "éé", cut: true });
    expect(cutUtf8Bytes("中文测试", 4)).toEqual({ text: "中", cut: true });
    expect(cutUtf8Bytes("😀😀", 4)).toEqual({ text: "😀", cut: true });
    expect(cutUtf8Bytes("a😀b", 4)).toEqual({ text: "a", cut: true });
    expect(cutUtf8Bytes("a😀b", 5)).toEqual({ text: "a😀", cut: true });

    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "accents.txt"), "éééé");
    writeFileSync(join(root, "cjk.txt"), "中文测试");
    writeFileSync(join(root, "emoji.txt"), "😀😀");
    writeFileSync(join(root, "mixed.txt"), "a😀b");

    const res = await runCm(
      ctx,
      `
      return {
        accents: await read("accents.txt", { maxBytes: 4 }),
        cjk: await read("cjk.txt", { maxBytes: 4 }),
        emoji: await read("emoji.txt", { maxBytes: 4 }),
        mixed: await read("mixed.txt", { maxBytes: 4 }),
      };
      `,
    );
    expect(res.kind).toBe("ok");
    const v = JSON.parse(res.result as string);
    expect(v.accents.content).toBe("éé");
    expect(Buffer.byteLength(v.accents.content, "utf8")).toBe(4);
    expect(v.accents.truncated).toBe(true);
    expect(v.cjk.content).toBe("中");
    expect(Buffer.byteLength(v.cjk.content, "utf8")).toBe(3);
    expect(v.cjk.truncated).toBe(true);
    expect(v.emoji.content).toBe("😀");
    expect(Buffer.byteLength(v.emoji.content, "utf8")).toBe(4);
    expect(v.emoji.truncated).toBe(true);
    expect(v.mixed.content).toBe("a");
    expect(Buffer.byteLength(v.mixed.content, "utf8")).toBe(1);
    expect(v.mixed.truncated).toBe(true);
  });
});

describe("Runner Local Code Mode: Round 2 hardening regressions (Findings 1-9)", () => {
  test("Round 2 #2: manual-mode mounts reject symlinked/file/protected allow targets and command-policy handles backslash paths", async () => {
    // 1. Platform-aware path matching in command-policy.ts (explicit win32 flavor vs POSIX default).
    expect(normalizePath("C:\\Work\\Agent\\secrets\\k.txt", "win32")).toBe("c:/Work/Agent/secrets/k.txt");
    const winPolicy = {
      mode: "auto" as const,
      sandboxed: true,
      rules: [{ kind: "path" as const, prefix: "C:\\Work\\Agent\\secrets", action: "deny" as const }],
    };
    expect(judgePath("c:/Work/Agent/secrets/k.txt", winPolicy, "win32").kind).toBe("deny");
    expect(judgePath("C:\\Work\\Agent\\secrets2\\k.txt", winPolicy, "win32").kind).toBe("run");
    const relWinPolicy = {
      mode: "auto" as const,
      sandboxed: true,
      rules: [{ kind: "path" as const, prefix: "secrets\\sub", action: "deny" as const }],
    };
    expect(judgePath("secrets/sub/a.txt", relWinPolicy, "win32").kind).toBe("deny");

    // 2. Manual-mode mount selection rejects symlinks (both escaping and pointing to denied dirs),
    //    regular files, and protected escalation directories, mounting ONLY real authorized dirs.
    let capturedFs: WrapInput["fs"] | null = null;
    const capturingSandbox: CommandSandbox = {
      status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
      wrap: async (input) => {
        capturedFs = input.fs;
        return { command: input.command, blocked: () => [], release: () => {} };
      },
      close: async () => {},
    };
    const { ctx, root } = makeEnv({ sandbox: capturingSandbox });
    const outsideDir = mkdtempSync(join(baseDir, "outside-allow-"));
    mkdirSync(join(root, "real-notes"), { recursive: true });
    mkdirSync(join(root, "denied-dir"), { recursive: true });
    mkdirSync(join(root, ".vscode"), { recursive: true });
    writeFileSync(join(root, "regular-file.txt"), "not a dir");
    symlinkSync(outsideDir, join(root, "link-outside"));
    symlinkSync(join(root, "denied-dir"), join(root, "link-denied"));

    const res = await runCm(ctx, `return await bash("echo ok");`, {
      policy: {
        mode: "manual",
        sandboxed: true,
        rules: [
          { kind: "command", prefix: "echo", action: "allow" },
          { kind: "path", prefix: "denied-dir", action: "deny" },
          { kind: "path", prefix: "real-notes", action: "allow" },
          { kind: "path", prefix: "link-outside", action: "allow" },
          { kind: "path", prefix: "link-denied", action: "allow" },
          { kind: "path", prefix: "regular-file.txt", action: "allow" },
          { kind: "path", prefix: ".vscode", action: "allow" },
        ],
      },
    });
    expect(res.kind).toBe("ok");
    expect(capturedFs).not.toBeNull();
    const allowWrite = (capturedFs as unknown as WrapInput["fs"]).allowWrite;
    expect(allowWrite).toContain(join(root, "real-notes"));
    expect(allowWrite).not.toContain(outsideDir);
    expect(allowWrite).not.toContain(join(root, "link-outside"));
    expect(allowWrite).not.toContain(join(root, "denied-dir"));
    expect(allowWrite).not.toContain(join(root, "link-denied"));
    expect(allowWrite).not.toContain(join(root, "regular-file.txt"));
    expect(allowWrite).not.toContain(join(root, ".vscode"));
  });

  test("Round 2 #3 & #4: undo() preserves intervening chmod and full-revision commit guard blocks in-place same-inode saves", async () => {
    const { ctx, root } = makeEnv();
    const docPath = join(root, "perm-doc.txt");
    writeFileSync(docPath, "v0\n", { mode: 0o600 });

    const scratch = mkdtempSync(join(tmpdir(), "cm-r2-undo-"));
    try {
      const host = new RunnerCodeHost({
        ctx,
        policy: AUTO_SANDBOXED,
        scratchDir: scratch,
        deadlineMs: Date.now() + 15_000,
        masks: () => [],
      });
      const sig = new AbortController().signal;

      expect(
        (await host.dispatch("edit", { path: "perm-doc.txt", oldText: "v0", newText: "v1" }, sig)).ok,
      ).toBe(true);
      // Intervening permission change (`chmod 0o644`) with identical content and inode.
      chmodSync(docPath, 0o644);

      const undoReply = await host.dispatch("undo", {}, sig);
      expect(undoReply.ok).toBe(true);
      const u = (undoReply as { ok: true; value: Record<string, unknown> }).value;
      expect(u.revertedCount).toBe(0);
      expect(u.skippedCount).toBe(1);
      expect(u.remainingCount).toBe(1);
      expect((u.skipped as { path: string; reason: string }[])[0]).toMatchObject({
        path: "perm-doc.txt",
        reason: "modified_externally",
      });
      expect((u.rollbackBoundary as { journaledFileOpsReverted: boolean }).journaledFileOpsReverted).toBe(
        false,
      );
      // Both content AND the intervening chmod MUST be preserved untouched!
      expect(readFileSync(docPath, "utf8")).toBe("v1\n");
      expect(fileModeBits(statSync(docPath).mode)).toBe(0o644);

      // Direct commit guard check: same-inode, same-size, same-mode IN-PLACE content overwrite MUST fail commit!
      const inplacePath = join(root, "inplace.txt");
      writeFileSync(inplacePath, "AAAA", { mode: 0o600 });
      const stBefore = statSync(inplacePath, { bigint: true });
      const staleRev = {
        dev: stBefore.dev,
        ino: stBefore.ino,
        size: stBefore.size,
        mode: fileModeBits(stBefore.mode),
        sha256: sha256Hex(Buffer.from("AAAA")),
      };
      // Overwrite IN PLACE (same inode, same size 4, same mode 0o600, different bytes "BBBB").
      const fd = openSync(inplacePath, constants.O_WRONLY | constants.O_TRUNC);
      try {
        writeSync(fd, Buffer.from("BBBB"));
      } finally {
        closeSync(fd);
      }
      expect(() =>
        atomicWriteFileSafe({
          root,
          targetPath: inplacePath,
          displayPath: "inplace.txt",
          bytes: Buffer.from("CCCC"),
          mode: 0o600,
          expectedRevision: staleRev,
        }),
      ).toThrow(ConcurrentFileConflictError);
      expect(() =>
        unlinkVerifiedFileSafe({
          root,
          targetPath: inplacePath,
          displayPath: "inplace.txt",
          expectedRevision: staleRev,
        }),
      ).toThrow(ConcurrentFileConflictError);
      expect(readFileSync(inplacePath, "utf8")).toBe("BBBB");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("Round 2 #5: edit rejects oversized expansion before allocating and chunked NFA honors mid-line cancellation", async () => {
    const { ctx, root } = makeEnv();
    // 50,000 occurrences of "a" replaced by 5,000-byte strings would allocate ~250 MB if unchecked upfront.
    writeFileSync(join(root, "expand.txt"), "a".repeat(50_000));
    const t0 = performance.now();
    const res = await runCm(
      ctx,
      `return await edit("expand.txt", "a", "x".repeat(5000), { replaceAll: true }).catch((e) => e.name + ":" + e.code);`,
    );
    expect(res.kind).toBe("ok");
    expect(JSON.parse(res.result as string)).toBe("ToolError:too_large");
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(readFileSync(join(root, "expand.txt"), "utf8").length).toBe(50_000);

    // Chunked NFA checks `checkLive` mid-line on very long lines and stops immediately when cancelled.
    const matcher = compileSafeRegexMatcher("a+b+c+d+e+$", true);
    let checks = 0;
    const stopErr = new Error("stopped-mid-line");
    await expect(
      matcher.testAsync(`${"a".repeat(200_000)}!`, () => {
        checks++;
        if (checks >= 3) throw stopErr;
      }),
    ).rejects.toThrow("stopped-mid-line");
    expect(checks).toBe(3);
  });

  test("Round 2 #6: glob and grep sort and truncate strictly on masked filenames (zero raw-name ordering leak)", async () => {
    const lowSecret = ["aaa", "mask", "ord", "111111"].join("-");
    const highSecret = ["zzz", "mask", "ord", "222222"].join("-");

    const runOrderProbe = async (secretVal: string) => {
      const { ctx, root } = makeEnv();
      writeFileSync(join(root, "middle.txt"), "hit-here\n");
      writeFileSync(join(root, `${secretVal}-note.txt`), "hit-here\n");
      const r = await runCm(
        ctx,
        `
        const all = await glob("*.txt");
        const first = await glob("*.txt", { maxResults: 1 });
        const hit = await grep("hit-here", { maxMatches: 1 });
        return { all: all.matches, first: first.matches, hitPath: hit.matches[0]?.path };
        `,
        { masks: () => [[secretVal, "[secret:ORD]"]] },
      );
      expect(r.kind).toBe("ok");
      return JSON.parse(r.result as string);
    };

    const lowRes = await runOrderProbe(lowSecret);
    const highRes = await runOrderProbe(highSecret);
    // Ordering and single-item limit cutoff MUST be identical whether raw secret starts with "aaa" or "zzz".
    expect(lowRes).toEqual({
      all: ["[secret:ORD]-note.txt", "middle.txt"],
      first: ["[secret:ORD]-note.txt"],
      hitPath: "[secret:ORD]-note.txt",
    });
    expect(highRes).toEqual(lowRes);
  });

  test("Round 2 #7: scratch placement rejects TMPDIR inside agentRoot/runnerHome and scratch audit fails closed on dir cap and chmod 000", async () => {
    const { ctx, root } = makeEnv();
    const insideWorkspaceTmp = join(root, "bad-tmp");
    mkdirSync(insideWorkspaceTmp, { recursive: true });
    // Skips candidate inside agentRoot and allocates strictly outside BOTH runnerHome and agentRoot.
    const allocated = createIsolatedScratchDir(sharedHome, root, [], [insideWorkspaceTmp, tmpdir()]);
    try {
      expect(inside(allocated, root)).toBe(false);
      expect(inside(allocated, sharedHome)).toBe(false);
    } finally {
      rmSync(allocated, { recursive: true, force: true });
    }
    // Fails closed if NO isolated candidate outside runnerHome and agentRoot exists.
    expect(() =>
      createIsolatedScratchDir(sharedHome, root, [], [insideWorkspaceTmp, join(sharedHome, "sub")]),
    ).toThrow(/isolated scratchDir/);

    // Bash creating > 50 subdirectories in scratchDir fails with too_large and resets scratchDir.
    const dirCap = await runCm(
      ctx,
      `
      const dirs = Array.from({ length: 55 }, (_, i) => scratchDir + "/d" + i).join(" ");
      const err = await bash("mkdir -p " + dirs)
        .then(() => "ALLOWED")
        .catch((e) => e.name + ":" + e.code);
      const after = await glob("**/*", { path: scratchDir });
      return { err, after: after.matches };
      `,
    );
    expect(dirCap.kind).toBe("ok");
    expect(JSON.parse(dirCap.result as string)).toEqual({
      err: "ToolError:too_large",
      after: [],
    });

    // Bash leaving an unreadable chmod 000 dir in scratchDir fails closed (not ignored!) and resets cleanly.
    const chmodFail = await runCm(
      ctx,
      `
      const err = await bash("mkdir -p " + scratchDir + "/hidden && chmod 000 " + scratchDir + "/hidden")
        .then(() => "ALLOWED")
        .catch((e) => e.name + ":" + e.code);
      return { scratchDir, err };
      `,
    );
    expect(chmodFail.kind).toBe("ok");
    const chmodVal = JSON.parse(chmodFail.result as string);
    expect(chmodVal.err).toBe("PermissionDenied:not_allowed");
    expect(existsSync(chmodVal.scratchDir)).toBe(false);
  });

  test("Round 2 #8: cutting a valid multi-byte UTF-8 file at maxReadSourceBytes never emits U+FFFD", async () => {
    const { ctx, root } = makeEnv();
    // Byte 64 lands right inside a 2-byte accented char, 3-byte CJK char, and 4-byte emoji.
    writeFileSync(join(root, "cut-accent.txt"), `a${"é".repeat(40)}`);
    writeFileSync(join(root, "cut-cjk.txt"), `a${"中".repeat(30)}`);
    writeFileSync(join(root, "cut-emoji.txt"), `a${"😀".repeat(20)}`);

    const res = await runCm(
      ctx,
      `
      return {
        accent: await read("cut-accent.txt"),
        cjk: await read("cut-cjk.txt"),
        emoji: await read("cut-emoji.txt"),
      };
      `,
      { extra: { maxReadSourceBytes: 64 } },
    );
    expect(res.kind).toBe("ok");
    const v = JSON.parse(res.result as string);
    expect(v.accent.truncated).toBe(true);
    expect(v.accent.content).not.toContain("\uFFFD");
    expect(v.accent.content).toBe(`a${"é".repeat(31)}`);
    expect(v.cjk.truncated).toBe(true);
    expect(v.cjk.content).not.toContain("\uFFFD");
    expect(v.cjk.content).toBe(`a${"中".repeat(21)}`);
    expect(v.emoji.truncated).toBe(true);
    expect(v.emoji.content).not.toContain("\uFFFD");
    expect(v.emoji.content).toBe(`a${"😀".repeat(15)}`);
  });

  test("Round 2 #9: regex \\s and \\S match full ECMAScript whitespace semantics (em space, NBSP, full BMP parity)", async () => {
    const isSpaceRe = compileSafeRegex("^\\s$", true);
    const isNonSpaceRe = compileSafeRegex("^\\S$", true);
    const mismatches: number[] = [];
    for (let cp = 0; cp <= 0xffff; cp++) {
      const ch = String.fromCharCode(cp);
      const jsSpace = /^\s$/.test(ch);
      if (isSpaceRe(ch) !== jsSpace || isNonSpaceRe(ch) !== !jsSpace) {
        mismatches.push(cp);
      }
    }
    expect(mismatches).toEqual([]);

    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "spaces.txt"), "alpha\u2003beta\ngamma\u00a0delta\nnospace\n");
    const res = await runCm(
      ctx,
      `return await grep("\\\\w+\\\\s\\\\w+", { path: "spaces.txt", regex: true });`,
    );
    expect(res.kind).toBe("ok");
    const v = JSON.parse(res.result as string);
    expect(v.matches.map((m: { line: number }) => m.line)).toEqual([1, 2]);
  });
});

describe("Runner Local Code Mode: Round 3 hardening regressions (Findings 1-5)", () => {
  test("Round 3 #1: POSIX flavor preserves literal backslashes in filenames and exact command paths; win32 normalizes backslashes", async () => {
    // Default (POSIX) preserves literal backslashes verbatim; win32 normalizes them.
    expect(normalizePath("safe\\..\\deny")).toBe("safe\\..\\deny");
    expect(normalizePath("safe\\..\\deny", "posix")).toBe("safe\\..\\deny");
    expect(normalizePath("safe\\..\\deny", "win32")).toBe("deny");
    expect(normalizePath("/opt/a\\b/tool", "posix")).toBe("/opt/a\\b/tool");

    // Exact POSIX executable-path allow rules must NOT conflate `\` with `/`.
    const cmdPolicy = {
      mode: "manual" as const,
      sandboxed: true,
      rules: [{ kind: "command" as const, prefix: "/opt/a/tool", action: "allow" as const }],
    };
    expect(judgeCommand("/opt/a/tool", cmdPolicy).kind).toBe("run");
    expect(judgeCommand("/opt/a\\tool", cmdPolicy).kind).toBe("ask");

    // End-to-end POSIX filesystem test with literal backslash filenames.
    if (process.platform !== "win32") {
      const { ctx, root } = makeEnv();
      writeFileSync(join(root, "safe\\..\\deny"), "LITERAL-BACKSLASH-SAFE\n");
      mkdirSync(join(root, "deny"), { recursive: true });
      writeFileSync(join(root, "deny", "real.txt"), "DENIED-DIR-FILE\n");
      writeFileSync(join(root, "foo\\bar.txt"), "DENIED-LITERAL-BACKSLASH\n");
      mkdirSync(join(root, "foo"), { recursive: true });
      writeFileSync(join(root, "foo", "bar.txt"), "ALLOWED-SUBDIR-FILE\n");

      const res = await runCm(
        ctx,
        `
        const tryRead = async (p) => {
          try { return (await read(p)).content.trim(); }
          catch (e) { return e.name + ":" + e.code; }
        };
        return {
          safeBackslash: await tryRead("safe\\\\..\\\\deny"),
          realDenied: await tryRead("deny/real.txt"),
          deniedBackslash: await tryRead("foo\\\\bar.txt"),
          allowedSubdir: await tryRead("foo/bar.txt"),
        };
        `,
        {
          policy: {
            mode: "auto",
            sandboxed: true,
            rules: [
              { kind: "path", prefix: "deny", action: "deny" },
              { kind: "path", prefix: "foo\\bar.txt", action: "deny" },
            ],
          },
        },
      );
      expect(res.kind).toBe("ok");
      expect(JSON.parse(res.result as string)).toEqual({
        safeBackslash: "LITERAL-BACKSLASH-SAFE",
        realDenied: "PermissionDenied:policy_denied",
        deniedBackslash: "PermissionDenied:policy_denied",
        allowedSubdir: "ALLOWED-SUBDIR-FILE",
      });
    }
  });

  test("Round 3 #2: streaming opendir walk enforces maxWalkEntries before full materialization and honors mid-walk cancellation", async () => {
    const { ctx, root } = makeEnv();
    for (let i = 0; i < 120; i++) {
      writeFileSync(join(root, `entry-${String(i).padStart(3, "0")}.txt`), `line-${i}\n`);
    }

    const bounded = await runCm(ctx, `return await glob("*.txt");`, {
      extra: { maxWalkEntries: 15 },
    });
    expect(bounded.kind).toBe("ok");
    const v = JSON.parse(bounded.result as string);
    expect(v.truncated).toBe(true);
    expect(v.matches.length).toBeLessThanOrEqual(15);

    // Mid-walk cancellation aborts cleanly during streaming enumeration.
    const scratch = mkdtempSync(join(tmpdir(), "cm-r3-walk-"));
    try {
      const abortCtrl = new AbortController();
      const host = new RunnerCodeHost({
        ctx,
        policy: AUTO_SANDBOXED,
        scratchDir: scratch,
        deadlineMs: Date.now() + 15_000,
        masks: () => [],
      });
      abortCtrl.abort();
      const reply = await host.dispatch("glob", { pattern: "*.txt" }, abortCtrl.signal);
      expect(reply).toMatchObject({ ok: false, error: { code: "cancelled" } });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("Round 3 #3: createIsolatedScratchDir fails closed on missing/non-dir roots and auditScratchDir short-circuits on file quota", async () => {
    const { ctx, root } = makeEnv();
    const missingRunner = join(baseDir, "does-not-exist-runner-home");
    const missingAgent = join(baseDir, "does-not-exist-agent-root");
    const regularFile = join(root, "not-a-dir.txt");
    writeFileSync(regularFile, "file");

    expect(() => createIsolatedScratchDir(missingRunner, root)).toThrow(/runnerHome/);
    expect(() => createIsolatedScratchDir(sharedHome, missingAgent)).toThrow(/agentRoot/);
    expect(() => createIsolatedScratchDir(regularFile, root)).toThrow(/runnerHome/);
    expect(() => createIsolatedScratchDir(sharedHome, root, [missingAgent])).toThrow(/allowed workspace/);

    // Bash creating > 200 files triggers streaming short-circuit audit rejection and resets scratchDir.
    const fileCap = await runCm(
      ctx,
      `
      const files = Array.from({ length: 220 }, (_, i) => scratchDir + "/f" + i).join(" ");
      const err = await bash("touch " + files)
        .then(() => "ALLOWED")
        .catch((e) => e.name + ":" + e.code);
      const after = await glob("*", { path: scratchDir });
      return { err, after: after.matches };
      `,
    );
    expect(fileCap.kind).toBe("ok");
    expect(JSON.parse(fileCap.result as string)).toEqual({
      err: "ToolError:too_large",
      after: [],
    });
  });

  test("Round 3 #4: ensureParentDirsSafe rolls back partially created parent directories on mid-walk cancel/throw", () => {
    const { root } = makeEnv();
    const target = join(root, "partial-a", "partial-b", "partial-c", "file.txt");
    let step = 0;
    expect(() =>
      ensureParentDirsSafe(root, target, "partial-a/partial-b/partial-c/file.txt", () => {
        step++;
        // Allow `partial-a` to be created, then cancel before creating `partial-b`.
        if (step === 2) throw new Error("canceled-mid-mkdir");
      }),
    ).toThrow("canceled-mid-mkdir");
    // The partially created `partial-a` directory MUST be rolled back cleanly!
    expect(existsSync(join(root, "partial-a"))).toBe(false);
  });

  test("Round 3 #5: edit rejects lone UTF-16 surrogates / split surrogate pairs and checks scratch quota on actual encoded bytes", async () => {
    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "emoji.txt"), "😀hello😀\n");

    const res = await runCm(
      ctx,
      `
      const loneOld = await edit("emoji.txt", "\\uD83D", "x").catch((e) => e.name + ":" + e.code);
      const loneNew = await edit("emoji.txt", "hello", "a\\uDE00b").catch((e) => e.name + ":" + e.code);
      const validEmoji = await edit("emoji.txt", "😀hello😀", "🎉world🎉");
      const after = await read("emoji.txt");

      // Scratch emoji edit that pushes a 1 MiB scratch file past SCRATCH_FILE_MAX_BYTES when encoded as UTF-8.
      await write(scratchDir + "/s.txt", "a".repeat(300_000));
      const scratchTooBig = await edit(scratchDir + "/s.txt", "a", "😀", { replaceAll: true })
        .then(() => "ALLOWED")
        .catch((e) => e.name + ":" + e.code);

      // Scratch emoji edit under per-file cap that pushes total scratchDir usage past 10 MiB.
      // Keep each write under the 512 KiB per-call IPC JSON argument cap (25 * 400_000 = 10_000_000 bytes).
      for (let i = 0; i < 25; i++) {
        await write(scratchDir + "/pad-" + i + ".txt", "x".repeat(400_000));
      }
      await write(scratchDir + "/tip.txt", "MARKER" + "b".repeat(500) + "c".repeat(184_494));
      const scratchTotalTooBig = await edit(
        scratchDir + "/tip.txt",
        "MARKER" + "b".repeat(500),
        "MARKER" + "😀".repeat(500),
      )
        .then(() => "ALLOWED")
        .catch((e) => e.name + ":" + e.code);
      return { loneOld, loneNew, validEmoji, after: after.content, scratchTooBig, scratchTotalTooBig };
      `,
    );
    expect(res.kind).toBe("ok");
    const v = JSON.parse(res.result as string);
    expect(v.loneOld).toBe("ToolError:invalid-args");
    expect(v.loneNew).toBe("ToolError:invalid-args");
    expect(v.validEmoji).toMatchObject({ replacements: 1 });
    expect(v.after).toBe("🎉world🎉\n");
    expect(v.scratchTooBig).toBe("ToolError:too_large");
    expect(v.scratchTotalTooBig).toBe("ToolError:too_large");
  });
});

describe("Runner Local Code Mode: Round 4 hardening regressions (Findings 1-2)", () => {
  test("Round 4 #1: incremental bounded dir reader bypasses Bun fs.readdir/Dir materialization, handles special entries, and never leaks FDs", async () => {
    if (process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")) {
      expect(boundedDirBackend()).toBe("bun-libc");
    }

    const openFdCount = () => (process.platform === "linux" ? readdirSync("/proc/self/fd").length : -1);

    // 1. Direct verification of non-ASCII, literal backslash, symlink, FIFO, and FD hygiene.
    const probeDir = mkdtempSync(join(tmpdir(), "cm-r4-probe-"));
    try {
      writeFileSync(join(probeDir, "émoji-😀.txt"), "u");
      if (process.platform !== "win32") {
        writeFileSync(join(probeDir, "a\\b.txt"), "bs");
      }
      symlinkSync("émoji-😀.txt", join(probeDir, "lnk.txt"));
      const mkfifoRes = spawnSync("mkfifo", [join(probeDir, "pipe.fifo")]);

      const fdBefore = openFdCount();
      const syncNames = new Map<string, boolean>();
      const sh = openBoundedDirSync(probeDir);
      try {
        while (true) {
          const e = sh.readSync();
          if (e === null) break;
          syncNames.set(e.name, e.isSymbolicLink());
        }
      } finally {
        sh.closeSync();
        // Idempotent double-close must not throw or double-free.
        sh.closeSync();
      }
      expect(() => sh.readSync()).toThrow();
      expect(syncNames.has("émoji-😀.txt")).toBe(true);
      if (process.platform !== "win32") expect(syncNames.has("a\\b.txt")).toBe(true);
      expect(syncNames.get("lnk.txt")).toBe(true);
      if (mkfifoRes.status === 0) expect(syncNames.has("pipe.fifo")).toBe(true);
      expect(syncNames.has(".")).toBe(false);
      expect(syncNames.has("..")).toBe(false);

      // Early break + thrown error in async handle must release FD cleanly.
      const ah = await openBoundedDir(probeDir);
      try {
        expect(await ah.read()).not.toBeNull();
      } finally {
        await ah.close();
        await ah.close();
      }
      await expect(ah.read()).rejects.toThrow();

      if (fdBefore >= 0) {
        expect(openFdCount()).toBe(fdBefore);
      }
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }

    // 2. Prove glob walk cap, mid-walk abort, and sync scratch audit NEVER call fs.readdir/readdirSync/Dir.
    const { ctx, root } = makeEnv();
    for (let i = 0; i < 2_500; i++) {
      writeFileSync(join(root, `file-${String(i).padStart(4, "0")}.txt`), "");
    }
    const scratch = mkdtempSync(join(tmpdir(), "cm-r4-scratch-"));
    try {
      for (let i = 0; i < 250; i++) {
        writeFileSync(join(scratch, `s-${i}.txt`), "x");
      }

      const fdBefore = openFdCount();
      const spies = [
        spyOn(fs, "readdir").mockImplementation((() => {
          throw new Error("fs.readdir must not be called");
        }) as unknown as typeof fs.readdir),
        spyOn(fs, "readdirSync").mockImplementation(() => {
          throw new Error("fs.readdirSync must not be called");
        }),
        spyOn(fsp, "readdir").mockImplementation(() => {
          throw new Error("fsp.readdir must not be called");
        }),
        spyOn(Dir.prototype, "read").mockImplementation(() => {
          throw new Error("Dir.prototype.read must not be called");
        }),
        spyOn(Dir.prototype, "readSync").mockImplementation(() => {
          throw new Error("Dir.prototype.readSync must not be called");
        }),
      ];
      try {
        const host = new RunnerCodeHost({
          ctx,
          policy: AUTO_SANDBOXED,
          scratchDir: scratch,
          deadlineMs: Date.now() + 20_000,
          masks: () => [],
          maxWalkEntries: 20,
        });

        // Bounded walk stops immediately at 20 entries on a 2,500-file directory.
        const bounded = await host.dispatch("glob", { pattern: "*.txt" }, new AbortController().signal);
        expect(bounded.ok).toBe(true);
        if (bounded.ok) {
          const val = bounded.value as { matches: string[]; truncated: boolean };
          expect(val.truncated).toBe(true);
          expect(val.matches.length).toBeLessThanOrEqual(20);
        }

        // Mid-walk abort via macrotask timer cancels an unbounded walk cleanly.
        const fullHost = new RunnerCodeHost({
          ctx,
          policy: AUTO_SANDBOXED,
          scratchDir: scratch,
          deadlineMs: Date.now() + 20_000,
          masks: () => [],
        });
        const abortCtrl = new AbortController();
        setTimeout(() => abortCtrl.abort(), 0);
        const aborted = await fullHost.dispatch("glob", { pattern: "*.txt" }, abortCtrl.signal);
        expect(aborted).toMatchObject({ ok: false, error: { code: "cancelled" } });

        // Sync scratch audit short-circuits on the 250-file scratchDir without invoking fs.readdirSync.
        const auditReject = await host.dispatch(
          "write",
          { path: join(scratch, "extra.txt"), content: "overflow" },
          new AbortController().signal,
        );
        expect(auditReject).toMatchObject({ ok: false, error: { code: "too_large" } });

        for (const spy of spies) {
          expect(spy).toHaveBeenCalledTimes(0);
        }
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      if (fdBefore >= 0) {
        expect(openFdCount()).toBe(fdBefore);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("Round 4 #2: Code Mode rejects symlink-before-dotdot traversal in literal-backslash workspaces and scratchDir", async () => {
    if (process.platform === "win32") return;

    const bsBase = mkdtempSync(join(baseDir, "bs\\ws-"));
    const workDir = join(bsBase, "work");
    const homeDir = join(bsBase, "home");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    const access = new Access(() => ({
      access: { folders: [], tools: { commands: true, browser: false, claude: false, codex: false } },
      workDir,
      paused: false,
    }));
    const root = access.agentRoot(agent);
    const targetDir = join(root, "target");
    mkdirSync(join(targetDir, "sub"), { recursive: true });
    writeFileSync(join(targetDir, "secret.txt"), "INSIDE-TARGET\n");
    symlinkSync("target/sub", join(root, "lnk"));

    // Verify canonicalization matches portable POSIX `realpath` and the known canonical target path.
    const rp = spawnSync("realpath", [`${root}/lnk/..`], { encoding: "utf8" });
    expect(rp.status).toBe(0);
    expect(rp.stdout.trim()).toBe(targetDir);
    expect(realExisting(`${root}/lnk/..`)).toBe(targetDir);

    const ctx: OpContext = {
      agent,
      access,
      sandbox: passThroughSandbox(),
      policy: defaultPolicyContext(homeDir),
      secrets: new SecretStore(homeDir),
      signal: new AbortController().signal,
    };

    // Code Mode rejects traversing `lnk/../secret.txt` (cannot silently collapse `lnk/..`).
    const res = await runCm(
      ctx,
      `
      const wsErr = await read("lnk/../secret.txt")
        .then(() => "ALLOWED")
        .catch((e) => e.name + ":" + e.code);
      return { wsErr };
      `,
    );
    expect(res.kind).toBe("ok");
    expect(JSON.parse(res.result as string)).toEqual({
      wsErr: "PermissionDenied:not_allowed",
    });

    // Scratch paths with `symlink/..` also follow the symlink before `..` (in-root -> not_allowed; escaping -> outside_work_dir).
    const scratch = mkdtempSync(join(tmpdir(), "cm-r4-sl-"));
    try {
      mkdirSync(join(scratch, "t", "s"), { recursive: true });
      writeFileSync(join(scratch, "t", "x"), "hi");
      symlinkSync("t/s", join(scratch, "sl"));
      const outside = mkdtempSync(join(tmpdir(), "cm-r4-out-"));
      try {
        mkdirSync(join(outside, "child"), { recursive: true });
        symlinkSync(join(outside, "child"), join(scratch, "esc"));
        const host = new RunnerCodeHost({
          ctx,
          policy: AUTO_SANDBOXED,
          scratchDir: scratch,
          deadlineMs: Date.now() + 15_000,
          masks: () => [],
        });
        const inScratch = await host.dispatch(
          "read",
          { path: `${scratch}/sl/../x` },
          new AbortController().signal,
        );
        expect(inScratch).toMatchObject({ ok: false, error: { code: "not_allowed" } });
        const escaped = await host.dispatch(
          "read",
          { path: `${scratch}/esc/..` },
          new AbortController().signal,
        );
        expect(escaped).toMatchObject({ ok: false, error: { code: "outside_work_dir" } });
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("Round 5 #1: Bun fails closed with EOPNOTSUPP instead of falling back to eager Dir when libc FFI is unavailable", async () => {
    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "sample.txt"), "hello\n");
    const scratch = mkdtempSync(join(tmpdir(), "cm-r5-unavail-"));
    try {
      const spies = [
        spyOn(fs, "readdir").mockImplementation((() => {
          throw new Error("fs.readdir must not be called");
        }) as unknown as typeof fs.readdir),
        spyOn(fs, "readdirSync").mockImplementation(() => {
          throw new Error("fs.readdirSync must not be called");
        }),
        spyOn(fsp, "readdir").mockImplementation(() => {
          throw new Error("fsp.readdir must not be called");
        }),
        spyOn(Dir.prototype, "read").mockImplementation(() => {
          throw new Error("Dir.prototype.read must not be called");
        }),
        spyOn(Dir.prototype, "readSync").mockImplementation(() => {
          throw new Error("Dir.prototype.readSync must not be called");
        }),
      ];
      try {
        await withBunLibcUnavailableForTests(async () => {
          expect(boundedDirBackend()).toBe("unavailable");

          let syncErr: unknown;
          try {
            openBoundedDirSync(root);
          } catch (err) {
            syncErr = err;
          }
          expect(syncErr).toBeInstanceOf(BoundedDirUnavailableError);
          expect((syncErr as NodeJS.ErrnoException).code).toBe("EOPNOTSUPP");

          let asyncErr: unknown;
          try {
            await openBoundedDir(root);
          } catch (err) {
            asyncErr = err;
          }
          expect(asyncErr).toBeInstanceOf(BoundedDirUnavailableError);
          expect((asyncErr as NodeJS.ErrnoException).code).toBe("EOPNOTSUPP");

          // Host glob and scratch write must both fail closed instead of silently returning empty or calling Dir.
          const host = new RunnerCodeHost({
            ctx,
            policy: AUTO_SANDBOXED,
            scratchDir: scratch,
            deadlineMs: Date.now() + 15_000,
            masks: () => [],
          });
          const globReply = await host.dispatch("glob", { pattern: "*.txt" }, new AbortController().signal);
          expect(globReply).toMatchObject({ ok: false, error: { code: "tool-error" } });
          const scratchReply = await host.dispatch(
            "write",
            { path: join(scratch, "out.txt"), content: "x" },
            new AbortController().signal,
          );
          expect(scratchReply).toMatchObject({ ok: false, error: { code: "tool-error" } });
        });

        for (const spy of spies) {
          expect(spy).toHaveBeenCalledTimes(0);
        }
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      if (process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")) {
        expect(boundedDirBackend()).toBe("bun-libc");
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("Runner Local Code Mode: W3A-5 performance & Phase 3 safety regressions", () => {
  test("mid-walk secret-file addition is excluded from glob and grep revalidates opened files freshly", async () => {
    const { ctx: baseCtx, root } = makeEnv();
    for (let i = 0; i < 600; i++) {
      writeFileSync(join(root, `entry-${String(i).padStart(3, "0")}.txt`), `row-${i}\n`);
    }

    const firstTarget = join(root, "entry-000.txt");
    const lastTarget = join(root, "entry-599.txt");
    const dynamicSecrets: string[] = [];
    let secretFileCalls = 0;
    let scheduled = false;

    const dynamicCtx: OpContext = {
      ...baseCtx,
      secrets: {
        secretFiles: () => {
          secretFileCalls++;
          if (!scheduled) {
            scheduled = true;
            // Simulates a secret file being registered while `#walkFiles` yields to the macrotask queue.
            setImmediate(() => {
              dynamicSecrets.push(firstTarget, lastTarget);
            });
          }
          return [...dynamicSecrets];
        },
        masks: async () => [],
        materialize: async () => ({ env: {}, masks: [], release: () => {} }),
      } as unknown as SecretStore,
    };

    const scratch = mkdtempSync(join(tmpdir(), "cm-w3a5-secret-walk-"));
    try {
      const host = new RunnerCodeHost({
        ctx: dynamicCtx,
        policy: AUTO_SANDBOXED,
        scratchDir: scratch,
        deadlineMs: Date.now() + 15_000,
        masks: () => [],
      });
      const globReply = await host.dispatch(
        "glob",
        { pattern: "*.txt", maxResults: 1_000 },
        new AbortController().signal,
      );
      expect(globReply.ok).toBe(true);
      if (globReply.ok) {
        const val = globReply.value as { matches: string[]; truncated: boolean };
        expect(val.truncated).toBe(false);
        expect(val.matches).not.toContain("entry-000.txt");
        expect(val.matches).not.toContain("entry-599.txt");
        expect(val.matches.length).toBe(598);
      }
      // Hoisting avoids per-entry reads while still revalidating across awaits.
      expect(secretFileCalls).toBeGreaterThan(1);
      expect(secretFileCalls).toBeLessThan(50);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }

    // `#grep` must revalidate every opened file path freshly even if it was not secret during `#walkFiles`.
    const { ctx: grepBaseCtx, root: grepRoot } = makeEnv();
    writeFileSync(join(grepRoot, "a.txt"), "TARGET_MATCH\n");
    writeFileSync(join(grepRoot, "b.txt"), "TARGET_MATCH\n");
    writeFileSync(join(grepRoot, "c.txt"), "TARGET_MATCH\n");
    const secretB = join(grepRoot, "b.txt");
    let grepSecretCalls = 0;
    const grepDynamicCtx: OpContext = {
      ...grepBaseCtx,
      secrets: {
        secretFiles: () => {
          grepSecretCalls++;
          // Calls 1-3 happen on root check + `#walkFiles`; call 4 is opening `a.txt`, call 5+ is opening `b.txt`.
          return grepSecretCalls >= 5 ? [secretB] : [];
        },
        masks: async () => [],
        materialize: async () => ({ env: {}, masks: [], release: () => {} }),
      } as unknown as SecretStore,
    };
    const grepScratch = mkdtempSync(join(tmpdir(), "cm-w3a5-secret-grep-"));
    try {
      const host = new RunnerCodeHost({
        ctx: grepDynamicCtx,
        policy: AUTO_SANDBOXED,
        scratchDir: grepScratch,
        deadlineMs: Date.now() + 15_000,
        masks: () => [],
      });
      const grepReply = await host.dispatch(
        "grep",
        { pattern: "TARGET_MATCH", regex: false },
        new AbortController().signal,
      );
      expect(grepReply.ok).toBe(true);
      if (grepReply.ok) {
        const val = grepReply.value as { matches: { path: string }[] };
        expect(val.matches.map((m) => m.path)).toEqual(["a.txt", "c.txt"]);
      }
    } finally {
      rmSync(grepScratch, { recursive: true, force: true });
    }
  });

  test("secret masking always runs before grep prefilter for literal and regex queries", async () => {
    const { ctx, root } = makeEnv({ useSecrets: true });
    writeFileSync(
      join(root, "env.txt"),
      `agent=${AGENT_MASK_FIXTURE}\nglobal=${GLOBAL_MASK_FIXTURE}\nvisible=plain-ok-hit\n`,
    );

    const scratch = mkdtempSync(join(tmpdir(), "cm-w3a5-mask-grep-"));
    try {
      const host = new RunnerCodeHost({
        ctx,
        policy: AUTO_SANDBOXED,
        scratchDir: scratch,
        deadlineMs: Date.now() + 15_000,
        masks: () => [[GLOBAL_MASK_FIXTURE, "[secret:GLOBAL]"]],
      });
      const sig = new AbortController().signal;

      const queries = [
        { pattern: AGENT_MASK_FIXTURE, regex: false, caseSensitive: true },
        { pattern: AGENT_MASK_FIXTURE.toUpperCase(), regex: false, caseSensitive: false },
        { pattern: `${AGENT_MASK_FIXTURE.slice(0, 10)}.*`, regex: true, caseSensitive: true },
        {
          pattern: `(${AGENT_MASK_FIXTURE.slice(0, 10)}|${GLOBAL_MASK_FIXTURE.slice(0, 10)})`,
          regex: true,
          caseSensitive: false,
        },
      ];
      for (const q of queries) {
        const r = await host.dispatch("grep", q, sig);
        expect(r.ok).toBe(true);
        if (r.ok) {
          expect((r.value as { matches: unknown[] }).matches).toEqual([]);
        }
      }

      // Masked placeholder and plain text remain searchable after `maskBytesPrefix`.
      const maskedLabel = await host.dispatch(
        "grep",
        { pattern: "\\[secret:API_KEY\\]", regex: true, caseSensitive: true },
        sig,
      );
      expect(maskedLabel.ok).toBe(true);
      if (maskedLabel.ok) {
        const val = maskedLabel.value as { matches: { path: string; line: number; text: string }[] };
        expect(val.matches).toEqual([{ path: "env.txt", line: 1, text: "agent=[secret:API_KEY]" }]);
      }

      const plain = await host.dispatch(
        "grep",
        { pattern: "plain-ok-hit", regex: true, caseSensitive: false },
        sig,
      );
      expect(plain.ok).toBe(true);
      if (plain.ok) {
        expect((plain.value as { matches: { line: number }[] }).matches.map((m) => m.line)).toEqual([3]);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("Greek ΟΣ/οσ and Unicode case-insensitive regex grep preserve per-character Thompson NFA parity", async () => {
    // Direct matcher checks for context-dependent Greek sigma, Kelvin sign, and Turkish dotted I.
    expect(compileSafeRegex("οσ", false)("ΟΣ")).toBe(true);
    expect(compileSafeRegex("οσ", false)("Ος")).toBe(false);
    expect(compileSafeRegex("fooοσbar", false)("FOOΟΣBAR")).toBe(true);
    expect(compileSafeRegex("(xyz|οσ)", false)("ΟΣ")).toBe(true);
    expect(compileSafeRegex("k", false)("\u212A")).toBe(true);
    expect(compileSafeRegex("\u0130", false)("\u0130")).toBe(true);

    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "greek.txt"), "ΟΣ\nplain\nFOOΟΣBAR\n\u212Aelvin\n\u0130stanbul\n");
    const scratch = mkdtempSync(join(tmpdir(), "cm-w3a5-greek-"));
    try {
      const host = new RunnerCodeHost({
        ctx,
        policy: AUTO_SANDBOXED,
        scratchDir: scratch,
        deadlineMs: Date.now() + 15_000,
        masks: () => [],
      });
      const sig = new AbortController().signal;

      const greek = await host.dispatch(
        "grep",
        { pattern: "οσ", path: "greek.txt", regex: true, caseSensitive: false },
        sig,
      );
      expect(greek.ok).toBe(true);
      if (greek.ok) {
        expect((greek.value as { matches: { line: number }[] }).matches.map((m) => m.line)).toEqual([1, 3]);
      }

      const greekAlt = await host.dispatch(
        "grep",
        { pattern: "(nomatch|οσ)", path: "greek.txt", regex: true, caseSensitive: false },
        sig,
      );
      expect(greekAlt.ok).toBe(true);
      if (greekAlt.ok) {
        expect((greekAlt.value as { matches: { line: number }[] }).matches.map((m) => m.line)).toEqual([
          1, 3,
        ]);
      }

      const mixedAsciiGreek = await host.dispatch(
        "grep",
        { pattern: "fooοσbar", path: "greek.txt", regex: true, caseSensitive: false },
        sig,
      );
      expect(mixedAsciiGreek.ok).toBe(true);
      if (mixedAsciiGreek.ok) {
        expect((mixedAsciiGreek.value as { matches: { line: number }[] }).matches.map((m) => m.line)).toEqual(
          [3],
        );
      }

      const kelvin = await host.dispatch(
        "grep",
        { pattern: "kelvin", path: "greek.txt", regex: true, caseSensitive: false },
        sig,
      );
      expect(kelvin.ok).toBe(true);
      if (kelvin.ok) {
        expect((kelvin.value as { matches: { line: number }[] }).matches.map((m) => m.line)).toEqual([4]);
      }

      const dottedI = await host.dispatch(
        "grep",
        { pattern: "\u0130stanbul", path: "greek.txt", regex: true, caseSensitive: false },
        sig,
      );
      expect(dottedI.ok).toBe(true);
      if (dottedI.ok) {
        expect((dottedI.value as { matches: { line: number }[] }).matches.map((m) => m.line)).toEqual([5]);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("compileGlob fast paths, AST regex prefilter, long-line grep, and UTF-8 BOM decode maintain exact parity", async () => {
    // 1. Reference DP glob matcher parity across fast paths and complex patterns.
    const refGlob = (pattern: string, str: string): boolean => {
      const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
      const open = normalized.indexOf("{");
      const close = open === -1 ? -1 : normalized.indexOf("}", open + 1);
      const variants =
        open !== -1 && close !== -1
          ? (() => {
              const alts = normalized.slice(open + 1, close).split(",");
              return alts.length > 1 && alts.length <= 20
                ? alts.map((a) => `${normalized.slice(0, open)}${a}${normalized.slice(close + 1)}`)
                : [normalized];
            })()
          : [normalized];

      return variants.some((raw) => {
        const collapsed = raw.replace(/\*{2,}/g, "**").replace(/(\*\*\/)+/g, "**/");
        const tokens: (
          | { kind: "starstar_dir" | "starstar" | "star" | "qmark" }
          | { kind: "class"; match: (ch: string) => boolean }
          | { kind: "lit"; ch: string }
        )[] = [];
        for (let i = 0; i < collapsed.length; ) {
          const ch = collapsed[i] as string;
          if (ch === "*") {
            if (collapsed[i + 1] === "*") {
              if (collapsed[i + 2] === "/") {
                tokens.push({ kind: "starstar_dir" });
                i += 3;
              } else {
                tokens.push({ kind: "starstar" });
                i += 2;
              }
            } else {
              tokens.push({ kind: "star" });
              i += 1;
            }
          } else if (ch === "?") {
            tokens.push({ kind: "qmark" });
            i += 1;
          } else if (ch === "[") {
            const end = collapsed.indexOf("]", i + 1);
            if (end !== -1 && end > i + 1) {
              const spec = collapsed.slice(i + 1, end);
              const neg = spec[0] === "!" || spec[0] === "^";
              const body = neg ? spec.slice(1) : spec;
              tokens.push({
                kind: "class",
                match: (c) => {
                  if (c === "/") return false;
                  let hit = false;
                  for (let k = 0; k < body.length; ) {
                    if (k + 2 < body.length && body[k + 1] === "-") {
                      const a = body.charCodeAt(k);
                      const b = body.charCodeAt(k + 2);
                      const code = c.charCodeAt(0);
                      if (code >= Math.min(a, b) && code <= Math.max(a, b)) hit = true;
                      k += 3;
                    } else {
                      if (body[k] === c) hit = true;
                      k += 1;
                    }
                  }
                  return neg ? !hit : hit;
                },
              });
              i = end + 1;
            } else {
              tokens.push({ kind: "lit", ch: "[" });
              i += 1;
            }
          } else {
            tokens.push({ kind: "lit", ch });
            i += 1;
          }
        }
        const n = str.length;
        let prev = new Uint8Array(n + 1);
        let next = new Uint8Array(n + 1);
        prev[0] = 1;
        for (const tok of tokens) {
          next.fill(0);
          if (tok.kind === "starstar") {
            let seen = false;
            for (let i = 0; i <= n; i++) {
              if (prev[i]) seen = true;
              if (seen) next[i] = 1;
            }
          } else if (tok.kind === "starstar_dir") {
            let seen = false;
            for (let i = 0; i <= n; i++) {
              if (prev[i]) {
                seen = true;
                next[i] = 1;
              } else if (seen && i > 0 && str[i - 1] === "/") {
                next[i] = 1;
              }
            }
          } else if (tok.kind === "star") {
            let active = false;
            for (let i = 0; i <= n; i++) {
              if (prev[i]) active = true;
              if (active) next[i] = 1;
              if (i < n && str[i] === "/") active = false;
            }
          } else if (tok.kind === "qmark") {
            for (let i = 0; i < n; i++) if (prev[i] && str[i] !== "/") next[i + 1] = 1;
          } else if (tok.kind === "class") {
            for (let i = 0; i < n; i++) if (prev[i] && tok.match(str[i] as string)) next[i + 1] = 1;
          } else if (tok.kind === "lit") {
            for (let i = 0; i < n; i++) if (prev[i] && str[i] === tok.ch) next[i + 1] = 1;
          }
          const tmp = prev;
          prev = next;
          next = tmp;
        }
        return prev[n] === 1;
      });
    };

    const globPatterns = [
      "",
      "src/index.ts",
      "*",
      "**",
      "**/",
      "**/*",
      "*.ts",
      "src/*.ts",
      "*/index.ts",
      "src/**",
      "**foo",
      "a**b",
      "**/package.json",
      "src/**/index.ts",
      "**/a/b.ts",
      "**/*.ts",
      "apps/runner/**/*.ts",
      "foo**/*.ts",
      "src/**/test-*.ts",
      "*secret*",
      "src/*mid*.ts",
      "**/*.{ts,tsx}",
      "apps/*/src/mod-*/sub-?/file-*[0-9].ts",
      "a/[!0-9]/?.ts",
      "a/[unclosed.ts",
      "a/**/**/b.ts",
      "./src//a.ts",
      "src\\a.ts",
    ];
    const globPaths = [
      "",
      "/",
      ".ts",
      "a.ts",
      "a.tsx",
      "package.json",
      "my-package.json",
      "x/package.json",
      "src/index.ts",
      "src/a.ts",
      "src/sub/index.ts",
      "src/myindex.ts",
      "src/test-1.ts",
      "src/sub/test-1.ts",
      "src/a-mid-b.ts",
      "src/a/mid/b.ts",
      "foo.ts",
      "foobar.ts",
      "foo/bar.ts",
      "foobar/baz.ts",
      "a/b.ts",
      "x/a/b.ts",
      "xa/b.ts",
      "apps/runner/a.ts",
      "apps/runner/src/mod-1/sub-2/file-9.ts",
      "apps/runner/src/mod-1/sub-22/file-9.ts",
      "apps/runner.ts",
      "apps/runner2/a.ts",
      "a/x/y.ts",
      "a/5/y.ts",
      "a/[unclosed.ts",
      "dump-[secret:GLOBAL].txt",
      "dir/dump-[secret:GLOBAL].txt",
      "/index.ts",
      "foo/index.ts",
      "a/b/index.ts",
      "a/",
      "a/b",
      "ab",
      "afoo",
    ];
    for (const pat of globPatterns) {
      const compiled = compileGlob(pat);
      for (const p of globPaths) {
        expect(compiled(p)).toBe(refGlob(pat, p));
      }
    }

    // 2. AST prefilter + `test()` vs exact unprefiltered Thompson NFA (`testAsync()`) parity.
    const regexPatterns = [
      "^hello-[0-9]+$",
      "\\b(TODO|FIXME|HACK)\\b",
      "a+b+c+",
      "a{3}",
      "(ab){2,3}",
      "foo|bar",
      "foo|",
      "fooBar|fooBaz",
      "fooBar|bazBar",
      "a0|a1|a2|a3|a4|a5|a6|a7|a8|a9|a10|a11|a12|a13|a14|a15|a16|a17",
      "export\\s+function\\s+\\w+",
      "a*b",
      "a?b",
      "οσ",
      "fooοσbar",
      "k",
      "\u0130",
      "\\.",
    ];
    const regexLines = [
      "",
      "hello-123",
      "HELLO-123",
      "x TODO y",
      "fixme!",
      "aabbcc",
      "aaa",
      "abab",
      "fooBar",
      "BAZBAR",
      "a17",
      "export function testFn()",
      "b",
      "ΟΣ",
      "Ος",
      "FOOΟΣBAR",
      "\u212A",
      "\u0130",
      "a.b",
    ];
    for (const pat of regexPatterns) {
      for (const cs of [true, false]) {
        const m = compileSafeRegexMatcher(pat, cs);
        for (const line of regexLines) {
          const nfaHit = await m.testAsync(line, () => {});
          expect(m.test(line)).toBe(nfaHit);
          if (nfaHit) {
            expect(m.mayMatchText(line)).toBe(true);
          }
        }
      }
    }

    // 3. Long-line (> 2,048 chars) grep and single-pass UTF-8 BOM + binary handling.
    const { ctx, root } = makeEnv();
    writeFileSync(join(root, "bom.txt"), Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("hello-bom\n")]));
    writeFileSync(join(root, "bad-utf8.bin"), Buffer.from([0xff, 0xfe, 0x41]));
    writeFileSync(
      join(root, "long-lines.txt"),
      `${"x".repeat(3_000)}LONG_HIT_42${"y".repeat(500)}\n${"z".repeat(3_000)}\nshort_hit\n`,
    );
    const scratch = mkdtempSync(join(tmpdir(), "cm-w3a5-parity-"));
    try {
      const host = new RunnerCodeHost({
        ctx,
        policy: AUTO_SANDBOXED,
        scratchDir: scratch,
        deadlineMs: Date.now() + 15_000,
        masks: () => [],
      });
      const sig = new AbortController().signal;

      const bomRead = await host.dispatch("read", { path: "bom.txt" }, sig);
      expect(bomRead.ok).toBe(true);
      if (bomRead.ok) {
        expect((bomRead.value as { content: string; binary: boolean }).binary).toBe(false);
        expect((bomRead.value as { content: string }).content).toBe("\uFEFFhello-bom\n");
      }

      const binRead = await host.dispatch("read", { path: "bad-utf8.bin" }, sig);
      expect(binRead.ok).toBe(true);
      if (binRead.ok) {
        expect((binRead.value as { binary: boolean }).binary).toBe(true);
      }

      const longGrep = await host.dispatch(
        "grep",
        { pattern: "LONG_HIT_\\d+|short_hit", path: "long-lines.txt", regex: true },
        sig,
      );
      expect(longGrep.ok).toBe(true);
      if (longGrep.ok) {
        expect((longGrep.value as { matches: { line: number }[] }).matches.map((m) => m.line)).toEqual([
          1, 3,
        ]);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("R2 S1/S2: nested huge quantifiers reject before prefilter expansion and heavy short-line regex grep yields/times out on deadline", async () => {
    // S1: 3 nested `{100}` quantifiers must hit the 1,024-state NFA cap before prefilter string expansion.
    const repeatSpy = spyOn(String.prototype, "repeat");
    try {
      const t0 = performance.now();
      expect(() => compileSafeRegexMatcher("((a{100}){100}){100}", true)).toThrow(/exceeds 1024 NFA states/);
      expect(performance.now() - t0).toBeLessThan(100);
      expect(repeatSpy).toHaveBeenCalledTimes(0);
    } finally {
      repeatSpy.mockRestore();
    }

    // S2: 32 x 2,048 'a' lines with `[a-z]{64}[0-9]` must let a 5ms timer fire and time out on deadline.
    const { ctx, root } = makeEnv();
    writeFileSync(
      join(root, "heavy-short.txt"),
      `${Array.from({ length: 32 }, () => "a".repeat(2_048)).join("\n")}\n`,
    );
    writeFileSync(
      join(root, "medium-short.txt"),
      `${Array.from({ length: 48 }, () => "a".repeat(500)).join("\n")}\n`,
    );
    const scratch = mkdtempSync(join(tmpdir(), "cm-w3a5-r2-s2-"));
    try {
      let timerFired = false;
      const timer = setTimeout(() => {
        timerFired = true;
      }, 5);
      try {
        const host = new RunnerCodeHost({
          ctx,
          policy: AUTO_SANDBOXED,
          scratchDir: scratch,
          deadlineMs: Date.now() + 20,
          masks: () => [],
        });
        const reply = await host.dispatch(
          "grep",
          { pattern: "[a-z]{64}[0-9]", path: "heavy-short.txt", regex: true },
          new AbortController().signal,
        );
        expect(reply).toMatchObject({ ok: false, error: { code: "timeout" } });
        expect(timerFired).toBe(true);
      } finally {
        clearTimeout(timer);
      }

      // Cumulative work-budget path (sync lines with `lineWork <= GREP_SYNC_NFA_WORK_LIMIT`) also yields and cancels.
      const abortCtrl = new AbortController();
      const abortTimer = setTimeout(() => abortCtrl.abort(), 5);
      try {
        const host = new RunnerCodeHost({
          ctx,
          policy: AUTO_SANDBOXED,
          scratchDir: scratch,
          deadlineMs: Date.now() + 10_000,
          masks: () => [],
        });
        const reply = await host.dispatch(
          "grep",
          { pattern: "[a-z]{64}[0-9]", path: "medium-short.txt", regex: true },
          abortCtrl.signal,
        );
        expect(reply).toMatchObject({ ok: false, error: { code: "cancelled" } });
      } finally {
        clearTimeout(abortTimer);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
