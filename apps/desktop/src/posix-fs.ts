// POSIX dirfd-relative filesystem syscalls and Linux subreaper control via Bun FFI.
// Provides kernel-anchored `openat`, `mkdirat`, `renameat`, and `unlinkat` relative to an
// already-verified directory descriptor so private config reads and atomic writes never resolve
// mutable ancestor pathnames through `AT_FDCWD`.
import { dlopen, FFIType, read } from "bun:ffi";
import { constants as osConstants } from "node:os";

const LINUX_O_CLOEXEC = 0x80000;
const DARWIN_O_CLOEXEC = 0x1000000;
const LINUX_PR_SET_CHILD_SUBREAPER = 36;

export const POSIX_ERRNO = {
  ENOENT: osConstants.errno.ENOENT ?? 2,
  EACCES: osConstants.errno.EACCES ?? 13,
  EEXIST: osConstants.errno.EEXIST ?? 17,
  ENOTDIR: osConstants.errno.ENOTDIR ?? 20,
  EISDIR: osConstants.errno.EISDIR ?? 21,
  EINVAL: osConstants.errno.EINVAL ?? 22,
  ELOOP: osConstants.errno.ELOOP ?? 40,
} as const;

export interface PosixDirOps {
  readonly cloexecFlag: number;
  /**
   * True when 4-argument `openat(dirfd, name, flags, mode)` passes `mode` in a register matching
   * our non-variadic FFI signature (Linux x64/arm64 and macOS x64). On macOS arm64, C variadic
   * `mode` is passed on the stack, so callers use `O_CREAT` fallback while keeping `openat` for
   * 3-arg non-create opens and `mkdirat`/`renameat`/`unlinkat` (all non-variadic).
   */
  readonly canCreateViaOpenat: boolean;
  openat(dirfd: number, name: string, flags: number, mode?: number): { fd: number; errno: number };
  mkdirat(dirfd: number, name: string, mode: number): { ok: boolean; errno: number };
  renameat(
    oldDirfd: number,
    oldName: string,
    newDirfd: number,
    newName: string,
  ): { ok: boolean; errno: number };
  unlinkat(dirfd: number, name: string, flags?: number): { ok: boolean; errno: number };
  isSymlinkAt(dirfd: number, name: string): boolean;
}

function assertBareName(name: string): Buffer {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    throw new Error(`Invalid dirfd-relative entry name: ${JSON.stringify(name)}`);
  }
  return Buffer.from(`${name}\0`, "utf8");
}

function loadLinuxDirOps(): PosixDirOps | null {
  const candidates = ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"];
  for (const libName of candidates) {
    try {
      const lib = dlopen(libName, {
        openat: {
          args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.u32],
          returns: FFIType.i32,
        },
        mkdirat: {
          args: [FFIType.i32, FFIType.cstring, FFIType.u32],
          returns: FFIType.i32,
        },
        renameat: {
          args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring],
          returns: FFIType.i32,
        },
        unlinkat: {
          args: [FFIType.i32, FFIType.cstring, FFIType.i32],
          returns: FFIType.i32,
        },
        readlinkat: {
          args: [FFIType.i32, FFIType.cstring, FFIType.ptr, FFIType.u64],
          returns: FFIType.i64,
        },
        __errno_location: {
          args: [],
          returns: FFIType.ptr,
        },
      });
      const getErrno = (): number => {
        const p = lib.symbols.__errno_location();
        return p ? read.i32(p, 0) : 0;
      };
      return {
        cloexecFlag: LINUX_O_CLOEXEC,
        canCreateViaOpenat: true,
        openat(dirfd, name, flags, mode = 0) {
          const buf = assertBareName(name);
          const fd = lib.symbols.openat(dirfd, buf, flags, mode);
          return fd < 0 ? { fd, errno: getErrno() } : { fd, errno: 0 };
        },
        mkdirat(dirfd, name, mode) {
          const buf = assertBareName(name);
          const rc = lib.symbols.mkdirat(dirfd, buf, mode);
          return rc < 0 ? { ok: false, errno: getErrno() } : { ok: true, errno: 0 };
        },
        renameat(oldDirfd, oldName, newDirfd, newName) {
          const oldBuf = assertBareName(oldName);
          const newBuf = assertBareName(newName);
          const rc = lib.symbols.renameat(oldDirfd, oldBuf, newDirfd, newBuf);
          return rc < 0 ? { ok: false, errno: getErrno() } : { ok: true, errno: 0 };
        },
        unlinkat(dirfd, name, flags = 0) {
          const buf = assertBareName(name);
          const rc = lib.symbols.unlinkat(dirfd, buf, flags);
          return rc < 0 ? { ok: false, errno: getErrno() } : { ok: true, errno: 0 };
        },
        isSymlinkAt(dirfd, name) {
          const buf = assertBareName(name);
          const scratch = Buffer.allocUnsafe(16);
          const rc = lib.symbols.readlinkat(dirfd, buf, scratch, BigInt(scratch.byteLength));
          return rc >= 0n;
        },
      };
    } catch {
      // Try next libc candidate.
    }
  }
  return null;
}

function loadDarwinDirOps(): PosixDirOps | null {
  try {
    const lib = dlopen("libSystem.B.dylib", {
      openat: {
        args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.u32],
        returns: FFIType.i32,
      },
      mkdirat: {
        args: [FFIType.i32, FFIType.cstring, FFIType.u32],
        returns: FFIType.i32,
      },
      renameat: {
        args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring],
        returns: FFIType.i32,
      },
      unlinkat: {
        args: [FFIType.i32, FFIType.cstring, FFIType.i32],
        returns: FFIType.i32,
      },
      readlinkat: {
        args: [FFIType.i32, FFIType.cstring, FFIType.ptr, FFIType.u64],
        returns: FFIType.i64,
      },
      __error: {
        args: [],
        returns: FFIType.ptr,
      },
    });
    const getErrno = (): number => {
      const p = lib.symbols.__error();
      return p ? read.i32(p, 0) : 0;
    };
    return {
      cloexecFlag: DARWIN_O_CLOEXEC,
      canCreateViaOpenat: process.arch !== "arm64",
      openat(dirfd, name, flags, mode = 0) {
        const buf = assertBareName(name);
        const fd = lib.symbols.openat(dirfd, buf, flags, mode);
        return fd < 0 ? { fd, errno: getErrno() } : { fd, errno: 0 };
      },
      mkdirat(dirfd, name, mode) {
        const buf = assertBareName(name);
        const rc = lib.symbols.mkdirat(dirfd, buf, mode);
        return rc < 0 ? { ok: false, errno: getErrno() } : { ok: true, errno: 0 };
      },
      renameat(oldDirfd, oldName, newDirfd, newName) {
        const oldBuf = assertBareName(oldName);
        const newBuf = assertBareName(newName);
        const rc = lib.symbols.renameat(oldDirfd, oldBuf, newDirfd, newBuf);
        return rc < 0 ? { ok: false, errno: getErrno() } : { ok: true, errno: 0 };
      },
      unlinkat(dirfd, name, flags = 0) {
        const buf = assertBareName(name);
        const rc = lib.symbols.unlinkat(dirfd, buf, flags);
        return rc < 0 ? { ok: false, errno: getErrno() } : { ok: true, errno: 0 };
      },
      isSymlinkAt(dirfd, name) {
        const buf = assertBareName(name);
        const scratch = Buffer.allocUnsafe(16);
        const rc = lib.symbols.readlinkat(dirfd, buf, scratch, BigInt(scratch.byteLength));
        return rc >= 0n;
      },
    };
  } catch {
    return null;
  }
}

let cachedPosixDirOps: PosixDirOps | null | undefined;

/** Returns POSIX dirfd-relative syscall wrappers on Linux/macOS under Bun, or null on Windows/fallback. */
export function getPosixDirOps(): PosixDirOps | null {
  if (cachedPosixDirOps !== undefined) return cachedPosixDirOps;
  if (process.platform === "linux") {
    cachedPosixDirOps = loadLinuxDirOps();
  } else if (process.platform === "darwin") {
    cachedPosixDirOps = loadDarwinDirOps();
  } else {
    cachedPosixDirOps = null;
  }
  return cachedPosixDirOps;
}

/**
 * Enables Linux `PR_SET_CHILD_SUBREAPER` on the calling process so orphaned grandchildren and
 * detached (`setsid`) descendant jobs reparent directly to this process instead of PID 1.
 */
export function enableLinuxChildSubreaper(): boolean {
  if (process.platform !== "linux") return false;
  const candidates = ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"];
  for (const libName of candidates) {
    try {
      const lib = dlopen(libName, {
        prctl: {
          args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
          returns: FFIType.i32,
        },
      });
      return lib.symbols.prctl(LINUX_PR_SET_CHILD_SUBREAPER, 1n, 0n, 0n, 0n) === 0;
    } catch {
      // Try next libc candidate.
    }
  }
  return false;
}
