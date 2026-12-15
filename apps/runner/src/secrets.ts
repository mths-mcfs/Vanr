// The agents' secrets in this environment. Nothing stays in plain text in store.json: each value (and
// each private key of an open request) is encrypted with AES-256-GCM
// using the key the server sends in `welcome`. The key only exists in the runner's memory while
// it is connected, and the server never sees the values (only the sealed box, which it does not open).
// A file secret becomes a file only while a command runs, and goes away at the end.
//
// A sector request has a vault of its own per `(workspaceId, sectorId)`, whose entries are sealed with the sector
// in the authenticated data: an entry copied between vaults (between two sectors, or from the agent's vault outside
// a sector) does not open. Nothing moves between vaults: a secret the agent had before sectors is stored again for
// the sector, through `secret.prepare` and `secret.store` with the sector's scope (re-provisioning, never
// re-sealing). A sector request opens only the entries its allowlist names; the masks still cover every vault.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { SecretBrowserBinding } from "@vanr/contract";
import {
  createRecipient,
  exportRecipient,
  importRecipient,
  openSecret,
  type SealedBox,
} from "@vanr/contract";
import { secretBrowserBinding } from "@vanr/engine/browser-policy";
import type { AgentRef, SectorScope, StoredSecretInfo } from "@vanr/engine/runner-protocol";
import { z } from "zod";
import { agentDir, type Principal, RunnerError } from "./access";
import { reservedSecretName } from "./cli";
import { ensureDir, writePrivate } from "./config";

interface StoredEntry {
  name: string;
  target: string;
  /** Sites and field where the browser may type it. It is part of the authenticated data: changing it on disk breaks the opening. */
  browser?: SecretBrowserBinding;
  iv: string;
  ct: string;
  updatedAt: string;
}

interface StoreFile {
  v: 1;
  entries: StoredEntry[];
}

interface CachedStoreFile {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
  size: bigint;
  file: StoreFile;
}

const STORE_CACHE_MAX = 256;

function cloneStoreFile(file: StoreFile): StoreFile {
  return {
    v: file.v,
    entries: file.entries.map((e) => (e.browser ? { ...e, browser: structuredClone(e.browser) } : { ...e })),
  };
}

/** A value sealed with the store key (an entry, or the private key of an open request). */
const sealedValue = z.object({ iv: z.string(), ct: z.string() });

const storeFile = z.object({
  v: z.literal(1),
  entries: z.array(
    sealedValue.extend({
      name: z.string(),
      target: z.string(),
      browser: secretBrowserBinding.optional(),
      updatedAt: z.string(),
    }),
  ),
}) satisfies z.ZodType<StoreFile>;

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (b: ArrayBuffer | Uint8Array) =>
  Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
/** An open request lasts 24 h; after that the private key goes away. */
const PENDING_TTL_MS = 24 * 3600_000;
/** Every nonempty secret is masked. */
export const MIN_MASK = 1;

export interface SecretValue {
  name: string;
  target: string;
  browser: SecretBrowserBinding | null;
  value: string;
}

/** Each nonempty value becomes `[secret:NAME]`, longest first. */
const masksOf = (values: readonly SecretValue[]): [string, string][] =>
  values
    .filter((v) => v.value.length >= MIN_MASK)
    .sort((a, b) => b.value.length - a.value.length)
    .map((v) => [v.value, `[secret:${v.name}]`]);

/**
 * The identity of a file, read from a descriptor the runner holds: device and inode, and its birth time,
 * since a file the agent creates right after removing the runner's can get the same inode back. Where the
 * file system keeps no birth time (0), the device and the inode decide alone.
 */
export interface FileId {
  dev: bigint;
  ino: bigint;
  birth: bigint;
}

const idOf = (st: { dev: bigint; ino: bigint; birthtimeNs: bigint }): FileId => ({
  dev: st.dev,
  ino: st.ino,
  birth: st.birthtimeNs,
});
export const sameId = (a: FileId, b: FileId) => a.dev === b.dev && a.ino === b.ino && a.birth === b.birth;

/**
 * What the path holds now, against the runner's file: `own` (a plain file with that identity), `other`
 * (checked: it is not the runner's file), `gone`, or `unknown` (the check itself failed, e.g. no access): only
 * `other` and `gone` are answers; `unknown` is asked again later.
 */
function holds(path: string, id: FileId): "own" | "other" | "gone" | "unknown" {
  try {
    const st = lstatSync(path, { bigint: true });
    return st.isFile() && sameId(idOf(st), id) ? "own" : "other";
  } catch (err) {
    return errno(err) === "ENOENT" ? "gone" : "unknown";
  }
}

/** A secret file that could not be written whole (a limit, a full disk, a quota): nothing runs. */
class ShortWrite extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** A secret file of this process: its identity, and for the log its secret's name, its path and the masks. */
interface OwnFile {
  id: FileId;
  name: string;
  rel: string;
  masks: [string, string][];
}

/** How many secret files may wait for a new try at removal; past it, a file stays (logged once). */
const TO_REMOVE_MAX = 1000;

const OPEN_NEW = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
const OPEN_LOOK = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const errno = (err: unknown) => (err instanceof Error && "code" in err ? String(err.code) : "");

/**
 * Creates the file only where nothing is: `O_CREAT | O_EXCL | O_NOFOLLOW` is one call, so a link or a file put
 * there at any moment makes it fail instead of being followed or written over. The value goes through the
 * descriptor, and the identity comes from it. `null` when something is there.
 */
function createOnly(path: string, value: string): FileId | null {
  let fd: number;
  try {
    fd = openSync(path, OPEN_NEW, 0o600);
  } catch (err) {
    if (errno(err) === "EEXIST") return null;
    throw err;
  }
  const id = idOf(fstatSync(fd, { bigint: true }));
  // Written in a loop until the whole value is out, each return checked: a short write is not success.
  const data = Buffer.from(value, "utf8");
  let failed: string | null = null;
  try {
    for (let off = 0; off < data.byteLength; ) {
      const n = writeSync(fd, data, off, data.byteLength - off);
      if (n <= 0) {
        failed = "EIO";
        break;
      }
      off += n;
    }
  } catch (err) {
    failed = errno(err) || "EIO";
  } finally {
    closeSync(fd);
  }
  if (failed === null) return id;
  // The partial file is this call's own: it goes (if it is still that file).
  if (holds(path, id) === "own") unlinkSync(path);
  throw new ShortWrite(failed);
}

/**
 * What is at the path is a plain file holding exactly `value`, judged on the object opened, not on the name:
 * opened once without following a link and without blocking (a FIFO or a device opens and is rejected by
 * `fstat`, never waited on), a size other than the value's means other content (not read), and at most the
 * value's size is read. Neither side is logged or returned. Its identity, or `null`.
 */
function sameFile(path: string, value: string): FileId | null {
  let fd: number;
  try {
    fd = openSync(path, OPEN_LOOK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    const want = Buffer.from(value, "utf8");
    if (!st.isFile() || st.size !== BigInt(want.byteLength)) return null;
    const got = Buffer.alloc(want.byteLength);
    let n = 0;
    while (n < got.byteLength) {
      const r = readSync(fd, got, n, got.byteLength - n, n);
      if (r === 0) break;
      n += r;
    }
    return n === want.byteLength && got.equals(want) ? idOf(st) : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * The folders from the root to the file's folder: each existing one checked without following a link (a link
 * or anything but a folder rejects the path), then the missing ones created one by one, each checked again
 * right after (a link put in its place stops it). Nothing is created before every existing part is checked.
 * Left open by Node, which has no `openat`: an agent swapping a folder of its own work folder for a link
 * between this check and the file's creation can place the new file (with the value the command gets anyway)
 * outside; `O_EXCL` still keeps it from writing over anything.
 */
function folderInside(root: string, rel: string): boolean {
  const parts = rel.split("/").slice(0, -1);
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  const kind = (p: string) => {
    try {
      const st = lstatSync(p);
      return st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "other";
    } catch (err) {
      if (errno(err) === "ENOENT") return "none";
      return "other";
    }
  };
  let at = root;
  let missing = -1;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const k = kind(at);
    if (k === "none") {
      missing = i;
      break;
    }
    if (k !== "dir") return false;
  }
  if (missing < 0) return true;
  at = join(root, ...parts.slice(0, missing));
  for (const part of parts.slice(missing)) {
    at = join(at, part);
    try {
      mkdirSync(at, { mode: 0o700 });
    } catch (err) {
      if (errno(err) !== "EEXIST") return false;
    }
    if (kind(at) !== "dir") return false;
  }
  return true;
}

export class SecretStore {
  private key: CryptoKey | null = null;
  private runnerId = "";
  /**
   * The secret files this process created or adopted and still has in use: how many commands use each and
   * the value it holds (another command with another value at the same path is rejected, not given this one).
   */
  private readonly materialized = new Map<string, OwnFile & { count: number; value: string }>();
  /** Secret files whose removal failed (at most TO_REMOVE_MAX), with their identity: tried again later. */
  private readonly toRemove = new Map<string, OwnFile>();
  /** What was logged once about a file. */
  private readonly noted = new Set<string>();
  /** Parsed `store.json` cache keyed by path and validated by file identity and stat timestamps. */
  private readonly storeCache = new Map<string, CachedStoreFile>();

  constructor(
    private readonly home: string,
    private readonly log: (line: string) => void = () => {},
    /** Tests: called between the runner's steps on a path, where the agent could change what is there. */
    private readonly hooks?: {
      beforeCreate?: (path: string) => void;
      beforeLook?: (path: string) => void;
      beforeRemove?: (path: string) => void;
    },
  ) {}

  async unlock(storeKeyB64: string, runnerId: string): Promise<void> {
    const raw = unb64(storeKeyB64);
    if (raw.byteLength !== 32) throw new Error("Bad store key");
    this.key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    this.runnerId = runnerId;
    this.purgePending();
  }

  /** No store key: the secrets cannot be read (before the welcome, between connections). */
  get locked(): boolean {
    return this.key === null;
  }

  lock(): void {
    this.key = null;
    this.storeCache.clear();
    clearMaskCache();
  }

  private requireKey(): CryptoKey {
    if (!this.key) throw new RunnerError("internal", "Secrets are locked until the server connects");
    return this.key;
  }

  private dirOf(agent: Principal) {
    return join(this.home, "secrets", agentDir(agent));
  }

  private storePath(agent: Principal) {
    return join(this.dirOf(agent), "store.json");
  }

  private pendingPath(requestId: string) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(requestId)) throw new RunnerError("bad_request", "Bad request id");
    return join(this.home, "secrets", "pending", `${requestId}.json`);
  }

  private async seal(plain: string, aad: string): Promise<{ iv: string; ct: string }> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(aad) },
      this.requireKey(),
      enc.encode(plain),
    );
    return { iv: b64(iv), ct: b64(ct) };
  }

  private async unseal(box: { iv: string; ct: string }, aad: string): Promise<string> {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64(box.iv), additionalData: enc.encode(aad) },
      this.requireKey(),
      unb64(box.ct),
    );
    return dec.decode(plain);
  }

  private read(agent: Principal): StoreFile {
    const path = this.storePath(agent);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(path, { bigint: true });
    } catch (err) {
      this.storeCache.delete(path);
      if (errno(err) === "ENOENT" || errno(err) === "ENOTDIR") return { v: 1, entries: [] };
      throw err;
    }
    const cached = this.storeCache.get(path);
    if (
      cached &&
      st.isFile() &&
      cached.dev === st.dev &&
      cached.ino === st.ino &&
      cached.mtimeNs === st.mtimeNs &&
      cached.ctimeNs === st.ctimeNs &&
      cached.birthtimeNs === st.birthtimeNs &&
      cached.size === st.size
    ) {
      return cloneStoreFile(cached.file);
    }
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY);
    } catch (err) {
      this.storeCache.delete(path);
      if (errno(err) === "ENOENT" || errno(err) === "ENOTDIR") return { v: 1, entries: [] };
      throw err;
    }
    try {
      const fst = fstatSync(fd, { bigint: true });
      const parsed = storeFile.safeParse(JSON.parse(readFileSync(fd, "utf8")));
      if (!parsed.success) throw new RunnerError("internal", `${path} is not a valid secret store`);
      if (fst.isFile()) {
        if (!this.storeCache.has(path) && this.storeCache.size >= STORE_CACHE_MAX) {
          const oldest = this.storeCache.keys().next().value;
          if (oldest !== undefined) this.storeCache.delete(oldest);
        }
        this.storeCache.set(path, {
          dev: fst.dev,
          ino: fst.ino,
          mtimeNs: fst.mtimeNs,
          ctimeNs: fst.ctimeNs,
          birthtimeNs: fst.birthtimeNs,
          size: fst.size,
          file: parsed.data,
        });
      } else {
        this.storeCache.delete(path);
      }
      return cloneStoreFile(parsed.data);
    } catch (err) {
      this.storeCache.delete(path);
      throw err;
    } finally {
      closeSync(fd);
    }
  }

  private write(agent: Principal, file: StoreFile) {
    const path = this.storePath(agent);
    this.storeCache.delete(path);
    try {
      ensureDir(this.dirOf(agent));
      writePrivate(path, `${JSON.stringify(file)}\n`);
    } finally {
      this.storeCache.delete(path);
    }
  }

  private aad(agent: Principal, name: string, browser?: SecretBrowserBinding | null) {
    const { scope } = agent;
    const base = scope
      ? `sector|${scope.workspaceId}|${scope.sectorId}|${this.runnerId}|${agent.id}|${name}`
      : `${this.runnerId}|${agent.id}|${name}`;
    return browser ? `${base}|${JSON.stringify([browser.sites, browser.field])}` : base;
  }

  /** Generates the request's key pair: the public one goes to the server, the private one stays encrypted until the value arrives. */
  async prepare(requestId: string, signal?: AbortSignal): Promise<{ publicKey: string }> {
    const r = await createRecipient();
    const sealed = await this.seal(await exportRecipient(r.privateKey), `pending|${requestId}`);
    if (signal?.aborted) throw new RunnerError("canceled", "Canceled");
    ensureDir(join(this.home, "secrets", "pending"));
    writePrivate(this.pendingPath(requestId), JSON.stringify({ ...sealed, createdAt: Date.now() }));
    return { publicKey: r.publicKey };
  }

  /** Opens the browser's box and stores the value encrypted with the server's key. */
  async store(
    agent: Principal,
    input: {
      requestId: string;
      workspaceId: string;
      name: string;
      target: string;
      box: SealedBox;
      browser?: SecretBrowserBinding | null;
    },
    signal?: AbortSignal,
  ): Promise<{ stored: true }> {
    // An API key as a variable secret would make Claude Code/Codex bill the API instead of the plan.
    if (input.target === "env" && reservedSecretName(input.name))
      throw new RunnerError("bad_request", `${input.name} is reserved in this environment`);
    if (agent.scope && agent.scope.workspaceId !== input.workspaceId)
      throw new RunnerError("not_allowed", "This secret is for another workspace than the sector's");
    const path = this.pendingPath(input.requestId);
    if (!existsSync(path))
      throw new RunnerError("not_found", "This request expired in this environment; ask again");
    const pending = sealedValue.parse(JSON.parse(readFileSync(path, "utf8")));
    const pkcs8 = await this.unseal(pending, `pending|${input.requestId}`);
    let value: string;
    try {
      value = await openSecret(await importRecipient(pkcs8), input.box, {
        requestId: input.requestId,
        workspaceId: input.workspaceId,
        name: input.name,
        target: input.target,
        browser: input.browser ?? null,
      });
    } catch {
      throw new RunnerError("bad_request", "The sealed value does not match this request");
    }
    const entry: StoredEntry = {
      name: input.name,
      target: input.target,
      ...(input.browser ? { browser: input.browser } : {}),
      ...(await this.seal(value, this.aad(agent, input.name, input.browser))),
      updatedAt: new Date().toISOString(),
    };
    const file = this.read(agent);
    file.entries = [...file.entries.filter((e) => e.name !== input.name), entry];
    // Aborted while the value was opened and sealed: the store does not change.
    if (signal?.aborted) throw new RunnerError("canceled", "Canceled");
    this.write(agent, file);
    unlinkSync(path);
    return { stored: true };
  }

  list(agent: Principal): StoredSecretInfo[] {
    return this.read(agent).entries.map((e) => ({
      name: e.name,
      target: e.target === "env" ? "env" : "file",
      updatedAt: e.updatedAt,
    }));
  }

  remove(agent: Principal, name: string): { removed: boolean } {
    const file = this.read(agent);
    const next = file.entries.filter((e) => e.name !== name);
    if (next.length === file.entries.length) return { removed: false };
    this.write(agent, { v: 1, entries: next });
    return { removed: true };
  }

  /**
   * The server's own delete (no scope: it also reaches a paused or archived sector): the name goes out of the
   * agent's vault and out of every sector vault it has.
   */
  removeEverywhere(agent: AgentRef, name: string): { removed: boolean } {
    const own = { id: agent.id, handle: agent.handle };
    let removed = this.remove(own, name).removed;
    for (const scope of this.sectorsOf(agent))
      removed = this.remove({ ...own, scope }, name).removed || removed;
    return { removed };
  }

  /**
   * The values a request may use (a command's variables and files, the browser's typing): in a sector, only the
   * entries its allowlist names, none when the list is empty.
   */
  async values(agent: Principal): Promise<SecretValue[]> {
    const all = await this.known(agent);
    if (!agent.scope) return all;
    const allowed = new Set(agent.scope.secretAllowlist);
    return all.filter((v) => allowed.has(v.name));
  }

  /** Every opened value of the agent's vault for this scope, used or not: what the masks of its output hide. */
  async known(agent: Principal): Promise<SecretValue[]> {
    const out: SecretValue[] = [];
    for (const e of this.read(agent).entries) {
      out.push({
        name: e.name,
        target: e.target,
        browser: e.browser ?? null,
        value: await this.unseal(e, this.aad(agent, e.name, e.browser)),
      });
    }
    return out;
  }

  /**
   * The masks of what goes to the server, without writing any secret file; none while locked. They cover the
   * agent's vault outside a sector and every sector vault it has, whatever scope the request has.
   */
  async masks(agent: AgentRef): Promise<[string, string][]> {
    if (!this.key) return [];
    const values = await this.known({ id: agent.id, handle: agent.handle });
    for (const scope of this.sectorsOf(agent)) values.push(...(await this.known({ ...agent, scope })));
    return masksOf(values);
  }

  /** The sectors that have a vault for the agent, read from the folders (`secrets/.sectors/<ws>/<sector>/<agent>`). */
  private sectorsOf(agent: AgentRef): SectorScope[] {
    const own = agentDir({ id: agent.id, handle: agent.handle });
    const base = join(this.home, "secrets", ".sectors");
    const out: SectorScope[] = [];
    for (const workspaceId of listDir(base))
      for (const sectorId of listDir(join(base, workspaceId)))
        if (existsSync(join(base, workspaceId, sectorId, own, "store.json")))
          out.push({ workspaceId, sectorId, secretAllowlist: [], folders: [] });
    return out;
  }

  /**
   * Writes the agent's file secrets into the work folder for one command; `release` takes back what this
   * call created or adopted, and nothing else. No state about these files is kept on disk: what is the
   * runner's is known in memory, for this process, by the identity (device, inode, birth) of the file it created
   * or adopted. The work folder is the agent's, which can change what is at a path between two calls, so the
   * runner decides on the object it opened, not on the name.
   *
   *   | at the path                                   | creating                            | releasing                  |
   *   |-----------------------------------------------|-------------------------------------|----------------------------|
   *   | nothing                                       | created 0600 (O_EXCL, no link)      | removed if still that file |
   *   | a plain file with exactly the current value   | adopted (a leftover of a stop)      | removed if still that file |
   *   | a plain file with other content (or size)     | untouched; the op fails, names it   | -                          |
   *   | a link (inside, outside, broken)              | untouched; the op fails             | -                          |
   *   | a folder, a FIFO, a device                    | untouched; the op fails, no wait    | -                          |
   *   | a target outside the root, or a folder on     | nothing created; the op fails       | -                          |
   *   |   the way that is a link or not a folder      |                                     |                            |
   *   | in use here by another command, same value    | shared (use count), if still the    | removed by the last one    |
   *   |                                               |   runner's file; else the op fails  |                            |
   *   | in use here by another command, other value   | untouched; the op fails ("in use")  | -                          |
   *   | changed by the agent during the command       | -                                   | untouched, logged          |
   *
   * Every path is settled before the command runs; when one fails, what this call created or adopted goes
   * back and nothing runs. Each file is released on its own: one that cannot be removed does not keep the
   * others, and it is logged (without the value) and tried again at the next release. Left out on purpose:
   * after a stop in the middle of a command its secret file stays in the work folder until the same secret,
   * with the same value, is used there again (adopted, then removed) or the person deletes it; and two runner
   * processes on the same work folder do not know of each other's use (the count is per process: the first to
   * release removes a file the other still uses), since knowing would take state shared on disk.
   */
  async materialize(
    agent: Principal,
    givenRoot: string,
    signal?: AbortSignal,
  ): Promise<{ env: Record<string, string>; masks: [string, string][]; release: () => void }> {
    this.retryRemovals();
    if (!this.key) return { env: {}, masks: [], release: () => {} };
    // The work folder by its real path, once: a work folder that is a link is the person's choice, and its
    // target is the work folder. Every check below (the folders on the way, "inside", the identities) starts
    // from this path.
    let root: string;
    try {
      root = realpathSync(givenRoot);
    } catch (err) {
      throw new RunnerError("not_found", `The work folder is not there (${errno(err) || "error"})`);
    }
    const values = await this.values(agent);
    // Aborted while the values were read: nothing is written.
    if (signal?.aborted) throw new RunnerError("canceled", "Canceled");
    const env: Record<string, string> = {};
    const wanted: { name: string; path: string; rel: string; value: string }[] = [];
    const reject = (w: { name: string; rel: string }, why: string) =>
      new RunnerError(
        "not_allowed",
        `The secret ${w.name} goes to ${w.rel}, ${why}; move it away or change the secret's target`,
      );
    for (const v of values) {
      // A browser secret only goes to the field of its site: in a command, the agent would read the value and
      // could type it into any other site.
      if (v.browser) continue;
      if (v.target === "env") {
        if (!reservedSecretName(v.name)) env[v.name] = v.value;
        continue;
      }
      const rel = v.target.slice("file:".length);
      const path = join(root, rel);
      // A target out of the work folder fails before anything runs (the command would run without it).
      if (!path.startsWith(`${root}/`))
        throw reject({ name: v.name, rel }, "which is outside the work folder");
      wanted.push({ name: v.name, path, rel: path.slice(root.length + 1), value: v.value });
    }
    const valueMasks = masksOf(values);
    const taken: string[] = [];
    try {
      for (const w of wanted) {
        const use = this.materialized.get(w.path);
        if (use) {
          if (use.value !== w.value) throw reject(w, "which another command is using with another secret");
          // Shared only while it is still the file the runner wrote: the agent may have changed it meanwhile.
          if (holds(w.path, use.id) !== "own")
            throw reject(w, "which was changed while another command was using it");
          use.count += 1;
          taken.push(w.path);
          continue;
        }
        if (!folderInside(root, w.rel)) throw reject(w, "and a folder on the way is a link or not a folder");
        this.hooks?.beforeCreate?.(w.path);
        let id: FileId | null;
        try {
          id = createOnly(w.path, w.value);
        } catch (err) {
          if (err instanceof ShortWrite)
            throw new RunnerError(
              "internal",
              `The secret ${w.name} could not be written whole to ${w.rel} (${err.code}); nothing ran`,
            );
          throw err;
        }
        if (!id) {
          this.hooks?.beforeLook?.(w.path);
          if (sameFile(w.path, w.value)) continue;
        }
        if (!id) throw reject(w, "and something the runner did not put there is in its place");
        this.materialized.set(w.path, {
          count: 1,
          value: w.value,
          id,
          name: w.name,
          rel: w.rel,
          masks: valueMasks,
        });
        taken.push(w.path);
      }
    } catch (err) {
      this.releaseAll(taken);
      throw err;
    }
    let released = false;
    return {
      env,
      masks: masksOf(values),
      release: () => {
        if (released) return;
        released = true;
        this.releaseAll(taken);
      },
    };
  }

  /** Each path on its own: one that fails does not keep the others. */
  private releaseAll(paths: string[]) {
    for (const path of paths.splice(0)) {
      const use = this.materialized.get(path);
      if (!use) continue;
      if (use.count > 1) {
        use.count -= 1;
        continue;
      }
      this.materialized.delete(path);
      this.removeOwn(path, use);
    }
    this.retryRemovals();
  }

  /** A log line about a secret file: the secret's name and its path in the work folder, both masked. */
  private note(f: OwnFile, what: string, once: string) {
    const key = `${once}\0${f.rel}`;
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.log(
      `the file of the secret ${maskSecrets(f.name, f.masks)} at ${maskSecrets(f.rel, f.masks)} ${what}`,
    );
  }

  /**
   * Removes the file at `path` only if it is still the one this process created (a plain file
   * with the same identity). Checked to be something else: the agent's now, left and logged. The check or
   * the removal failing (no access): kept for a new try, logged once. Left open by Node, which has no
   * `unlinkat` on a descriptor: an agent swapping the file between this check and the removal loses its own
   * new file, in its own work folder.
   */
  private removeOwn(path: string, f: OwnFile) {
    this.hooks?.beforeRemove?.(path);
    const now = holds(path, f.id);
    if (now === "gone") return this.toRemove.delete(path);
    if (now === "other") {
      this.toRemove.delete(path);
      return this.note(f, "is no longer the file the runner wrote there; it was left", "other");
    }
    if (now === "own") {
      try {
        unlinkSync(path);
        this.toRemove.delete(path);
        return;
      } catch (err) {
        if (errno(err) === "ENOENT") return this.toRemove.delete(path);
      }
    }
    if (!this.toRemove.has(path) && this.toRemove.size >= TO_REMOVE_MAX)
      return this.note(f, `could not be removed, and ${TO_REMOVE_MAX} files already wait: it stays`, "full");
    this.toRemove.set(path, f);
    this.note(f, "could not be removed now; the runner tries again at each release", "retry");
  }

  /** The removals that failed before, tried again (at each release and each materialize). */
  private retryRemovals() {
    for (const [path, f] of [...this.toRemove]) if (!this.materialized.has(path)) this.removeOwn(path, f);
  }

  /** Paths of the agent's secret files (the agent neither reads nor writes them through the ops). */
  secretFiles(agent: Principal, root: string): string[] {
    return this.read(agent)
      .entries.filter((e) => e.target.startsWith("file:"))
      .map((e) => join(root, e.target.slice("file:".length)));
  }

  private purgePending() {
    const dir = join(this.home, "secrets", "pending");
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (Date.now() - statSync(p).mtimeMs > PENDING_TTL_MS) rmSync(p, { force: true });
    }
  }
}

/**
 * The text forms of each secret the masks look for, under its label: the value itself; its escaped form inside
 * a JSON string (the middle of `JSON.stringify(value)`), for a JSON line cut midway; and, for a value with line
 * breaks, the same two with `\r\n` (what a terminal sends back). Any other transformation (another escape, a
 * base64 the command makes itself) stays out on purpose: the mask is against accidental leaks.
 */
export function secretTextForms(value: string): string[] {
  const forms = new Set([value, JSON.stringify(value).slice(1, -1)]);
  if (value.includes("\n")) {
    const crlf = value.replace(/\r?\n/g, "\r\n");
    forms.add(crlf);
    forms.add(JSON.stringify(crlf).slice(1, -1));
  }
  return [...forms].filter((f) => f.length > 0);
}

const PLACEHOLDER_CANDIDATES = [
  "[redacted]",
  "[secret]",
  "<redacted>",
  "***",
  "###",
  "~~~",
  "___",
  "---",
  ":::",
];

interface PreparedForm {
  form: string;
  label: string;
  credId: string;
}

interface PreparedLabel {
  form: string;
  credId: string;
}

interface PreparedMasks {
  forms: PreparedForm[];
  /**
   * Unambiguous single-credential self-referential label forms `{ form, credId }` where one of that
   * credential's own secret forms appears strictly inside `form`. Preserved on rescan ONLY when no
   * configured secret overlaps across or past the label, and every secret matching inside it belongs
   * to the exact same `credId`.
   */
  labels: PreparedLabel[];
}

/**
 * Returns `true` if `candidate` shares any non-empty boundary overlap with `form`: a non-empty suffix
 * of `candidate` is a prefix of `form`, or a non-empty prefix of `candidate` is a suffix of `form`.
 */
function hasTextBoundaryOverlap(candidate: string, form: string): boolean {
  const max = Math.min(candidate.length, form.length);
  for (let len = 1; len <= max; len++) {
    if (form.startsWith(candidate.slice(-len)) || form.endsWith(candidate.slice(0, len))) return true;
  }
  return false;
}

/**
 * Returns `true` if `candidate` collides with any form in `forms` via containment (either direction)
 * or non-empty boundary overlap.
 */
function hasBoundaryOrSubstrCollision(candidate: string, forms: readonly { form: string }[]): boolean {
  if (!candidate.length) return false;
  for (const { form } of forms) {
    if (!form.length) continue;
    if (candidate.includes(form) || form.includes(candidate) || hasTextBoundaryOverlap(candidate, form)) {
      return true;
    }
  }
  return false;
}

/**
 * Picks a short replacement placeholder guaranteed to have zero containment and zero boundary overlap
 * against every configured secret text form (and optionally an extra byte-level validator).
 */
function safePlaceholder(
  forms: readonly { form: string }[],
  extraCheck?: (candidate: string) => boolean,
): string {
  const isSafe = (candidate: string) => {
    const candidateForms = secretTextForms(candidate);
    if (candidateForms.some((cf) => hasBoundaryOrSubstrCollision(cf, forms))) return false;
    return extraCheck ? extraCheck(candidate) : true;
  };
  for (const candidate of PLACEHOLDER_CANDIDATES) {
    if (isSafe(candidate)) return candidate;
  }
  // Synthesize a short printable ASCII placeholder avoiding characters at any form's edges.
  const edgeChars = new Set<number>();
  for (const { form } of forms) {
    if (!form.length) continue;
    edgeChars.add(form.charCodeAt(0));
    edgeChars.add(form.charCodeAt(form.length - 1));
  }
  const safeAscii: string[] = [];
  for (let cp = 0x21; cp <= 0x7e; cp++) {
    if (cp === 0x22 || cp === 0x5c || edgeChars.has(cp)) continue;
    const ch = String.fromCharCode(cp);
    if (isSafe(ch.repeat(3))) return ch.repeat(3);
    safeAscii.push(ch);
  }
  for (let a = 0; a < safeAscii.length; a++) {
    for (let b = 0; b < safeAscii.length; b++) {
      const candidate = `${safeAscii[a]}${safeAscii[b]}${safeAscii[a]}`;
      if (isSafe(candidate)) return candidate;
    }
  }
  for (let cp = 0x2588; cp <= 0x25ff; cp++) {
    const candidate = String.fromCodePoint(cp).repeat(3);
    if (isSafe(candidate)) return candidate;
  }
  for (let hi = 0x01; hi <= 0xd7; hi++) {
    for (let lo = 0x01; lo <= 0xfe; lo++) {
      const candidate = String.fromCharCode((hi << 8) | lo).repeat(3);
      if (isSafe(candidate)) return candidate;
    }
  }
  throw new Error("cannot synthesize a collision-free secret placeholder");
}

function prepare(masks: readonly [string, string][]): PreparedMasks {
  const entries: { value: string; label: string; ownForms: string[] }[] = [];
  const rawForms: { form: string; credId: string }[] = [];
  const credsByLabel = new Map<string, Set<string>>();
  for (const [value, label] of masks) {
    const ownForms = secretTextForms(value);
    if (!ownForms.length) continue;
    entries.push({ value, label, ownForms });
    for (const form of ownForms) rawForms.push({ form, credId: value });
    if (label) {
      let set = credsByLabel.get(label);
      if (!set) {
        set = new Set();
        credsByLabel.set(label, set);
      }
      set.add(value);
    }
  }
  if (!rawForms.length) return { forms: [], labels: [] };

  let cachedPlaceholder: string | null = null;
  const fallback = () => {
    if (cachedPlaceholder === null) cachedPlaceholder = safePlaceholder(rawForms);
    return cachedPlaceholder;
  };

  const forms: PreparedForm[] = [];
  const labels: PreparedLabel[] = [];
  const seenLabels = new Set<string>();
  const existingForms = new Set(rawForms.map((f) => f.form));

  for (const { value, label, ownForms } of entries) {
    const labelForms = label ? secretTextForms(label) : [];
    const sharedLabel = label ? (credsByLabel.get(label)?.size ?? 0) > 1 : false;
    // Reject emitting `label` whenever it collides (containment or boundary overlap) with another
    // credential's form, or is a shared label colliding with any configured secret, or boundary-overlaps
    // even its own secret (which would synthesize that secret against adjacent output).
    const collides =
      labelForms.length > 0 &&
      labelForms.some((lf) =>
        rawForms.some(({ form, credId }) => {
          if (credId !== value || sharedLabel) {
            return lf.includes(form) || form.includes(lf) || hasTextBoundaryOverlap(lf, form);
          }
          return form.includes(lf) || hasTextBoundaryOverlap(lf, form);
        }),
      );
    const emitted = collides ? fallback() : label;
    for (const form of ownForms) {
      forms.push({ form, label: emitted, credId: value });
    }
    if (collides || !label || seenLabels.has(label)) continue;
    if (!ownForms.some((f) => labelForms.some((lf) => lf !== f && lf.includes(f)))) continue;
    seenLabels.add(label);
    for (const lf of labelForms) {
      if (!existingForms.has(lf)) labels.push({ form: lf, credId: value });
    }
  }
  return { forms, labels };
}

/**
 * Checks whether a candidate emitted label `[i, end)` is free of any conflicting secret match:
 * - `"blocked"` if any configured secret overlapping `[i, end)` extends past `end` or belongs to a
 *   different credential value (even one that shares the same display label);
 * - `"hold"` if `!final` and such a conflicting secret could still complete with more input;
 * - `"ok"` when only the label's own credential (`labelCredId`) matches strictly inside `[i, end)`.
 */
function checkLabelPreservation(
  text: string,
  i: number,
  end: number,
  labelCredId: string,
  forms: readonly PreparedForm[],
  final: boolean,
): "ok" | "blocked" | "hold" {
  let hold = false;
  for (let j = i; j < end; j++) {
    for (const { form: v, credId } of forms) {
      if (text.startsWith(v, j)) {
        if (j + v.length > end || credId !== labelCredId) return "blocked";
      } else if (
        !final &&
        text.length - j < v.length &&
        v.startsWith(text.slice(j)) &&
        (j + v.length > end || credId !== labelCredId)
      ) {
        hold = true;
      }
    }
  }
  return hold ? "hold" : "ok";
}

export interface MaskedSpanSegment {
  readonly kind: "plain" | "secret";
  readonly rawStart: number;
  readonly rawEnd: number;
  readonly maskedStart: number;
  readonly maskedEnd: number;
}

interface CompiledMasks extends PreparedMasks {
  readonly maxLen: number;
  readonly regex: RegExp | null;
  readonly formByText: ReadonlyMap<string, PreparedForm>;
  readonly labelByText: ReadonlyMap<string, PreparedLabel>;
}

interface MaskCacheEntry {
  readonly text: CompiledMasks;
  bytes: CompiledMasks | null;
}

const EMPTY_COMPILED: CompiledMasks = {
  forms: [],
  labels: [],
  maxLen: 0,
  regex: null,
  formByText: new Map(),
  labelByText: new Map(),
};

const EMPTY_ENTRY: MaskCacheEntry = { text: EMPTY_COMPILED, bytes: EMPTY_COMPILED };
const MASK_CACHE_MAX = 64;
const maskCache = new Map<string, MaskCacheEntry>();
let lastRawMaskInput: string[] | null = null;
let lastMaskEntry: MaskCacheEntry | null = null;

function clearMaskCache(): void {
  maskCache.clear();
  lastRawMaskInput = null;
  lastMaskEntry = null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/\r\n\u2028\u2029\0]/g, (ch) => {
    switch (ch) {
      case "\0":
        return "\\x00";
      case "\n":
        return "\\n";
      case "\r":
        return "\\r";
      case "\u2028":
        return "\\u2028";
      case "\u2029":
        return "\\u2029";
      default:
        return `\\${ch}`;
    }
  });
}

function compileMasks(prepared: PreparedMasks): CompiledMasks {
  const { forms, labels } = prepared;
  if (!forms.length) return EMPTY_COMPILED;
  const formByText = new Map<string, PreparedForm>();
  const labelByText = new Map<string, PreparedLabel>();
  const patterns: string[] = [];
  let maxLen = 0;

  for (const f of forms) {
    if (!formByText.has(f.form)) {
      formByText.set(f.form, f);
      patterns.push(f.form);
      if (f.form.length > maxLen) maxLen = f.form.length;
    }
  }
  for (const l of labels) {
    if (!formByText.has(l.form) && !labelByText.has(l.form)) {
      labelByText.set(l.form, l);
      patterns.push(l.form);
      if (l.form.length > maxLen) maxLen = l.form.length;
    }
  }
  patterns.sort((a, b) => b.length - a.length);
  let regex: RegExp | null = null;
  try {
    regex = new RegExp(patterns.map(escapeRegExp).join("|"), "g");
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  return { forms, labels, maxLen, regex, formByText, labelByText };
}

function getMaskEntry(masks: readonly [string, string][]): MaskCacheEntry {
  const len = masks.length;
  if (len === 0) return EMPTY_ENTRY;

  if (lastRawMaskInput !== null && lastMaskEntry !== null && lastRawMaskInput.length === len * 2) {
    let same = true;
    for (let i = 0; i < len; i++) {
      const pair = masks[i];
      if (!pair || pair[0] !== lastRawMaskInput[i * 2] || pair[1] !== lastRawMaskInput[i * 2 + 1]) {
        same = false;
        break;
      }
    }
    if (same) return lastMaskEntry;
  }

  // Deduplicate identical [value, label] pairs in arrival order without sorting,
  // preserving first-seen label tie-breaking when two pairs share a secret.
  const deduped: [string, string][] = [];
  const seenPairs = new Set<string>();
  let sig = "";
  for (const [value, label] of masks) {
    if (!value.length) continue;
    const key = `${value.length}:${value}${label.length}:${label};`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    deduped.push([value, label]);
    sig += key;
  }

  let entry: MaskCacheEntry;
  if (!deduped.length) {
    entry = EMPTY_ENTRY;
  } else {
    const cached = maskCache.get(sig);
    if (cached) {
      maskCache.delete(sig);
      maskCache.set(sig, cached);
      entry = cached;
    } else {
      const compiled = compileMasks(prepare(deduped));
      entry = { text: compiled, bytes: null };
      if (maskCache.size >= MASK_CACHE_MAX) {
        const oldest = maskCache.keys().next().value;
        if (oldest !== undefined) maskCache.delete(oldest);
      }
      maskCache.set(sig, entry);
    }
  }

  const snapshot = new Array<string>(len * 2);
  for (let i = 0; i < len; i++) {
    const pair = masks[i];
    if (!pair) continue;
    snapshot[i * 2] = pair[0];
    snapshot[i * 2 + 1] = pair[1];
  }
  lastRawMaskInput = snapshot;
  lastMaskEntry = entry;
  return entry;
}

function compiledTextMasks(masks: readonly [string, string][]): CompiledMasks {
  return getMaskEntry(masks).text;
}

function compiledByteForms(masks: readonly [string, string][]): CompiledMasks {
  const entry = getMaskEntry(masks);
  if (!entry.text.forms.length) return EMPTY_COMPILED;
  if (entry.bytes === null) {
    entry.bytes = compileMasks(buildByteForms(entry.text));
  }
  return entry.bytes;
}

/**
 * One pass over `text`: at each position, the longest secret that starts there is replaced by its label and
 * the scan goes on after it (leftmost match, no overlap). Not `final`: the scan stops at the first position
 * where a secret could still start with more input, and returns the rest to be held.
 */
function scan(
  text: string,
  compiled: CompiledMasks,
  final: boolean,
  segments?: MaskedSpanSegment[],
): { out: string; rest: string; changed: boolean } {
  const { forms, labels, maxLen, regex, formByText, labelByText } = compiled;
  if (!forms.length || !text.length) {
    if (segments && text.length) {
      segments.push({
        kind: "plain",
        rawStart: 0,
        rawEnd: text.length,
        maskedStart: 0,
        maskedEnd: text.length,
      });
    }
    return { out: text, rest: "", changed: false };
  }

  let out = "";
  let plain = 0;
  let pos = 0;
  let held = false;
  const flushPlain = (end: number) => {
    if (end <= plain) return;
    const maskedStart = out.length;
    out += text.slice(plain, end);
    segments?.push({ kind: "plain", rawStart: plain, rawEnd: end, maskedStart, maskedEnd: out.length });
  };
  const emitSecret = (start: number, end: number, replacement: string) => {
    flushPlain(start);
    const maskedStart = out.length;
    out += replacement;
    segments?.push({ kind: "secret", rawStart: start, rawEnd: end, maskedStart, maskedEnd: out.length });
    plain = end;
  };

  // Before `safeEnd`, `text.length - pos >= maxLen`, so no form or label can still be an incomplete prefix.
  const safeEnd = final ? text.length : Math.max(0, text.length - maxLen + 1);

  if (regex && safeEnd > 0) {
    regex.lastIndex = 0;
    while (pos < safeEnd) {
      const m = regex.exec(text);
      if (!m || m.index >= safeEnd) {
        pos = safeEnd;
        break;
      }
      const at = m.index;
      const hit = m[0];
      const form = formByText.get(hit);
      if (form) {
        pos = at + hit.length;
        emitSecret(at, pos, form.label);
        regex.lastIndex = pos;
        continue;
      }
      const label = labelByText.get(hit);
      if (label) {
        const end = at + hit.length;
        const verdict = checkLabelPreservation(text, at, end, label.credId, forms, final);
        if (verdict === "hold") {
          pos = at;
          held = true;
          break;
        }
        if (verdict === "ok") {
          pos = end;
          emitSecret(at, end, label.form);
          regex.lastIndex = pos;
          continue;
        }
        let fallbackForm: PreparedForm | null = null;
        for (const f of forms) {
          if (text.startsWith(f.form, at) && (!fallbackForm || f.form.length > fallbackForm.form.length)) {
            fallbackForm = f;
          }
        }
        if (fallbackForm) {
          pos = at + fallbackForm.form.length;
          emitSecret(at, pos, fallbackForm.label);
        } else {
          pos = at + 1;
        }
        regex.lastIndex = pos;
        continue;
      }
      pos = at + 1;
      regex.lastIndex = pos;
    }
  }

  if (!held && pos < text.length) {
    let i = pos;
    while (i < text.length) {
      let match: PreparedForm | null = null;
      let open = false;
      for (const m of forms) {
        const v = m.form;
        if (text.startsWith(v, i)) {
          if (!match || v.length > match.form.length) match = m;
        } else if (!final && text.length - i < v.length && v.startsWith(text.slice(i))) open = true;
      }
      // A longer secret could still match here: wait for the next piece before deciding.
      if (open) break;
      if (labels.length) {
        let labelMatch: PreparedLabel | null = null;
        let labelOpen = false;
        for (const l of labels) {
          const lf = l.form;
          if (text.startsWith(lf, i)) {
            if (!labelMatch || lf.length > labelMatch.form.length) labelMatch = l;
          } else if (!final && text.length - i < lf.length && lf.startsWith(text.slice(i))) labelOpen = true;
        }
        if (labelOpen) break;
        if (labelMatch && (!match || labelMatch.form.length > match.form.length)) {
          const end = i + labelMatch.form.length;
          const verdict = checkLabelPreservation(text, i, end, labelMatch.credId, forms, final);
          if (verdict === "hold") break;
          if (verdict === "ok") {
            emitSecret(i, end, labelMatch.form);
            i = end;
            continue;
          }
        }
      }
      if (match) {
        const end = i + match.form.length;
        emitSecret(i, end, match.label);
        i = end;
      } else i++;
    }
    pos = i;
  }

  if (plain === 0 && pos === text.length) {
    if (segments && text.length) {
      segments.push({
        kind: "plain",
        rawStart: 0,
        rawEnd: text.length,
        maskedStart: 0,
        maskedEnd: text.length,
      });
    }
    return { out: text, rest: "", changed: false };
  }
  flushPlain(pos);
  return { out, rest: pos < text.length ? text.slice(pos) : "", changed: true };
}

/** Replaces each secret (in all its forms) with its label: leftmost match first, the longest one there, no overlap. */
export function maskSecrets(text: string, masks: [string, string][]): string {
  const prepared = compiledTextMasks(masks);
  return prepared.forms.length ? scan(text, prepared, true).out : text;
}

/** Masks secrets and returns exact raw-to-masked span mappings so callers can reject edits touching masked spans. */
export function maskSecretsWithSpans(
  text: string,
  masks: [string, string][],
): { masked: string; segments: MaskedSpanSegment[] } {
  const prepared = compiledTextMasks(masks);
  if (!prepared.forms.length) {
    return {
      masked: text,
      segments: text.length
        ? [{ kind: "plain", rawStart: 0, rawEnd: text.length, maskedStart: 0, maskedEnd: text.length }]
        : [],
    };
  }
  const segments: MaskedSpanSegment[] = [];
  const { out } = scan(text, prepared, true, segments);
  return { masked: out, segments };
}

/**
 * Mask for output that arrives in pieces (the stream of a command, the capture that cuts it). What it
 * returns, concatenated, is `maskSecrets` of the whole output. It holds only the end of the text where a
 * secret could still start, so at most the longest form of a secret minus one character; `end` releases it.
 */
export class StreamMasker {
  private held = "";
  private source: [string, string][] | null = null;
  private prepared: CompiledMasks = EMPTY_COMPILED;

  /**
   * `masks`: the list, or a function that gives the current one. With a function the list is read again at
   * each piece: a secret that appears in the middle of a flow masks what comes after, and what is still held
   * is scanned with the new list before it goes. What already went out before the secret existed stays out.
   */
  constructor(private readonly masks: [string, string][] | (() => [string, string][])) {}

  private current(): CompiledMasks {
    const list = typeof this.masks === "function" ? this.masks() : this.masks;
    const same =
      list === this.source ||
      (this.source !== null &&
        list.length === this.source.length &&
        list.every((m, i) => m === this.source?.[i]));
    if (!same) {
      const next = compiledTextMasks(list);
      this.prepared = next;
      this.source = list;
    }
    return this.prepared;
  }

  push(chunk: string): string {
    const prepared = this.current();
    if (!prepared.forms.length) {
      const out = this.held + chunk;
      this.held = "";
      return out;
    }
    const { out, rest } = scan(this.held + chunk, prepared, false);
    this.held = rest;
    return out;
  }

  end(): string {
    const prepared = this.current();
    const rest = prepared.forms.length ? scan(this.held, prepared, true).out : this.held;
    this.held = "";
    return rest;
  }
}

const asBuffer = (b: Uint8Array) =>
  Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength);
const latin1 = (b: Uint8Array) => asBuffer(b).toString("latin1");
const utf16be = (s: string) => Buffer.from(s, "utf16le").swap16();

type ByteEncoding = "utf8" | "utf16le" | "utf16be" | "latin1";

function encodeBytes(s: string, encoding: ByteEncoding): Uint8Array {
  return encoding === "utf16be" ? utf16be(s) : Buffer.from(s, encoding);
}

function fitsLatin1(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0xff) return false;
  }
  return true;
}

function bytesContain(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (!needle.length || needle.length > haystack.length) return false;
  return Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).includes(needle);
}

function hasByteBoundaryOverlap(
  candidate: Uint8Array,
  form: Uint8Array,
  ignoreAllZeroOverlap = false,
): boolean {
  const cLen = candidate.length;
  const fLen = form.length;
  const max = Math.min(cLen, fLen);
  for (let len = 1; len <= max; len++) {
    let suffixPrefix = true;
    let suffixAllZero = true;
    for (let k = 0; k < len; k++) {
      const b = candidate[cLen - len + k];
      if (b !== form[k]) {
        suffixPrefix = false;
        break;
      }
      if (b !== 0) suffixAllZero = false;
    }
    if (suffixPrefix && !(ignoreAllZeroOverlap && suffixAllZero)) return true;
    let prefixSuffix = true;
    let prefixAllZero = true;
    for (let k = 0; k < len; k++) {
      const b = candidate[k];
      if (b !== form[fLen - len + k]) {
        prefixSuffix = false;
        break;
      }
      if (b !== 0) prefixAllZero = false;
    }
    if (prefixSuffix && !(ignoreAllZeroOverlap && prefixAllZero)) return true;
  }
  return false;
}

/**
 * Returns `true` if `candidateBytes` collides with any byte form in `forms` via containment (either
 * direction) or non-empty boundary overlap.
 */
function hasByteCollision(candidateBytes: Uint8Array, forms: readonly Uint8Array[]): boolean {
  if (!candidateBytes.length) return false;
  for (const formBytes of forms) {
    if (!formBytes.length) continue;
    if (
      bytesContain(candidateBytes, formBytes) ||
      bytesContain(formBytes, candidateBytes) ||
      hasByteBoundaryOverlap(candidateBytes, formBytes)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Selects a byte-encoded placeholder for `encoding` verified against BOTH text forms and ALL byte forms
 * across every encoding (zero containment and zero boundary overlap).
 */
function safeBytePlaceholder(
  encoding: ByteEncoding,
  textForms: readonly { form: string }[],
  allByteForms: readonly Uint8Array[],
): Uint8Array {
  const isSafe = (candidate: string): Uint8Array | null => {
    if (encoding === "latin1" && !fitsLatin1(candidate)) return null;
    const candidateForms = secretTextForms(candidate);
    if (candidateForms.some((cf) => hasBoundaryOrSubstrCollision(cf, textForms))) return null;
    const bytes = encodeBytes(candidate, encoding);
    return hasByteCollision(bytes, allByteForms) ? null : bytes;
  };
  for (const candidate of PLACEHOLDER_CANDIDATES) {
    const bytes = isSafe(candidate);
    if (bytes) return bytes;
  }
  const edgeBytes = new Set<number>();
  for (const fb of allByteForms) {
    if (!fb.length) continue;
    const first = fb[0];
    const last = fb[fb.length - 1];
    if (first !== undefined) edgeBytes.add(first);
    if (last !== undefined) edgeBytes.add(last);
  }
  const utf16BlockedByNul = (encoding === "utf16le" || encoding === "utf16be") && edgeBytes.has(0);
  if (!utf16BlockedByNul) {
    const safeAscii: string[] = [];
    for (let cp = 0x21; cp <= 0x7e; cp++) {
      if (cp === 0x22 || cp === 0x5c || edgeBytes.has(cp)) continue;
      const ch = String.fromCharCode(cp);
      const bytes = isSafe(ch.repeat(3));
      if (bytes) return bytes;
      safeAscii.push(ch);
    }
    for (let a = 0; a < safeAscii.length; a++) {
      for (let b = 0; b < safeAscii.length; b++) {
        const bytes = isSafe(`${safeAscii[a]}${safeAscii[b]}${safeAscii[a]}`);
        if (bytes) return bytes;
      }
    }
  }
  if (encoding !== "latin1") {
    // Prefer block/symbol code points when 0x25 isn't a boundary byte, then scan diverse BMP high bytes
    // (0x01..0xD7, skipping surrogates and any edge bytes) so no single-byte secret can exhaust the pool.
    if (!edgeBytes.has(0x25)) {
      for (let cp = 0x2588; cp <= 0x25ff; cp++) {
        if (edgeBytes.has(cp & 0xff)) continue;
        const bytes = isSafe(String.fromCodePoint(cp).repeat(3));
        if (bytes) return bytes;
      }
    }
    for (let hi = 0x01; hi <= 0xd7; hi++) {
      if (edgeBytes.has(hi)) continue;
      for (let lo = 0x01; lo <= 0xfe; lo++) {
        if (edgeBytes.has(lo)) continue;
        const bytes = isSafe(String.fromCharCode((hi << 8) | lo).repeat(3));
        if (bytes) return bytes;
      }
    }
  } else {
    const safeLatin1: string[] = [];
    for (let cp = 0xa1; cp <= 0xff; cp++) {
      if (edgeBytes.has(cp)) continue;
      const ch = String.fromCharCode(cp);
      const bytes = isSafe(ch.repeat(3));
      if (bytes) return bytes;
      safeLatin1.push(ch);
    }
    for (let a = 0; a < safeLatin1.length; a++) {
      for (let b = 0; b < safeLatin1.length; b++) {
        const bytes = isSafe(`${safeLatin1[a]}${safeLatin1[b]}${safeLatin1[a]}`);
        if (bytes) return bytes;
      }
    }
  }
  throw new Error(`cannot synthesize a collision-free ${encoding} secret placeholder`);
}

/**
 * The byte forms of each secret, as one latin1 character per byte, with the label in the same encoding: the
 * UTF-8 of each text form, and the value in UTF-16LE, UTF-16BE and, when every character fits, Latin-1 (a
 * legacy file). Every emitted byte replacement is validated against all byte forms across all encodings, and
 * unambiguous single-credential same-encoding self-referential labels are returned for double-pass idempotency.
 */
function buildByteForms(prepared: PreparedMasks): PreparedMasks {
  if (!prepared.forms.length) return { forms: [], labels: [] };

  const credsByLabel = new Map<string, Set<string>>();
  for (const { label, credId } of prepared.forms) {
    if (!label) continue;
    let set = credsByLabel.get(label);
    if (!set) {
      set = new Set();
      credsByLabel.set(label, set);
    }
    set.add(credId);
  }

  interface RawByteEntry {
    formBytes: Uint8Array;
    formKey: string;
    encoding: ByteEncoding;
    encodings: Set<ByteEncoding>;
    sources: { encoding: ByteEncoding; textForm: string }[];
    label: string;
    credId: string;
    credIds: Set<string>;
  }
  const rawEntries: RawByteEntry[] = [];
  const entryByKey = new Map<string, RawByteEntry>();
  const allByteForms: Uint8Array[] = [];
  const addEntry = (encoding: ByteEncoding, f: string, label: string, credId: string) => {
    const formBytes = encodeBytes(f, encoding);
    if (!formBytes.length) return;
    const formKey = latin1(formBytes);
    const existing = entryByKey.get(formKey);
    if (existing) {
      // Preserve every credential and encoding that maps to identical raw bytes (e.g. UTF-8 "AB" and UTF-16LE "\u4241").
      existing.credIds.add(credId);
      existing.encodings.add(encoding);
      existing.sources.push({ encoding, textForm: f });
      return;
    }
    const entry: RawByteEntry = {
      formBytes,
      formKey,
      encoding,
      encodings: new Set([encoding]),
      sources: [{ encoding, textForm: f }],
      label,
      credId,
      credIds: new Set([credId]),
    };
    entryByKey.set(formKey, entry);
    rawEntries.push(entry);
    allByteForms.push(formBytes);
  };

  for (const { form: f, label, credId } of prepared.forms) {
    addEntry("utf8", f, label, credId);
    addEntry("utf16le", f, label, credId);
    addEntry("utf16be", f, label, credId);
    if (fitsLatin1(f)) addEntry("latin1", f, label, credId);
  }

  const fallbackByEnc = new Map<ByteEncoding, Uint8Array>();
  const getFallback = (encoding: ByteEncoding) => {
    let cached = fallbackByEnc.get(encoding);
    if (cached === undefined) {
      cached = safeBytePlaceholder(encoding, prepared.forms, allByteForms);
      fallbackByEnc.set(encoding, cached);
    }
    return cached;
  };

  const isPureAscii = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) > 0x7f) return false;
    }
    return true;
  };
  const sameTextEncoding = (a: ByteEncoding, b: ByteEncoding, textForm: string) =>
    a === b ||
    ((a === "utf8" || a === "latin1") && (b === "utf8" || b === "latin1") && isPureAscii(textForm));

  const labelBytesCollide = (
    candidateBytes: Uint8Array,
    encoding: ByteEncoding,
    ownerCredId: string | null,
    sharedLabel: boolean,
    labelForms: readonly string[],
  ) =>
    rawEntries.some((other) => {
      const hasOtherCred = ownerCredId === null || other.credIds.size > 1 || !other.credIds.has(ownerCredId);
      if (hasOtherCred || sharedLabel) {
        return (
          bytesContain(candidateBytes, other.formBytes) ||
          bytesContain(other.formBytes, candidateBytes) ||
          hasByteBoundaryOverlap(candidateBytes, other.formBytes)
        );
      }
      // Single-credential own forms: allow `candidateBytes` to contain `other.formBytes` ONLY when
      // every source of `other` is a genuine text self-reference of `label` in the same encoding
      // (never exempting cross-encoding byte containment such as UTF-16LE bytes inside a UTF-8 label).
      const genuineSameEncodingSelfRef = other.sources.every(
        (src) =>
          sameTextEncoding(encoding, src.encoding, src.textForm) &&
          labelForms.some((lf) => lf.includes(src.textForm)),
      );
      if (!genuineSameEncodingSelfRef && bytesContain(candidateBytes, other.formBytes)) {
        return true;
      }
      // Exempt ONLY pure-0x00 boundary overlaps between opposite UTF-16 endiannesses of the same
      // single credential.
      const oppositeUtf16Only =
        (encoding === "utf16le" && other.encodings.size === 1 && other.encodings.has("utf16be")) ||
        (encoding === "utf16be" && other.encodings.size === 1 && other.encodings.has("utf16le"));
      return (
        bytesContain(other.formBytes, candidateBytes) ||
        hasByteBoundaryOverlap(candidateBytes, other.formBytes, oppositeUtf16Only)
      );
    });

  const forms: PreparedForm[] = [];
  const labels: PreparedLabel[] = [];
  const seenLabelKeys = new Set<string>();
  for (const entry of rawEntries) {
    const { formKey, encoding, label, credId, credIds } = entry;
    const ownerCredId = credIds.size === 1 ? credId : null;
    const sharedLabel = ownerCredId === null || (label ? (credsByLabel.get(label)?.size ?? 0) > 1 : false);
    let emittedBytes: Uint8Array;
    if (!label) {
      emittedBytes = new Uint8Array(0);
    } else if (encoding === "latin1" && !fitsLatin1(label)) {
      emittedBytes = getFallback(encoding);
    } else {
      const candidateBytes = encodeBytes(label, encoding);
      const labelForms = secretTextForms(label);
      const collides = labelBytesCollide(candidateBytes, encoding, ownerCredId, sharedLabel, labelForms);
      emittedBytes = collides ? getFallback(encoding) : candidateBytes;
      // Preserve strictly unambiguous single-credential same-encoding self-referential labels on rescan.
      if (!collides && ownerCredId !== null && !sharedLabel) {
        const entryIsSelfRef =
          candidateBytes.length > entry.formBytes.length &&
          bytesContain(candidateBytes, entry.formBytes) &&
          entry.sources.every(
            (src) =>
              sameTextEncoding(encoding, src.encoding, src.textForm) &&
              labelForms.some((lf) => lf.includes(src.textForm)),
          );
        if (entryIsSelfRef) {
          for (const lf of labelForms) {
            if (encoding === "latin1" && !fitsLatin1(lf)) continue;
            const lfBytes = lf === label ? candidateBytes : encodeBytes(lf, encoding);
            const lfKey = latin1(lfBytes);
            if (!lfKey || entryByKey.has(lfKey) || seenLabelKeys.has(lfKey)) continue;
            if (lf !== label && labelBytesCollide(lfBytes, encoding, ownerCredId, sharedLabel, labelForms))
              continue;
            seenLabelKeys.add(lfKey);
            labels.push({ form: lfKey, credId: ownerCredId });
          }
        }
      }
    }
    forms.push({ form: formKey, label: latin1(emittedBytes), credId: ownerCredId ?? "" });
  }
  return { forms, labels };
}

/** `maskSecrets` over bytes: each byte form of a secret becomes the bytes of its label in that encoding. */
export function maskBytes(data: Uint8Array, masks: [string, string][]): Buffer {
  const compiled = compiledByteForms(masks);
  if (!compiled.forms.length) return Buffer.from(data);
  const { out, changed } = scan(latin1(data), compiled, true);
  return changed ? Buffer.from(out, "latin1") : Buffer.from(data);
}

/** Maximum encoded byte length of any configured secret form (used for bounded read lookahead). */
export function maxSecretFormBytes(masks: [string, string][]): number {
  return compiledByteForms(masks).maxLen;
}

/**
 * The first `max` bytes of `maskBytes(data)`, without masking all of a large file: it masks a growing window
 * that stops where a secret could still go on, which is always a prefix of the mask of the whole file.
 * When `sourceTruncated` is true, `data` is itself a prefix of a larger file, so EOF is never assumed and
 * any trailing bytes that could start a secret are held rather than emitted unmasked.
 */
export function maskBytesPrefix(
  data: Uint8Array,
  masks: [string, string][],
  max: number,
  sourceTruncated = false,
): { bytes: Buffer; truncated: boolean } {
  const view = asBuffer(data);
  const compiled = compiledByteForms(masks);
  if (!compiled.forms.length)
    return {
      bytes: Buffer.from(view.subarray(0, max)),
      truncated: sourceTruncated || view.byteLength > max,
    };
  const longest = compiled.maxLen;
  for (let end = Math.min(view.byteLength, max + longest); ; end = Math.min(view.byteLength, end * 2)) {
    const chunk = view.toString("latin1", 0, end);
    if (end >= view.byteLength) {
      const { out, rest } = scan(chunk, compiled, !sourceTruncated);
      return {
        bytes: Buffer.from(out.slice(0, max), "latin1"),
        truncated: sourceTruncated || rest.length > 0 || out.length > max,
      };
    }
    const { out } = scan(chunk, compiled, false);
    if (out.length >= max) return { bytes: Buffer.from(out.slice(0, max), "latin1"), truncated: true };
  }
}

/**
 * Forms in which a typed value comes back: as is, with the spaces collapsed (page text) and
 * encoded as in a URL (GET form, the page's JavaScript in the query, the path or the fragment).
 */
function secretForms(value: string): string[] {
  const forms = new Set([
    value,
    value.trim().replace(/\s+/g, " "),
    encodeURIComponent(value),
    new URLSearchParams({ v: value }).toString().slice(2),
  ]);
  for (const [prefix, part] of [
    ["?", "search"],
    ["", "pathname"],
    ["#", "hash"],
  ] as const) {
    try {
      forms.add(new URL(`https://x.invalid/${prefix}${value}`)[part].slice(1));
    } catch {}
  }
  return [...forms].filter(Boolean);
}

/** What the model reads from the browser, without secrets: `text` for text and title, `url` for addresses. */
export interface BrowserMasker {
  text(text: string): string;
  url(url: string): string;
}

/** Masks browser text and URLs, including encoded and truncated forms of secrets. */
export function browserMasker(values: readonly SecretValue[]): BrowserMasker {
  const long: [string, string][] = [];
  for (const v of values) {
    const label = `[secret:${v.name}]`;
    for (const form of secretForms(v.value)) {
      long.push([form, label]);
    }
  }
  long.sort((a, b) => b[0].length - a[0].length);
  const cutTails = (text: string): string => {
    let out = "";
    let last = 0;
    for (const m of text.matchAll(/…|\.\.\./g)) {
      const at = m.index ?? 0;
      let head = text.slice(last, at);
      for (const [form, label] of long) {
        const window = head.slice(-form.length);
        const start = form.slice(0, MIN_MASK);
        for (let i = window.indexOf(start); i >= 0; i = window.indexOf(start, i + 1)) {
          if (!form.startsWith(window.slice(i))) continue;
          head = head.slice(0, head.length - (window.length - i)) + label;
          break;
        }
      }
      out += head + m[0];
      last = at + m[0].length;
    }
    return out + text.slice(last);
  };
  const text = (t: string) => (long.length ? cutTails(maskSecrets(t, long)) : t);
  const url = (u: string): string => {
    const out = text(u);
    let decoded = out;
    try {
      decoded = decodeURIComponent(out);
    } catch {}
    if (decoded === out) return out;
    const again = url(decoded);
    return again === decoded ? out : again;
  };
  return { text, url };
}

/** The names in a folder that are valid scope ids; none when it is missing. */
function listDir(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => /^[A-Za-z0-9_-]{1,64}$/.test(n));
  } catch {
    return [];
  }
}
