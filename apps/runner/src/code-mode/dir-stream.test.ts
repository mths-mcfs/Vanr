import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
  test("reports the win32-opendir backend even under Bun", () => {
    expect(boundedDirBackend("win32")).toBe("win32-opendir");
  });

  test("sync handle enforces maxEntries and marks truncation instead of materializing everything", () => {
    const d = dirWith("capped-sync", ["a", "b", "c", "d", "e", "f"]);
    const h = openBoundedDirSync(d, { platform: "win32", maxEntries: 3 });
    const names: string[] = [];
    try {
      while (true) {
        const e = h.readSync();
        if (e === null) break;
        names.push(e.name);
      }
    } finally {
      h.closeSync();
      h.closeSync();
    }
    expect(names.length).toBe(3);
    expect(h.truncated).toBe(true);
    expect(() => h.readSync()).toThrow();
  });

  test("async handle enforces maxEntries through fs.promises.opendir with bounded bufferSize", async () => {
    const d = dirWith("capped-async", ["a", "b", "c", "d", "e"]);
    let calls = 0;
    const h = await openBoundedDir(d, {
      platform: "win32",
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
    try {
      while (true) {
        const e = await h.read();
        if (e === null) break;
        names.push(e.name);
      }
    } finally {
      await h.close();
    }
    expect(calls).toBe(1);
    expect(names.length).toBe(2);
    expect(h.truncated).toBe(true);
  });

  test("rejects symlinks and traversal names, and bounds returned name bytes", async () => {
    const d = dirWith("filter", ["ok.txt"]);
    symlinkSync("ok.txt", join(d, "link.txt"));
    const sync = openBoundedDirSync(d, { platform: "win32", maxEntries: 20 });
    const syncNames: string[] = [];
    try {
      while (true) {
        const e = sync.readSync();
        if (e === null) break;
        syncNames.push(e.name);
      }
    } finally {
      sync.closeSync();
    }
    expect(syncNames).toEqual(["ok.txt"]);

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
      maxEntries: 100,
      maxNameBytes: 5,
      deps: {
        opendir: (async () => fakeDir as never) as unknown as typeof import("node:fs/promises").opendir,
      },
    });
    const got: string[] = [];
    try {
      while (true) {
        const e = await h.read();
        if (e === null) break;
        got.push(e.name);
      }
    } finally {
      await h.close();
    }
    expect(got).toEqual(["aaaa"]);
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
