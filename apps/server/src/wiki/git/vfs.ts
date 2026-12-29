import { HttpError } from "../../http";

const enc = new TextEncoder();

function fsError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

interface StatLike {
  type: "file" | "dir";
  mode: number;
  size: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  uid: number;
  gid: number;
  dev: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

function makeStat(type: "file" | "dir", size: number, ino: number, mtimeMs: number): StatLike {
  return {
    type,
    mode: type === "dir" ? 0o40755 : 0o100644,
    size,
    ino,
    mtimeMs,
    ctimeMs: mtimeMs,
    uid: 1,
    gid: 1,
    dev: 1,
    isFile: () => type === "file",
    isDirectory: () => type === "dir",
    isSymbolicLink: () => false,
  };
}

export function createMemoryGitFs(maxTotalBytes: number, maxEntries = 10_000) {
  const dirs = new Set<string>(["/"]);
  const files = new Map<string, { data: Uint8Array; ino: number; mtimeMs: number }>();
  let totalBytes = 0;
  let nextIno = 1;

  const norm = (raw: string): string => {
    if (raw.includes("\0") || raw.includes("\\")) throw fsError("EINVAL", "Invalid path");
    const parts = raw.split("/");
    const stack: string[] = [];
    for (const p of parts) {
      if (!p || p === ".") continue;
      if (p === "..") {
        if (stack.length === 0) throw fsError("EACCES", "Path traversal denied");
        stack.pop();
      } else {
        stack.push(p);
      }
    }
    return `/${stack.join("/")}`;
  };

  const parentOf = (p: string): string => {
    const idx = p.lastIndexOf("/");
    return idx <= 0 ? "/" : p.slice(0, idx);
  };

  const ensureParentDir = (p: string) => {
    const parent = parentOf(p);
    if (!dirs.has(parent)) throw fsError("ENOENT", `No such directory: ${parent}`);
  };

  const toBytes = (data: Uint8Array | string): Uint8Array =>
    typeof data === "string" ? enc.encode(data) : new Uint8Array(data);

  return {
    totalBytes: () => totalBytes,
    promises: {
      async readFile(path: string, opts?: string | { encoding?: string }) {
        const p = norm(path);
        const entry = files.get(p);
        if (!entry) throw fsError("ENOENT", `ENOENT: ${p}`);
        const encoding = typeof opts === "string" ? opts : opts?.encoding;
        if (encoding === "utf8" || encoding === "utf-8") {
          return Buffer.from(entry.data).toString("utf8");
        }
        return new Uint8Array(entry.data);
      },
      async writeFile(path: string, data: Uint8Array | string) {
        const p = norm(path);
        ensureParentDir(p);
        if (dirs.has(p)) throw fsError("EISDIR", `EISDIR: ${p}`);
        const bytes = toBytes(data);
        const prev = files.get(p);
        const prevSize = prev?.data.byteLength ?? 0;
        const nextTotal = totalBytes - prevSize + bytes.byteLength;
        if (nextTotal > maxTotalBytes) {
          throw new HttpError(413, "wiki.git.too_large", "Repository exceeds memory cap", {
            maxBytes: maxTotalBytes,
          });
        }
        if (!prev && files.size + dirs.size >= maxEntries) {
          throw new HttpError(413, "wiki.git.too_many_files", "Repository exceeds entry cap", {
            maxEntries,
          });
        }
        totalBytes = nextTotal;
        files.set(p, { data: bytes, ino: prev?.ino ?? ++nextIno, mtimeMs: Date.now() });
      },
      async unlink(path: string) {
        const p = norm(path);
        const prev = files.get(p);
        if (!prev) throw fsError("ENOENT", `ENOENT: ${p}`);
        totalBytes -= prev.data.byteLength;
        files.delete(p);
      },
      async readdir(path: string) {
        const p = norm(path);
        if (!dirs.has(p)) throw fsError("ENOENT", `ENOENT: ${p}`);
        const prefix = p === "/" ? "/" : `${p}/`;
        const names = new Set<string>();
        for (const d of dirs) {
          if (d !== p && d.startsWith(prefix)) {
            const rest = d.slice(prefix.length);
            if (!rest.includes("/")) names.add(rest);
          }
        }
        for (const f of files.keys()) {
          if (f.startsWith(prefix)) {
            const rest = f.slice(prefix.length);
            if (!rest.includes("/")) names.add(rest);
          }
        }
        return [...names].sort();
      },
      async mkdir(path: string, opts?: { recursive?: boolean }) {
        const p = norm(path);
        if (files.has(p)) throw fsError("EEXIST", `EEXIST: ${p}`);
        if (dirs.has(p)) {
          if (opts?.recursive) return;
          throw fsError("EEXIST", `EEXIST: ${p}`);
        }
        if (opts?.recursive) {
          const parts = p.split("/").filter(Boolean);
          let cur = "";
          for (const part of parts) {
            cur += `/${part}`;
            if (files.has(cur)) throw fsError("EEXIST", `EEXIST: ${cur}`);
            dirs.add(cur);
          }
          return;
        }
        ensureParentDir(p);
        dirs.add(p);
      },
      async rmdir(path: string) {
        const p = norm(path);
        if (!dirs.has(p) || p === "/") throw fsError("ENOENT", `ENOENT: ${p}`);
        const prefix = `${p}/`;
        for (const d of dirs) if (d.startsWith(prefix)) throw fsError("ENOTEMPTY", `ENOTEMPTY: ${p}`);
        for (const f of files.keys()) if (f.startsWith(prefix)) throw fsError("ENOTEMPTY", `ENOTEMPTY: ${p}`);
        dirs.delete(p);
      },
      async stat(path: string) {
        const p = norm(path);
        const f = files.get(p);
        if (f) return makeStat("file", f.data.byteLength, f.ino, f.mtimeMs);
        if (dirs.has(p)) return makeStat("dir", 0, 1, Date.now());
        throw fsError("ENOENT", `ENOENT: ${p}`);
      },
      async lstat(path: string) {
        return this.stat(path);
      },
      async readlink(path: string) {
        throw fsError("EINVAL", `Symlinks are not supported: ${path}`);
      },
      async symlink(_target: string, _path: string) {
        throw fsError("EPERM", "Symlinks are forbidden in Wiki Git sync");
      },
      async chmod() {},
    },
  };
}
