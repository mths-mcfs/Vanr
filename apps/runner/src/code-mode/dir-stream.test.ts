import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoundedDirTruncatedError,
  BoundedDirUnavailableError,
  boundedDirBackend,
  openBoundedDir,
  openBoundedDirSync,
  withBunLibcUnavailableForTests,
} from "./dir-stream";

const root = mkdtempSync(join(tmpdir(), "dir-stream-win32-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function dirWith(name: string, files: string[]): string {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  for (const f of files) writeFileSync(join(d, f), "x");
  return d;
}

describe("bounded dir stream on win32", () => {
  test("Bun on win32 reports unavailable while Node 22+ reports the incremental win32-opendir backend", () => {
    expect(boundedDirBackend("win32", "bun")).toBe("unavailable");
    expect(boundedDirBackend("win32", "node")).toBe("win32-opendir");
  });

  test("Bun on win32 fails closed with EOPNOTSUPP for both sync and async open", async () => {
    const d = dirWith("bun-closed", ["a"]);
    for (const runtime of ["bun"] as const) {
      let syncErr: unknown;
      try {
        openBoundedDirSync(d, { platform: "win32", runtime });
      } catch (err) {
        syncErr = err;
      }
      expect(syncErr).toBeInstanceOf(BoundedDirUnavailableError);
      expect((syncErr as NodeJS.ErrnoException).code).toBe("EOPNOTSUPP");

      let asyncErr: unknown;
      try {
        await openBoundedDir(d, { platform: "win32", runtime });
      } catch (err) {
        asyncErr = err;
      }
      expect(asyncErr).toBeInstanceOf(BoundedDirUnavailableError);
      expect((asyncErr as NodeJS.ErrnoException).code).toBe("EOPNOTSUPP");
    }
  });

  test("Node win32 sync handle enforces maxEntries and propagates truncation explicitly", () => {
    const d = dirWith("capped-sync", ["a", "b", "c", "d", "e", "f"]);
    const h = openBoundedDirSync(d, { platform: "win32", runtime: "node", maxEntries: 3 });
    const names: string[] = [];
    let err: unknown;
    try {
      while (true) {
        const e = h.readSync();
        if (e === null) break;
        names.push(e.name);
      }
    } catch (e) {
      err = e;
    } finally {
      h.closeSync();
      h.closeSync();
    }
    expect(names.length).toBe(3);
    expect(err).toBeInstanceOf(BoundedDirTruncatedError);
    expect(h.truncated).toBe(true);
    expect(() => h.readSync()).toThrow();
  });

  test("Node win32 async handle enforces maxEntries through fs.promises.opendir with bounded bufferSize and propagates truncation", async () => {
    const d = dirWith("capped-async", ["a", "b", "c", "d", "e"]);
    let calls = 0;
    const h = await openBoundedDir(d, {
      platform: "win32",
      runtime: "node",
      maxEntries: 2,
      deps: {
        opendir: ((path: string, opts: { bufferSize?: number }) => {
          calls++;
          expect(opts.bufferSize).toBe(32);
          return import("node:fs/promises").then((fsp) => fsp.opendir(path, opts));
        }) as unknown as typeof import("node:fs/promises").opendir,
      },
    });
    const names: string[] = [];
    let err: unknown;
    try {
      while (true) {
        const e = await h.read();
        if (e === null) break;
        names.push(e.name);
      }
    } catch (e) {
      err = e;
    } finally {
      await h.close();
    }
    expect(calls).toBe(1);
    expect(names.length).toBe(2);
    expect(err).toBeInstanceOf(BoundedDirTruncatedError);
    expect(h.truncated).toBe(true);
  });

  test("preserves symlink metadata instead of hiding forbidden entries, and bounds returned name bytes", async () => {
    const d = dirWith("filter", ["ok.txt"]);
    symlinkSync("ok.txt", join(d, "link.txt"));
    const sync = openBoundedDirSync(d, { platform: "win32", runtime: "node", maxEntries: 20 });
    const syncEntries: { name: string; link: boolean }[] = [];
    try {
      while (true) {
        const ent = sync.readSync();
        if (ent === null) break;
        syncEntries.push({ name: ent.name, link: ent.isSymbolicLink() });
      }
    } finally {
      sync.closeSync();
    }
    expect(syncEntries.find((e) => e.name === "link.txt")?.link).toBe(true);
    expect(syncEntries.find((e) => e.name === "ok.txt")?.link).toBe(false);

    const fakeEntries = [
      { name: ".", isSymbolicLink: () => false },
      { name: "..", isSymbolicLink: () => false },
      { name: "../escape", isSymbolicLink: () => false },
      { name: "sub/file", isSymbolicLink: () => false },
      { name: "link", isSymbolicLink: () => true },
      { name: "aaaa", isSymbolicLink: () => false },
      { name: "bbbb", isSymbolicLink: () => false },
      { name: "cc", isSymbolicLink: () => false },
    ];
    let closed = false;
    const fakeDir = {
      async read() {
        return fakeEntries.shift() ?? null;
      },
      async close() {
        closed = true;
      },
    };
    const h = await openBoundedDir("ignored", {
      platform: "win32",
      runtime: "node",
      maxEntries: 100,
      maxNameBytes: 5,
      deps: {
        opendir: (async () => fakeDir as never) as unknown as typeof import("node:fs/promises").opendir,
      },
    });
    const got: { name: string; link: boolean }[] = [];
    let err: unknown;
    try {
      while (true) {
        const e = await h.read();
        if (e === null) break;
        got.push({ name: e.name, link: e.isSymbolicLink() });
      }
    } catch (e) {
      err = e;
    } finally {
      await h.close();
    }
    expect(got).toEqual([{ name: "link", link: true }]);
    expect(err).toBeInstanceOf(BoundedDirTruncatedError);
    expect(h.truncated).toBe(true);
    expect(closed).toBe(true);
  });

  test("POSIX Bun still fails closed with EOPNOTSUPP when libc FFI is unavailable", async () => {
    const d = dirWith("posix-closed", ["x"]);
    await withBunLibcUnavailableForTests(async () => {
      let err: unknown;
      try {
        openBoundedDirSync(d);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(BoundedDirUnavailableError);
      expect((err as NodeJS.ErrnoException).code).toBe("EOPNOTSUPP");
    });
  });
});
