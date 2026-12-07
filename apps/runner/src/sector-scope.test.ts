import { afterAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealSecret } from "@vanr/contract";
import {
  RUNNER_PROTOCOL,
  type RunnerFrame,
  SECTOR_SCOPE_FEATURE,
  STAGING_OVERLAY_FEATURE,
  type SectorScope,
  VALIDATE_RUN_FEATURE,
} from "@vanr/engine/runner-protocol";
import { compareVersions } from "@vanr/engine/runner-update";
import { Access, agentDir, type Principal, RunnerError } from "./access";
import { CdpBrowser } from "./cdp";
import { featuresOf, RunnerClient } from "./client";
import { RUNNER_VERSION } from "./config";
import { Jobs } from "./jobs";
import { OpLedger } from "./op-ledger";
import {
  execOp,
  type OpContext,
  stagingCreateOp,
  stagingDiffOp,
  stagingDiscardOp,
  stagingPromoteOp,
  stagingWriteOp,
  validateRunOp,
} from "./ops";
import { agentCliStateDir, type CommandSandbox, defaultPolicyContext, sandboxOff } from "./sandbox";
import { SecretStore } from "./secrets";
import { openValidator } from "./validate-run";

// A sector request (`scope` on the frame, set by the server) runs in a partition of its own: its folders, folder
// grants, browser, CLI state, secrets, jobs and stagings are not the agent's outside the sector nor another
// sector's; it opens only the secrets the sector allows, and every command of it runs sandboxed.
const dir = mkdtempSync(join(tmpdir(), "i253b11-runner-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const agent = { id: "agt_0000000012345678", handle: "lia" };
const scope = (sectorId: string, more: Partial<SectorScope> = {}): SectorScope => ({
  workspaceId: "workspace_1",
  sectorId,
  secretAllowlist: [],
  folders: [],
  ...more,
});
const inSector = (sectorId: string, more: Partial<SectorScope> = {}): Principal => ({
  ...agent,
  scope: scope(sectorId, more),
});
const tools = { claude: true, codex: false, commands: true, browser: false };

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => "went",
    (e) => (e instanceof RunnerError ? e.code : String(e)),
  );
const codeOfSync = (fn: () => unknown) => codeOf(Promise.resolve().then(fn));

function fresh(name: string) {
  return mkdtempSync(join(dir, `${name}-`));
}

function accessWith(folders: { path: string; agents: string[] }[] = [], workDir = fresh("ws")) {
  return new Access(() => ({ access: { folders, tools }, workDir, paused: false }));
}

async function storeAt(home: string) {
  const store = new SecretStore(home);
  await store.unlock(Buffer.alloc(32, 7).toString("base64"), "rnr_1");
  const add = async (who: Principal, name: string, value: string, workspaceId = "workspace_1") => {
    const requestId = `sreq_${name}_${Math.random().toString(36).slice(2, 8)}`;
    const { publicKey } = await store.prepare(requestId);
    const target = "env";
    const box = await sealSecret(publicKey, value, { requestId, workspaceId, name, target, browser: null });
    return store.store(who, { requestId, workspaceId, name, target, box });
  };
  return { store, add };
}

test("the wire stays version 2 and the release is newer than 0.3.0, so the signed update reaches older runners", () => {
  expect(RUNNER_PROTOCOL).toBe(2);
  expect(compareVersions(RUNNER_VERSION, "0.3.0")).toBeGreaterThan(0);
  expect(featuresOf(false)).toEqual(
    expect.arrayContaining([SECTOR_SCOPE_FEATURE, VALIDATE_RUN_FEATURE, STAGING_OVERLAY_FEATURE]),
  );
});

test("work folders, CLI state and browser profiles are one per sector, apart from the agent's own", () => {
  const access = accessWith();
  const own = access.agentRoot(agent);
  const a = access.agentRoot(inSector("sec_a"));
  const b = access.agentRoot(inSector("sec_b"));
  expect(new Set([own, a, b]).size).toBe(3);
  for (const [x, y] of [
    [own, a],
    [a, b],
    [b, own],
  ] as const)
    expect(x.startsWith(`${y}/`) || y.startsWith(`${x}/`)).toBe(false);
  // The agent's own folder is not one a sector request can reach, by an absolute path or by climbing out.
  writeFileSync(join(own, "notes.txt"), "outside the sector");
  writeFileSync(join(b, "notes.txt"), "sector b");
  expect(() => access.resolve(inSector("sec_a"), join(own, "notes.txt"))).toThrow(RunnerError);
  expect(() => access.resolve(inSector("sec_a"), join(b, "notes.txt"))).toThrow(RunnerError);
  expect(() => access.resolve(inSector("sec_a"), "../../../lia-12345678/notes.txt")).toThrow(RunnerError);
  // CLI state and the browser profile (both keyed by `agentDir`) part the same way.
  const policy = defaultPolicyContext(fresh("home"));
  const cli = [agent, inSector("sec_a"), inSector("sec_b")].map((p) => agentCliStateDir(policy, p, "codex"));
  expect(new Set(cli).size).toBe(3);
  expect(new Set([agent, inSector("sec_a"), inSector("sec_b")].map(agentDir)).size).toBe(3);
});

test("a sector uses only the folders the server granted it among the person's grants for the agent", () => {
  const [shared, mine, others] = ["shared", "mine", "others"].map((n) => fresh(n));
  const access = accessWith([
    { path: shared as string, agents: [] },
    { path: mine as string, agents: [agent.id] },
    { path: others as string, agents: ["agt_other0000000"] },
  ]);
  expect(access.foldersFor(agent)).toEqual([shared, mine] as string[]);
  // The server narrows: a sector granted only `shared` does not get `mine`.
  expect(access.foldersFor(inSector("sec_a", { folders: [shared as string] }))).toEqual([shared as string]);
  // The server never widens: a grant the person did not give the agent counts for nothing.
  expect(access.foldersFor(inSector("sec_a", { folders: [others as string] }))).toEqual([]);
  expect(access.foldersFor(inSector("sec_a"))).toEqual([]);
  writeFileSync(join(mine as string, "f.txt"), "x");
  expect(() =>
    access.resolve(inSector("sec_a", { folders: [shared as string] }), join(mine as string, "f.txt")),
  ).toThrow(RunnerError);
});

test("each sector has its own vault: an entry opens only in the vault it was sealed for", async () => {
  const home = fresh("home");
  const { store, add } = await storeAt(home);
  await add(agent, "LEGACY", "legacy-value");
  await add(inSector("sec_a"), "API", "api-value");
  await add(inSector("sec_a"), "DB", "db-value");
  const names = (p: Principal) => store.list(p).map((s) => s.name);
  expect([names(agent), names(inSector("sec_a")), names(inSector("sec_b"))]).toEqual([
    ["LEGACY"],
    ["API", "DB"],
    [],
  ]);
  // The masks still cover every vault of the agent, whatever the request's scope.
  const masked = (await store.masks(agent)).map(([v]) => v);
  expect(masked).toEqual(expect.arrayContaining(["legacy-value", "api-value", "db-value"]));
  // A vault copied into another sector, or the agent's own copied into a sector, does not open there.
  const vault = (p: Principal) => join(home, "secrets", agentDir(p));
  mkdirSync(vault(inSector("sec_b")), { recursive: true });
  cpSync(join(vault(inSector("sec_a")), "store.json"), join(vault(inSector("sec_b")), "store.json"));
  mkdirSync(vault(inSector("sec_c")), { recursive: true });
  cpSync(join(vault(agent), "store.json"), join(vault(inSector("sec_c")), "store.json"));
  expect(await codeOf(store.values(inSector("sec_b", { secretAllowlist: ["API"] })))).not.toBe("went");
  expect(await codeOf(store.values(inSector("sec_c", { secretAllowlist: ["LEGACY"] })))).not.toBe("went");
  // A secret sealed for another workspace is not stored in the sector.
  expect(await codeOf(add(inSector("sec_a"), "X", "x", "workspace_2"))).toBe("not_allowed");
});

test("a sector request opens only the secrets its allowlist names: none when it is empty", async () => {
  const { store, add } = await storeAt(fresh("home"));
  await add(inSector("sec_a"), "API", "api-value");
  await add(inSector("sec_a"), "DB", "db-value");
  const opened = async (p: Principal) => (await store.values(p)).map((v) => v.name);
  expect(await opened(inSector("sec_a"))).toEqual([]);
  expect(await opened(inSector("sec_a", { secretAllowlist: ["API"] }))).toEqual(["API"]);
  // What a command gets is the same list (exec, code.mode and job.start materialize through it).
  const root = accessWith().agentRoot(inSector("sec_a"));
  const none = await store.materialize(inSector("sec_a"), root);
  const some = await store.materialize(inSector("sec_a", { secretAllowlist: ["DB"] }), root);
  expect([Object.keys(none.env), Object.keys(some.env)]).toEqual([[], ["DB"]]);
  none.release();
  some.release();
  // The browser types a secret through the same list: a secret outside it is not found.
  const browser = Object.create(CdpBrowser.prototype) as Record<string, unknown>;
  Object.assign(browser, { opts: { secrets: store } });
  const typeSecret = Reflect.get(browser, "typeSecret") as (...a: unknown[]) => Promise<unknown>;
  const session = { agent: inSector("sec_a", { secretAllowlist: ["DB"] }) };
  expect(await codeOf(typeSecret.call(browser, session, "API", null, "#f"))).toBe("not_found");
});

/** Reports `on` and runs the command as given (the test only needs the secrets the command gets). */
const fakeOn = (): CommandSandbox => ({
  status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
  wrap: async (input) => ({ command: input.command, blocked: () => [], release: () => {} }),
  close: async () => {},
});

function opContext(p: Principal | null, sandbox: CommandSandbox, more: Partial<OpContext> = {}): OpContext {
  const home = fresh("home");
  return {
    access: accessWith(),
    secrets: new SecretStore(home),
    sandbox,
    policy: defaultPolicyContext(home),
    agent: p,
    signal: new AbortController().signal,
    ...more,
  };
}

test("every sector command runs sandboxed, even where the person turned the sandbox off", async () => {
  expect(await codeOf(execOp(opContext(inSector("sec_a"), sandboxOff()), { command: "true" }))).toBe(
    "sandbox_not_ready",
  );
  // Outside a sector the person's choice holds: the command runs.
  const own = await execOp(opContext(agent, sandboxOff()), { command: "echo ok" });
  expect(own.stdout).toBe("ok\n");
  // In a sector with the sandbox on, the command runs with only the allowed secrets.
  const { store, add } = await storeAt(fresh("home"));
  await add(inSector("sec_a"), "API", "api-value");
  await add(inSector("sec_a"), "DB", "db-value");
  const ran = await execOp(
    opContext(inSector("sec_a", { secretAllowlist: ["DB"] }), fakeOn(), { secrets: store }),
    { command: 'echo "${API:-no-api} ${DB:+has-db}"' },
  );
  expect(ran.stdout).toBe("no-api has-db\n");
});

test("a sector job runs sandboxed, and a job is found only from the scope it started in", async () => {
  const home = fresh("home");
  const jobs = (journal: unknown[] = []) => {
    mkdirSync(join(home, "jobs"), { recursive: true });
    writeFileSync(join(home, "jobs", "journal.json"), JSON.stringify(journal));
    return new Jobs({
      home,
      access: accessWith(),
      secrets: { secretFiles: () => [], materialize: async () => ({ env: {}, masks: [], release() {} }) },
      cli: { requireSubscription() {} },
      sandbox: sandboxOff(),
      policy: defaultPolicyContext(home),
      bins: { claude: "/bin/false", codex: "/bin/false" },
      maxConcurrent: () => 2,
      maxSeconds: () => 5,
      send: () => true,
    } as unknown as ConstructorParameters<typeof Jobs>[0]);
  };
  const started = jobs().start(inSector("sec_a"), {
    jobId: "job_sector01",
    executor: "shell",
    title: "t",
    prompt: "true",
  });
  expect(await codeOf(started)).toBe("sandbox_not_ready");
  const entry = (jobId: string, who: Principal) => ({
    jobId,
    status: "done",
    exitCode: 0,
    result: "ok",
    files: [],
    session: null,
    startedAt: null,
    endedAt: null,
    agent: who,
    executor: "shell",
    delivered: true,
  });
  const j = jobs([entry("job_sector_a", inSector("sec_a")), entry("job_own_0001", agent)]);
  writeFileSync(join(home, "jobs", "job_sector_a.log"), "");
  expect(j.status("job_sector_a", scope("sec_a")).jobId).toBe("job_sector_a");
  expect(await codeOfSync(() => j.status("job_sector_a", scope("sec_b")))).toBe("not_found");
  expect(await codeOfSync(() => j.status("job_sector_a"))).toBe("not_found");
  expect(await codeOfSync(() => j.status("job_own_0001", scope("sec_a")))).toBe("not_found");
  expect(j.cancel("job_sector_a", scope("sec_b"))).toEqual({ canceled: false });
});

test("the agent's browser answers only the scope that opened it", async () => {
  const browser = Object.create(CdpBrowser.prototype) as Record<string, unknown>;
  const session = { agent: inSector("sec_a"), policy: { driver: "agent" }, lock: Promise.resolve() };
  Object.assign(browser, { sessions: new Map([[agent.id, session]]), starting: new Map(), opts: {} });
  const handle = (op: string, p: Principal, args: unknown = {}) =>
    codeOf(
      (Reflect.get(browser, "handle") as (...a: unknown[]) => Promise<unknown>).call(
        browser,
        op,
        p,
        args,
        () => true,
      ),
    );
  expect(await handle("browser.inspect", inSector("sec_b"), { action: "click" })).toBe("not_allowed");
  expect(await handle("browser.policy", agent, { policy: {} })).toBe("not_allowed");
  expect(await handle("browser.close", inSector("sec_b"), { driver: "agent" })).toBe("not_allowed");
});

test("an idempotency key returns the first success, on disk, and refuses other arguments", async () => {
  const at = { scope: "workspace_1/sec_a", agentId: agent.id, op: "staging.promote", key: "step_000001" };
  const home = fresh("ledger");
  let runs = 0;
  const run = async () => ({ n: ++runs });
  const ledger = new OpLedger(home);
  expect(await ledger.once(at, { stagingId: "staging-aaaaaa" }, run)).toEqual({ n: 1 });
  expect(await ledger.once(at, { stagingId: "staging-aaaaaa" }, run)).toEqual({ n: 1 });
  // A runner that restarted reads the answer from disk.
  expect(await new OpLedger(home).once(at, { stagingId: "staging-aaaaaa" }, run)).toEqual({ n: 1 });
  expect(await codeOf(ledger.once(at, { stagingId: "staging-bbbbbb" }, run))).toBe("bad_request");
  // The same key in another sector is another request.
  expect(
    await ledger.once({ ...at, scope: "workspace_1/sec_b" }, { stagingId: "staging-aaaaaa" }, run),
  ).toEqual({
    n: 2,
  });
  // Two at once run once; a failure is not kept, so a retry runs again.
  const slow = { ...at, key: "step_000002" };
  const pair = await Promise.all([ledger.once(slow, {}, run), ledger.once(slow, {}, run)]);
  expect(pair).toEqual([{ n: 3 }, { n: 3 }]);
  const failing = { ...at, key: "step_000003" };
  expect(
    await codeOf(ledger.once(failing, {}, async () => Promise.reject(new RunnerError("internal", "x")))),
  ).toBe("internal");
  expect(await ledger.once(failing, {}, run)).toEqual({ n: 4 });
});

test("staging over a sector folder: stage, diff, promote and discard; protected paths and other sectors refused", async () => {
  const home = fresh("home");
  const access = accessWith();
  const ctx = (p: Principal) => opContext(p, sandboxOff(), { access });
  const a = ctx(inSector("sec_a"));
  const { stagingId } = stagingCreateOp(a, {}, home);
  stagingWriteOp(a, { stagingId, path: "src/app.txt", content: "new", encoding: "utf8" }, home);
  expect(stagingDiffOp(a, { stagingId }, home, []).manifest).toMatchObject([
    { path: "src/app.txt", change: "added" },
  ]);
  for (const path of [".git/hooks/pre-commit", ".bashrc", "../escape.txt"])
    expect(
      await codeOfSync(() => stagingWriteOp(a, { stagingId, path, content: "x", encoding: "utf8" }, home)),
    ).not.toBe("went");
  // Another sector (or the agent outside a sector) finds no such staging.
  for (const other of [ctx(inSector("sec_b")), ctx(agent)])
    expect(await codeOfSync(() => stagingPromoteOp(other, { stagingId }, home))).toBe("not_found");
  expect(stagingPromoteOp(a, { stagingId }, home).status).toBe("promoted");
  const root = access.agentRoot(inSector("sec_a"));
  expect(readFileSync(join(root, "src/app.txt"), "utf8")).toBe("new");
  expect(stagingDiscardOp(a, { stagingId }, home)).toEqual({ discarded: true });
  expect(await codeOfSync(() => stagingDiffOp(a, { stagingId }, home, []))).toBe("not_found");
});

test("the client runs a sector request only as the server authorized it", async () => {
  const sent: RunnerFrame[] = [];
  const seen: (Principal | null)[] = [];
  const c = Object.create(RunnerClient.prototype) as Record<string, unknown>;
  let runs = 0;
  Object.assign(c, {
    ws: { readyState: WebSocket.OPEN, send: (s: string) => sent.push(JSON.parse(s)) },
    inflight: new Map(),
    maskState: { kind: "empty" },
    heldFrames: [],
    reading: null,
    secrets: { masks: async () => [] },
    opts: { log: () => {}, home: fresh("home") },
    config: { workspaceId: "workspace_1" },
    ledger: new OpLedger(fresh("ledger")),
    run: async (_op: string, _args: unknown, ctx: OpContext) => {
      seen.push(ctx.agent);
      return { stagingId: `staging-00000${++runs}` };
    },
  });
  const request = (id: string, fields: Record<string, unknown>) =>
    (Reflect.get(c, "onRequest") as (f: unknown) => Promise<void>).call(c, {
      type: "request",
      id,
      agent,
      stream: false,
      args: {},
      op: "staging.create",
      ...fields,
    });
  const last = () => sent.at(-1) as Extract<RunnerFrame, { type: "result" }>;
  await request("r1", { scope: scope("sec_a", { secretAllowlist: ["API"] }) });
  expect(seen.at(-1)).toEqual(inSector("sec_a", { secretAllowlist: ["API"] }));
  await request("r2", { scope: { ...scope("sec_a"), workspaceId: "workspace_2" } });
  expect(last()).toMatchObject({ ok: false, error: { code: "not_allowed" } });
  await request("r3", { scope: scope("sec_a"), agent: null });
  expect(last()).toMatchObject({ ok: false, error: { code: "bad_request" } });
  await request("r4", {
    scope: scope("sec_a"),
    op: "harness.turn",
    args: { runId: "run_00001", executor: "claude_code", system: "", prompt: "p", tools: [] },
  });
  expect(last()).toMatchObject({ ok: false, error: { code: "not_allowed" } });
  await request("r5", { op: "exec", args: { command: "true" }, idempotencyKey: "key_00000001" });
  expect(last()).toMatchObject({ ok: false, error: { code: "bad_request" } });
  // A repeated key gets the first answer without running again.
  const before = runs;
  await request("r6", { scope: scope("sec_a"), idempotencyKey: "key_00000002" });
  await request("r7", { scope: scope("sec_a"), idempotencyKey: "key_00000002" });
  expect(runs).toBe(before + 1);
  const results = sent.filter((f) => f.type === "result" && (f.id === "r6" || f.id === "r7"));
  expect(results.map((f) => (f.type === "result" && f.ok ? f.data : null))).toEqual([
    { stagingId: `staging-00000${before + 1}` },
    { stagingId: `staging-00000${before + 1}` },
  ]);
});

const validator = await openValidator();
const validatorOn = validator.status().state === "on";

test("where the sandbox is required, the sector validation test runs", () => {
  if (process.env.VANR_SANDBOX_REQUIRED !== "1") return;
  expect(validator.status()).toEqual({ state: "on", engine: "bubblewrap", reason: null });
});

test.if(validatorOn)(
  "validate.run checks a sector folder read-only, without the sector's secret files",
  async () => {
    const access = accessWith();
    const p = inSector("sec_a");
    const root = access.agentRoot(p);
    writeFileSync(join(root, "ok.txt"), "fine");
    writeFileSync(join(root, "key.pem"), "the-secret");
    const ctx = opContext(p, sandboxOff(), {
      access,
      secrets: { secretFiles: () => [join(root, "key.pem")] } as unknown as SecretStore,
    });
    const r = await validateRunOp(
      ctx,
      {
        argv: [
          "/bin/sh",
          "-c",
          "cat /work/ok.txt; test ! -e /work/key.pem && touch /work/x 2>/dev/null; true",
        ],
      },
      { home: fresh("home"), validator: async () => validator, masks: [["the-secret", "[S]"]] },
    );
    expect([r.outcome, r.stdout, r.snapshot.intact, r.snapshot.excluded]).toEqual([
      "passed",
      "fine",
      true,
      1,
    ]);
    expect(existsSync(join(root, "x"))).toBe(false);
  },
);
