import { afterAll, expect, test } from "bun:test";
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
import {
  type RunnerFrame,
  SECTOR_PRINCIPAL_FEATURE,
  SECTOR_PRINCIPAL_OPS,
  type SectorScope,
} from "@vanr/engine/runner-protocol";
import { Access, agentDir, type Principal, RunnerError, sectorPrincipal } from "./access";
import { featuresOf, RunnerClient } from "./client";
import { type LedgerRun, OpLedger } from "./op-ledger";
import {
  type OpContext,
  stagingCreateOp,
  stagingDiffOp,
  stagingDiscardOp,
  stagingPromoteOp,
  stagingWriteOp,
} from "./ops";
import { defaultPolicyContext, sandboxOff } from "./sandbox";
import { SecretStore } from "./secrets";

// The sector itself on the runner (G11): a request with `scope` and no agent runs as the sector, for a validation
// or a staging only, in a partition apart from the sector's agents and from every other sector. It uses only the
// folders the server granted the sector among those the person opened to every agent of the runner.
const dir = mkdtempSync(join(tmpdir(), "i287-sector-principal-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fresh = (name: string) => mkdtempSync(join(dir, `${name}-`));
const agent = { id: "agt_0000000012345678", handle: "lia" };
const tools = { claude: false, codex: false, commands: true, browser: false };
const scope = (sectorId: string, folders: string[] = []): SectorScope => ({
  workspaceId: "workspace_1",
  sectorId,
  secretAllowlist: [],
  folders,
});
const sector = (sectorId: string, folders: string[] = []) => sectorPrincipal(scope(sectorId, folders));
const live = () => new AbortController().signal;
const codeOf = (fn: () => unknown) =>
  Promise.resolve()
    .then(fn)
    .then(
      () => "went",
      (e) => (e instanceof RunnerError ? e.code : String(e)),
    );

function setup(folders: { path: string; agents: string[] }[]) {
  const workDir = fresh("ws");
  const home = fresh("home");
  const access = new Access(() => ({ access: { folders, tools }, workDir, paused: false }));
  const ctx = (p: Principal | null): OpContext => ({
    access,
    secrets: new SecretStore(home),
    sandbox: sandboxOff(),
    policy: defaultPolicyContext(home),
    agent: p,
    signal: live(),
  });
  return { access, home, ctx };
}

test("the runner says it takes the sector without an agent, for validations and stagings only", () => {
  expect(featuresOf(false)).toContain(SECTOR_PRINCIPAL_FEATURE);
  expect([...SECTOR_PRINCIPAL_OPS]).toEqual([
    "validate.run",
    "staging.create",
    "staging.write",
    "staging.diff",
    "staging.promote",
    "staging.discard",
  ]);
});

test("the sector's own partition is apart from its agents' and from every other sector's", () => {
  const dirs = [sector("sec_a"), sector("sec_b"), { ...agent, scope: scope("sec_a") }, agent].map(agentDir);
  expect(new Set(dirs).size).toBe(4);
  expect(dirs[0]).toBe(join(".sectors", "workspace_1", "sec_a", "sector"));
  // An agent whose handle is `sector` still gets `<handle>-<id>`: never the sector's own folder.
  expect(agentDir({ id: "agt_0000000000000001", handle: "sector", scope: scope("sec_a") })).not.toBe(dirs[0]);
  // The wire's agent carries no `sector` flag: only `sectorPrincipal` makes one, and only inside a scope.
  expect(() => agentDir({ id: "sector:sec_a", handle: "sector", sector: true })).toThrow(RunnerError);
});

test("the sector uses only folders open to every agent that the server granted it", () => {
  const [open, mine, other] = ["open", "mine", "other"].map((n) => fresh(n)) as [string, string, string];
  const { access } = setup([
    { path: open, agents: [] },
    { path: mine, agents: [agent.id] },
    { path: other, agents: [] },
  ]);
  // A folder the person restricted to an agent is not the sector's, even when the server granted it.
  expect(access.foldersFor(sector("sec_a", [open, mine]))).toEqual([open]);
  // The server narrows: an open folder not granted to the sector stays out.
  expect(access.foldersFor(sector("sec_a", []))).toEqual([]);
  expect(() => access.resolve(sector("sec_a", [open]), join(other, "x.txt"))).toThrow(RunnerError);
  expect(() => access.resolve(sector("sec_a", [open]), join(mine, "x.txt"))).toThrow(RunnerError);
  expect(access.resolve(sector("sec_a", [open]), join(open, "x.txt"))).toBe(join(open, "x.txt"));
});

test("a sector stages, diffs and promotes on its granted folder with no agent at all", () => {
  const folder = fresh("project");
  writeFileSync(join(folder, "a.txt"), "old\n");
  const { home, ctx } = setup([{ path: folder, agents: [] }]);
  const a = ctx(sector("sec_a", [folder]));
  const { stagingId } = stagingCreateOp(a, { path: folder }, home);
  stagingWriteOp(a, { stagingId, path: "a.txt", content: "new\n", encoding: "utf8" }, home);
  stagingWriteOp(a, { stagingId, path: "docs/b.txt", content: "b\n", encoding: "utf8" }, home);
  const diff = stagingDiffOp(a, { stagingId }, home, []);
  expect(diff.manifest.map((m) => [m.path, m.change])).toEqual([
    ["a.txt", "modified"],
    ["docs/b.txt", "added"],
  ]);
  expect(diff.diff).toContain("+new");
  // Nothing reaches the folder before the promote.
  expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("old\n");
  expect(stagingPromoteOp(a, { stagingId }, home).status).toBe("promoted");
  expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("new\n");
  expect(readFileSync(join(folder, "docs/b.txt"), "utf8")).toBe("b\n");
});

test("another sector, the sector's agent, or a sector that lost the folder can't touch its staging", async () => {
  const folder = fresh("project");
  writeFileSync(join(folder, "a.txt"), "old\n");
  const { home, ctx } = setup([{ path: folder, agents: [] }]);
  const a = ctx(sector("sec_a", [folder]));
  const { stagingId } = stagingCreateOp(a, { path: folder }, home);
  stagingWriteOp(a, { stagingId, path: "a.txt", content: "new\n", encoding: "utf8" }, home);
  for (const other of [
    ctx(sector("sec_b", [folder])),
    ctx({ ...agent, scope: scope("sec_a", [folder]) }),
    ctx(agent),
  ]) {
    expect(await codeOf(() => stagingDiffOp(other, { stagingId }, home, []))).toBe("not_found");
    expect(await codeOf(() => stagingPromoteOp(other, { stagingId }, home))).toBe("not_found");
    expect(await codeOf(() => stagingDiscardOp(other, { stagingId }, home))).toBe("not_found");
    expect(
      await codeOf(() =>
        stagingWriteOp(other, { stagingId, path: "a.txt", content: "x", encoding: "utf8" }, home),
      ),
    ).toBe("not_found");
  }
  // Its own staging, from a scope whose folder grant was revoked: no read, no promote; a discard still goes.
  const revoked = ctx(sector("sec_a", []));
  expect(await codeOf(() => stagingDiffOp(revoked, { stagingId }, home, []))).not.toBe("went");
  expect(await codeOf(() => stagingPromoteOp(revoked, { stagingId }, home))).not.toBe("went");
  expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("old\n");
  expect(stagingDiscardOp(revoked, { stagingId }, home)).toEqual({ discarded: true });
  expect(await codeOf(() => stagingDiffOp(a, { stagingId }, home, []))).toBe("not_found");
  expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("old\n");
});

test("the sector's stagings keep the folder's walls: no climbing out, no symlink out, no protected file", async () => {
  const folder = fresh("project");
  const outside = fresh("outside");
  writeFileSync(join(outside, "secret.txt"), "keep\n");
  symlinkSync(outside, join(folder, "link"));
  mkdirSync(join(folder, ".git"));
  const { home, ctx } = setup([{ path: folder, agents: [] }]);
  const a = ctx(sector("sec_a", [folder]));
  // A folder the sector was not granted is refused for a staging.
  expect(await codeOf(() => stagingCreateOp(a, { path: outside }, home))).not.toBe("went");
  const { stagingId } = stagingCreateOp(a, { path: folder }, home);
  for (const path of ["../escape.txt", "link/secret.txt", ".git/hooks/pre-commit", ".bashrc", "/etc/passwd"])
    expect(
      await codeOf(() => stagingWriteOp(a, { stagingId, path, content: "x", encoding: "utf8" }, home)),
    ).not.toBe("went");
  expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("keep\n");
  expect(existsSync(join(dir, "escape.txt"))).toBe(false);
});

test("a promote keyed `process:<run>:<step>` runs once, replays its answer, and refuses the key for another staging", async () => {
  const folder = fresh("project");
  writeFileSync(join(folder, "a.txt"), "old\n");
  const { home, ctx } = setup([{ path: folder, agents: [] }]);
  const p = sector("sec_a", [folder]);
  const a = ctx(p);
  const ledger = new OpLedger(fresh("ledger"));
  const key = "process:prun_0000000000000001:write";
  const at = { scope: "workspace_1/sec_a", agentId: p.id, op: "staging.promote", key };
  const { stagingId } = stagingCreateOp(a, { path: folder }, home);
  stagingWriteOp(a, { stagingId, path: "a.txt", content: "new\n", encoding: "utf8" }, home);
  let runs = 0;
  const promote = (id: string) => (r: LedgerRun) => {
    runs += 1;
    return Promise.resolve(stagingPromoteOp(a, { stagingId: id }, home, r));
  };
  const first = await ledger.once(at, { stagingId }, live(), promote(stagingId));
  expect(first).toMatchObject({ status: "promoted", promoted: ["a.txt"] });
  // The folder changes after the promote: a replay must not promote again (that would conflict or overwrite).
  writeFileSync(join(folder, "a.txt"), "edited by a person\n");
  expect(await ledger.once(at, { stagingId }, live(), promote(stagingId))).toEqual(first);
  expect(runs).toBe(1);
  expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("edited by a person\n");
  // The same key for another staging is refused before it runs.
  const other = stagingCreateOp(a, { path: folder }, home).stagingId;
  stagingWriteOp(a, { stagingId: other, path: "a.txt", content: "other\n", encoding: "utf8" }, home);
  const reused = ledger.once(at, { stagingId: other }, live(), promote(other));
  expect(await codeOf(() => reused)).toBe("bad_request");
  expect(runs).toBe(1);
  // The same key from another sector is another request: no answer of sector A leaks to it.
  const b = sector("sec_b", [folder]);
  const elsewhere = { ...at, scope: "workspace_1/sec_b", agentId: b.id };
  expect(await codeOf(() => ledger.once(elsewhere, { stagingId }, live(), promote(stagingId)))).not.toBe(
    "bad_request",
  );
});

test("the client runs the sector without an agent only for its ops, in its workspace", async () => {
  const sent: RunnerFrame[] = [];
  const seen: (Principal | null)[] = [];
  const c = Object.create(RunnerClient.prototype) as Record<string, unknown>;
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
      return { ok: true };
    },
  });
  const request = (id: string, fields: Record<string, unknown>) =>
    (Reflect.get(c, "onRequest") as (f: unknown) => Promise<void>).call(c, {
      type: "request",
      id,
      agent: null,
      stream: false,
      scope: scope("sec_a"),
      op: "staging.diff",
      args: { stagingId: "staging-abcdef" },
      ...fields,
    });
  const last = () => sent.at(-1) as Extract<RunnerFrame, { type: "result" }>;
  await request("ok", {});
  expect(last()).toMatchObject({ id: "ok", ok: true });
  expect(seen.at(-1)).toEqual(sector("sec_a"));
  for (const [op, args] of [
    ["exec", { command: "true" }],
    ["read", { path: "a.txt" }],
    ["secret.list", {}],
  ] as const) {
    await request(op, { op, args });
    expect(last()).toMatchObject({ id: op, ok: false, error: { code: "bad_request" } });
  }
  await request("ws", { scope: { ...scope("sec_a"), workspaceId: "workspace_2" } });
  expect(last()).toMatchObject({ id: "ws", ok: false, error: { code: "not_allowed" } });
  // An agent named like the sector never reaches the ledger, where it would get the sector's kept answers.
  const before = seen.length;
  await request("posing", {
    agent: { id: "sector:sec_a", handle: "sector" },
    op: "staging.promote",
    args: { stagingId: "staging-abcdef" },
    idempotencyKey: "process:prun_1:write",
  });
  expect(last()).toMatchObject({ id: "posing", ok: false, error: { code: "bad_request" } });
  expect(seen).toHaveLength(before);
  // Without a scope and without an agent, a staging is the environment's: no sector partition is chosen for it.
  seen.length = 0;
  await request("bare", { scope: undefined });
  expect(seen).toEqual([null]);
});
