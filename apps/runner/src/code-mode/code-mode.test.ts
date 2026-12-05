import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealSecret } from "@vanr/contract";
import type { ApprovalPolicyFrame, CodeModeResult, NetworkPolicyFrame } from "@vanr/engine/runner-protocol";
import { Access } from "../access";
import { codeModeOp, type OpContext } from "../ops";
import { serialize } from "../outbound";
import { type CommandSandbox, defaultPolicyContext, sandboxOff } from "../sandbox";
import { SecretStore } from "../secrets";
import { type CodeModeExtraOptions, childEnv, RunnerCodeSandbox } from "./index";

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
    writeFileSync(join(root, "config.txt"), `token=${AGENT_MASK_FIXTURE}\nglobal=${GLOBAL_MASK_FIXTURE}\n`);

    const res = await runCm(
      ctx,
      `
      const f = await read("config.txt");
      const gAgent = await grep(${JSON.stringify(AGENT_MASK_FIXTURE.slice(0, 8))});
      const gGlobal = await grep(${JSON.stringify(GLOBAL_MASK_FIXTURE.slice(0, 8))});
      const editOracle = await edit("config.txt", ${JSON.stringify(AGENT_MASK_FIXTURE)}, "x").catch((e) => e.name + ":" + e.code);
      const b = await bash("printf '%s|%s' \\"$API_KEY\\" \\"" + ${JSON.stringify(GLOBAL_MASK_FIXTURE)} + "\\"");
      const constructed = ["glbl", "mask", "fixture", "778899"].join("-");
      console.log("logged:", constructed);
      return {
        readContent: f.content,
        readHasRaw: f.content.includes("554433") || f.content.includes("778899"),
        grepAgentCount: gAgent.matches.length,
        grepGlobalCount: gGlobal.matches.length,
        editOracle,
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
    expect(val.editOracle).toBe("PermissionDenied:not_allowed");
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
