import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RunnerError } from "./access";
import { runAcpTurn } from "./acp";
import { bundleRunner } from "./bundle";
import { RUNNER_VERSION } from "./config";
import { which } from "./jobs";
import { defaultPolicyContext, sandboxOff } from "./sandbox";

const dir = mkdtempSync(join(tmpdir(), "runner-node-compat-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("acp.ts has no hard Bun.* runtime dependency that crashes under Node 22+", () => {
  const source = readFileSync(new URL("./acp.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/\bBun\./);
});

test.skipIf(process.platform === "win32")(
  "ACP shutdown (waitForGroupExit) completes under Node when a descendant ignores SIGTERM",
  async () => {
    const node = which("node") ?? process.execPath;
    const work = join(dir, "turn");
    mkdirSync(work, { recursive: true });
    const marker = join(work, "started.json");
    const fake = join(dir, "fake-acp.mjs");
    writeFileSync(
      fake,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const helper = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"], { stdio: ["ignore", "pipe", "ignore"] });
let helperReady = false;
let onHelperReady = () => {};
helper.stdout.on("data", () => {
  if (helperReady) return;
  helperReady = true;
  onHelperReady();
});
process.on("SIGTERM", () => process.exit(0));
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_node" } });
  else if (msg.method === "session/prompt") {
    const mark = () => writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, helper: helper.pid }));
    if (helperReady) mark(); else onHelperReady = mark;
  }
});
`,
    );
    const entry = join(dir, "entry.ts");
    writeFileSync(
      entry,
      `import { existsSync, readFileSync } from "node:fs";
import { runAcpTurn } from ${JSON.stringify(fileURLToPath(new URL("./acp.ts", import.meta.url)))};
import { defaultPolicyContext } from ${JSON.stringify(fileURLToPath(new URL("./sandbox.ts", import.meta.url)))};
const [work, fake, marker] = process.argv.slice(2);
let released = 0;
const sandbox = {
  status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
  wrap: async (input: { command: string }) => ({ command: input.command, blocked: () => [], release: () => { released++; } }),
  close: async () => {},
};
const ctrl = new AbortController();
const turn = runAcpTurn({
  cmd: process.execPath,
  argv: [fake, marker],
  cwd: work,
  prompt: "wait forever",
  mcp: { command: [process.execPath, "-e", "setInterval(()=>{},1000)"], token: "tok", socketPath: work + "/sock" },
  box: { readable: [work], writable: [work], runnerInner: { read: [], write: [] }, domains: [], network: { mode: "off", domains: [] } },
  sandbox,
  policy: defaultPolicyContext(work),
  timeoutMs: 15000,
  cancelGraceMs: 20,
  killGraceMs: 120,
  io: { signal: ctrl.signal, emit: () => {} },
});
const deadline = Date.now() + 5000;
while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
if (!existsSync(marker)) {
  ctrl.abort();
  await turn.catch(() => {});
  console.log(JSON.stringify({ error: "prompt did not start" }));
  process.exit(1);
}
const pids = JSON.parse(readFileSync(marker, "utf8")) as { pid: number; helper: number };
ctrl.abort();
const err = await turn.then(() => null, (e) => e);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = Date.now() + 3000;
while (alive(pids.helper) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
console.log(JSON.stringify({
  code: err && typeof err === "object" && "code" in err ? (err as { code?: string }).code : null,
  name: err instanceof Error ? err.name : null,
  message: err instanceof Error ? err.message : null,
  released,
  helperAlive: alive(pids.helper),
}));
`,
    );
    const built = await Bun.build({ entrypoints: [entry], target: "node", format: "esm" });
    expect(built.success).toBe(true);
    const bundle = join(dir, "entry.mjs");
    writeFileSync(bundle, (await built.outputs[0]?.text()) ?? "");
    const proc = spawnSync(node, [bundle, work, fake, marker], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, HOME: work },
    });
    expect(proc.stderr.slice(0, 1000)).toBe("");
    expect(proc.status).toBe(0);
    const out = JSON.parse(proc.stdout.trim().split("\n").at(-1) ?? "{}");
    expect(out).toMatchObject({ code: "canceled", released: 1, helperAlive: false });
  },
  30_000,
);

test.skipIf(process.platform !== "win32")(
  "ACP turns fail closed with sandbox_not_ready on native Windows",
  async () => {
    const err = await runAcpTurn({
      cmd: process.execPath,
      argv: [],
      cwd: dir,
      prompt: "noop",
      mcp: { command: [process.execPath, "-e", ""], token: "tok", socketPath: join(dir, "sock") },
      box: {
        readable: [dir],
        writable: [dir],
        runnerInner: { read: [], write: [] },
        domains: [],
        network: { mode: "off", domains: [] },
      },
      sandbox: sandboxOff(),
      policy: defaultPolicyContext(dir),
      timeoutMs: 1000,
      io: { signal: new AbortController().signal, emit: () => {} },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe("sandbox_not_ready");
  },
);

test("the built runner bundle starts under Node and prints its version", async () => {
  const node = which("node") ?? "node";
  const bundle = join(dir, "vanr-runner.mjs");
  writeFileSync(bundle, await bundleRunner());
  const proc = spawnSync(node, [bundle, "version"], { encoding: "utf8", timeout: 20_000 });
  expect(proc.status).toBe(0);
  expect(proc.stdout.trim()).toBe(RUNNER_VERSION);
}, 30_000);
