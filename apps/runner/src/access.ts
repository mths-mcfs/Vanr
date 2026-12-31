import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RunnerAccess } from "@vanr/contract";
import {
  type AgentRef,
  RUNNER_TOOLS,
  type RunnerErrorCode,
  type RunnerTool,
  type SectorScope,
} from "@vanr/core/runner-protocol";

export class RunnerError extends Error {
  constructor(
    readonly code: RunnerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const LIMITS = { folders: 100, agentsPerFolder: 100, path: 1024 } as const;

export const PROFILE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const LEASE_OWNER_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;

export function validateProfileId(raw: unknown): string {
  if (typeof raw !== "string" || !PROFILE_ID_RE.test(raw)) {
    throw new RunnerError("bad_request", "Invalid browser profileId");
  }
  return raw;
}

export function validateLeaseOwner(raw: unknown): string {
  if (typeof raw !== "string" || !LEASE_OWNER_RE.test(raw)) {
    throw new RunnerError("bad_request", "Invalid browser leaseOwner");
  }
  return raw;
}

export type Principal = AgentRef & {
  scope?: SectorScope;
  sector?: true;
  profileId?: string;
  leaseOwner?: string;
};

export const sectorPrincipal = (scope: SectorScope, profileId?: string): Principal => ({
  id: `sector:${scope.sectorId}`,
  handle: "sector",
  scope,
  sector: true,
  ...(profileId !== undefined ? { profileId: validateProfileId(profileId) } : {}),
});

/** No "-" in name, so sector cannot collide with <handle>-<id> agent folders. */
const SECTOR_OWN = "sector";

export function agentDir(agent: Principal): string {
  if (agent.sector) {
    if (!agent.scope) throw new RunnerError("bad_request", "A sector acts only inside its scope");
    return join(".sectors", agent.scope.workspaceId, agent.scope.sectorId, SECTOR_OWN);
  }
  if ([agent.handle, agent.id].some((v) => !/^[a-zA-Z0-9_-]+$/.test(v)))
    throw new RunnerError("bad_request", "Invalid agent identity");
  const own = `${agent.handle}-${agent.id.slice(-8)}`;
  return agent.scope ? join(".sectors", agent.scope.workspaceId, agent.scope.sectorId, own) : own;
}

export const scopeKey = (scope: SectorScope | null | undefined) =>
  scope ? `${scope.workspaceId}/${scope.sectorId}` : "";

const EXACT_REJECTED = [
  "/",
  "/Users",
  "/home",
  "/Volumes",
  "/private",
  "/var",
  "/opt",
  "/mnt",
  "/media",
  "/root",
];
const TREE_REJECTED = [
  "/System",
  "/Library",
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/dev",
  "/proc",
  "/sys",
  "/boot",
  "/Applications",
  "/private/etc",
  "/private/var/db",
  "/cores",
];

export const inside = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const PROTECTED_FILES = [
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".profile",
  ".envrc",
  ".gitconfig",
  ".gitmodules",
  ".ripgreprc",
  ".npmrc",
  ".mcp.json",
] as const;
const PROTECTED_DIRS = [".vscode", ".idea", ".claude", ".codex", ".cursor", ".husky"] as const;
const PROTECTED_GIT = ["hooks", "config", "config.worktree", "commondir", "modules", "worktrees"] as const;
/** Only hooks/config get empty RO placeholders; empty commondir breaks git. */
const GIT_ALWAYS = new Set<string>(["hooks", "config"]);

export function protectedPath(path: string, wholeGit: readonly string[] = []): string | null {
  const full = resolve(path);
  const parts = full.split(sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string;
    const last = i === parts.length - 1;
    if (last && (PROTECTED_FILES as readonly string[]).includes(part)) return part;
    // A .git file points to submodule/worktree gitdir.
    if (last && part === ".git") return part;
    if ((PROTECTED_DIRS as readonly string[]).includes(part)) return part;
    if (part === ".git" && (PROTECTED_GIT as readonly string[]).includes(parts[i + 1] ?? ""))
      return `.git/${parts[i + 1]}`;
    if (part === ".git" && wholeGit.some((w) => inside(full, w))) return ".git";
  }
  return null;
}

export const WALK_MAX = 100_000;
const WALK_SKIP = new Set(["node_modules", ".venv", "venv"]);

const protectedAt = (dir: string) => [
  ...PROTECTED_FILES.map((f) => join(dir, f)),
  ...PROTECTED_DIRS.map((d) => join(dir, d)),
  ...PROTECTED_GIT.filter((g) => GIT_ALWAYS.has(g) || existsSync(join(dir, ".git", g))).map((g) =>
    join(dir, ".git", g),
  ),
];

export interface ProtectedScan {
  paths: string[];
  unchecked: string[];
}

/** Lock whole .git RO in allowed folders to block submodule/index escapes. */
export function protectedUnder(
  roots: string[],
  wholeGit: readonly string[] = [],
  max = WALK_MAX,
): ProtectedScan {
  const out = new Set<string>();
  const unchecked: string[] = [];
  for (const root of roots) {
    const whole = wholeGit.some((w) => inside(root, w));
    for (const p of protectedAt(root)) out.add(p);
    const queue = [root];
    let seen = 0;
    for (let i = 0; i < queue.length; i++) {
      const dir = queue[i] as string;
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      seen += entries.length;
      if (seen > max) {
        unchecked.push(root);
        out.add(root);
        break;
      }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.name === ".git") {
          if (e.isDirectory()) for (const p of protectedAt(dir)) out.add(p);
          if (!e.isDirectory() || whole) out.add(full);
        } else if ((PROTECTED_FILES as readonly string[]).includes(e.name)) out.add(full);
        else if ((PROTECTED_DIRS as readonly string[]).includes(e.name)) out.add(full);
        else if (e.isDirectory() && !e.isSymbolicLink() && !WALK_SKIP.has(e.name)) queue.push(full);
      }
    }
  }
  return { paths: [...out], unchecked };
}

function systemFolder(p: string): "too_broad" | "system" | null {
  if (EXACT_REJECTED.includes(p) || p === resolve(homedir())) return "too_broad";
  if (TREE_REJECTED.some((t) => inside(p, t))) return "system";
  return null;
}

export function rejectedFolder(path: string, ctx: { runnerHome: string; workDir: string }): string | null {
  for (const p of new Set([resolve(path), real(path)])) {
    const system = systemFolder(p);
    if (system) return system;
    const home = resolve(ctx.runnerHome);
    if (inside(p, home) || inside(home, p)) return "runner";
    if (inside(resolve(ctx.workDir), p) || inside(real(ctx.workDir), p)) return "contains_work_dir";
  }
  return null;
}

const SYMLOOP_MAX = 40;

function makeFsError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

/** Walk left-to-right before collapsing ".."; keeps POSIX literal backslashes. */
function walkPosixPath(inputPath: string, allowMissingTail: boolean): string {
  if (inputPath === "") {
    if (!allowMissingTail) {
      throw makeFsError("ENOENT", "ENOENT: no such file or directory, realpath ''");
    }
    inputPath = process.cwd();
  }
  const trailingSlash = inputPath.length > 1 && inputPath.endsWith("/");
  const raw = inputPath.startsWith("/") ? inputPath : `${process.cwd()}/${inputPath}`;
  const queue = raw.split("/").filter(Boolean);
  const stack: string[] = [];
  const missingTail: string[] = [];
  let hops = 0;
  // Track symlink-expanded segments so ENOENT flags broken links even if tail allowed.
  let symlinkRemaining = 0;

  while (queue.length > 0) {
    const seg = queue.shift() as string;
    const fromSymlink = symlinkRemaining > 0;
    if (fromSymlink) symlinkRemaining--;

    if (!seg || seg === ".") continue;

    if (missingTail.length > 0) {
      if (seg === "..") {
        missingTail.pop();
      } else {
        missingTail.push(seg);
      }
      continue;
    }

    if (seg === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }

    const next = stack.length === 0 ? `/${seg}` : `/${stack.join("/")}/${seg}`;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(next);
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
      if (code === "ENOENT" && allowMissingTail) {
        if (fromSymlink) {
          throw new RunnerError("not_allowed", "A broken symlink cannot be resolved");
        }
        missingTail.push(seg);
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      hops++;
      if (hops > SYMLOOP_MAX) {
        throw makeFsError("ELOOP", `ELOOP: too many symbolic links encountered, realpath '${inputPath}'`);
      }
      const target = readlinkSync(next);
      if (target === "") {
        throw makeFsError("ENOENT", `ENOENT: empty symlink target, realpath '${next}'`);
      }
      if (target.startsWith("/")) stack.length = 0;
      const targetSegs = target.split("/").filter(Boolean);
      if (target.length > 1 && target.endsWith("/")) {
        // Force directory check on resolved symlink target even with no trailing segments.
        targetSegs.push(".");
      }
      if (targetSegs.length > 0) {
        queue.unshift(...targetSegs);
        symlinkRemaining += targetSegs.length;
      }
      continue;
    }

    if (queue.length > 0 && !st.isDirectory()) {
      throw makeFsError("ENOTDIR", `ENOTDIR: not a directory, realpath '${next}'`);
    }
    stack.push(seg);
  }

  const outParts = missingTail.length > 0 ? [...stack, ...missingTail] : stack;
  const result = outParts.length === 0 ? "/" : `/${outParts.join("/")}`;
  if (trailingSlash && missingTail.length === 0 && stack.length > 0 && !lstatSync(result).isDirectory()) {
    throw makeFsError("ENOTDIR", `ENOTDIR: not a directory, realpath '${inputPath}'`);
  }
  return result;
}

export function realExisting(path: string): string {
  if (process.platform === "win32") return realpathSync(path);
  return walkPosixPath(path, false);
}

export function real(path: string): string {
  if (process.platform !== "win32") return walkPosixPath(path, true);
  let cur = resolve(path);
  const rest: string[] = [];
  while (!existsSync(cur)) {
    if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new RunnerError("not_allowed", "A broken symlink cannot be resolved");
    const parent = dirname(cur);
    if (parent === cur) break;
    rest.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cur = parent;
  }
  return join(realExisting(cur), ...rest);
}

export function isRunnerTool(name: string): name is RunnerTool {
  return (RUNNER_TOOLS as readonly string[]).includes(name);
}

export function isToolEnabled(tools: RunnerAccess["tools"], tool: RunnerTool): boolean {
  return tools[tool] === true;
}

export function setTool(access: RunnerAccess, tool: RunnerTool, enabled: boolean): RunnerAccess {
  return {
    ...access,
    tools: {
      ...access.tools,
      [tool]: enabled,
    },
  };
}

export function reduceRunnerAccess(
  access: RunnerAccess,
  input: { removeFolder: { path: string; agentId?: string } } | { disableTool: RunnerTool },
): RunnerAccess {
  const next = structuredClone(access);
  if ("disableTool" in input) return setTool(next, input.disableTool, false);
  const { path, agentId } = input.removeFolder;
  next.folders = next.folders.flatMap((f) => {
    if (f.path !== path) return [f];
    if (!agentId) return [];
    const agents = f.agents.filter((a) => a !== agentId);
    // Empty agents list means everyone; removing last named agent drops the folder.
    return f.agents.length === 0 || agents.length === 0 ? [] : [{ ...f, agents }];
  });
  return next;
}

export class Access {
  constructor(private readonly get: () => { access: RunnerAccess; workDir: string; paused: boolean }) {}

  get access(): RunnerAccess {
    return this.get().access;
  }

  workRoot(): string {
    return real(this.get().workDir);
  }

  agentRoot(agent: Principal | null, workDir = this.get().workDir): string {
    const ws = resolve(workDir);
    const root = agent ? join(ws, agentDir(agent)) : ws;
    if (!inside(real(root), real(ws)))
      throw new RunnerError("outside_work_dir", "Agent folder leaves the work folder");
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const resolved = realExisting(root);
      if (!inside(resolved, realExisting(ws)))
        throw new RunnerError("outside_work_dir", "Agent folder leaves the work folder");
      return resolved;
    } catch (err) {
      const code = err instanceof Error && "code" in err ? String(err.code) : "error";
      throw new RunnerError("not_found", `The work folder is not there (${code})`);
    }
  }

  foldersFor(agent: Principal | null): string[] {
    return this.access.folders
      .filter(
        (f) => f.agents.length === 0 || (agent !== null && !agent.sector && f.agents.includes(agent.id)),
      )
      .filter((f) => !agent?.scope || agent.scope.folders.includes(f.path))
      .map((f) => real(f.path))
      .filter((f) => !systemFolder(f));
  }

  requireTool(tool: RunnerTool): void {
    if (this.get().paused) throw new RunnerError("paused", "This environment is paused");
    if (!isToolEnabled(this.access.tools, tool))
      throw new RunnerError(
        tool === "commands" ? "exec_disabled" : "not_allowed",
        `The ${tool} tool is turned off in this environment`,
      );
  }

  requireActive(): void {
    if (this.get().paused) throw new RunnerError("paused", "This environment is paused");
  }

  resolve(agent: Principal | null, path: string): string {
    if (path.length > LIMITS.path) throw new RunnerError("bad_request", "Path too long");
    const root = this.agentRoot(agent);
    if (!isAbsolute(path)) {
      const cleaned = path.replace(/^\/?workspace\//, "");
      const lexical = resolve(root, cleaned);
      if (!inside(lexical, root)) throw new RunnerError("outside_work_dir", "Path leaves the agent folder");
      const rawTarget = process.platform === "win32" ? lexical : `${root}/${cleaned}`;
      const r = real(rawTarget);
      if (!inside(r, real(root)) && !this.foldersFor(agent).some((f) => inside(r, f)))
        throw new RunnerError("outside_work_dir", "Path leaves the agent folder");
      return r;
    }
    const r = real(path);
    if (inside(r, real(root))) return r;
    if (this.foldersFor(agent).some((f) => inside(r, f))) return r;
    throw new RunnerError("not_allowed", `${path} is not in a folder this agent can use`);
  }
}
