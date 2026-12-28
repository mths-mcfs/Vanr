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
const PENDING_TTL_MS = 24 * 3600_000;
export const MIN_MASK = 1;

export interface SecretValue {
  name: string;
  target: string;
  browser: SecretBrowserBinding | null;
  value: string;
}

const masksOf = (values: readonly SecretValue[]): [string, string][] =>
  values
    .filter((v) => v.value.length >= MIN_MASK)
    .sort((a, b) => b.value.length - a.value.length)
    .map((v) => [v.value, `[secret:${v.name}]`]);

/** File identity from an open FD; birthTime guards against immediate inode reuse. */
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

/** unknown (e.g. EACCES) is retried later; only other/gone are definitive. */
function holds(path: string, id: FileId): "own" | "other" | "gone" | "unknown" {
  try {
    const st = lstatSync(path, { bigint: true });
    return st.isFile() && sameId(idOf(st), id) ? "own" : "other";
  } catch (err) {
    return errno(err) === "ENOENT" ? "gone" : "unknown";
  }
}

class ShortWrite extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface OwnFile {
  id: FileId;
  name: string;
  rel: string;
  masks: [string, string][];
}

const TO_REMOVE_MAX = 1000;

const OPEN_NEW = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
const OPEN_LOOK = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const errno = (err: unknown) => (err instanceof Error && "code" in err ? String(err.code) : "");

/** O_CREAT | O_EXCL | O_NOFOLLOW avoids following links or clobbering existing files. */
function createOnly(path: string, value: string): FileId | null {
  let fd: number;
  try {
    fd = openSync(path, OPEN_NEW, 0o600);
  } catch (err) {
    if (errno(err) === "EEXIST") return null;
    throw err;
  }
  const id = idOf(fstatSync(fd, { bigint: true }));
  // Loop until all bytes are written; short writes fail closed.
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
  if (holds(path, id) === "own") unlinkSync(path);
  throw new ShortWrite(failed);
}

/** Open O_NOFOLLOW | O_NONBLOCK so FIFOs never block; match exact size/bytes on FD. */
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

/** Check dirs without following links; Node lacks openat, so O_EXCL guards leaf. */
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
  private readonly materialized = new Map<string, OwnFile & { count: number; value: string }>();
  private readonly toRemove = new Map<string, OwnFile>();
  private readonly noted = new Set<string>();
  private readonly storeCache = new Map<string, CachedStoreFile>();

  constructor(
    private readonly home: string,
    private readonly log: (line: string) => void = () => {},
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

  async prepare(requestId: string, signal?: AbortSignal): Promise<{ publicKey: string }> {
    const r = await createRecipient();
    const sealed = await this.seal(await exportRecipient(r.privateKey), `pending|${requestId}`);
    if (signal?.aborted) throw new RunnerError("canceled", "Canceled");
    ensureDir(join(this.home, "secrets", "pending"));
    writePrivate(this.pendingPath(requestId), JSON.stringify({ ...sealed, createdAt: Date.now() }));
    return { publicKey: r.publicKey };
  }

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
    // Reserved env names would make Claude Code/Codex bill an API key instead of plan.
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

  removeEverywhere(agent: AgentRef, name: string): { removed: boolean } {
    const own = { id: agent.id, handle: agent.handle };
    let removed = this.remove(own, name).removed;
    for (const scope of this.sectorsOf(agent))
      removed = this.remove({ ...own, scope }, name).removed || removed;
    return { removed };
  }

  async values(agent: Principal): Promise<SecretValue[]> {
    const all = await this.known(agent);
    if (!agent.scope) return all;
    const allowed = new Set(agent.scope.secretAllowlist);
    return all.filter((v) => allowed.has(v.name));
  }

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

  async masks(agent: AgentRef): Promise<[string, string][]> {
    if (!this.key) return [];
    const values = await this.known({ id: agent.id, handle: agent.handle });
    for (const scope of this.sectorsOf(agent)) values.push(...(await this.known({ ...agent, scope })));
    return masksOf(values);
  }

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

  /** Tracks created/adopted files in memory by (dev,ino,birth); leaves others untouched. */
  async materialize(
    agent: Principal,
    givenRoot: string,
    signal?: AbortSignal,
  ): Promise<{ env: Record<string, string>; masks: [string, string][]; release: () => void }> {
    this.retryRemovals();
    if (!this.key) return { env: {}, masks: [], release: () => {} };
    let root: string;
    try {
      root = realpathSync(givenRoot);
    } catch (err) {
      throw new RunnerError("not_found", `The work folder is not there (${errno(err) || "error"})`);
    }
    const values = await this.values(agent);
    if (signal?.aborted) throw new RunnerError("canceled", "Canceled");
    const env: Record<string, string> = {};
    const wanted: { name: string; path: string; rel: string; value: string }[] = [];
    const reject = (w: { name: string; rel: string }, why: string) =>
      new RunnerError(
        "not_allowed",
        `The secret ${w.name} goes to ${w.rel}, ${why}; move it away or change the secret's target`,
      );
    for (const v of values) {
      // Browser secrets never enter shell env; they only type into their bound origin.
      if (v.browser) continue;
      if (v.target === "env") {
        if (!reservedSecretName(v.name)) env[v.name] = v.value;
        continue;
      }
      const rel = v.target.slice("file:".length);
      const path = join(root, rel);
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

  private note(f: OwnFile, what: string, once: string) {
    const key = `${once}\0${f.rel}`;
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.log(
      `the file of the secret ${maskSecrets(f.name, f.masks)} at ${maskSecrets(f.rel, f.masks)} ${what}`,
    );
  }

  /** Node lacks unlinkat; verify identity first and retry transient failures later. */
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

  private retryRemovals() {
    for (const [path, f] of [...this.toRemove]) if (!this.materialized.has(path)) this.removeOwn(path, f);
  }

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

/** Covers raw, JSON-escaped, and CRLF forms; other encodings (e.g. base64) stay out. */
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
  labels: PreparedLabel[];
}

function hasTextBoundaryOverlap(candidate: string, form: string): boolean {
  const max = Math.min(candidate.length, form.length);
  for (let len = 1; len <= max; len++) {
    if (form.startsWith(candidate.slice(-len)) || form.endsWith(candidate.slice(0, len))) return true;
  }
  return false;
}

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
    // Reject labels that collide or overlap with any secret (prevents synthesis).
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

  // Deduplicate in arrival order to keep first-seen label tie-breaking.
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

  // Past safeEnd, no form or label can still be a partial prefix.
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

export function maskSecrets(text: string, masks: [string, string][]): string {
  const prepared = compiledTextMasks(masks);
  return prepared.forms.length ? scan(text, prepared, true).out : text;
}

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

export class StreamMasker {
  private held = "";
  private source: [string, string][] | null = null;
  private prepared: CompiledMasks = EMPTY_COMPILED;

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
    // Skip 0x25 if it is an edge byte; scan diverse BMP high bytes to avoid exhaustion.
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
      // Retain all creds sharing raw bytes (e.g. UTF-8 "AB" == UTF-16LE "\u4241").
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
      // Allow label containment only for same-credential, same-encoding self-references.
      const genuineSameEncodingSelfRef = other.sources.every(
        (src) =>
          sameTextEncoding(encoding, src.encoding, src.textForm) &&
          labelForms.some((lf) => lf.includes(src.textForm)),
      );
      if (!genuineSameEncodingSelfRef && bytesContain(candidateBytes, other.formBytes)) {
        return true;
      }
      // Exempt only pure-0x00 overlaps between opposite UTF-16 endiannesses of one cred.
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

export function maskBytes(data: Uint8Array, masks: [string, string][]): Buffer {
  const compiled = compiledByteForms(masks);
  if (!compiled.forms.length) return Buffer.from(data);
  const { out, changed } = scan(latin1(data), compiled, true);
  return changed ? Buffer.from(out, "latin1") : Buffer.from(data);
}

export function maxSecretFormBytes(masks: [string, string][]): number {
  return compiledByteForms(masks).maxLen;
}

/** When sourceTruncated is true, hold trailing bytes that could start a secret. */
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

export interface BrowserMasker {
  text(text: string): string;
  url(url: string): string;
}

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

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => /^[A-Za-z0-9_-]{1,64}$/.test(n));
  } catch {
    return [];
  }
}
