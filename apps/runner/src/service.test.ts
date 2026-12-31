import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const dirs = new Set<string>();
  const fs: ServiceFs = {
    existsSync: (path) => files.has(path),
    mkdirSync: (path) => {
      dirs.add(path);
    },
    writeFileSync: (path, data) => {
      files.set(path, data);
    },
    rmSync: (path) => {
      files.delete(path);
    },
    chmodSync: () => {},
  };
  return { fs, files, dirs };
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
  test("renders Linux systemd unit with default home omitting Environment", () => {
    const m = renderServiceManifest({
      platform: "linux",
      homeDir: "/home/ada",
      command: ["/usr/bin/node", "/opt/vanr-runner.mjs", "start"],
    });
    expect(m.platform).toBe("linux");
    expect(m.name).toBe(`${PRODUCT.runnerName}.service`);
    expect(m.path).toBe(`/home/ada/.config/systemd/user/${PRODUCT.runnerName}.service`);
    expect(m.content).toContain("StartLimitIntervalSec=0");
    expect(m.content).toContain("ExecStart=/usr/bin/node /opt/vanr-runner.mjs start");
    expect(m.content).toContain("Restart=always");
    expect(m.content).toContain("RestartSec=5");
    expect(m.content).toContain("StandardOutput=journal");
    expect(m.content).toContain("StandardError=journal");
    expect(m.content).toContain("WantedBy=default.target");
    expect(m.content).not.toContain(`Environment=`);
    expect(m.content.indexOf("StartLimitIntervalSec=0")).toBeLessThan(m.content.indexOf("[Service]"));
  });

  test("escapes spaces, quotes, backslashes, % and $ in Linux unit and custom home", () => {
    const m = renderServiceManifest({
      platform: "linux",
      homeDir: "/home/ada",
      runnerHome: '/srv/my runner/100% "home"\\a',
      command: ["/opt/node bin/node", '/srv/app 100%/$id/"runner.mjs"', "start"],
    });
    expect(m.content).toContain(
      'ExecStart="/opt/node bin/node" "/srv/app 100%%/$$id/\\"runner.mjs\\"" start',
    );
    expect(m.content).toContain(`Environment="${HOME_ENV}=/srv/my runner/100%% \\"home\\"\\\\a"`);
  });

  test("renders macOS LaunchAgent plist with XML escaping and custom home", () => {
    const m = renderServiceManifest({
      platform: "darwin",
      homeDir: "/Users/ada",
      runnerHome: "/Users/ada/Vanr & Co/<runner> \"home\" '1'",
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

  test("omits EnvironmentVariables on macOS when using default runnerHome", () => {
    const m = renderServiceManifest({
      platform: "darwin",
      homeDir: "/Users/ada",
      command: ["/usr/local/bin/node", "/opt/vanr-runner.mjs", "start"],
    });
    expect(m.content).not.toContain("EnvironmentVariables");
    expect(m.content).toContain(`/Users/ada/${PRODUCT.runnerDir}/logs/${PRODUCT.runnerName}.out.log`);
  });

  test("renders Windows .cmd wrapper with safe quoting, trailing backslash doubling and % escaping", () => {
    const m = renderServiceManifest({
      platform: "win32",
      homeDir: "C:\\Users\\Ada",
      runnerHome: "C:\\ProgramData\\Vanr & Co\\100% Home",
      command: ["C:\\Program Files\\nodejs\\node.exe", "C:\\My Dir\\vanr-runner.mjs", "100%\\", "start"],
    });
    expect(m.platform).toBe("win32");
    expect(m.name).toBe("VanrRunner");
    expect(m.path).toBe(`C:\\ProgramData\\Vanr & Co\\100% Home\\${PRODUCT.runnerName}-service.cmd`);
    expect(m.content).toContain(`set "${HOME_ENV}=C:\\ProgramData\\Vanr & Co\\100%% Home"\r\n`);
    expect(m.content).toContain(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\My Dir\\vanr-runner.mjs" "100%%\\\\" "start"\r\n',
    );
    expect(m.content).toContain("exit /b %ERRORLEVEL%\r\n");
  });

  test("omits HOME_ENV on Windows when runnerHome matches default with trailing slash", () => {
    const m = renderServiceManifest({
      platform: "win32",
      homeDir: "C:\\Users\\Ada",
      runnerHome: `C:\\Users\\Ada\\${PRODUCT.runnerDir}\\`,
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
    ["empty command", { command: [] }],
    ["double quote on Windows", { platform: "win32" as const, runnerHome: 'C:\\bad"dir' }],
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

  test("Linux install, status (running/stopped/not_installed) and idempotent uninstall", () => {
    const { fs, files } = createFakeFs();
    const { exec, calls } = createFakeExec((_cmd, args) => {
      if (args.includes("is-active")) return { status: 0, stdout: "active\n" };
      if (args.includes("is-enabled")) return { status: 0, stdout: "enabled\n" };
      return { status: 0 };
    });
    const opts = {
      platform: "linux" as const,
      homeDir: "/home/ada",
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
      { cmd: "systemctl", args: ["--user", "enable", "--now", `${PRODUCT.runnerName}.service`] },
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

  test("macOS install (bootstrap + fallback load -w), status (print/list) and uninstall", () => {
    const { fs, files, dirs } = createFakeFs();
    const { exec, calls } = createFakeExec((_cmd, args) => {
      if (args[0] === "bootstrap") return { status: 5, stderr: "Input/output error" };
      if (args[0] === "print") return { status: 0, stdout: "\tstate = running\n" };
      return { status: 0 };
    });
    const opts = {
      platform: "darwin" as const,
      homeDir: "/Users/ada",
      command: ["/usr/local/bin/node", "/opt/vanr-runner.mjs", "start"],
      uid: 501,
      fs,
      exec,
      isPaired: () => true,
    };

    const installed = installService(opts);
    expect(files.has(installed.path)).toBe(true);
    expect(dirs.has(`/Users/ada/${PRODUCT.runnerDir}/logs`)).toBe(true);
    expect(calls).toEqual([
      { cmd: "launchctl", args: ["bootout", "gui/501", installed.path] },
      { cmd: "launchctl", args: ["bootstrap", "gui/501", installed.path] },
      { cmd: "launchctl", args: ["load", "-w", installed.path] },
    ]);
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

  test("Windows install, status (running/stopped/not_installed) and idempotent uninstall", () => {
    const { fs, files } = createFakeFs();
    const { exec, calls } = createFakeExec((_cmd, args) => {
      if (args[0] === "/Query") return { status: 0, stdout: '"\\VanrRunner","N/A","Running"\r\n' };
      return { status: 0 };
    });
    const opts = {
      platform: "win32" as const,
      homeDir: "C:\\Users\\Ada",
      command: ["C:\\Program Files\\nodejs\\node.exe", "C:\\vanr\\vanr-runner.mjs", "start"],
      fs,
      exec,
      isPaired: () => true,
    };

    const installed = installService(opts);
    expect(files.has(installed.path)).toBe(true);
    expect(calls).toEqual([
      {
        cmd: "schtasks",
        args: [
          "/Create",
          "/TN",
          "VanrRunner",
          "/TR",
          `cmd.exe /d /c "${installed.path}"`,
          "/SC",
          "ONLOGON",
          "/F",
        ],
      },
      { cmd: "schtasks", args: ["/Run", "/TN", "VanrRunner"] },
    ]);
    expect(serviceStatus(opts)).toEqual({
      platform: "win32",
      name: "VanrRunner",
      path: installed.path,
      state: "running",
      enabled: true,
    });

    const disabledExec = createFakeExec(() => ({
      status: 0,
      stdout: '"\\VanrRunner","N/A","Disabled"\r\n',
    }));
    expect(serviceStatus({ ...opts, exec: disabledExec.exec })).toMatchObject({
      state: "stopped",
      enabled: false,
    });

    calls.length = 0;
    expect(uninstallService(opts).removed).toBe(true);
    expect(files.has(installed.path)).toBe(false);
    expect(calls).toEqual([
      { cmd: "schtasks", args: ["/Query", "/TN", "VanrRunner", "/FO", "CSV", "/NH"] },
      { cmd: "schtasks", args: ["/End", "/TN", "VanrRunner"] },
      { cmd: "schtasks", args: ["/Delete", "/TN", "VanrRunner", "/F"] },
    ]);

    const notFoundExec = createFakeExec(() => ({ status: 1, stderr: "not found" }));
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
