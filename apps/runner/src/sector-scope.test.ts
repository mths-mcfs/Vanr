import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealSecret } from "@vanr/contract";
import {
  RUNNER_PROTOCOL,
  type RunnerFrame,
  SECTOR_SCOPE_FEATURE,
  type SectorScope,
  STAGING_OVERLAY_FEATURE,
  VALIDATE_RUN_FEATURE,
} from "@vanr/engine/runner-protocol";
import { compareVersions } from "@vanr/engine/runner-update";
import { Access, agentDir, type Principal, RunnerError, sectorPrincipal } from "./access";
import { CdpBrowser } from "./cdp";
import { featuresOf, RunnerClient } from "./client";
import { RUNNER_VERSION } from "./config";
import { Jobs } from "./jobs";
import { LEDGER_KEEP_MS, type LedgerRun, OpLedger } from "./op-ledger";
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
import { StagingWorkspace } from "./staging";
import { realSandbox } from "./testing/sandbox";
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
  // Cancel: another sector's request does not reach the job; the server's own stop (no scope) does, so a paused
  // sector's running job can still be stopped.
  const killed: string[] = [];
  Reflect.get(j, "running").set("job_sector_a", { kill: () => killed.push("job_sector_a") });
  expect(j.cancel("job_sector_a", scope("sec_b"))).toEqual({ canceled: false });
  expect(killed).toEqual([]);
  expect(j.cancel("job_sector_a", scope("sec_a"))).toEqual({ canceled: true });
  expect(j.cancel("job_sector_a")).toEqual({ canceled: true });
  expect(killed).toEqual(["job_sector_a", "job_sector_a"]);
});

test("a sector removes only its own secret; the server's delete (no scope) removes it from every vault", async () => {
  const { store, add } = await storeAt(fresh("home"));
  for (const p of [agent, inSector("sec_a"), inSector("sec_b")]) await add(p, "TOKEN", "token-value");
  const has = (p: Principal) => store.list(p).some((x) => x.name === "TOKEN");
  expect(store.remove(inSector("sec_a"), "TOKEN")).toEqual({ removed: true });
  expect([has(agent), has(inSector("sec_a")), has(inSector("sec_b"))]).toEqual([true, false, true]);
  expect(store.removeEverywhere(agent, "TOKEN")).toEqual({ removed: true });
  expect([has(agent), has(inSector("sec_a")), has(inSector("sec_b"))]).toEqual([false, false, false]);
  expect(store.removeEverywhere(agent, "TOKEN")).toEqual({ removed: false });
});

/** A browser with one open session and the given launches in progress, without Chrome. */
function fakeBrowser(open: Principal | null, launching: Principal | null = null) {
  const browser = Object.create(CdpBrowser.prototype) as Record<string, unknown>;
  const applied: unknown[] = [];
  const session = {
    agent: open,
    policy: { driver: "agent" },
    lock: Promise.resolve(),
    pages: [{ sessionId: "s" }],
    active: 0,
    signal: null,
    unwinding: new Set(),
    cdp: { send: async () => ({}), closed: false },
    stream: null,
    view: 0,
    blocked: [],
    op: null,
  };
  Object.assign(browser, {
    sessions: new Map(open ? [[agent.id, session]] : []),
    starting: new Map(launching ? [[agent.id, new Promise(() => {})]] : []),
    launching: new Map(launching ? [[agent.id, launching]] : []),
    opts: { opTimeoutMs: 5_000 },
    setPolicy: (_s: unknown, policy: unknown) => applied.push(policy),
  });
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
  return { browser, session, applied, handle };
}

test("the agent's browser answers only the scope that opened it, a person's live view included", async () => {
  const { handle, applied } = fakeBrowser(inSector("sec_a"));
  expect(await handle("browser.inspect", inSector("sec_b"), { action: "click" })).toBe("not_allowed");
  expect(await handle("browser.open", agent, { url: "https://x.test", policy: {} })).toBe("not_allowed");
  expect(await handle("browser.policy", inSector("sec_b"), { policy: {} })).toBe("not_allowed");
  expect(await handle("live_view.stop", inSector("sec_b"), {})).toBe("not_allowed");
  expect(await handle("browser.close", inSector("sec_b"), { driver: "agent" })).toBe("not_allowed");
  // Without a scope, nothing reaches the sector's browser: the agent's own site rules don't replace the sector's,
  // a person closing the agent's own browser doesn't close it, and a live view neither watches, drives nor stops it.
  const free = { driver: "person", level: "free", privateRanges: ["10.0.0.0/8"] };
  expect(await handle("browser.policy", agent, { policy: free })).toBe("not_allowed");
  expect(await handle("browser.close", agent, {})).toBe("not_allowed");
  expect(await handle("live_view.start", agent, { policy: free, fps: 15 })).toBe("not_allowed");
  expect(await handle("live_view.input", agent, { events: [{ type: "insertText", text: "x" }] })).toBe(
    "not_allowed",
  );
  expect(await handle("live_view.stop", agent, {})).toBe("not_allowed");
  expect(applied).toEqual([]);
  // The sector's own rules still reach it.
  expect(await handle("browser.policy", inSector("sec_a"), { policy: { driver: "person" } })).toBe("went");
  expect(applied).toEqual([{ driver: "person" }]);
  // A browser still launching counts with the scope that launches it.
  const launching = fakeBrowser(null, inSector("sec_a"));
  expect(await launching.handle("browser.close", inSector("sec_b"), { driver: "agent" })).toBe("not_allowed");
  expect(await launching.handle("browser.inspect", agent, { action: "click" })).toBe("not_allowed");
});

test("an action on an open browser uses that request's allowlist and folders, not the launch's", async () => {
  const wide = inSector("sec_a", { secretAllowlist: ["API"], folders: ["/srv/shared"] });
  const narrow = inSector("sec_a");
  const { browser, session } = fakeBrowser(wide);
  const seen: (Principal | null)[] = [];
  Object.assign(browser, {
    session: async () => session,
    holding: (_s: unknown, fn: () => unknown) => fn(),
    act: async (s: { agent: Principal }) => {
      seen.push(s.agent);
      return { ok: true, url: "", title: "" };
    },
    withEvidence: async (_s: unknown, r: unknown) => r,
    forAgent: async (_s: unknown, r: unknown) => r,
  });
  const act = Reflect.get(browser, "handle") as (...a: unknown[]) => Promise<unknown>;
  await act.call(
    browser,
    "browser.act",
    narrow,
    { action: "type_secret", name: "API", policy: {} },
    () => true,
  );
  expect(seen).toEqual([narrow]);
  expect(session.agent).toEqual(narrow);
});

test("a browser a person's live view opened gives way to a sector's agent, unless a person drives it", async () => {
  for (const [driver, watchOnly, expected] of [
    ["agent", true, "went"],
    ["person", true, "not_allowed"],
    ["agent", false, "not_allowed"],
  ] as const) {
    const { browser, session, handle } = fakeBrowser(agent);
    Object.assign(session, { watchOnly, policy: { driver } });
    const closed: string[] = [];
    const seen: Principal[] = [];
    const replacement = { ...session, agent: inSector("sec_a"), watchOnly: false };
    Object.assign(browser, {
      closeSession: async (id: string) => {
        closed.push(id);
        (Reflect.get(browser, "sessions") as Map<string, unknown>).delete(id);
      },
      session: async () => replacement,
      holding: (_s: unknown, fn: () => unknown) => fn(),
      open: async (s: { agent: Principal }) => {
        seen.push(s.agent);
        return { ok: true, url: "", title: "" };
      },
      withEvidence: async (_s: unknown, r: unknown) => r,
      forAgent: async (_s: unknown, r: unknown) => r,
    });
    expect(await handle("browser.open", inSector("sec_a"), { url: "https://x.test", policy: {} })).toBe(
      expected,
    );
    expect(closed).toEqual(expected === "went" ? [agent.id] : []);
    expect(seen).toEqual(expected === "went" ? [inSector("sec_a")] : []);
  }
});

const live = () => new AbortController().signal;

test("an idempotency key returns the first success, on disk, and refuses other arguments", async () => {
  const at = { scope: "workspace_1/sec_a", agentId: agent.id, op: "staging.promote", key: "step_000001" };
  const home = fresh("ledger");
  let runs = 0;
  const run = async () => ({ n: ++runs });
  const ledger = new OpLedger(home);
  const args = { stagingId: "staging-aaaaaa" };
  expect(await ledger.once(at, args, live(), run)).toEqual({ n: 1 });
  expect(await ledger.once(at, args, live(), run)).toEqual({ n: 1 });
  // A runner that restarted reads the answer from disk.
  expect(await new OpLedger(home).once(at, args, live(), run)).toEqual({ n: 1 });
  expect(await codeOf(ledger.once(at, { stagingId: "staging-bbbbbb" }, live(), run))).toBe("bad_request");
  // The same key in another sector is another request.
  expect(await ledger.once({ ...at, scope: "workspace_1/sec_b" }, args, live(), run)).toEqual({ n: 2 });
  // Two at once run once; a failure is not kept, so a retry runs again.
  const slow = { ...at, key: "step_000002" };
  const pair = await Promise.all([ledger.once(slow, {}, live(), run), ledger.once(slow, {}, live(), run)]);
  expect(pair).toEqual([{ n: 3 }, { n: 3 }]);
  const failing = { ...at, key: "step_000003" };
  const fail = async () => Promise.reject(new RunnerError("internal", "x"));
  expect(await codeOf(ledger.once(failing, {}, live(), fail))).toBe("internal");
  expect(await ledger.once(failing, {}, live(), run)).toEqual({ n: 4 });
});

test("a fresh runner home whose ops folder does not exist yet persists keyed answers", async () => {
  const opsDir = join(fresh("home"), "ops");
  const ledger = new OpLedger(opsDir);
  const at = { scope: "workspace_1/sec_a", agentId: agent.id, op: "staging.create", key: "fresh_home_01" };
  let runs = 0;
  const run = async () => ({ stagingId: `stg_${++runs}` });
  expect(await ledger.once(at, { base: "a" }, live(), run)).toEqual({ stagingId: "stg_1" });
  expect(await new OpLedger(opsDir).once(at, { base: "a" }, live(), run)).toEqual({ stagingId: "stg_1" });
  expect(runs).toBe(1);
});

test("an answer older than the retention runs again, without a restart", async () => {
  const home = fresh("ledger");
  let now = Date.now();
  const ledger = new OpLedger(home, () => now);
  const at = { scope: "", agentId: agent.id, op: "validate.run", key: "step_000001" };
  let runs = 0;
  const run = async () => ({ n: ++runs });
  expect(await ledger.once(at, {}, live(), run)).toEqual({ n: 1 });
  expect(await ledger.once(at, {}, live(), run)).toEqual({ n: 1 });
  now += LEDGER_KEEP_MS + 60_000;
  const [file] = readdirSync(home);
  utimesSync(
    join(home, file as string),
    new Date(now - LEDGER_KEEP_MS - 1000),
    new Date(now - LEDGER_KEEP_MS - 1000),
  );
  expect(await ledger.once(at, {}, live(), run)).toEqual({ n: 2 });
});

test("a caller that leaves a shared run does not stop it for the others; a run all callers left is not kept", async () => {
  const home = fresh("ledger");
  const ledger = new OpLedger(home);
  const at = { scope: "workspace_1/sec_a", agentId: agent.id, op: "validate.run", key: "step_000001" };
  let release: () => void = () => {};
  const signals: AbortSignal[] = [];
  const validation = async ({ signal }: LedgerRun) => {
    signals.push(signal);
    await new Promise<void>((r) => {
      release = r;
      signal.addEventListener("abort", () => r(), { once: true });
    });
    return { outcome: signal.aborted ? "canceled" : "passed" };
  };
  const first = new AbortController();
  const one = codeOf(ledger.once(at, {}, first.signal, validation));
  const two = ledger.once(at, {}, live(), validation);
  first.abort();
  expect(await one).toBe("canceled");
  expect(signals[0]?.aborted).toBe(false);
  release();
  expect(await two).toEqual({ outcome: "passed" });
  // Every caller leaves: the run stops, and its `canceled` is not the key's answer, even after a restart.
  const again = { ...at, key: "step_000002" };
  const a = new AbortController();
  const b = new AbortController();
  const both = [
    codeOf(ledger.once(again, {}, a.signal, validation)),
    codeOf(ledger.once(again, {}, b.signal, validation)),
  ];
  a.abort();
  b.abort();
  expect(await Promise.all(both)).toEqual(["canceled", "canceled"]);
  await Bun.sleep(5);
  expect(signals.at(-1)?.aborted).toBe(true);
  const fresh2 = new OpLedger(home);
  const ran = fresh2.once(again, {}, live(), validation);
  await Bun.sleep(5);
  release();
  expect(await ran).toEqual({ outcome: "passed" });
});

test("a promote or discard whose answer was not kept answers the same on a retry with its key", async () => {
  const home = fresh("home");
  const ledgerDir = fresh("ledger");
  const ledger = new OpLedger(ledgerDir);
  const access = accessWith();
  const a = opContext(inSector("sec_a"), sandboxOff(), { access });
  const { stagingId } = stagingCreateOp(a, {}, home);
  stagingWriteOp(a, { stagingId, path: "app.txt", content: "new", encoding: "utf8" }, home);
  const at = { scope: "workspace_1/sec_a", agentId: agent.id, op: "staging.promote", key: "step_000001" };
  // The op commits, then the answer cannot be written (the ledger folder turned read-only).
  const unwritable = (run: (r: LedgerRun) => unknown) => async (r: LedgerRun) => {
    const out = await run(r);
    chmodSync(ledgerDir, 0o500);
    return out;
  };
  const promote = async (r: LedgerRun) => stagingPromoteOp(a, { stagingId }, home, r);
  expect(await codeOf(ledger.once(at, { stagingId }, live(), unwritable(promote)))).not.toBe("went");
  chmodSync(ledgerDir, 0o700);
  expect(readFileSync(join(access.agentRoot(inSector("sec_a")), "app.txt"), "utf8")).toBe("new");
  expect(await ledger.once(at, { stagingId }, live(), promote)).toEqual({
    status: "promoted",
    promoted: ["app.txt"],
    rolledBack: [],
    conflicts: [],
  });
  const gone = { ...at, op: "staging.discard", key: "step_000002" };
  const discard = async (r: LedgerRun) => stagingDiscardOp(a, { stagingId }, home, r);
  expect(await codeOf(ledger.once(gone, { stagingId }, live(), unwritable(discard)))).not.toBe("went");
  chmodSync(ledgerDir, 0o700);
  expect(await ledger.once(gone, { stagingId }, live(), discard)).toEqual({ discarded: true });
  // Without the key's record, a promote of a spent staging is not mistaken for that answer.
  expect(await codeOfSync(() => stagingDiscardOp(a, { stagingId }, home))).toBe("not_found");
});

test("a keyed retry of a promote or discard that failed before changing anything runs as new", async () => {
  const home = fresh("home");
  const ledger = new OpLedger(fresh("ledger"));
  let paused = false;
  const workDir = fresh("ws");
  const access = new Access(() => ({ access: { folders: [], tools }, workDir, paused }));
  const a = opContext(inSector("sec_a"), sandboxOff(), { access });
  const root = access.agentRoot(inSector("sec_a"));
  const { stagingId } = stagingCreateOp(a, {}, home);
  const at = (op: string, key: string) => ({ scope: "workspace_1/sec_a", agentId: agent.id, op, key });
  const promote = async (r: LedgerRun) => stagingPromoteOp(a, { stagingId }, home, r);
  stagingWriteOp(a, { stagingId, path: "first.txt", content: "1", encoding: "utf8" }, home);
  expect(
    await ledger.once(at("staging.promote", "step_000001"), { stagingId }, live(), promote),
  ).toMatchObject({
    status: "promoted",
    promoted: ["first.txt"],
  });
  // A second promote of the same staging, under another key, refused before it changed anything.
  stagingWriteOp(a, { stagingId, path: "second.txt", content: "2", encoding: "utf8" }, home);
  paused = true;
  expect(
    await codeOf(ledger.once(at("staging.promote", "step_000002"), { stagingId }, live(), promote)),
  ).toBe("paused");
  paused = false;
  // Its retry runs as new instead of taking the first key's promote for its own: a staging is promoted once, so
  // the real answer is the conflict on the file the first promote already put in place.
  const retry = await ledger.once(at("staging.promote", "step_000002"), { stagingId }, live(), promote);
  expect(retry).toMatchObject({
    status: "conflicted",
    conflicts: [{ path: "first.txt", reason: "appeared" }],
  });
  expect(existsSync(join(root, "second.txt"))).toBe(false);
  // The commit journal answers only the key that began it.
  const staging = StagingWorkspace.open(join(home, "staging", agentDir(inSector("sec_a")), stagingId));
  expect(staging.committed("step_000001")).toMatchObject({ status: "promoted", promoted: ["first.txt"] });
  expect(staging.committed("step_000002")).toBeNull();
  // A keyed discard of a staging that never existed stays `not_found` on its retry.
  const missing = "staging-zzzzzz";
  const discard = async (r: LedgerRun) => stagingDiscardOp(a, { stagingId: missing }, home, r);
  for (let i = 0; i < 2; i++)
    expect(
      await codeOf(
        ledger.once(at("staging.discard", "step_000003"), { stagingId: missing }, live(), discard),
      ),
    ).toBe("not_found");
});

test("a retry that arrives while a run every caller left is still stopping waits for it, then runs anew", async () => {
  const ledger = new OpLedger(fresh("ledger"));
  const at = { scope: "workspace_1/sec_a", agentId: agent.id, op: "validate.run", key: "step_000001" };
  let runs = 0;
  const validation = async ({ signal }: LedgerRun) => {
    runs += 1;
    await new Promise<void>((r) => {
      const timer = setTimeout(r, 50);
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      // Stopping takes a while (the sandbox's process tears down).
      signal.addEventListener("abort", () => setTimeout(r, 100), { once: true });
    });
    return { outcome: signal.aborted ? "canceled" : "passed" };
  };
  const first = new AbortController();
  const one = codeOf(ledger.once(at, {}, first.signal, validation));
  first.abort();
  const two = await ledger.once(at, {}, live(), validation);
  expect(await one).toBe("canceled");
  expect(two).toEqual({ outcome: "passed" });
  expect(runs).toBe(2);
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
  // No agent: the sector itself, for a staging or a validation only.
  await request("r3", { scope: scope("sec_a"), agent: null });
  expect(last()).toMatchObject({ ok: true });
  expect(seen.at(-1)).toEqual(sectorPrincipal(scope("sec_a")));
  await request("r3b", { scope: scope("sec_a"), agent: null, op: "exec", args: { command: "true" } });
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

test.if(validatorOn)(
  "validate.run runs for the sector itself, with no agent, on its granted folder only",
  async () => {
    const folder = fresh("project");
    const other = fresh("other");
    writeFileSync(join(folder, "ok.txt"), "fine");
    const access = accessWith([
      { path: folder, agents: [] },
      { path: other, agents: [] },
    ]);
    const p = sectorPrincipal(scope("sec_a", { folders: [folder] }));
    const ctx = opContext(p, sandboxOff(), { access });
    const run = { home: fresh("home"), validator: async () => validator, masks: [] };
    const ok = await validateRunOp(
      ctx,
      { argv: ["/bin/sh", "-c", "cat /work/ok.txt; touch /work/x 2>/dev/null; true"], path: folder },
      run,
    );
    expect([ok.outcome, ok.started, ok.stdout]).toEqual(["passed", true, "fine"]);
    expect(existsSync(join(folder, "x"))).toBe(false);
    const failed = await validateRunOp(ctx, { argv: ["/bin/sh", "-c", "exit 3"], path: folder }, run);
    expect([failed.outcome, failed.started, failed.exitCode]).toEqual(["failed", true, 3]);
    // An open folder the server did not grant the sector is out of its reach.
    expect(await codeOf(validateRunOp(ctx, { argv: ["/bin/true"], path: other }, run))).toBe("not_allowed");
  },
);

const sandbox = await realSandbox();
const sandboxOn = sandbox.status().state === "on";

test("where the sandbox is required, the sector sandbox test runs", () => {
  if (process.env.VANR_SANDBOX_REQUIRED !== "1") return;
  expect(sandbox.status().state).toBe("on");
});

test.if(sandboxOn)(
  "with the work folder outside the home, a sandboxed command reads only its own folders in it",
  async () => {
    const workDir = mkdtempSync(join(tmpdir(), "i253b11-workdir-"));
    try {
      const access = accessWith([], workDir);
      const home = fresh("home");
      const ctx = (p: Principal) => opContext(p, sandbox, { access, policy: defaultPolicyContext(home) });
      const b = access.agentRoot(inSector("sec_b"));
      writeFileSync(join(b, "customers.txt"), "SECTOR-B-ONLY");
      const own = await execOp(ctx(inSector("sec_a")), {
        command: "echo mine > mine.txt && cat mine.txt",
        timeoutSeconds: 30,
      });
      expect(own.stdout).toBe("mine\n");
      // The way to its own folder shows its own parents only: no other sector, no file of one.
      for (const [who, path, hidden] of [
        [inSector("sec_a"), join(b, "customers.txt"), "SECTOR-B-ONLY"],
        [inSector("sec_a"), join(workDir, ".sectors", "workspace_1"), "sec_b"],
        [agent, join(b, "customers.txt"), "SECTOR-B-ONLY"],
        [agent, join(workDir, ".sectors"), "workspace_1"],
      ] as const) {
        const r = await execOp(ctx(who), {
          command: `cat ${path} || ls -A ${path}; echo END`,
          timeoutSeconds: 30,
        });
        expect(r.stdout).toContain("END");
        expect(r.stdout).not.toContain(hidden);
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
  60_000,
);
