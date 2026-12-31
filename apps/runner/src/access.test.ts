import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerAccess } from "@vanr/contract";
import {
  Access,
  RunnerError,
  real,
  realExisting,
  rejectedFolder,
  sectorPrincipal,
  validateLeaseOwner,
  validateProfileId,
} from "./access";

const dir = mkdtempSync(join(tmpdir(), "runner-access-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ctx = { runnerHome: join(dir, "home"), workDir: join(dir, "ws") };
const agent = { id: "agt_0000000012345678", handle: "lia" };

function accessWith(folders: string[]) {
  const access = {
    folders: folders.map((path) => ({ path, agents: [] })),
    tools: { files: true, commands: true, browser: true },
  } as unknown as RunnerAccess;
  return new Access(() => ({ access, workDir: ctx.workDir, paused: false }));
}

test("a symlink to a system folder cannot be allowed", () => {
  const link = join(dir, "link-etc");
  symlinkSync("/etc", link);
  expect(rejectedFolder("/etc", ctx)).toBe("system");
  expect(rejectedFolder(link, ctx)).toBe("system");
  const home = join(dir, "link-home");
  symlinkSync(ctx.runnerHome, home);
  mkdirSync(ctx.runnerHome, { recursive: true });
  expect(rejectedFolder(home, ctx)).toBe("runner");
});

test("a plain folder and a symlink to a plain folder are valid; swapping the folder for a symlink to the system later opens nothing", () => {
  const docs = join(dir, "docs");
  mkdirSync(docs);
  writeFileSync(join(docs, "a.txt"), "a");
  const viaLink = join(dir, "link-docs");
  symlinkSync(docs, viaLink);
  expect(rejectedFolder(docs, ctx)).toBeNull();
  expect(rejectedFolder(viaLink, ctx)).toBeNull();
  expect(accessWith([viaLink]).resolve(agent, join(docs, "a.txt"))).toBe(join(docs, "a.txt"));

  const swapped = join(dir, "swapped");
  mkdirSync(swapped);
  const access = accessWith([swapped]);
  rmSync(swapped, { recursive: true });
  symlinkSync("/etc", swapped);
  expect(() => access.resolve(agent, "/etc/passwd")).toThrow(/not in a folder/);
  expect(() => access.resolve(agent, join(swapped, "passwd"))).toThrow(/not in a folder/);
});

test("agent identities and symlink roots cannot escape the work folder", () => {
  const access = accessWith([]);
  for (const bad of [
    { ...agent, handle: "../outside" },
    { ...agent, id: "../../12345678" },
  ])
    expect(() => access.agentRoot(bad)).toThrow();
  const outside = join(dir, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(ctx.workDir, "escape-12345678"));
  expect(() => access.agentRoot({ ...agent, handle: "escape" })).toThrow();
});

test("a broken symlink is rejected before authorizing a write", () => {
  const access = accessWith([]);
  const root = access.agentRoot(agent);
  const target = join(dir, ".bashrc");
  symlinkSync(target, join(root, "dangling"));
  expect(() => access.resolve(agent, "dangling")).toThrow();
  expect(existsSync(target)).toBe(false);
});

test("POSIX realExisting, real, and Access.resolve follow symlinks before collapsing .. (including literal backslashes)", () => {
  if (process.platform === "win32") return;

  const bsRoot = join(dir, "dir\\with-bs");
  const targetDir = join(bsRoot, "target");
  const nestedDir = join(targetDir, "sub");
  mkdirSync(nestedDir, { recursive: true });
  writeFileSync(join(targetDir, "sibling.txt"), "sibling\n");
  writeFileSync(join(bsRoot, "plain.txt"), "plain\n");

  symlinkSync("target/sub", join(bsRoot, "rel-lnk"));
  symlinkSync(nestedDir, join(bsRoot, "abs-lnk"));
  symlinkSync("rel-lnk", join(bsRoot, "chain-lnk"));
  symlinkSync("plain.txt", join(bsRoot, "file-lnk"));
  symlinkSync("loop-b", join(bsRoot, "loop-a"));
  symlinkSync("loop-a", join(bsRoot, "loop-b"));

  const posixRealpath = (p: string): string => {
    const r = spawnSync("realpath", [p], { encoding: "utf8" });
    expect(r.status).toBe(0);
    return r.stdout.trim();
  };

  const canonicalTarget = posixRealpath(targetDir);
  const canonicalSibling = join(canonicalTarget, "sibling.txt");

  for (const [probe, expectedFixture] of [
    [`${bsRoot}/rel-lnk/..`, canonicalTarget],
    [`${bsRoot}/abs-lnk/..`, canonicalTarget],
    [`${bsRoot}/chain-lnk/..`, canonicalTarget],
    [`${bsRoot}/rel-lnk/../sibling.txt`, canonicalSibling],
    [`${bsRoot}/chain-lnk/../sibling.txt`, canonicalSibling],
  ] as const) {
    const expected = posixRealpath(probe);
    expect(expected).toBe(expectedFixture);
    expect(realExisting(probe)).toBe(expected);
    expect(real(probe)).toBe(expected);
  }
  expect(realExisting(`${bsRoot}/rel-lnk/..`)).toBe(realExisting(targetDir));

  expect(real(`${bsRoot}/rel-lnk/../new-child.txt`)).toBe(join(realExisting(targetDir), "new-child.txt"));
  expect(real(`${bsRoot}/chain-lnk/../new-dir/file.txt`)).toBe(
    join(realExisting(targetDir), "new-dir", "file.txt"),
  );
  expect(() => realExisting(`${bsRoot}/rel-lnk/../new-child.txt`)).toThrow();

  const prevCwd = process.cwd();
  try {
    process.chdir(bsRoot);
    expect(realExisting("rel-lnk/..")).toBe(realExisting(targetDir));
    expect(real("rel-lnk/../future.txt")).toBe(join(realExisting(targetDir), "future.txt"));
  } finally {
    process.chdir(prevCwd);
  }

  expect(() => realExisting(`${bsRoot}/loop-a`)).toThrow(/ELOOP/);
  expect(() => real(`${bsRoot}/loop-a`)).toThrow(/ELOOP/);
  expect(() => realExisting(`${bsRoot}/plain.txt/..`)).toThrow(/ENOTDIR/);
  expect(() => realExisting(`${bsRoot}/file-lnk/..`)).toThrow(/ENOTDIR/);

  const bsWork = join(dir, "ws\\bs");
  mkdirSync(bsWork, { recursive: true });
  const bsAccess = new Access(() => ({
    access: {
      folders: [],
      tools: { files: true, commands: true, browser: false },
    } as unknown as RunnerAccess,
    workDir: bsWork,
    paused: false,
  }));
  const agentDir = bsAccess.agentRoot(agent);
  const wsTarget = join(agentDir, "nested", "deep");
  mkdirSync(wsTarget, { recursive: true });
  writeFileSync(join(agentDir, "nested", "hit.txt"), "ok\n");
  symlinkSync("nested/deep", join(agentDir, "jump"));
  expect(bsAccess.resolve(agent, "jump/..")).toBe(join(agentDir, "nested"));
  expect(bsAccess.resolve(agent, "jump/../hit.txt")).toBe(join(agentDir, "nested", "hit.txt"));
  expect(bsAccess.resolve(agent, "jump/../brand-new.txt")).toBe(join(agentDir, "nested", "brand-new.txt"));
  expect(bsAccess.resolve(agent, `${agentDir}/jump/..`)).toBe(join(agentDir, "nested"));

  const outsideSub = join(dir, "outside-parent", "child");
  mkdirSync(outsideSub, { recursive: true });
  symlinkSync(outsideSub, join(agentDir, "escape-lnk"));
  expect(() => bsAccess.resolve(agent, "escape-lnk/..")).toThrow(/leaves the agent folder/);
  expect(() => bsAccess.resolve(agent, `${agentDir}/escape-lnk/..`)).toThrow(/not in a folder/);
});

test("sectorPrincipal accepts validated profileId and rejects traversal or invalid IDs", () => {
  const scope = { workspaceId: "workspace_1", sectorId: "sec_a", secretAllowlist: [], folders: [] };
  expect(sectorPrincipal(scope)).toEqual({
    id: "sector:sec_a",
    handle: "sector",
    scope,
    sector: true,
  });
  expect(sectorPrincipal(scope, "crm_prod-1")).toEqual({
    id: "sector:sec_a",
    handle: "sector",
    scope,
    sector: true,
    profileId: "crm_prod-1",
  });
  expect(validateProfileId("ok_1-A")).toBe("ok_1-A");
  expect(validateLeaseOwner("proc:run_1")).toBe("proc:run_1");
  for (const bad of ["", "..", "../etc", "a/b", "a:b"]) {
    expect(() => sectorPrincipal(scope, bad)).toThrow(RunnerError);
    expect(() => validateProfileId(bad)).toThrow(RunnerError);
  }
});
