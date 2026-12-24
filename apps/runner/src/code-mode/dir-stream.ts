// Truly incremental, bounded directory enumeration across both Bun and Node.js.
// On Bun 1.4.x, `node:fs`'s `Dir.read()`/`Dir.readSync()` eagerly materialize the entire directory via
// `fs.readdir()`/`fs.readdirSync()` on first read. On verified POSIX ABIs (Linux x64/arm64 and macOS
// arm64/x64), when running under Bun we call libc `opendir`/`readdir`/`closedir` directly via a
// dynamically loaded `bun:ffi` binding (invisible to `bun build --target=node` so the standalone
// bundle remains 100% compatible with Node.js). On Node.js, we use `fs.opendir`/`fs.opendirSync`
// with an explicit small `bufferSize` (32) so libuv reads incrementally. On Windows, Node 22+ uses
// `fs.promises.opendir` incrementally (bounded per call with entry/name budgets that preserve symlink
// metadata so callers can reject them). Bun on Windows has no POSIX libc FFI and its `Dir` is eager,
// so both sync and async enumeration fail closed with `BoundedDirUnavailableError`. On POSIX Bun, if
// the bounded libc backend is unavailable (unsupported ABI or dlopen failure), we also fail closed
// instead of falling back to Bun's eager `Dir`.

import { type Dir, type Dirent, opendirSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { createRequire } from "node:module";

const NODE_OPENDIR_BUFFER_SIZE = 32;
const DT_LNK = 10;
export const WIN32_DIR_MAX_ENTRIES = 100_000;
export const WIN32_DIR_MAX_NAME_BYTES = 4 * 1024 * 1024;

export interface BoundedDirEntry {
  readonly name: string;
  isSymbolicLink(): boolean;
}

export interface BoundedDirHandle {
  readonly truncated?: boolean;
  readSync(): BoundedDirEntry | null;
  read(): Promise<BoundedDirEntry | null>;
  closeSync(): void;
  close(): Promise<void>;
}

export type BoundedDirBackend = "bun-libc" | "node-opendir" | "win32-opendir" | "unavailable";
export type BoundedDirRuntime = "bun" | "node";

export interface Win32DirDeps {
  opendirSync?: typeof opendirSync;
  opendir?: typeof opendir;
}

export interface BoundedDirOptions {
  /** Injectable platform so the Windows path is testable on Linux. */
  platform?: NodeJS.Platform;
  /** Injectable runtime so Node win32 can be tested under Bun and vice versa. */
  runtime?: BoundedDirRuntime;
  /** Maximum raw entries read from the directory (defaults to WIN32_DIR_MAX_ENTRIES). */
  maxEntries?: number;
  /** Maximum total UTF-8 bytes of returned names (defaults to WIN32_DIR_MAX_NAME_BYTES). */
  maxNameBytes?: number;
  deps?: Win32DirDeps;
}

export class BoundedDirUnavailableError extends Error {
  readonly code = "EOPNOTSUPP" as const;

  constructor(
    message = `Bounded directory enumeration is unavailable on Bun (${process.platform}/${process.arch}): libc opendir/readdir could not be loaded. Run the standalone runner under Node.js or a supported POSIX ABI.`,
  ) {
    super(message);
    this.name = "BoundedDirUnavailableError";
  }
}

export class BoundedDirTruncatedError extends Error {
  readonly code = "ETRUNC" as const;

  constructor(message = "Bounded directory enumeration exceeded its entry or name budget") {
    super(message);
    this.name = "BoundedDirTruncatedError";
  }
}

interface PosixDirentAbi {
  readonly libs: readonly string[];
  readonly opendirSym: string;
  readonly readdirSym: string;
  readonly errnoSym: string;
  readonly dTypeOffset: number;
  readonly dNameOffset: number;
}

interface BunFfiModule {
  readonly FFIType: { readonly ptr: number; readonly cstring: number; readonly i32: number };
  dlopen(
    path: string,
    symbols: Record<string, { readonly args: readonly number[]; readonly returns: number }>,
  ): {
    readonly symbols: Record<string, (...args: readonly unknown[]) => unknown>;
    close(): void;
  };
  ptr(buf: ArrayBufferView): number;
  toArrayBuffer(pointer: number, byteOffset?: number, byteLength?: number): ArrayBuffer;
  readonly read: {
    u8(pointer: number, byteOffset?: number): number;
  };
  readonly CString: new (pointer: number, byteOffset?: number) => { toString(): string };
}

interface LoadedPosixLibc {
  readonly ffi: BunFfiModule;
  readonly abi: PosixDirentAbi;
  readonly opendir: (pathPtr: number) => number | null;
  readonly readdir: (dirPtr: number) => number | null;
  readonly closedir: (dirPtr: number) => number;
  readonly errnoLocation: () => number;
}

const COMMON_ERRNO_CODES: Readonly<Record<number, string>> = {
  1: "EPERM",
  2: "ENOENT",
  5: "EIO",
  9: "EBADF",
  12: "ENOMEM",
  13: "EACCES",
  20: "ENOTDIR",
  23: "ENFILE",
  24: "EMFILE",
};

function errnoCode(errnum: number): string {
  const common = COMMON_ERRNO_CODES[errnum];
  if (common) return common;
  if (process.platform === "darwin") {
    if (errnum === 62) return "ELOOP";
    if (errnum === 63) return "ENAMETOOLONG";
  } else if (process.platform === "linux") {
    if (errnum === 40) return "ELOOP";
    if (errnum === 36) return "ENAMETOOLONG";
  }
  return `ERRNO_${errnum}`;
}

function posixAbiForHost(): PosixDirentAbi | null {
  if (process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")) {
    return {
      libs: [
        "libc.so.6",
        process.arch === "arm64" ? "libc.musl-aarch64.so.1" : "libc.musl-x86_64.so.1",
        "libc.so",
      ],
      opendirSym: "opendir",
      readdirSym: "readdir",
      errnoSym: "__errno_location",
      dTypeOffset: 18,
      dNameOffset: 19,
    };
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    return {
      libs: ["/usr/lib/libSystem.B.dylib"],
      opendirSym: "opendir",
      readdirSym: "readdir",
      errnoSym: "__error",
      dTypeOffset: 20,
      dNameOffset: 21,
    };
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    return {
      libs: ["/usr/lib/libSystem.B.dylib"],
      opendirSym: "opendir$INODE64",
      readdirSym: "readdir$INODE64",
      errnoSym: "__error",
      dTypeOffset: 20,
      dNameOffset: 21,
    };
  }
  return null;
}

let cachedLibc: LoadedPosixLibc | null | undefined;
let forceBunLibcUnavailableForTests = false;

function isBunRuntime(): boolean {
  return (
    typeof (globalThis as { Bun?: unknown }).Bun !== "undefined" ||
    typeof (process.versions as { bun?: unknown }).bun === "string"
  );
}

/** Test-only helper to simulate libc FFI unavailability on Bun and guarantee restoration. */
export async function withBunLibcUnavailableForTests<T>(fn: () => T | Promise<T>): Promise<T> {
  const prev = forceBunLibcUnavailableForTests;
  forceBunLibcUnavailableForTests = true;
  try {
    return await fn();
  } finally {
    forceBunLibcUnavailableForTests = prev;
  }
}

function loadBunPosixLibc(): LoadedPosixLibc | null {
  if (forceBunLibcUnavailableForTests) return null;
  if (cachedLibc !== undefined) return cachedLibc;
  if (!isBunRuntime()) {
    cachedLibc = null;
    return null;
  }
  const abi = posixAbiForHost();
  if (!abi) {
    cachedLibc = null;
    return null;
  }
  let ffi: BunFfiModule;
  try {
    const req = createRequire(import.meta.url);
    // Avoid a static "bun:ffi" literal so `Bun.build({ target: "node" })` never emits a Node-breaking import.
    const spec = ["bun", "ffi"].join(":");
    ffi = req(spec) as BunFfiModule;
  } catch {
    cachedLibc = null;
    return null;
  }

  for (const libName of abi.libs) {
    try {
      const lib = ffi.dlopen(libName, {
        [abi.opendirSym]: { args: [ffi.FFIType.cstring], returns: ffi.FFIType.ptr },
        [abi.readdirSym]: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.ptr },
        closedir: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.i32 },
        [abi.errnoSym]: { args: [], returns: ffi.FFIType.ptr },
      });
      const opendirFn = lib.symbols[abi.opendirSym];
      const readdirFn = lib.symbols[abi.readdirSym];
      const closedirFn = lib.symbols.closedir;
      const errnoFn = lib.symbols[abi.errnoSym];
      if (!opendirFn || !readdirFn || !closedirFn || !errnoFn) {
        lib.close();
        continue;
      }
      cachedLibc = {
        ffi,
        abi,
        opendir: (pathPtr) => (opendirFn(pathPtr) as number | null) ?? null,
        readdir: (dirPtr) => (readdirFn(dirPtr) as number | null) ?? null,
        closedir: (dirPtr) => Number(closedirFn(dirPtr)),
        errnoLocation: () => Number(errnoFn()),
      };
      return cachedLibc;
    } catch {
      // Try next libc candidate.
    }
  }
  cachedLibc = null;
  return null;
}

function makeErrnoError(syscall: string, path: string, errnum: number): NodeJS.ErrnoException {
  const code = errnoCode(errnum);
  const err = new Error(`${code}: ${syscall} '${path}' (errno ${errnum})`) as NodeJS.ErrnoException;
  err.code = code;
  err.errno = -errnum;
  err.syscall = syscall;
  err.path = path;
  return err;
}

class LibcBoundedDirHandle implements BoundedDirHandle {
  #dirPtr: number | null;
  readonly #libc: LoadedPosixLibc;
  readonly #path: string;
  #errnoPtr = 0;
  #errnoView: Int32Array | null = null;

  constructor(libc: LoadedPosixLibc, path: string, dirPtr: number) {
    this.#libc = libc;
    this.#path = path;
    this.#dirPtr = dirPtr;
  }

  #getErrnoView(): Int32Array {
    const p = this.#libc.errnoLocation();
    if (p !== this.#errnoPtr || !this.#errnoView) {
      this.#errnoPtr = p;
      this.#errnoView = new Int32Array(this.#libc.ffi.toArrayBuffer(p, 0, 4));
    }
    return this.#errnoView;
  }

  readSync(): BoundedDirEntry | null {
    const dirPtr = this.#dirPtr;
    if (dirPtr === null) {
      const err = new Error("Directory handle was closed") as NodeJS.ErrnoException;
      err.code = "ERR_DIR_CLOSED";
      throw err;
    }
    const { ffi, abi } = this.#libc;
    const errnoView = this.#getErrnoView();
    while (true) {
      errnoView[0] = 0;
      const entPtr = this.#libc.readdir(dirPtr);
      if (!entPtr) {
        const errnum = errnoView[0] ?? 0;
        if (errnum !== 0) {
          throw makeErrnoError("readdir", this.#path, errnum);
        }
        return null;
      }
      const name = new ffi.CString(entPtr, abi.dNameOffset).toString();
      if (name === "." || name === "..") continue;
      const dType = ffi.read.u8(entPtr, abi.dTypeOffset);
      return {
        name,
        isSymbolicLink: () => dType === DT_LNK,
      };
    }
  }

  async read(): Promise<BoundedDirEntry | null> {
    return this.readSync();
  }

  closeSync(): void {
    const dirPtr = this.#dirPtr;
    if (dirPtr === null) return;
    this.#dirPtr = null;
    this.#libc.closedir(dirPtr);
  }

  async close(): Promise<void> {
    this.closeSync();
  }
}

class NodeBoundedDirHandle implements BoundedDirHandle {
  #dir: Dir | null;

  constructor(dir: Dir) {
    this.#dir = dir;
  }

  #wrap(ent: Dirent | null): BoundedDirEntry | null {
    if (ent === null) return null;
    const name = String(ent.name);
    return {
      name,
      isSymbolicLink: () => ent.isSymbolicLink(),
    };
  }

  readSync(): BoundedDirEntry | null {
    if (!this.#dir) {
      const err = new Error("Directory handle was closed") as NodeJS.ErrnoException;
      err.code = "ERR_DIR_CLOSED";
      throw err;
    }
    return this.#wrap(this.#dir.readSync());
  }

  async read(): Promise<BoundedDirEntry | null> {
    if (!this.#dir) {
      const err = new Error("Directory handle was closed") as NodeJS.ErrnoException;
      err.code = "ERR_DIR_CLOSED";
      throw err;
    }
    return this.#wrap(await this.#dir.read());
  }

  closeSync(): void {
    const dir = this.#dir;
    if (!dir) return;
    this.#dir = null;
    dir.closeSync();
  }

  async close(): Promise<void> {
    const dir = this.#dir;
    if (!dir) return;
    this.#dir = null;
    await dir.close();
  }
}

/** Budget shared by the Windows handle: bounded raw entries and returned-name bytes. */
class Win32DirBudget {
  #seen = 0;
  #bytes = 0;
  truncated = false;

  constructor(
    readonly maxEntries: number,
    readonly maxNameBytes: number,
  ) {}

  accept(ent: Pick<Dirent, "name" | "isSymbolicLink">): BoundedDirEntry | "skip" {
    if (this.#seen >= this.maxEntries) {
      this.truncated = true;
      throw new BoundedDirTruncatedError(
        `Directory listing exceeded the maximum of ${this.maxEntries} entries`,
      );
    }
    this.#seen++;
    const name = String(ent.name);
    if (
      !name ||
      name === "." ||
      name === ".." ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("\0")
    )
      return "skip";
    const size = Buffer.byteLength(name, "utf8");
    if (this.#bytes + size > this.maxNameBytes) {
      this.truncated = true;
      throw new BoundedDirTruncatedError(
        `Directory listing exceeded the maximum of ${this.maxNameBytes} name bytes`,
      );
    }
    this.#bytes += size;
    const isSymbolicLink = ent.isSymbolicLink();
    return { name, isSymbolicLink: () => isSymbolicLink };
  }
}

class Win32BoundedDirHandle implements BoundedDirHandle {
  #dir: Dir | null;
  readonly #budget: Win32DirBudget;

  constructor(dir: Dir, budget: Win32DirBudget) {
    this.#dir = dir;
    this.#budget = budget;
  }

  get truncated(): boolean {
    return this.#budget.truncated;
  }

  #closed(): never {
    const err = new Error("Directory handle was closed") as NodeJS.ErrnoException;
    err.code = "ERR_DIR_CLOSED";
    throw err;
  }

  readSync(): BoundedDirEntry | null {
    const dir = this.#dir;
    if (!dir) this.#closed();
    if (this.#budget.truncated) throw new BoundedDirTruncatedError();
    while (true) {
      const ent = dir.readSync();
      if (ent === null) return null;
      const verdict = this.#budget.accept(ent);
      if (verdict === "skip") continue;
      return verdict;
    }
  }

  async read(): Promise<BoundedDirEntry | null> {
    const dir = this.#dir;
    if (!dir) this.#closed();
    if (this.#budget.truncated) throw new BoundedDirTruncatedError();
    while (true) {
      const ent = await dir.read();
      if (ent === null) return null;
      const verdict = this.#budget.accept(ent);
      if (verdict === "skip") continue;
      return verdict;
    }
  }

  closeSync(): void {
    const dir = this.#dir;
    if (!dir) return;
    this.#dir = null;
    dir.closeSync();
  }

  async close(): Promise<void> {
    const dir = this.#dir;
    if (!dir) return;
    this.#dir = null;
    await dir.close();
  }
}

function openWithLibc(libc: LoadedPosixLibc, path: string): LibcBoundedDirHandle {
  if (path.includes("\0")) {
    throw new TypeError("The path argument must not contain NUL bytes");
  }
  const pathBuf = Buffer.from(`${path}\0`, "utf8");
  const errnoPtr = libc.errnoLocation();
  const errnoView = new Int32Array(libc.ffi.toArrayBuffer(errnoPtr, 0, 4));
  errnoView[0] = 0;
  const dirPtr = libc.opendir(libc.ffi.ptr(pathBuf));
  if (!dirPtr) {
    const errnum = errnoView[0] ?? 0;
    throw makeErrnoError("opendir", path, errnum || 2);
  }
  return new LibcBoundedDirHandle(libc, path, dirPtr);
}

const positiveOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isSafeInteger(value) && value >= 1 ? value : fallback;

function win32Budget(opts: BoundedDirOptions): Win32DirBudget {
  return new Win32DirBudget(
    positiveOr(opts.maxEntries, WIN32_DIR_MAX_ENTRIES),
    positiveOr(opts.maxNameBytes, WIN32_DIR_MAX_NAME_BYTES),
  );
}

function runtimeOf(opts: BoundedDirOptions): BoundedDirRuntime {
  return opts.runtime ?? (isBunRuntime() ? "bun" : "node");
}

function bunOnWindowsUnavailable(): BoundedDirUnavailableError {
  return new BoundedDirUnavailableError(
    "Bounded directory enumeration is unavailable on Bun/win32: Bun reads directories eagerly and has no POSIX libc FFI. Run vanr-runner under Node.js 22+ on Windows, or inside WSL2 (Linux).",
  );
}

/** Reports which incremental directory enumeration backend is active in the current runtime. */
export function boundedDirBackend(
  platform: NodeJS.Platform = process.platform,
  runtime: BoundedDirRuntime = isBunRuntime() ? "bun" : "node",
): BoundedDirBackend {
  if (platform === "win32") return runtime === "bun" ? "unavailable" : "win32-opendir";
  if (runtime === "bun") return loadBunPosixLibc() ? "bun-libc" : "unavailable";
  return "node-opendir";
}

/**
 * Opens a directory handle that reads entries incrementally without materializing the full directory.
 * Fails closed with `BoundedDirUnavailableError` (`EOPNOTSUPP`) when Bun's eager `Dir` or missing
 * libc FFI would be used instead of a bounded incremental backend.
 */
export function openBoundedDirSync(path: string, opts: BoundedDirOptions = {}): BoundedDirHandle {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    if (runtimeOf(opts) === "bun") throw bunOnWindowsUnavailable();
    const dir = (opts.deps?.opendirSync ?? opendirSync)(path, {
      bufferSize: NODE_OPENDIR_BUFFER_SIZE,
    });
    return new Win32BoundedDirHandle(dir, win32Budget(opts));
  }
  if (isBunRuntime()) {
    const libc = loadBunPosixLibc();
    if (!libc) throw new BoundedDirUnavailableError();
    return openWithLibc(libc, path);
  }
  return new NodeBoundedDirHandle(opendirSync(path, { bufferSize: NODE_OPENDIR_BUFFER_SIZE }));
}

/**
 * Async counterpart of `openBoundedDirSync` using incremental libc `readdir` on Bun (failing closed
 * if unavailable), `fs.promises.opendir` on Node 22+ Windows (failing closed on Bun/win32), or libuv
 * `bufferSize: 32` on POSIX Node.
 */
export async function openBoundedDir(path: string, opts: BoundedDirOptions = {}): Promise<BoundedDirHandle> {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    if (runtimeOf(opts) === "bun") throw bunOnWindowsUnavailable();
    const dir = await (opts.deps?.opendir ?? opendir)(path, {
      bufferSize: NODE_OPENDIR_BUFFER_SIZE,
    });
    return new Win32BoundedDirHandle(dir, win32Budget(opts));
  }
  if (isBunRuntime()) {
    const libc = loadBunPosixLibc();
    if (!libc) throw new BoundedDirUnavailableError();
    return openWithLibc(libc, path);
  }
  return new NodeBoundedDirHandle(await opendir(path, { bufferSize: NODE_OPENDIR_BUFFER_SIZE }));
}
