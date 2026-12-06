import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODE_EVAL_FEATURE,
  CODE_MODE_FEATURE,
  type RunnerFrame,
  runnerFrame,
  type ServerFrame,
} from "@vanr/engine/runner-protocol";
import { Access } from "./access";
import { BUNDLE_NAME, bundleRunner } from "./bundle";
import { writeConfig } from "./config";
import { codeEvalOp as evalOp, type OpContext } from "./ops";
import { serialize } from "./outbound";
import { defaultPolicyContext, sandboxOff } from "./sandbox";
import type { SecretStore } from "./secrets";

const dir = mkdtempSync(join(tmpdir(), "runner-code-eval-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const SECRET = "abcdEFGH";

function ctx(over: { commands?: boolean; paused?: boolean; signal?: AbortSignal } = {}): OpContext {
  const tools = { claude: false, codex: false, commands: over.commands ?? true, browser: false };
  return {
    access: new Access(() => ({
      access: { folders: [], tools },
      workDir: join(dir, "ws"),
      paused: over.paused ?? false,
    })),
    secrets: {} as SecretStore,
    sandbox: sandboxOff(),
    policy: defaultPolicyContext(join(dir, "home")),
    agent: { id: "agt_0000000012345678", handle: "lia" },
    signal: over.signal ?? new AbortController().signal,
  };
}
const codeEvalOp = (c: OpContext, args: { code: string; timeoutSeconds: number }) =>
  evalOp(c, args, () => [[SECRET, "[secret:S]"]]);
const run = (code: string, timeoutSeconds = 10) => codeEvalOp(ctx(), { code, timeoutSeconds });

test("returns the last expression, a promise's value and what went to the console", async () => {
  expect(await run("console.log('a', { b: 1 }); const x = 6; x * 7")).toMatchObject({
    result: "42",
    output: 'a {\n  "b": 1\n}\n',
    error: null,
    truncated: false,
    timedOut: false,
  });
  expect((await run("(async () => { await null; return [1, 'two'] })()")).result).toBe('[\n  1,\n  "two"\n]');
  const nested = await run("console.log({ toJSON() { console.log('inner'); return 1; } })");
  expect(nested.output).toBe("inner\n1\n");
  expect((await run("2n ** 70n")).result).toBe("1180591620717411303424");
  expect((await run("undefined")).result).toBe("undefined");
});

test("text keeps what follows a NUL, and is never cut in half a character", async () => {
  const nul = "'A' + String.fromCharCode(0) + 'B'";
  const shown = "A\\u0000B";
  expect(await run(`console.log(${nul}); ${nul}`)).toMatchObject({ result: shown, output: `${shown}\n` });
  expect((await run(`throw new Error(${nul})`)).error).toContain(`Error: ${shown}`);
  // JSON can't hold a cycle: the object is shown by its `toString`, NUL included.
  const circular = `const o = { toString: () => ${nul} }; o.self = o;`;
  expect(await run(`${circular} console.log(o); o`)).toMatchObject({ result: shown, output: `${shown}\n` });
  expect((await run(`const e = new Error(${nul}); e.self = e; throw e`)).error).toBe(`Error: ${shown}`);
  const secret = `const o = { toString: () => ${nul} + ["abcd", "EFGH"].join("") }; o.self = o; o`;
  expect((await run(secret)).result).toBe(`${shown}[secret:S]`);
  const promises = await run(`${circular} console.log(Promise.resolve(o), Promise.reject(o)); 1`);
  expect(promises.output).toContain(`"value": "${shown}"`);
  expect(promises.output).toContain(`"error": "${shown}"`);
  const long = await run("const s = 'X' + '😀'.repeat(150_000); console.log(s); s");
  expect([long.result, long.output]).toEqual(Array(2).fill(`X${"😀".repeat(99_999)}`));
});

test("an object JSON can't hold is cut before it leaves QuickJS, not run out of memory", async () => {
  const huge = `const o = { toString: () => "A" + "\\x01".repeat(12_000_000) }; o.self = o;`;
  for (const [field, code] of [
    ["result", `${huge} o`],
    ["error", `${huge} throw o`],
  ] as const) {
    const evaluated = await run(code);
    expect(evaluated.truncated).toBe(true);
    expect(evaluated[field]?.startsWith("A\u0001")).toBe(true);
  }
  // Parsed whole, never by its cut start: a long fallback stays cut, and a long JSON one keeps its value.
  const spaced = await run(`const o = { toString: () => "1" + " ".repeat(200_000) + "x" }; o.self = o; o`);
  expect(spaced).toMatchObject({ result: `1${" ".repeat(199_999)}`, truncated: true });
  const quoted = await run(
    `const o = { toString: () => JSON.stringify("y".repeat(300_000)) }; o.self = o; o`,
  );
  expect(quoted).toMatchObject({ result: "y".repeat(200_000), truncated: true });
  // A JSON fallback is shown as written: no toJSON hook runs on it, and a number too big stays Infinity.
  const hooked =
    await run(`Array.prototype.toJSON = function () { console.log("hook"); return ["rewritten"]; };
    const o = { toString: () => "[1,2]" }; o.self = o; o`);
  expect(hooked).toMatchObject({ result: "[\n  1,\n  2\n]", output: "", error: null });
  expect((await run(`const o = { toString: () => "1e309" }; o.self = o; o`)).result).toBe("Infinity");
});

test("objects are dumped like QuickJS does, also when the prototype is hooked", async () => {
  const throwing = `Object.defineProperty(Object.prototype, "name", { get() { throw Error("getter"); } }); ({ x: 1 })`;
  expect((await run(throwing)).result).toBe('{\n  "x": 1\n}');
  const toJSON =
    "Object.prototype.toJSON = function () { if (this.source) return { x: 1 }; }; ({ source: true })";
  expect(await run(toJSON)).toMatchObject({ result: "undefined", error: null });
  // A second pass that throws shows nothing, as QuickJS does, and never calls `toString`.
  const second =
    await run(`Object.prototype.toJSON = function () { if (this.source) return { x: 1 }; throw Error("no"); };
    ({ source: true, toString() { console.log("called"); return "fallback"; } })`);
  expect(second).toMatchObject({ result: "", output: "", error: null });
  const located = await run(`const e = Object.defineProperties(new Error("example"), {
    fileName: { value: "example.js" }, lineNumber: { value: 42 } }); console.log(e); e`);
  expect(located.result).toContain('"fileName": "example.js",\n  "lineNumber": 42');
  expect(located.output).toContain('"fileName": "example.js"');
  const fn = `throw Object.assign(function failed() {}, { toJSON() { return { name: "CustomError", message: "example" }; } })`;
  expect((await run(fn)).error).toBe("CustomError: example");
});

test("a failure of the code is its error, with the console before it", async () => {
  const thrown = await run("console.log('before'); throw new TypeError('no good')");
  expect(thrown).toMatchObject({ result: null, output: "before\n" });
  expect(thrown.error).toContain("TypeError: no good");
  expect((await run("let = ;")).error).toContain("SyntaxError");
  expect((await run("Promise.reject(new Error('late'))")).error).toContain("Error: late");
  expect((await run("new Promise(() => {})")).error).toContain("never settles");
  expect((await run("throw null")).error).toBe("null");
});

test("the code reaches no file, network, process or variable of the environment", async () => {
  process.env.CODE_EVAL_CANARY = "canary-value";
  const { result } = await run(`[
    "process", "require", "fetch", "Bun", "WebSocket", "XMLHttpRequest", "Deno", "std", "os", "setTimeout", "WebAssembly",
  ].filter((name) => name in globalThis).join()`);
  delete process.env.CODE_EVAL_CANARY;
  expect(result).toBe("");
  for (const module of ["fs", "node:fs", "file:///etc/hostname", "std"])
    expect((await run(`import(${JSON.stringify(module)})`)).error).toBeTruthy();
  expect((await run("console.log.constructor('return typeof process')()")).result).toBe("undefined");
});

test("a loop that never ends is stopped at the deadline and keeps its console, without holding the runner", async () => {
  let ticks = 0;
  const ticking = setInterval(() => ticks++, 20);
  const loop = await run("console.log('in'); for (;;) { try { for (;;) {} } catch {} }", 1);
  clearInterval(ticking);
  expect(loop).toMatchObject({ timedOut: true, result: null, error: null, output: "in\n" });
  expect(loop.durationMs).toBeLessThan(3000);
  expect(ticks).toBeGreaterThan(10);
  expect((await run("const f = () => Promise.resolve().then(f); f()", 1)).timedOut).toBe(true);
});

test("memory and stack have a ceiling, and the next evaluation is not touched", async () => {
  expect((await run("'x'.repeat(100e6).length")).error).toContain("out of memory");
  expect((await run("const f = () => f() + 1; f()")).error).toMatch(/stack/i);
  // The collector runs between allocations, where QuickJS does not look at the deadline: the worker is killed.
  const greedy = await run("const a = []; for (;;) a.push('x'.repeat(1e6) + a.length)", 1);
  expect(greedy.timedOut || greedy.error?.includes("out of memory")).toBe(true);
  expect(greedy.durationMs).toBeLessThan(3000);
  expect((await run("1 + 1")).result).toBe("2");
}, 20_000);

test("a secret is masked in the console, the result and the error, also across the cut", async () => {
  const parts = `["abcd", "EFGH"].join("")`;
  const shown = await run(`console.log(${parts}); ${parts}`);
  expect(shown).toMatchObject({ output: "[secret:S]\n", result: "[secret:S]" });
  const thrown = await run(`throw new Error(${parts})`);
  expect(thrown.error).toContain("[secret:S]");
  expect(thrown.error).not.toContain("abcd");
  const long = await run(`console.log("x".repeat(199_996) + ${parts} + "y".repeat(50_000))`);
  expect(long.truncated).toBe(true);
  expect(long.output).toBe("x".repeat(199_996));
});

test.each([
  ["result", `const s = "\\0" + "x".repeat(199_998); s`],
  ["output", `console.log("\\0" + "x".repeat(199_998))`],
  ["error", `throw "\\0" + "x".repeat(199_998)`],
  ["result", `"\\0".repeat(200_000)`],
  ["result", `["abcd", "EFGH"].join("").repeat(25_000)`],
] as const)("what the mask and the escaped NUL add to the %s still fits the cap: %s", async (field, code) => {
  const frame = serialize({ type: "result", id: "req_1", ok: true, data: await run(code) }, []);
  const { data } = JSON.parse(frame as string);
  expect(data[field].length).toBeGreaterThan(199_990);
  expect(data[field].length).toBeLessThanOrEqual(200_000);
  expect(data.truncated).toBe(true);
});

test("refused with commands off or the runner paused, and canceled by the server", async () => {
  const args = { code: "1", timeoutSeconds: 10 };
  await expect(codeEvalOp(ctx({ commands: false }), args)).rejects.toMatchObject({ code: "exec_disabled" });
  await expect(codeEvalOp(ctx({ paused: true }), args)).rejects.toMatchObject({ code: "paused" });
  const abort = new AbortController();
  const running = codeEvalOp(ctx({ signal: abort.signal }), { code: "for (;;) {}", timeoutSeconds: 30 });
  setTimeout(() => abort.abort(), 300);
  await expect(running).rejects.toMatchObject({ code: "canceled" });
  await expect(codeEvalOp(ctx({ signal: abort.signal }), args)).rejects.toMatchObject({ code: "canceled" });
});

test("emitted standalone bundle embeds the full Apache-2.0 license and upstream NOTICE", async () => {
  const bytes = await bundleRunner();
  const text = new TextDecoder("utf-8").decode(bytes);
  expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);
  // Apache-2.0 §4 redistribution terms + upstream NOTICE attributions must travel in the single-file bundle.
  expect(text).toContain("Apache License");
  expect(text).toContain("Version 2.0, January 2004");
  expect(text).toContain("TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION");
  expect(text).toContain("4. Redistribution.");
  expect(text).toContain("Copyright 2026 The agent-code-mode authors");
  expect(text).toContain("Copyright 2026 OnlyTerp (https://github.com/OnlyTerp)");
  expect(text).toContain("Turnpack");
  expect(text).toContain("quickjs-emscripten");
  expect(text).toContain("Fabrice Bellard");
});

test.each(["node", "bun"])(
  "the emitted bundle, alone in a non-ASCII folder without node_modules, runs code.eval and code.mode under %s",
  async (runtime) => {
    // Outside the repo AND with non-ASCII / `%20` characters in its path: proves fileURLToPath + embedded WASM.
    const alone = mkdtempSync(join(tmpdir(), "runner-bundle-café %20-"));
    const bundle = join(alone, BUNDLE_NAME);
    writeFileSync(bundle, await bundleRunner());
    const agent = { id: "agt_0000000012345678", handle: "lia" };
    const { promise: answer, resolve } = Promise.withResolvers<RunnerFrame[]>();
    const answers: RunnerFrame[] = [];
    const evalCodes = ["console.log('hi'); [1, 2, 3].map((n) => n * 14).at(-1)", "for (;;) {}"];
    const modeCode = `
      await write("bundle-note.txt", "hello from bundle");
      const r = await read("bundle-note.txt");
      const g = await grep("bundle");
      const gl = await glob("*.txt");
      await edit("bundle-note.txt", "bundle", "edited");
      const after = await read("bundle-note.txt");
      await write(scratchDir + "/s.txt", "ephemeral");
      const s = await read(scratchDir + "/s.txt");
      const refused = await bash("rm -rf bundle-note.txt").catch((e) => e.name + ":" + e.code);
      const u = await undo();
      return { r: r.content, grepCount: g.matches.length, gl: gl.matches, after: after.content, s: s.content, refused, reverted: u.revertedCount };
    `;
    const expectedAnswers = evalCodes.length + 2;
    let features: string[] = [];
    let advertisedCodeMode: boolean | undefined;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (new URL(req.url).pathname === "/api/v1/runners/session")
          return Response.json({ session: `rst_${"s".repeat(24)}`, credential: "rrt_rotated_0001" });
        return srv.upgrade(req) ? undefined : new Response("not found", { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          const frame = runnerFrame.parse(JSON.parse(String(raw)));
          const push = (f: ServerFrame) => ws.send(JSON.stringify(f));
          if (frame.type === "result" && answers.push(frame) === expectedAnswers) resolve(answers);
          if (frame.type !== "hello") return;
          features = frame.features;
          advertisedCodeMode = frame.codeMode;
          push({
            type: "welcome",
            runnerId: "rnr_0000000000000001",
            name: "laptop",
            heartbeatMs: 25_000,
            storeKey: Buffer.alloc(32, 7).toString("base64"),
            agents: [{ ...agent, name: "Lia" }],
          });
          // The first hello is neutral; the runner reconnects with the real one, which gets the requests.
          if (frame.hostname === "unknown") return;
          for (const [i, code] of evalCodes.entries())
            push({
              type: "request",
              id: `req_${i}`,
              op: "code.eval",
              agent,
              stream: false,
              args: { code, timeoutSeconds: 1 },
            });
          push({
            type: "request",
            id: "req_cm_ok",
            op: "code.mode",
            agent,
            stream: false,
            args: {
              code: modeCode,
              timeoutSeconds: 15,
              policy: { mode: "auto", rules: [], sandboxed: false },
            },
          });
          push({
            type: "request",
            id: "req_cm_timeout",
            op: "code.mode",
            agent,
            stream: false,
            args: {
              code: "for (;;) {}",
              timeoutSeconds: 1,
              policy: { mode: "auto", rules: [], sandboxed: false },
            },
          });
        },
      },
    });
    const home = join(alone, "home");
    writeConfig(home, {
      server: `http://127.0.0.1:${server.port}`,
      runnerId: "rnr_0000000000000001",
      name: "laptop",
      token: "rrt_initial_0001",
      workspaceId: "workspace_1",
      workspaceName: "Workspace",
      workDir: join(alone, "work"),
      access: { folders: [], tools: { claude: false, codex: false, commands: true, browser: false } },
      paused: false,
      maxConcurrentJobs: 1,
      jobMaxSeconds: 60,
      sandbox: false,
      autoUpdate: false,
    });
    const proc = Bun.spawn([Bun.which(runtime) ?? runtime, bundle, "start"], {
      cwd: alone,
      env: { PATH: process.env.PATH, HOME: alone, VANR_RUNNER_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const died = proc.exited.then(async (code) => {
      throw new Error(`the bundle exited with ${code}: ${await new Response(proc.stderr).text()}`);
    });
    try {
      const got = await Promise.race([answer, died]);
      expect(features).toContain(CODE_EVAL_FEATURE);
      expect(features).toContain(CODE_MODE_FEATURE);
      expect(advertisedCodeMode).toBe(true);
      const data = Object.fromEntries(got.map((f) => (f.type === "result" ? [f.id, f.ok && f.data] : [])));
      expect(data.req_0).toMatchObject({ result: "42", output: "hi\n", error: null, timedOut: false });
      expect(data.req_1).toMatchObject({ result: null, timedOut: true });
      expect(data.req_cm_ok).toMatchObject({ kind: "ok", error: null, timedOut: false });
      expect(JSON.parse((data.req_cm_ok as { result: string }).result)).toEqual({
        r: "hello from bundle",
        grepCount: 1,
        gl: ["bundle-note.txt"],
        after: "hello from edited",
        s: "ephemeral",
        refused: "PermissionDenied:approval_required",
        reverted: 2,
      });
      expect(data.req_cm_timeout).toMatchObject({ kind: "timeout", timedOut: true, result: null });
    } finally {
      died.catch(() => {});
      proc.kill();
      await proc.exited;
      server.stop(true);
      rmSync(alone, { recursive: true, force: true });
    }
  },
  60_000,
);
