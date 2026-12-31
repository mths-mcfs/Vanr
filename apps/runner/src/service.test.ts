import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PRODUCT } from "@vanr/product";
import { HOME_ENV } from "./config";
import {
  type ExecResult,
  installService,
  renderServiceManifest,
  type ServiceFs,
  serviceStatus,
  uninstallService,
} from "./service";

interface FakeCall {
  cmd: string;
  args: string[];
}

function createFakeFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const writes: Array<{ path: string; data: string; encoding: "utf8" | "utf16le" }> = [];
  const dirs = new Set<string>();
  const fs: ServiceFs = {
    existsSync: (path) => files.has(path),
    mkdirSync: (path) => {
      dirs.add(path);
    },
    writeFileSync: (path, data, options) => {
      files.set(path, data);
      writes.push({ path, data, encoding: options.encoding });
    },
    rmSync: (path) => {
      files.delete(path);
    },
    chmodSync: () => {},
  };
  return { fs, files, writes, dirs };
}

function createFakeExec(handler: (cmd: string, args: readonly string[]) => Partial<ExecResult> = () => ({})) {
  const calls: FakeCall[] = [];
  const exec = (cmd: string, args: readonly string[]): ExecResult => {
    calls.push({ cmd, args: [...args] });
    const reply = handler(cmd, args);
    return {
      status: reply.status ?? 0,
      stdout: reply.stdout ?? "",
      stderr: reply.stderr ?? "",
      ...(reply.error ? { error: reply.error } : {}),
    };
  };
  return { exec, calls };
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vanr-service-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("renderServiceManifest", () => {
  test("renders Linux systemd unit with PATH and default home omitting HOME_ENV", () => {
    const m = renderServiceManifest({
      platform: "linux",
      homeDir: "/home/ada",
      path: "/home/ada/.local/bin:/usr/bin",
      command: ["/usr/bin/node", "/opt/vanr-runner.mjs", "start"],
    });
    expect(m.platform).toBe("linux");
    expect(m.name).toBe(`${PRODUCT.runnerName}.service`);
    expect(m.path).toBe(`/home/ada/.config/systemd/user/${PRODUCT.runnerName}.service`);
    expect(m.content).toContain("StartLimitIntervalSec=0");
    expect(m.content).toContain("ExecStart=/usr/bin/node /opt/vanr-runner.mjs start");
    expect(m.content).toContain("Restart=always");
    expect(m.content).toContain("RestartSec=5");
    expect(m.content).toContain('Environment="PATH=/home/ada/.local/bin:/usr/bin"');
    expect(m.content).toContain("StandardOutput=journal");
    expect(m.content).toContain("StandardError=journal");
    expect(m.content).toContain("WantedBy=default.target");
    expect(m.content).not.toContain(HOME_ENV);
    expect(m.content.indexOf("StartLimitIntervalSec=0")).toBeLessThan(m.content.indexOf("[Service]"));
  });

  test("escapes spaces, quotes, backslashes, % and $ correctly (no $$ in executable token)", () => {
    const m = renderServiceManifest({
      platform: "linux",
      homeDir: "/home/ada",
      runnerHome: '/srv/my runner/100% "home"\\a',
      path: '/home/ada/100% "bin"\\x:/usr/bin',
      command: ["/opt/a$b/node", '/srv/app 100%/$id/"runner.mjs"', "start"],
    });
    expect(m.content).toContain('ExecStart="/opt/a$b/node" "/srv/app 100%%/$$id/\\"runner.mjs\\"" start');
    expect(m.content).toContain(`Environment="${HOME_ENV}=/srv/my runner/100%% \\"home\\"\\\\a"`);
    expect(m.content).toContain('Environment="PATH=/home/ada/100%% \\"bin\\"\\\\x:/usr/bin"');
  });

  test("renders macOS LaunchAgent plist with XML escaping, custom home and PATH", () => {
    const m = renderServiceManifest({
      platform: "darwin",
      homeDir: "/Users/ada",
      runnerHome: "/Users/ada/Vanr & Co/<runner> \"home\" '1'",
      path: "/opt/homebrew/bin:/usr/bin",
      command: ["/usr/local/bin/node", "/Applications/A & B/<runner>.mjs", "start"],
    });
    expect(m.platform).toBe("darwin");
    expect(m.name).toBe(`io.${PRODUCT.slug}.${PRODUCT.runnerName}`);
    expect(m.path).toBe(`/Users/ada/Library/LaunchAgents/io.${PRODUCT.slug}.${PRODUCT.runnerName}.plist`);
    expect(m.logsDir).toBe("/Users/ada/Vanr & Co/<runner> \"home\" '1'/logs");
    expect(m.content).toContain(`<string>io.${PRODUCT.slug}.${PRODUCT.runnerName}</string>`);
    expect(m.content).toContain("<string>/Applications/A &amp; B/&lt;runner&gt;.mjs</string>");
    expect(m.content).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(m.content).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(m.content).toContain(`<key>${HOME_ENV}</key>`);
    expect(m.content).toContain("<key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin</string>");
    expect(m.content).toContain(
      "<string>/Users/ada/Vanr &amp; Co/&lt;runner&gt; &quot;home&quot; &apos;1&apos;</string>",
    );
    expect(m.content).toContain(
      `<string>/Users/ada/Vanr &amp; Co/&lt;runner&gt; &quot;home&quot; &apos;1&apos;/logs/${PRODUCT.runnerName}.out.log</string>`,
    );
    expect(m.content).toContain(
      `<string>/Users/ada/Vanr &amp; Co/&lt;runner&gt; &quot;home&quot; &apos;1&apos;/logs/${PRODUCT.runnerName}.err.log</string>`,
    );
  });

  test("omits HOME_ENV and EnvironmentVariables on macOS when default home and empty PATH", () => {
    const m = renderServiceManifest({
      platform: "darwin",
      homeDir: "/Users/ada",
      path: "",
      command: ["/usr/local/bin/node", "/opt/vanr-runner.mjs", "start"],
    });
    expect(m.content).not.toContain("EnvironmentVariables");
    expect(m.content).toContain(`/Users/ada/${PRODUCT.runnerDir}/logs/${PRODUCT.runnerName}.out.log`);
  });

  test("renders Windows .cmd wrapper (UTF-8 chcp, restart loop) and task XML (no 72h limit, battery off)", () => {
    const m = renderServiceManifest({
      platform: "win32",
      homeDir: "C:\\Users\\Ada",
      runnerHome: "C:\\ProgramData\\A&B (João)",
      user: "PC\\João",
      command: ["C:\\Program Files\\nodejs\\node.exe", "C:\\My Dir\\vanr-runner.mjs", "100%\\", "start"],
    });
    expect(m.platform).toBe("win32");
    expect(m.name).toBe("VanrRunner");
    expect(m.path).toBe(`C:\\ProgramData\\A&B (João)\\${PRODUCT.runnerName}-service.cmd`);
    expect(m.content).toContain("chcp 65001 >nul\r\n");
    expect(m.content).toContain(`set "${HOME_ENV}=C:\\ProgramData\\A&B (João)"\r\n`);
    expect(m.content).toContain(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\My Dir\\vanr-runner.mjs" "100%%\\\\" "start"\r\n',
    );
    expect(m.content).toContain(":loop\r\n");
    expect(m.content).toContain('if "%EXIT_CODE%"=="0" exit /b 0\r\n');
    expect(m.content).toContain('if "%EXIT_CODE%"=="2" exit /b %EXIT_CODE%\r\n');
    expect(m.content).toContain('if "%EXIT_CODE%"=="75" goto loop\r\n');
    expect(m.content).toContain("goto loop\r\n");
    expect(m.taskXml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(m.taskXml).toContain("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>");
    expect(m.taskXml).toContain("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>");
    expect(m.taskXml).toContain("<UserId>PC\\João</UserId>");
    expect(m.taskXml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(m.taskXml).toContain("<Command>cmd.exe</Command>");
    expect(m.taskXml).toContain(
      `<Arguments>/d /s /c &quot;&quot;C:\\ProgramData\\A&amp;B (João)\\${PRODUCT.runnerName}-service.cmd&quot;&quot;</Arguments>`,
    );
  });

  test("omits HOME_ENV on Windows when runnerHome matches default with trailing slash", () => {
    const m = renderServiceManifest({
      platform: "win32",
      homeDir: "C:\\Users\\Ada",
      runnerHome: `C:\\Users\\Ada\\${PRODUCT.runnerDir}\\`,
      user: "PC\\Ada",
      command: ["C:\\node.exe", "start"],
    });
    expect(m.content).not.toContain(`set "${HOME_ENV}=`);
  });

  test.each([
    ["newline in command", { command: ["/bin/node", "a\nb"] }],
    ["carriage return in runnerHome", { runnerHome: "/tmp/a\rb" }],
    ["null byte in homeDir", { homeDir: "/home/a\0b" }],
    ["newline in runnerName", { runnerName: "vanr\nrunner" }],
    ["path traversal in runnerName", { runnerName: "../evil" }],
    ["relative runnerHome on Linux", { runnerHome: "rel/runner" }],
    [
      "relative runnerHome on Windows",
      { platform: "win32" as const, homeDir: "C:\\Users\\Ada", runnerHome: "rel\\runner" },
    ],
    ["relative homeDir", { homeDir: "relative/home" }],
    ["empty command", { command: [] }],
    ["control char in PATH", { path: "/usr/bin\n/evil" }],
    [
      "double quote on Windows",
      { platform: "win32" as const, homeDir: "C:\\Users\\Ada", runnerHome: 'C:\\bad"dir' },
    ],
    [
      "double quote in Windows command arg",
      { platform: "win32" as const, homeDir: "C:\\Users\\Ada", command: ["C:\\node.exe", 'bad"arg'] },
    ],
    [
      "percent in Windows wrapper path",
      { platform: "win32" as const, homeDir: "C:\\Users\\Ada", runnerHome: "C:\\100% Home" },
    ],
    ["unsupported platform", { platform: "freebsd" as NodeJS.Platform }],
  ])("rejects fail-closed: %s", (_label, overrides) => {
    expect(() =>
      renderServiceManifest({
        platform: "linux",
        homeDir: "/home/ada",
        command: ["/usr/bin/node", "start"],
        ...overrides,
      }),
    ).toThrow();
  });
});

describe("installService, uninstallService and serviceStatus", () => {
  test("install fails closed when runner is not paired without writing files or calling exec", () => {
    const { fs, files } = createFakeFs();
    const { exec, calls } = createFakeExec();
    expect(() =>
      installService({
        platform: "linux",
        homeDir: "/home/ada",
        command: ["/usr/bin/node", "start"],
        fs,
        exec,
        isPaired: () => false,
      }),
    ).toThrow(/Not paired/i);
    expect(files.size).toBe(0);
    expect(calls).toEqual([]);
  });

  test("Linux install restarts active unit, status checks active/enabled, and uninstall guards live daemon", () => {
    const { fs, files } = createFakeFs();
    const { exec, calls } = createFakeExec((_cmd, args) => {
      if (args.includes("is-active")) return { status: 0, stdout: "active\n" };
      if (args.includes("is-enabled")) return { status: 0, stdout: "enabled\n" };
      return { status: 0 };
    });
    const opts = {
      platform: "linux" as const,
      homeDir: "/home/ada",
      path: "/home/ada/.local/bin:/usr/bin",
      command: ["/usr/bin/node", "/opt/vanr-runner.mjs", "start"],
      fs,
      exec,
      isPaired: () => true,
    };

    expect(serviceStatus(opts).state).toBe("not_installed");

    const installed = installService(opts);
    expect(files.has(installed.path)).toBe(true);
    expect(calls).toEqual([
      { cmd: "systemctl", args: ["--user", "daemon-reload"] },
      { cmd: "systemctl", args: ["--user", "enable", `${PRODUCT.runnerName}.service`] },
      { cmd: "systemctl", args: ["--user", "restart", `${PRODUCT.runnerName}.service`] },
    ]);

    expect(serviceStatus(opts)).toEqual({
      platform: "linux",
      name: `${PRODUCT.runnerName}.service`,
      path: installed.path,
      state: "running",
      enabled: true,
    });

    const stoppedExec = createFakeExec((_cmd, args) => {
      if (args.includes("is-active")) return { status: 0, stdout: "inactive\n" };
      if (args.includes("is-enabled")) return { status: 1, stdout: "disabled\n" };
      return { status: 0 };
    });
    expect(serviceStatus({ ...opts, exec: stoppedExec.exec })).toMatchObject({
      state: "stopped",
      enabled: false,
    });

    const nonzeroActiveExec = createFakeExec((_cmd, args) => {
      if (args.includes("is-active")) return { status: 3, stdout: "active\n" };
      if (args.includes("is-enabled")) return { status: 0, stdout: "enabled\n" };
      return { status: 0 };
    });
    expect(serviceStatus({ ...opts, exec: nonzeroActiveExec.exec })).toMatchObject({
      state: "stopped",
      enabled: true,
    });

    const stillActiveUninstall = createFakeExec((_cmd, args) => {
      if (args.includes("disable")) return { status: 1, stderr: "bus error" };
      if (args.includes("is-active")) return { status: 0, stdout: "active\n" };
      return { status: 0 };
    });
    expect(() => uninstallService({ ...opts, exec: stillActiveUninstall.exec })).toThrow(/Failed to stop/);
    expect(files.has(installed.path)).toBe(true);

    const busDownUninstall = createFakeExec((_cmd, args) => {
      if (args.includes("disable")) return { status: 1, stderr: "Failed to connect to bus" };
      if (args.includes("is-active")) return { status: 1, stdout: "", stderr: "Failed to connect to bus" };
      return { status: 0 };
    });
    expect(() => uninstallService({ ...opts, exec: busDownUninstall.exec })).toThrow(/Failed to stop/);
    expect(files.has(installed.path)).toBe(true);

    calls.length = 0;
    const removed = uninstallService(opts);
    expect(removed.removed).toBe(true);
    expect(files.has(installed.path)).toBe(false);
    expect(calls).toEqual([
      { cmd: "systemctl", args: ["--user", "disable", "--now", `${PRODUCT.runnerName}.service`] },
      { cmd: "systemctl", args: ["--user", "daemon-reload"] },
    ]);

    const missingExec = createFakeExec(() => ({ status: 1, stderr: "not found" }));
    expect(uninstallService({ ...opts, exec: missingExec.exec }).removed).toBe(false);
  });

  test("macOS install retries bootstrap, confirms with print, checks status and guards uninstall", () => {
    const { fs, files, dirs } = createFakeFs();
    let bootAttempts = 0;
    const slept: number[] = [];
    const { exec, calls } = createFakeExec((_cmd, args) => {
      if (args[0] === "bootstrap") {
        bootAttempts += 1;
        return bootAttempts < 3 ? { status: 5, stderr: "Input/output error" } : { status: 0 };
      }
      if (args[0] === "print") return { status: 0, stdout: "\tstate = running\n" };
      return { status: 0 };
    });
    const opts = {
      platform: "darwin" as const,
      homeDir: "/Users/ada",
      path: "/opt/homebrew/bin:/usr/bin",
      command: ["/usr/local/bin/node", "/opt/vanr-runner.mjs", "start"],
      uid: 501,
      fs,
      exec,
      isPaired: () => true,
      sleepMs: (ms: number) => slept.push(ms),
    };

    const installed = installService(opts);
    expect(files.has(installed.path)).toBe(true);
    expect(dirs.has(`/Users/ada/${PRODUCT.runnerDir}/logs`)).toBe(true);
    expect(slept).toEqual([200, 200]);
    expect(calls).toEqual([
      { cmd: "launchctl", args: ["bootout", "gui/501", installed.path] },
      { cmd: "launchctl", args: ["bootstrap", "gui/501", installed.path] },
      { cmd: "launchctl", args: ["bootstrap", "gui/501", installed.path] },
      { cmd: "launchctl", args: ["bootstrap", "gui/501", installed.path] },
      { cmd: "launchctl", args: ["print", `gui/501/${installed.name}`] },
    ]);

    const fallbackNotLoaded = createFakeExec((_cmd, args) => {
      if (args[0] === "bootstrap") return { status: 5, stderr: "Input/output error" };
      if (args[0] === "load") return { status: 0 };
      if (args[0] === "print") return { status: 113, stderr: "Could not find service" };
      return { status: 0 };
    });
    expect(() => installService({ ...opts, exec: fallbackNotLoaded.exec })).toThrow(/Could not find service/);

    expect(serviceStatus(opts).state).toBe("running");

    const stoppedPrint = createFakeExec(() => ({ status: 0, stdout: "\tstate = not running\n" }));
    expect(serviceStatus({ ...opts, exec: stoppedPrint.exec }).state).toBe("stopped");

    const listRunning = createFakeExec((_cmd, args) => {
      if (args[0] === "print") return { status: 113, stderr: "Could not find service" };
      return { status: 0, stdout: '{\n  "PID" = 4242;\n};\n' };
    });
    expect(serviceStatus({ ...opts, exec: listRunning.exec }).state).toBe("running");

    const listStopped = createFakeExec((_cmd, args) => {
      if (args[0] === "print") return { status: 113, stderr: "Could not find service" };
      return { status: 0, stdout: '{\n  "Label" = "io.vanr.vanr-runner";\n};\n' };
    });
    expect(serviceStatus({ ...opts, exec: listStopped.exec }).state).toBe("stopped");

    const stillRunningUninstall = createFakeExec((_cmd, args) => {
      if (args[0] === "bootout" || args[0] === "unload") return { status: 1, stderr: "busy" };
      if (args[0] === "print") return { status: 0, stdout: "\tstate = running\n" };
      return { status: 0 };
    });
    expect(() => uninstallService({ ...opts, exec: stillRunningUninstall.exec })).toThrow(/Failed to stop/);
    expect(files.has(installed.path)).toBe(true);

    const uninstallCalls = createFakeExec((_cmd, args) => {
      if (args[0] === "bootout") return { status: 1 };
      return { status: 0 };
    });
    expect(uninstallService({ ...opts, exec: uninstallCalls.exec }).removed).toBe(true);
    expect(files.has(installed.path)).toBe(false);
    expect(uninstallCalls.calls).toEqual([
      { cmd: "launchctl", args: ["bootout", "gui/501", installed.path] },
      { cmd: "launchctl", args: ["unload", "-w", installed.path] },
    ]);

    expect(serviceStatus(opts).state).toBe("not_installed");
    expect(uninstallService({ ...opts, exec: uninstallCalls.exec }).removed).toBe(false);
  });

  test("Windows install uses UTF-16LE XML, stops running task on reinstall, reads invariant State enum, and uninstall cleans up", () => {
    const { fs, files, writes } = createFakeFs();
    let taskState: { status: number; stdout: string } = { status: 3, stdout: "" };
    const { exec, calls } = createFakeExec((cmd) => {
      if (cmd === "powershell.exe") return taskState;
      return { status: 0 };
    });
    const slept: number[] = [];
    const opts = {
      platform: "win32" as const,
      homeDir: "C:\\Users\\Ada",
      runnerHome: "C:\\ProgramData\\A&B (João)",
      user: "PC\\João",
      command: ["C:\\Program Files\\nodejs\\node.exe", "C:\\vanr\\vanr-runner.mjs", "start"],
      fs,
      exec,
      isPaired: () => true,
      sleepMs: (ms: number) => slept.push(ms),
    };

    const installed = installService(opts);
    const xmlPath = `C:\\ProgramData\\A&B (João)\\${PRODUCT.runnerName}-task.xml`;
    expect(files.has(installed.path)).toBe(true);
    expect(files.has(xmlPath)).toBe(false);
    const xmlWrite = writes.find((w) => w.path === xmlPath);
    expect(xmlWrite?.encoding).toBe("utf16le");
    expect(xmlWrite?.data.startsWith("\uFEFF")).toBe(true);
    expect(calls.map((c) => c.cmd)).toEqual(["powershell.exe", "schtasks", "schtasks"]);
    expect(calls[1]?.args).toEqual(["/Create", "/TN", "VanrRunner", "/XML", xmlPath, "/F"]);
    expect(calls[2]?.args).toEqual(["/Run", "/TN", "VanrRunner"]);
    expect(slept).toEqual([]);

    const events: string[] = [];
    let polls = 0;
    const reinstallFs: ServiceFs = {
      ...fs,
      writeFileSync: (path, data, options) => {
        events.push(`write:${path === installed.path ? "cmd" : "xml"}`);
        fs.writeFileSync(path, data, options);
      },
    };
    const reinstallExec = createFakeExec((cmd, args) => {
      if (cmd === "powershell.exe") {
        polls += 1;
        events.push("query");
        return polls <= 2 ? { status: 0, stdout: "Running" } : { status: 0, stdout: "Ready" };
      }
      events.push(`${args[0]}`);
      return { status: 0 };
    });
    const reinstallSlept: number[] = [];
    installService({
      ...opts,
      fs: reinstallFs,
      exec: reinstallExec.exec,
      sleepMs: (ms: number) => reinstallSlept.push(ms),
    });
    expect(events).toEqual(["query", "/End", "query", "query", "write:cmd", "write:xml", "/Create", "/Run"]);
    expect(reinstallSlept).toEqual([200]);

    const stuckFiles = new Map([[installed.path, "old-wrapper"]]);
    const stuckFs: ServiceFs = {
      existsSync: (path) => stuckFiles.has(path),
      mkdirSync: () => {},
      writeFileSync: (path, data) => {
        stuckFiles.set(path, data);
      },
      rmSync: (path) => {
        stuckFiles.delete(path);
      },
    };
    const stuckExec = createFakeExec((cmd) => {
      if (cmd === "powershell.exe") return { status: 0, stdout: "Running" };
      return { status: 0 };
    });
    const stuckSlept: number[] = [];
    expect(() =>
      installService({
        ...opts,
        fs: stuckFs,
        exec: stuckExec.exec,
        sleepMs: (ms: number) => stuckSlept.push(ms),
      }),
    ).toThrow(/Failed to stop/);
    expect(stuckFiles.get(installed.path)).toBe("old-wrapper");
    expect(stuckSlept).toHaveLength(9);

    taskState = { status: 0, stdout: "Running" };
    expect(serviceStatus(opts)).toEqual({
      platform: "win32",
      name: "VanrRunner",
      path: installed.path,
      state: "running",
      enabled: true,
    });

    const disabledExec = createFakeExec(() => ({ status: 0, stdout: "Disabled" }));
    expect(serviceStatus({ ...opts, exec: disabledExec.exec })).toMatchObject({
      state: "stopped",
      enabled: false,
    });

    const readyExec = createFakeExec(() => ({ status: 0, stdout: "Ready" }));
    expect(serviceStatus({ ...opts, exec: readyExec.exec })).toMatchObject({
      state: "stopped",
      enabled: true,
    });

    calls.length = 0;
    expect(uninstallService(opts).removed).toBe(true);
    expect(files.has(installed.path)).toBe(false);
    expect(calls.map((c) => c.cmd)).toEqual(["powershell.exe", "schtasks", "schtasks"]);
    expect(calls[1]?.args).toEqual(["/End", "/TN", "VanrRunner"]);
    expect(calls[2]?.args).toEqual(["/Delete", "/TN", "VanrRunner", "/F"]);

    const notFoundExec = createFakeExec(() => ({ status: 3, stdout: "" }));
    expect(serviceStatus({ ...opts, exec: notFoundExec.exec }).state).toBe("not_installed");
    expect(uninstallService({ ...opts, exec: notFoundExec.exec }).removed).toBe(false);
  });

  test("Linux install throws when systemctl fails", () => {
    const { fs } = createFakeFs();
    const { exec } = createFakeExec(() => ({ status: 1, stderr: "Failed to connect to bus" }));
    expect(() =>
      installService({
        platform: "linux",
        homeDir: "/home/ada",
        command: ["/usr/bin/node", "start"],
        fs,
        exec,
        isPaired: () => true,
      }),
    ).toThrow(/Failed to connect to bus/);
  });
});

describe("docker/vps-runner-setup.sh", () => {
  test("rejects relative VANR_RUNNER_HOME, rejects pairing flags when already paired, and calls linger before install", () => {
    const home = makeTempDir();
    const script = resolve(import.meta.dir, "../../../docker/vps-runner-setup.sh");
    const rel = Bun.spawnSync(["bash", script, "--no-pair", "--no-service"], {
      env: { PATH: process.env.PATH ?? "", HOME: home, VANR_RUNNER_HOME: "rel/path" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(rel.exitCode).toBe(1);
    expect(rel.stderr.toString()).toContain("absolute path");

    const runnerHome = join(home, "runner");
    mkdirSync(runnerHome, { recursive: true });
    writeFileSync(join(runnerHome, "config.json"), '{"token":"tok"}\n');
    const bundle = join(home, "vanr-runner.mjs");
    writeFileSync(bundle, "#!/usr/bin/env node\nconsole.log('ok');\n");
    const ignored = Bun.spawnSync(["bash", script, "--bundle", bundle, "--no-exec", "--no-service"], {
      env: { PATH: process.env.PATH ?? "", HOME: home, VANR_RUNNER_HOME: runnerHome },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ignored.exitCode).toBe(1);
    expect(ignored.stderr.toString()).toContain("--new");

    const fakeBin = join(home, "bin");
    const orderLog = join(home, "order.log");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      join(fakeBin, "loginctl"),
      `#!/bin/sh\necho linger >> ${JSON.stringify(orderLog)}\nexit 1\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(fakeBin, "systemctl"),
      `#!/bin/sh\necho systemctl >> ${JSON.stringify(orderLog)}\nexit 1\n`,
      { mode: 0o755 },
    );
    const fakeBundle = join(home, "runner-entry.mjs");
    writeFileSync(
      fakeBundle,
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(orderLog)}, "install\\n");\nprocess.exit(1);\n`,
    );
    const failOrder = Bun.spawnSync(["bash", script, "--bundle", fakeBundle, "--no-pair"], {
      env: {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        HOME: home,
        VANR_RUNNER_HOME: runnerHome,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(failOrder.exitCode).toBe(1);
    expect(readFileSync(orderLog, "utf8").trim().split("\n")).toEqual(["linger", "install"]);
    expect(failOrder.stderr.toString()).toContain("sudo loginctl enable-linger");
  });
});

describe("main CLI service subcommand", () => {
  test("prints manifest with --print, reports status, rejects invalid subcommand and unpaired install", () => {
    const home = makeTempDir();
    const runnerDir = join(home, "runner");
    const fakeBin = join(home, "bin");
    mkdirSync(fakeBin, { recursive: true });
    const stubName = process.platform === "darwin" ? "launchctl" : "systemctl";
    writeFileSync(
      join(fakeBin, stubName),
      process.platform === "darwin"
        ? "#!/bin/sh\necho 'state = running'\nexit 0\n"
        : "#!/bin/sh\necho active\nexit 0\n",
      { mode: 0o755 },
    );
    const mainScript = resolve(import.meta.dir, "main.ts");
    const unitFile =
      process.platform === "darwin"
        ? join(home, "Library", "LaunchAgents", `io.${PRODUCT.slug}.${PRODUCT.runnerName}.plist`)
        : join(home, ".config", "systemd", "user", `${PRODUCT.runnerName}.service`);
    const configPath = resolve(import.meta.dir, "config.ts");
    const driver = `
      import { existsSync, mkdirSync, readFileSync } from "node:fs";
      import { main } from ${JSON.stringify(mainScript)};
      import { writeConfig } from ${JSON.stringify(configPath)};
      process.argv[1] = ${JSON.stringify(mainScript)};
      const runnerDir = ${JSON.stringify(runnerDir)};
      const unitFile = ${JSON.stringify(unitFile)};
      const workDir = ${JSON.stringify(join(home, "work"))};
      const run = async (args) => {
        const out = [];
        const err = [];
        const log = console.log;
        const error = console.error;
        console.log = (...a) => out.push(a.join(" "));
        console.error = (...a) => err.push(a.join(" "));
        try {
          const code = await main(args);
          return { code, stdout: out.join("\\n"), stderr: err.join("\\n") };
        } finally {
          console.log = log;
          console.error = error;
        }
      };
      const invalid = await run(["service", "invalid"]);
      const printed = await run(["service", "install", "--print"]);
      const initialStatus = await run(["service", "status"]);
      const unpaired = await run(["service", "install"]);
      const help = await run(["help"]);
      mkdirSync(runnerDir, { recursive: true });
      writeConfig(runnerDir, {
        server: "http://127.0.0.1:4400",
        runnerId: "r-1",
        name: "vps",
        token: "tok",
        workspaceId: "w-1",
        workspaceName: "Main",
        workDir,
        access: { folders: [], tools: { claude: false, codex: false, commands: false, browser: false } },
        paused: false,
        maxConcurrentJobs: 1,
        jobMaxSeconds: 60,
        sandbox: true,
        autoUpdate: false,
      });
      const install = await run(["service", "install"]);
      const existedAfterInstall = existsSync(unitFile);
      const unitText = existedAfterInstall ? readFileSync(unitFile, "utf8") : "";
      const runningStatus = await run(["service", "status"]);
      const uninstall = await run(["service", "uninstall"]);
      const existedAfterUninstall = existsSync(unitFile);
      process.stdout.write(JSON.stringify({
        invalid, printed, initialStatus, unpaired, help,
        install, existedAfterInstall, unitText, runningStatus, uninstall, existedAfterUninstall,
      }));
    `;
    const proc = Bun.spawnSync([process.execPath, "-e", driver], {
      env: {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        HOME: home,
        [HOME_ENV]: runnerDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
    const out = JSON.parse(proc.stdout.toString()) as {
      invalid: { code: number; stdout: string; stderr: string };
      printed: { code: number; stdout: string; stderr: string };
      initialStatus: { code: number; stdout: string; stderr: string };
      unpaired: { code: number; stdout: string; stderr: string };
      help: { code: number; stdout: string; stderr: string };
      install: { code: number; stdout: string; stderr: string };
      existedAfterInstall: boolean;
      unitText: string;
      runningStatus: { code: number; stdout: string; stderr: string };
      uninstall: { code: number; stdout: string; stderr: string };
      existedAfterUninstall: boolean;
    };
    expect(out.invalid.code).toBe(1);
    expect(out.invalid.stderr).toContain("service install");
    expect(out.printed.code).toBe(0);
    expect(out.printed.stdout).toContain(process.platform === "darwin" ? "<plist" : "[Unit]");
    expect(out.initialStatus.code).toBe(0);
    expect(out.initialStatus.stdout).toContain("not_installed");
    expect(out.unpaired.code).toBe(1);
    expect(out.unpaired.stderr).toContain("Not paired");
    expect(out.help.code).toBe(0);
    expect(out.help.stdout).toContain("service install");
    expect(out.install.code).toBe(0);
    expect(out.existedAfterInstall).toBe(true);
    expect(out.unitText).toContain(runnerDir);
    expect(out.unitText).toContain(mainScript);
    expect(out.runningStatus.code).toBe(0);
    expect(out.runningStatus.stdout).toContain("running");
    expect(out.uninstall.code).toBe(0);
    expect(out.existedAfterUninstall).toBe(false);
  }, 15_000);
});
