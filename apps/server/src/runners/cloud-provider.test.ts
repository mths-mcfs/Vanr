import { expect, test } from "bun:test";
import { createReadStream, existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { solidPng } from "../../test/fake-cloud";
import { ToolInputError } from "../runtime/tools";
import {
  APPEND_MAX,
  cursorText,
  E2BProvider,
  type E2BSandbox,
  type E2BSdk,
  e2bNetwork,
  ScreenActionError,
  SHOT_MAX,
  screenCommand,
  screenProblem,
  shellQuote,
} from "./cloud-provider";

// The E2B adapter with a fake SDK in the real one's shape: without the key, the real E2B stays unverified; here we
// prove what the adapter does with what the SDK returns.
function fakeSdk() {
  /** Files of a size and no bytes, read only through the stream. */
  const big = new Map<string, number>();
  const pulled = { bytes: 0 };
  const calls: { fn: string; args: unknown[] }[] = [];
  const files = new Map<string, Uint8Array>();
  // The machine's screen: Xvfb and XFCE answer only after they start in the background.
  const up = { x: false, desk: false };
  const shell: string[] = [];
  const killed: string[] = [];
  /** The background handles, as the SDK keeps them: with its own copy of the output. */
  const handles: { _stdout: string; _stderr: string }[] = [];
  const run = (async (
    cmd: string,
    opts: {
      cwd?: string;
      timeoutMs?: number;
      background?: boolean;
      envs?: Record<string, string>;
      onStdout?: (d: string) => void;
    },
  ) => {
    if (opts.background) {
      const handle = { disconnect: async () => {}, kill: async () => true };
      if (cmd.startsWith("Xvfb") || cmd === "startxfce4") {
        shell.push(`bg ${cmd}`);
        if (cmd.startsWith("Xvfb")) up.x = true;
        if (cmd === "startxfce4") up.desk = opts.envs?.DISPLAY === ":0";
        return { ...handle, wait: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
      }
      // `endless`: prints 1 MB every 5 ms until someone kills it (like `yes`).
      if (cmd === "endless") {
        let alive = true;
        const done = (async () => {
          while (alive) {
            opts.onStdout?.("y\n".repeat(512 * 1024));
            await Bun.sleep(5);
          }
        })();
        return {
          ...handle,
          kill: async () => {
            killed.push(cmd);
            alive = false;
            return true;
          },
          wait: async () => {
            await done;
            throw Object.assign(new Error("killed"), { exitCode: -1, stdout: "", stderr: "" });
          },
        };
      }
      // `flood`: 10 MB in 1 MB chunks; like the SDK, each chunk goes into the handle's own copy before the callback.
      if (cmd === "flood") {
        const h = {
          ...handle,
          _stdout: "",
          _stderr: "",
          wait: async () => {
            for (let i = 0; i < 10; i++) {
              await Bun.sleep(1);
              const d = "z".repeat(1024 * 1024);
              h._stdout += d;
              opts.onStdout?.(d);
            }
            return { exitCode: 0, stdout: h._stdout, stderr: "" };
          },
        };
        handles.push(h);
        return h;
      }
      // `dropped`: the kill fails, then the connection breaks before the command says it ended.
      if (cmd === "dropped") {
        let drop = () => {};
        const broken = new Promise<never>((_, reject) => {
          drop = () => reject(new Error("event stream broke"));
        });
        return {
          ...handle,
          kill: async () => {
            setTimeout(drop, 5);
            throw new Error("kill failed");
          },
          wait: () => broken,
        };
      }
      // `ended-dropped`: the stop works, the handle reads the end event (137), then the stream breaks before
      // `wait()` returns it. `ended-open`: the end event arrived, and the stream stays open.
      if (cmd === "ended-dropped" || cmd === "ended-open") {
        const h: { exitCode?: number } = {};
        let broke = () => {};
        const waited = new Promise<never>((_, reject) => {
          broke = () => reject(new Error("event stream broke"));
        });
        return Object.assign(h, {
          ...handle,
          kill: async () => {
            setTimeout(() => {
              h.exitCode = 137;
              if (cmd === "ended-dropped") broke();
            }, 5);
            return true;
          },
          wait: () => waited,
        });
      }
      // `stuck`: the kill fails and the command never says it ended.
      if (cmd === "stuck")
        return {
          ...handle,
          kill: async () => {
            throw new Error("kill failed");
          },
          wait: () => new Promise<never>(() => {}),
        };
      return { ...handle, wait: () => run(cmd, { ...opts, background: false }) };
    }
    if (cmd.includes("xdpyinfo") || cmd.includes("pgrep")) {
      const ok = cmd.includes("xdpyinfo") ? up.x : up.desk;
      return { exitCode: 0, stdout: ok ? "up\n" : "down\n", stderr: "" };
    }
    if (cmd.includes("scrot")) {
      shell.push(cmd);
      files.set("/tmp/agent-screen.png", solidPng(1280, 800));
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (cmd.startsWith("xdotool") || cmd.startsWith("sleep")) {
      shell.push(cmd);
      if (opts.envs?.DISPLAY !== ":0") throw new Error("no DISPLAY");
      if (cmd.includes(" nokey"))
        throw Object.assign(new Error("exit"), {
          exitCode: 1,
          stdout: "",
          stderr: "(symbol) No such key name 'nokey'",
        });
      if (cmd.includes("getmouselocation"))
        return { exitCode: 0, stdout: "X=5\nY=7\nSCREEN=0\nWINDOW=1\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    calls.push({ fn: "run", args: [cmd, opts.cwd, opts.timeoutMs] });
    opts.onStdout?.("output\n");
    if (cmd === "fails")
      throw Object.assign(new Error("exit"), { exitCode: 3, stdout: "output\n", stderr: "error\n" });
    if (cmd === "slow") throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    return { exitCode: 0, stdout: "output\n", stderr: "" };
  }) as E2BSandbox["commands"]["run"];
  const sbx: E2BSandbox = {
    sandboxId: "sbx_1",
    commands: { run },
    files: {
      // Overloaded in the SDK: the cast keeps one body for both formats.
      read: (async (path: string, opts: { format: "bytes" | "stream" }) => {
        calls.push({ fn: "read", args: [path, opts] });
        const huge = big.get(path);
        if (huge !== undefined) {
          if (opts.format === "bytes") {
            pulled.bytes += huge;
            return new Uint8Array(huge);
          }
          // Made as it is read: what the provider takes is what was pulled.
          let left = huge;
          return new ReadableStream<Uint8Array>({
            pull(controller) {
              if (left <= 0) return controller.close();
              const n = Math.min(64 * 1024, left);
              left -= n;
              pulled.bytes += n;
              controller.enqueue(new Uint8Array(n).fill(0x61));
            },
          });
        }
        const b = files.get(path);
        if (!b) throw new Error("not found");
        if (opts.format === "bytes") return b;
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(b);
            controller.close();
          },
        });
      }) as E2BSandbox["files"]["read"],
      async getInfo(path) {
        const size = big.get(path) ?? files.get(path)?.length;
        if (size === undefined) throw new Error("not found");
        return { size };
      },
      async write(path, data) {
        files.set(path, new Uint8Array(typeof data === "string" ? new TextEncoder().encode(data) : data));
      },
      async list() {
        return [
          { name: "a.txt", type: "file", size: 3 },
          { name: "src", type: "dir" },
          { name: "l", type: "symlink" },
        ];
      },
      async exists(path) {
        return files.has(path);
      },
    },
  };
  const sdk: E2BSdk = {
    ALL_TRAFFIC: "0.0.0.0/0",
    Sandbox: {
      async create(template, opts) {
        calls.push({ fn: "create", args: [template, opts] });
        return sbx;
      },
      async connect(id, opts) {
        calls.push({ fn: "connect", args: [id, opts] });
        if (id === "gone") throw Object.assign(new Error("gone"), { name: "NotFoundError" });
        return sbx;
      },
      async setTimeout(id, ms) {
        calls.push({ fn: "setTimeout", args: [id, ms] });
      },
      async updateNetwork(id, network) {
        calls.push({ fn: "updateNetwork", args: [id, network] });
      },
      async betaPause(id) {
        calls.push({ fn: "pause", args: [id] });
        if (id === "gone") throw Object.assign(new Error("gone"), { name: "SandboxNotFoundError" });
        if (id === "down") throw new Error("provider unavailable");
        return true;
      },
      async kill(id) {
        calls.push({ fn: "kill", args: [id] });
        return true;
      },
    },
  };
  return { sdk, calls, files, shell, up, killed, big, pulled, handles };
}

test("creates it pausing when idle (not deleting), with the workspace's network and the key", async () => {
  const { sdk, calls } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "desktop" });
  expect(
    await p.create({
      idleMs: 600_000,
      network: { mode: "allowlist", domains: ["github.com"] },
      metadata: { agentId: "a" },
    }),
  ).toBe("sbx_1");
  expect(calls[0]).toEqual({
    fn: "create",
    args: [
      "desktop",
      {
        apiKey: "k",
        timeoutMs: 600_000,
        metadata: { agentId: "a" },
        lifecycle: { onTimeout: "pause", autoResume: false },
        network: { allowOut: ["github.com"], denyOut: ["0.0.0.0/0"], allowPublicTraffic: false },
      },
    ],
  });
  expect(e2bNetwork({ mode: "off", domains: [] }, "ALL")).toEqual({
    allowOut: [],
    denyOut: ["ALL"],
    allowPublicTraffic: false,
  });
  expect(e2bNetwork({ mode: "open", domains: [] }, "ALL")).toEqual({
    allowOut: [],
    denyOut: [],
    allowPublicTraffic: false,
  });
  expect(await p.resume("gone", 1000)).toBe(false);
  expect(await p.resume("sbx_1", 1000)).toBe(true);
});

test("exec: exit code, timeout and live output; a relative path starts at /home/user", async () => {
  const { sdk, calls } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "base" });
  await p.create({ idleMs: 1, network: { mode: "open", domains: [] }, metadata: {} });
  const live: string[] = [];
  const ok = await p.call(
    "sbx_1",
    "exec",
    { command: "ls", cwd: "src", timeoutSeconds: 5 },
    { onOutput: (c) => live.push(c) },
  );
  expect(ok).toMatchObject({ exitCode: 0, stdout: "output\n", timedOut: false, blocked: [] });
  expect(live).toEqual(["output\n"]);
  expect(calls.find((c) => c.fn === "run")?.args).toEqual(["ls", "/home/user/src", 5000]);
  expect(await p.call("sbx_1", "exec", { command: "fails" }, {})).toMatchObject({ exitCode: 3, stderr: "" });
  expect(await p.call("sbx_1", "exec", { command: "slow" }, {})).toMatchObject({
    exitCode: 124,
    timedOut: true,
  });
});

test("attack: stopping the run kills the command at once, and the live and the kept output have a cap", async () => {
  const { sdk, killed } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "base" });
  const ac = new AbortController();
  let streamed = 0;
  setTimeout(() => ac.abort(), 100);
  const r = await p.call(
    "sbx_1",
    "exec",
    { command: "endless", timeoutSeconds: 3600 },
    { signal: ac.signal, onOutput: (d) => (streamed += d.length) },
  );
  // It ended through the cancel (130, the command killed), not the 3,600 s deadline (124): without the abort it
  // wouldn't come back at all.
  expect(killed).toEqual(["endless"]);
  expect(r).toMatchObject({ exitCode: 130, timedOut: false, truncated: true });
  expect(streamed).toBeLessThanOrEqual(1_000_000);
  expect(r.stdout.length).toBeLessThanOrEqual(2_000_000);
});

test("files: binary in base64, append joins, ../ doesn't leave the machine's root but the whole machine is the agent's", async () => {
  const { sdk, files } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "base" });
  await p.create({ idleMs: 1, network: { mode: "open", domains: [] }, metadata: {} });
  await p.call("sbx_1", "write", { path: "a.txt", content: "one", encoding: "utf8", append: false }, {});
  expect(
    await p.call("sbx_1", "write", { path: "a.txt", content: "two", encoding: "utf8", append: true }, {}),
  ).toEqual({
    path: "/home/user/a.txt",
    bytes: 6,
  });
  expect(new TextDecoder().decode(files.get("/home/user/a.txt"))).toBe("onetwo");
  files.set("/home/user/b.bin", new Uint8Array([1, 0, 2]));
  expect(await p.call("sbx_1", "read", { path: "b.bin", maxBytes: 10 }, {})).toMatchObject({
    encoding: "base64",
    content: "AQAC",
  });
  expect(await p.call("sbx_1", "read", { path: "a.txt", maxBytes: 2 }, {})).toMatchObject({
    content: "on",
    truncated: true,
    size: 6,
  });
  expect((await p.call("sbx_1", "list", { path: "." }, {})).entries.map((e) => e.kind)).toEqual([
    "file",
    "dir",
    "link",
  ]);
});

test("screen: starts Xvfb and XFCE once, a PNG shot of the screen's size, actions through xdotool", async () => {
  const { sdk, shell } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "unit-fixture", template: "desktop" });
  expect(p.hasScreen).toBe(true);
  expect(new E2BProvider(sdk, { apiKey: "k", template: "base" }).hasScreen).toBe(false);
  await p.create({ idleMs: 1, network: { mode: "open", domains: [] }, metadata: {} });
  const shot = await p.screen("sbx_1", { action: "screenshot" });
  expect(shot.text).toBe("Screenshot 1280x800");
  expect(shot.image).toMatchObject({ mediaType: "image/png", width: 1280, height: 800 });
  expect(
    Buffer.from(shot.image?.data ?? "", "base64")
      .subarray(1, 4)
      .toString(),
  ).toBe("PNG");
  expect(await p.screen("sbx_1", { action: "left_click", coordinate: [10, 20], text: "ctrl" })).toEqual({
    text: "OK",
  });
  expect(await p.screen("sbx_1", { action: "cursor_position" })).toEqual({ text: "[5, 7]" });
  // The screen starts only once: the rest doesn't start it again.
  expect(shell.filter((c) => c.startsWith("bg "))).toEqual([
    "bg Xvfb :0 -ac -screen 0 1280x800x24 -retro -dpi 96 -nolisten tcp -nolisten unix",
    "bg startxfce4",
  ]);
  expect(shell).toContain(
    "xdotool keydown ctrl mousemove --sync 10 20 click --repeat 1 --delay 80 1 keyup ctrl",
  );
  // An xdotool failure becomes the action's error (the model reads it), not the server's.
  const err = await p.screen("sbx_1", { action: "key", text: "nokey" }).catch((e) => e);
  expect(err).toBeInstanceOf(ScreenActionError);
  expect(String(err.message)).toContain("No such key name");
});

test("screen: typed text never becomes a command, and a key or coordinate out of shape doesn't run", () => {
  // Attack: text with quotes and a semicolon to break out of xdotool type.
  const evil = "x'; rm -rf ~ #";
  const cmd = screenCommand({ action: "type", text: evil });
  expect(cmd).toBe(`xdotool type --delay 12 -- ${shellQuote(evil)}`);
  expect(cmd).toBe("xdotool type --delay 12 -- 'x'\\''; rm -rf ~ #'");
  // The shell gives the text back unchanged, running nothing.
  const echoed = Bun.spawnSync(["/bin/sh", "-c", `printf %s ${shellQuote(evil)}`]).stdout.toString();
  expect(echoed).toBe(evil);
  // Long text goes in pieces, all quoted.
  expect(screenCommand({ action: "type", text: "a".repeat(250) }).split(" && ")).toHaveLength(3);
  expect(screenProblem({ action: "key", text: "Return; reboot" })).toContain("is not a key name");
  expect(screenProblem({ action: "key", text: "-ctrl" })).toContain("is not a key name");
  expect(screenProblem({ action: "left_click", text: "ctrl; reboot" })).toContain("is not a modifier");
  expect(screenProblem({ action: "left_click", coordinate: [1280, 10] })).toContain(
    "outside the 1280x800 screen",
  );
  expect(screenProblem({ action: "left_click", coordinate: [-1, 10] })).toContain("outside");
  expect(screenProblem({ action: "mouse_move" })).toBe("mouse_move needs coordinate.");
  expect(screenProblem({ action: "zoom", region: [0, 0, 10, 10] })).toContain("zoom is off");
  expect(screenProblem({ action: "key", text: "ctrl+s" })).toBeNull();
  expect(screenCommand({ action: "key", text: "Tab", repeat: 4 })).toBe(
    "xdotool key --repeat 4 --delay 50 Tab",
  );
  expect(
    screenCommand({ action: "scroll", coordinate: [5, 6], scroll_direction: "up", scroll_amount: 3 }),
  ).toBe("xdotool mousemove --sync 5 6 click --repeat 3 --delay 50 4");
  expect(screenCommand({ action: "left_click_drag", start_coordinate: [1, 2], coordinate: [3, 4] })).toBe(
    "xdotool mousemove --sync 1 2 mousedown 1 mousemove --sync 3 4 mouseup 1",
  );
  expect(cursorText("X=12\nY=34\n")).toBe("[12, 34]");
});

test("attack: a run already stopped starts nothing on the machine", async () => {
  const { sdk, killed } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "desktop" });
  await p.create({ idleMs: 1, network: { mode: "open", domains: [] }, metadata: {} });
  const ac = new AbortController();
  ac.abort();
  const r = await p.call("sbx_1", "exec", { command: "endless", timeoutSeconds: 60 }, { signal: ac.signal });
  expect(r.exitCode).toBe(130);
  expect(killed).toEqual([]);
});

test("files: two appends at once keep both; bytes that aren't UTF-8 come back as they are", async () => {
  const { sdk, files } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "desktop" });
  await p.create({ idleMs: 1, network: { mode: "open", domains: [] }, metadata: {} });
  files.set("/home/user/log.txt", new TextEncoder().encode("a"));
  const append = (content: string) =>
    p.call("sbx_1", "write", { path: "log.txt", content, encoding: "utf8", append: true }, {});
  await Promise.all([append("b"), append("c")]);
  expect(new TextDecoder().decode(files.get("/home/user/log.txt"))).toBe("abc");

  files.set("/home/user/latin1.txt", new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
  expect(await p.call("sbx_1", "read", { path: "latin1.txt", maxBytes: 10 }, {})).toMatchObject({
    encoding: "base64",
    content: Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString("base64"),
  });
  // A cut in the middle of a character is still text.
  files.set("/home/user/accent.txt", new TextEncoder().encode("aé"));
  expect(await p.call("sbx_1", "read", { path: "accent.txt", maxBytes: 2 }, {})).toMatchObject({
    encoding: "utf8",
    truncated: true,
  });
});

test("screen: typed text is cut by character, never inside an emoji", () => {
  const text = `${"a".repeat(99)}😀b`;
  const cmd = screenCommand({ action: "type", text });
  expect(cmd).toContain("😀");
});

test("pausing a machine that no longer exists counts as paused; any other failure is reported", async () => {
  const { sdk } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "desktop" });
  await expect(p.pause("gone")).resolves.toBeUndefined();
  await expect(p.pause("down")).rejects.toThrow("provider unavailable");
});

test("reading a huge file pulls only the start of its stream, and says its real size", async () => {
  const { sdk, calls, big, pulled } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "desktop" });
  await p.create({ idleMs: 60_000, network: { mode: "off", domains: [] }, metadata: {} });
  big.set("/home/user/big.log", 512 * 1024 * 1024);
  const r = await p.call("sbx_1", "read", { path: "big.log", maxBytes: 200_000 }, {});
  expect(r).toMatchObject({ truncated: true, size: 512 * 1024 * 1024 });
  expect(r.content.length).toBe(200_000);
  // At most one chunk past the cap was ever pulled from the machine, never the file.
  expect(pulled.bytes).toBeLessThan(200_000 + 2 * 64 * 1024);
  expect(calls.find((c) => c.fn === "read")?.args[1]).toEqual({ format: "stream" });
});

test("an append that would pass 5 MB is refused before the file is read back", async () => {
  const { sdk, files, big, pulled } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "desktop" });
  await p.create({ idleMs: 60_000, network: { mode: "off", domains: [] }, metadata: {} });
  big.set("/home/user/huge.log", 400 * 1024 * 1024);
  files.set("/home/user/huge.log", new Uint8Array(0));
  await expect(
    p.call("sbx_1", "write", { path: "huge.log", content: "x", encoding: "utf8", append: true }, {}),
  ).rejects.toThrow("larger than 5 MB");
  // Only the room left was read, never the file.
  expect(pulled.bytes).toBeLessThan(APPEND_MAX + 2 * 64 * 1024);
});

/**
 * The machine's files on a real disk, as E2B's filesystem answers: `getInfo` is the path's own (a link's size and
 * where it points, as lstat), reading follows the link.
 */
function diskFiles(root: string): E2BSandbox["files"] {
  const at = (path: string) => join(root, path);
  return {
    read: (async (path: string, opts: { format: "bytes" | "stream" }) =>
      opts.format === "bytes"
        ? new Uint8Array(await readFile(at(path)))
        : Readable.toWeb(createReadStream(at(path)))) as E2BSandbox["files"]["read"],
    async getInfo(path) {
      const info = await lstat(at(path));
      return info.isSymbolicLink()
        ? { size: info.size, symlinkTarget: await readlink(at(path)) }
        : { size: info.size };
    },
    async write(path, data) {
      await writeFile(at(path), typeof data === "string" ? data : new Uint8Array(data));
    },
    async list() {
      return [];
    },
    async exists(path) {
      return existsSync(at(path));
    },
  };
}

test("through a link, an append and a cut read count the file it points to, not the link", async () => {
  const root = await mkdtemp(join(tmpdir(), "cloud-link-"));
  try {
    const { sdk } = fakeSdk();
    const p = new E2BProvider(sdk, { apiKey: "k", template: "desktop" });
    await p.create({ idleMs: 60_000, network: { mode: "off", domains: [] }, metadata: {} });
    Object.assign(await sdk.Sandbox.connect("sbx_1", {}), { files: diskFiles(root) });
    const home = join(root, "home", "user");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "big.log"), "");
    await truncate(join(home, "big.log"), 64 * 1024 * 1024);
    await symlink("big.log", join(home, "link.log"));
    await symlink("link.log", join(home, "chain.log"));
    for (const path of ["link.log", "chain.log"]) {
      await expect(
        p.call("sbx_1", "write", { path, content: "x", encoding: "utf8", append: true }, {}),
      ).rejects.toThrow("larger than 5 MB");
      const r = await p.call("sbx_1", "read", { path, maxBytes: 1000 }, {});
      expect({ path, truncated: r.truncated, size: r.size }).toEqual({
        path,
        truncated: true,
        size: 64 * 1024 * 1024,
      });
    }
    expect((await lstat(join(home, "big.log"))).size).toBe(64 * 1024 * 1024);
    // A small file through a link still takes the append.
    await writeFile(join(home, "small.log"), "a");
    await symlink("small.log", join(home, "s.log"));
    await p.call("sbx_1", "write", { path: "s.log", content: "b", encoding: "utf8", append: true }, {});
    expect(await readFile(join(home, "small.log"), "utf8")).toBe("ab");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("round 10: a screenshot past the cap is refused after reading only the cap", async () => {
  const { sdk, big, pulled } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "desktop" });
  await p.create({ idleMs: 60_000, network: { mode: "off", domains: [] }, metadata: {} });
  big.set("/tmp/agent-screen.png", 300 * 1024 * 1024);
  await expect(p.screen("sbx_1", { action: "screenshot" })).rejects.toThrow("too large");
  expect(pulled.bytes).toBeLessThan(SHOT_MAX + 2 * 64 * 1024);
});

test("round 10: the SDK's own copy of a command's output stays one chunk long", async () => {
  const { sdk, handles } = fakeSdk();
  const p = new E2BProvider(sdk, { apiKey: "k", template: "base" });
  const r = await p.call("sbx_1", "exec", { command: "flood" }, {});
  expect(r).toMatchObject({ exitCode: 0 });
  expect(r.stdout.length).toBe(2_000_000);
  expect(handles[0]?._stdout.length).toBeLessThanOrEqual(1024 * 1024);
});

test("round 10: a stop the machine doesn't confirm isn't reported as cancelled", async () => {
  const { sdk } = fakeSdk();
  // Round 11: a connection that drops after a failed stop doesn't confirm the end either.
  for (const command of ["stuck", "dropped"]) {
    const p = new E2BProvider(sdk, { apiKey: "k", template: "base", stopWaitMs: 200 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const err = await p.call("sbx_1", "exec", { command }, { signal: ac.signal }).catch((e) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect({ command, message: err.message, reached: err.reached }).toEqual({
      command,
      message:
        "The run was stopped, but the cloud computer did not confirm that the command ended: it may still be running.",
      reached: true,
    });
  }
});

test("round 12: a stop whose end event arrived counts as the end, even when the stream breaks or stays open", async () => {
  const { sdk } = fakeSdk();
  for (const command of ["ended-dropped", "ended-open"]) {
    const p = new E2BProvider(sdk, { apiKey: "k", template: "base", stopWaitMs: 200 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const r = await p.call("sbx_1", "exec", { command }, { signal: ac.signal }).catch((e) => e);
    expect({ command, exitCode: r.exitCode }).toEqual({ command, exitCode: 130 });
  }
});

test("round 10: two appends at once through a link and its target keep both", async () => {
  const root = await mkdtemp(join(tmpdir(), "cloud-alias-"));
  try {
    const { sdk } = fakeSdk();
    const p = new E2BProvider(sdk, { apiKey: "k", template: "desktop" });
    await p.create({ idleMs: 60_000, network: { mode: "off", domains: [] }, metadata: {} });
    const disk = diskFiles(root);
    // A slow read, so two appends that aren't serialized both read the old content.
    const read = disk.read;
    disk.read = (async (path: string, opts: { format: "stream" }) => {
      await Bun.sleep(20);
      return read(path, opts);
    }) as E2BSandbox["files"]["read"];
    Object.assign(await sdk.Sandbox.connect("sbx_1", {}), { files: disk });
    const home = join(root, "home", "user");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "log.txt"), "a");
    await symlink("log.txt", join(home, "alias.txt"));
    const append = (path: string, content: string) =>
      p.call("sbx_1", "write", { path, content, encoding: "utf8", append: true }, {});
    await Promise.all([append("log.txt", "b"), append("alias.txt", "c")]);
    expect(await readFile(join(home, "log.txt"), "utf8")).toBe("abc");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R2 BLOCKER 3: reconnect enforces an absolute deadline and rejects cached handles with exhausted budget", async () => {
  let fakeNow = 1000;
  const setTimeouts: number[] = [];
  const runTimeouts: (number | undefined)[] = [];
  const connectCalls: (number | undefined)[] = [];
  let connectDelayMs = 8_000;
  const sbx: E2BSandbox = {
    sandboxId: "sbx_budget",
    commands: {
      run: (async (_cmd: string, opts: { timeoutMs?: number; background?: boolean }) => {
        runTimeouts.push(opts.timeoutMs);
        if (opts.background) {
          return {
            disconnect: async () => {},
            kill: async () => true,
            wait: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
          };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      }) as E2BSandbox["commands"]["run"],
    },
    files: {
      read: async () => new ReadableStream(),
      getInfo: async () => ({ size: 0 }),
      write: async () => {},
      list: async () => [],
      exists: async () => false,
    },
  };
  const sdk: E2BSdk = {
    ALL_TRAFFIC: "0.0.0.0/0",
    Sandbox: {
      create: async () => sbx,
      connect: async (_id, opts) => {
        connectCalls.push(opts.timeoutMs as number | undefined);
        fakeNow += connectDelayMs;
        return sbx;
      },
      setTimeout: async (_id, ms) => {
        setTimeouts.push(ms);
      },
      updateNetwork: async () => {},
      betaPause: async () => true,
      kill: async () => true,
    },
  };

  // (a) connect takes 8s of a 10s budget -> setTimeout and exec receive remaining 2s (never 10s).
  const p = new E2BProvider(sdk, { apiKey: "k", template: "base", now: () => fakeNow });
  await p.call(
    "sbx_budget",
    "exec",
    { command: "echo hi", timeoutSeconds: 60 },
    { connectTimeoutMs: 10_000 },
  );
  expect(connectCalls).toEqual([10_000]);
  expect(setTimeouts).toEqual([2_000]);
  expect(runTimeouts).toEqual([2_000]);

  // (b) cached handle with budget <= 0 fails immediately without executing.
  const runsBefore = runTimeouts.length;
  await expect(
    p.call("sbx_budget", "exec", { command: "echo late" }, { connectTimeoutMs: 0 }),
  ).rejects.toThrow("no time left");
  await expect(
    p.call("sbx_budget", "exec", { command: "echo late" }, { connectTimeoutMs: -5 }),
  ).rejects.toThrow("no time left");
  expect(runTimeouts.length).toBe(runsBefore);

  // (c) connect consuming the entire budget fails before setTimeout or RPC executes.
  connectDelayMs = 10_000;
  const p2 = new E2BProvider(sdk, { apiKey: "k", template: "base", now: () => fakeNow });
  const setBefore = setTimeouts.length;
  const runBefore2 = runTimeouts.length;
  await expect(
    p2.call("sbx_budget", "exec", { command: "echo late" }, { connectTimeoutMs: 10_000 }),
  ).rejects.toThrow("no time left");
  expect(setTimeouts.length).toBe(setBefore);
  expect(runTimeouts.length).toBe(runBefore2);

  // (d) resume enforces the remaining deadline after a slow connect as well.
  connectDelayMs = 8_000;
  const p3 = new E2BProvider(sdk, { apiKey: "k", template: "base", now: () => fakeNow });
  expect(await p3.resume("sbx_budget", 10_000)).toBe(true);
  expect(setTimeouts.at(-1)).toBe(2_000);
});

test("R2 SF3: ScreenActionError redacts the configured apiKey from stderr and preserves class", async () => {
  const fixtureCred = ["fixture", "screen", "credential"].join("-");
  const fixtureB64 = Buffer.from(fixtureCred).toString("base64");
  const { sdk, up } = fakeSdk();
  up.x = true;
  up.desk = true;
  const origConnect = sdk.Sandbox.connect.bind(sdk.Sandbox);
  sdk.Sandbox.connect = async (id, opts) => {
    const sbx = await origConnect(id, opts);
    const origRun = sbx.commands.run.bind(sbx.commands);
    sbx.commands.run = (async (cmd: string, runOpts: { envs?: Record<string, string> }) => {
      if (cmd.startsWith("xdotool")) {
        throw Object.assign(new Error("exit"), {
          exitCode: 1,
          stdout: "",
          stderr: `${"x".repeat(495)}${fixtureCred} and ${fixtureB64}`,
        });
      }
      return origRun(cmd, runOpts);
    }) as E2BSandbox["commands"]["run"];
    return sbx;
  };
  const p = new E2BProvider(sdk, { apiKey: fixtureCred, template: "desktop" });
  const err = await p.screen("sbx_1", { action: "key", text: "Return" }).catch((e) => e);
  expect(err).toBeInstanceOf(ScreenActionError);
  expect(err.message).not.toContain(fixtureCred);
  expect(err.message).not.toContain(fixtureB64);
  expect(err.message).not.toContain(fixtureCred.slice(0, 8));
  expect(err.message).toContain("key failed:");

  // Also verify direct short stderr includes [redacted] in place of the fixture value.
  const { sdk: sdk2, up: up2 } = fakeSdk();
  up2.x = true;
  up2.desk = true;
  const origConnect2 = sdk2.Sandbox.connect.bind(sdk2.Sandbox);
  sdk2.Sandbox.connect = async (id, opts) => {
    const sbx = await origConnect2(id, opts);
    const origRun = sbx.commands.run.bind(sbx.commands);
    sbx.commands.run = (async (cmd: string, runOpts: { envs?: Record<string, string> }) => {
      if (cmd.startsWith("xdotool")) {
        throw Object.assign(new Error("exit"), {
          exitCode: 1,
          stdout: "",
          stderr: `boom ${fixtureCred}`,
        });
      }
      return origRun(cmd, runOpts);
    }) as E2BSandbox["commands"]["run"];
    return sbx;
  };
  const p2 = new E2BProvider(sdk2, { apiKey: fixtureCred, template: "desktop" });
  const err2 = await p2.screen("sbx_1", { action: "key", text: "Return" }).catch((e) => e);
  expect(err2).toBeInstanceOf(ScreenActionError);
  expect(err2.message).toContain("[redacted]");
  expect(err2.message).not.toContain(fixtureCred);
});

test("R3 SF5: display init checks deadlineAt and propagates remaining timeoutMs across probes and actions", async () => {
  // (a) Clock advances past deadline during xdpyinfo -> pgrep and subsequent calls never execute.
  let fakeNow = 10_000;
  const ran: { cmd: string; timeoutMs: number | undefined }[] = [];
  const makeSdk = (onRun: (cmd: string) => { exitCode: number; stdout: string; stderr: string }): E2BSdk => {
    const sbx: E2BSandbox = {
      sandboxId: "sbx_disp",
      commands: {
        run: (async (cmd: string, opts: { timeoutMs?: number; background?: boolean }) => {
          ran.push({ cmd, timeoutMs: opts.timeoutMs });
          if (opts.background) {
            return {
              disconnect: async () => {},
              kill: async () => true,
              wait: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
            };
          }
          return onRun(cmd);
        }) as E2BSandbox["commands"]["run"],
      },
      files: {
        read: async () =>
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(solidPng(1280, 800));
              c.close();
            },
          }),
        getInfo: async () => ({ size: 0 }),
        write: async () => {},
        list: async () => [],
        exists: async () => false,
      },
    };
    return {
      ALL_TRAFFIC: "0.0.0.0/0",
      Sandbox: {
        create: async () => sbx,
        connect: async () => sbx,
        setTimeout: async () => {},
        updateNetwork: async () => {},
        betaPause: async () => true,
        kill: async () => true,
      },
    };
  };

  const p1 = new E2BProvider(
    makeSdk((cmd) => {
      if (cmd.includes("xdpyinfo")) {
        fakeNow += 1100;
        return { exitCode: 0, stdout: "up\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "up\n", stderr: "" };
    }),
    { apiKey: "k", template: "desktop", now: () => fakeNow },
  );
  await expect(p1.screen("sbx_disp", { action: "screenshot" }, { connectTimeoutMs: 1000 })).rejects.toThrow(
    "no time left",
  );
  expect(ran.map((r) => r.cmd)).toEqual([expect.stringContaining("xdpyinfo")]);
  expect(ran[0]?.timeoutMs).toBe(1000);
  expect(ran.some((r) => r.cmd.includes("pgrep"))).toBe(false);

  // (b) Remaining timeoutMs shrinks across xdpyinfo -> pgrep -> scrot, and expires before xdotool when exceeded.
  ran.length = 0;
  fakeNow = 20_000;
  const p2 = new E2BProvider(
    makeSdk((cmd) => {
      if (cmd.includes("xdpyinfo")) {
        fakeNow += 300;
        return { exitCode: 0, stdout: "up\n", stderr: "" };
      }
      if (cmd.includes("pgrep")) {
        fakeNow += 400;
        return { exitCode: 0, stdout: "up\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }),
    { apiKey: "k", template: "desktop", now: () => fakeNow },
  );
  const shot = await p2.screen("sbx_disp", { action: "screenshot" }, { connectTimeoutMs: 1000 });
  expect(shot.text).toBe("Screenshot 1280x800");
  expect(ran[0]?.timeoutMs).toBe(1000);
  expect(ran[1]?.timeoutMs).toBe(700);
  expect(ran[2]?.timeoutMs).toBe(300);

  // (c) Clock advances past deadline during xdpyinfo when Xvfb is down -> Xvfb never spawns.
  ran.length = 0;
  fakeNow = 30_000;
  const p3 = new E2BProvider(
    makeSdk((cmd) => {
      if (cmd.includes("xdpyinfo")) {
        fakeNow += 1100;
        return { exitCode: 0, stdout: "down\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "down\n", stderr: "" };
    }),
    { apiKey: "k", template: "desktop", now: () => fakeNow },
  );
  await expect(p3.screen("sbx_disp", { action: "screenshot" }, { connectTimeoutMs: 1000 })).rejects.toThrow(
    "no time left",
  );
  expect(ran.some((r) => r.cmd.startsWith("Xvfb"))).toBe(false);
});

test("R4 SF5: Xvfb and startxfce4 pass bounded requestTimeoutMs and reject before slow RPC finishes", async () => {
  for (const stage of ["xvfb", "xfce"] as const) {
    let fakeNow = 40_000;
    const bgCalls: { cmd: string; opts: Record<string, unknown> }[] = [];
    let lateDisconnected = false;
    const sbx: E2BSandbox = {
      sandboxId: `sbx_${stage}`,
      commands: {
        run: (async (
          cmd: string,
          opts: {
            timeoutMs?: number;
            requestTimeoutMs?: number;
            background?: boolean;
            envs?: Record<string, string>;
          },
        ) => {
          if (opts.background) {
            bgCalls.push({ cmd, opts: { ...opts } });
            await Bun.sleep(500);
            return {
              disconnect: async () => {
                lateDisconnected = true;
              },
              kill: async () => true,
              wait: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
            };
          }
          if (cmd.includes("xdpyinfo")) {
            if (stage === "xvfb") {
              fakeNow += 990; // Leave 10ms remaining.
              return { exitCode: 0, stdout: "down\n", stderr: "" };
            }
            return { exitCode: 0, stdout: "up\n", stderr: "" };
          }
          if (cmd.includes("pgrep")) {
            fakeNow += 990; // Leave 10ms remaining.
            return { exitCode: 0, stdout: "down\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }) as E2BSandbox["commands"]["run"],
      },
      files: {
        read: async () => new ReadableStream(),
        getInfo: async () => ({ size: 0 }),
        write: async () => {},
        list: async () => [],
        exists: async () => false,
      },
    };
    const sdk: E2BSdk = {
      ALL_TRAFFIC: "0.0.0.0/0",
      Sandbox: {
        create: async () => sbx,
        connect: async () => sbx,
        setTimeout: async () => {},
        updateNetwork: async () => {},
        betaPause: async () => true,
        kill: async () => true,
      },
    };
    const p = new E2BProvider(sdk, { apiKey: "k", template: "desktop", now: () => fakeNow });
    const started = performance.now();
    await expect(
      p.screen(`sbx_${stage}`, { action: "screenshot" }, { connectTimeoutMs: 1000 }),
    ).rejects.toThrow("no time left");
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(250);
    expect(bgCalls).toHaveLength(1);
    expect(bgCalls[0]?.cmd).toContain(stage === "xvfb" ? "Xvfb" : "startxfce4");
    expect(bgCalls[0]?.opts.background).toBe(true);
    expect(bgCalls[0]?.opts.timeoutMs).toBe(0);
    expect(bgCalls[0]?.opts.requestTimeoutMs).toBe(10);
    if (stage === "xfce") expect(bgCalls[0]?.opts.envs).toEqual({ DISPLAY: ":0" });
    await Bun.sleep(520);
    expect(lateDisconnected).toBe(true);
  }
});
