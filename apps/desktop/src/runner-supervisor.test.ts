import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRunnerEnv,
  inspectRunnerPairing,
  RUNNER_HOME_ENV,
  RunnerPairError,
  RunnerSupervisor,
  resolveRunnerEntry,
} from "./runner-supervisor.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

async function waitFor(check: () => boolean, timeoutMs = 4_000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs} ms`);
}

function writePairedRunnerConfig(runnerHome: string, server: string): string {
  mkdirSync(runnerHome, { recursive: true, mode: 0o700 });
  const synthToken = ["vanr", "dev", "cred", String(Date.now())].join("_");
  writeFileSync(
    join(runnerHome, "config.json"),
    JSON.stringify({
      server,
      runnerId: "runner_test_1",
      name: "Workstation",
      token: synthToken,
      workspaceId: "ws_live",
      workspaceName: "Acme",
      paused: false,
      autoUpdate: true,
    }),
    { mode: 0o600 },
  );
  return synthToken;
}

describe("embedded runner supervisor", () => {
  let root: string;
  let runnerHome: string;
  const supervisors: RunnerSupervisor[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vanr-desktop-runner-"));
    runnerHome = join(root, "runner");
  });

  afterEach(async () => {
    while (supervisors.length > 0) {
      const sup = supervisors.pop();
      await sup?.dispose();
    }
    rmSync(root, { recursive: true, force: true });
  });

  function track(sup: RunnerSupervisor): RunnerSupervisor {
    supervisors.push(sup);
    return sup;
  }

  test("resolves packaged Electrobun runner resource before dev monorepo paths", () => {
    const fakeResources = join(root, "Resources");
    const packagedBundle = join(fakeResources, "app", "runner", "vanr-runner.mjs");
    mkdirSync(join(fakeResources, "app", "runner"), { recursive: true });
    writeFileSync(packagedBundle, "// bundled runner\n");

    expect(resolveRunnerEntry(runnerHome, { resourcesDir: fakeResources })).toBe(packagedBundle);
  });

  test("D5-5: refuses to spawn when unpaired, missing runnerId, invalid schema, or ancestor/leaf symlinked", async () => {
    const markerFile = join(root, "should-not-exist.txt");
    const entry = join(root, "fake-runner.ts");
    writeFileSync(
      entry,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "spawned");`,
    );

    const sup = track(new RunnerSupervisor({ runnerHome, runnerEntry: entry }));
    expect(sup.status().state).toBe("unpaired");
    expect(sup.status().paired).toBe(false);

    const started = await sup.start();
    expect(started.state).toBe("unpaired");
    expect(started.pid).toBeNull();
    expect(Bun.file(markerFile).size).toBe(0);

    // Partial config missing runnerId (which apps/runner/src/config.ts requires) is rejected.
    mkdirSync(runnerHome, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(runnerHome, "config.json"),
      JSON.stringify({ server: "http://127.0.0.1:4000", token: ["tok", "partial", "1"].join("_") }),
    );
    expect(inspectRunnerPairing(runnerHome).paired).toBe(false);
    expect((await sup.start()).state).toBe("unpaired");

    // Invalid field type matching runner CLI schema is rejected.
    writeFileSync(
      join(runnerHome, "config.json"),
      JSON.stringify({
        server: "http://127.0.0.1:4000",
        runnerId: "runner_1",
        token: ["tok", "bad", "2"].join("_"),
        maxConcurrentJobs: 0,
      }),
    );
    expect(inspectRunnerPairing(runnerHome).paired).toBe(false);

    // Leaf symlinked runner config is rejected.
    const realTarget = join(root, "real-cfg.json");
    writeFileSync(
      realTarget,
      JSON.stringify({
        server: "http://127.0.0.1:4000",
        runnerId: "runner_link",
        token: ["tok", "link", "1"].join("_"),
      }),
    );
    rmSync(join(runnerHome, "config.json"));
    symlinkSync(realTarget, join(runnerHome, "config.json"));
    expect(inspectRunnerPairing(runnerHome).reason).toBe("symlink_rejected");
    expect((await sup.start()).state).toBe("unpaired");

    // Ancestor symlink above runnerHome is also rejected.
    const realParent = join(root, "real-parent");
    const realChildHome = join(realParent, "nested", "runner");
    writePairedRunnerConfig(realChildHome, "http://127.0.0.1:4000");
    const linkedParent = join(root, "linked-parent");
    symlinkSync(realParent, linkedParent);
    const viaAncestor = join(linkedParent, "nested", "runner");
    expect(inspectRunnerPairing(viaAncestor).reason).toBe("symlink_rejected");
    const supAncestor = track(new RunnerSupervisor({ runnerHome: viaAncestor, runnerEntry: entry }));
    expect((await supAncestor.start()).state).toBe("unpaired");
  });

  test("builds clean allowlisted child env without leaking host secrets and enforces autoUpdate in config.json", async () => {
    const hostSecret = ["host", "secret", "val", "999"].join("-");
    const env = buildRunnerEnv({
      runnerHome,
      baseEnv: {
        PATH: "/usr/bin",
        HOME: "/home/alice",
        HOST_SECRET_API_KEY: hostSecret,
        AWS_SECRET_ACCESS_KEY: hostSecret,
      },
    });
    expect(env[RUNNER_HOME_ENV]).toBe(runnerHome);
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOST_SECRET_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();

    // Verify with a real spawned child process AND verify config.json autoUpdate is flipped to false.
    writePairedRunnerConfig(runnerHome, "http://127.0.0.1:4000");
    const envOut = join(root, "child-env.json");
    const entry = join(root, "env-runner.ts");
    writeFileSync(
      entry,
      `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env[${JSON.stringify(RUNNER_HOME_ENV)}];
const cfg = JSON.parse(readFileSync(join(home!, "config.json"), "utf8"));
writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({
  home: home ?? null,
  autoUpdateInConfig: cfg.autoUpdate,
  leaked: process.env.HOST_SECRET_API_KEY ?? null,
}));
setInterval(() => {}, 1000);
`,
    );

    const sup = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: entry,
        autoUpdate: false,
        baseEnv: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          HOST_SECRET_API_KEY: hostSecret,
        },
        gracefulStopTimeoutMs: 300,
      }),
    );

    await sup.start();
    await waitFor(() => Bun.file(envOut).size > 0);
    const seen = JSON.parse(readFileSync(envOut, "utf8")) as {
      home: string | null;
      autoUpdateInConfig: boolean;
      leaked: string | null;
    };
    expect(seen.home).toBe(runnerHome);
    expect(seen.autoUpdateInConfig).toBe(false);
    expect(seen.leaked).toBeNull();

    // Pause / Resume persist directly into config.json and update status.
    const paused = await sup.pause();
    expect(paused.paused).toBe(true);
    expect(JSON.parse(readFileSync(join(runnerHome, "config.json"), "utf8")).paused).toBe(true);

    const resumed = await sup.resume();
    expect(resumed.paused).toBe(false);
    expect(JSON.parse(readFileSync(join(runnerHome, "config.json"), "utf8")).paused).toBe(false);

    await sup.stop();
  });

  test("serializes concurrent start/stop/restart calls with zero duplicate child spawns", async () => {
    writePairedRunnerConfig(runnerHome, "http://127.0.0.1:4000");
    const spawnLog = join(root, "spawns.log");
    const entry = join(root, "long-runner.ts");
    writeFileSync(
      entry,
      `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnLog)}, process.pid + "\\n");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );

    const sup = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: entry,
        gracefulStopTimeoutMs: 500,
      }),
    );

    const [s1, s2, s3] = await Promise.all([sup.start(), sup.start(), sup.start()]);
    expect(s1.state).toBe("running");
    expect(s1.pid).not.toBeNull();
    expect(s2.pid).toBe(s1.pid);
    expect(s3.pid).toBe(s1.pid);
    await waitFor(() => Bun.file(spawnLog).size > 0);
    const firstPids = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
    expect(firstPids).toHaveLength(1);

    const [restarted, stopped] = await Promise.all([sup.restart(), sup.stop()]);
    expect(restarted.state).toBe("running");
    expect(restarted.pid).not.toBeNull();
    expect(restarted.pid).not.toBe(s1.pid);
    expect(stopped.state).toBe("stopped");
    expect(stopped.pid).toBeNull();

    expect(isPidAlive(s1.pid as number)).toBe(false);
    expect(isPidAlive(restarted.pid as number)).toBe(false);
  });

  test("handles exit code state machine (0 stopped, 2 auth_required, 3 outdated, 75 controlled restart, crash circuit breaker)", async () => {
    writePairedRunnerConfig(runnerHome, "http://127.0.0.1:4000");

    const exit0Entry = join(root, "exit0.ts");
    writeFileSync(exit0Entry, `console.log("clean bye"); process.exit(0);`);
    const sup0 = track(new RunnerSupervisor({ runnerHome, runnerEntry: exit0Entry }));
    await sup0.start();
    await waitFor(() => sup0.status().state === "stopped");
    expect(sup0.status().lastExitCode).toBe(0);

    const exit2Count = join(root, "exit2.count");
    const exit2Entry = join(root, "exit2.ts");
    writeFileSync(
      exit2Entry,
      `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(exit2Count)}, "x"); process.exit(2);`,
    );
    const sup2 = track(new RunnerSupervisor({ runnerHome, runnerEntry: exit2Entry, backoffBaseMs: 20 }));
    await sup2.start();
    await waitFor(() => sup2.status().state === "auth_required");
    await new Promise((r) => setTimeout(r, 80));
    expect(readFileSync(exit2Count, "utf8")).toBe("x");
    expect(sup2.status().state).toBe("auth_required");

    const exit3Entry = join(root, "exit3.ts");
    writeFileSync(exit3Entry, `process.exit(3);`);
    const sup3 = track(new RunnerSupervisor({ runnerHome, runnerEntry: exit3Entry, backoffBaseMs: 20 }));
    await sup3.start();
    await waitFor(() => sup3.status().state === "outdated");
    expect(sup3.status().lastExitCode).toBe(3);

    const flag75 = join(root, "updated-once.flag");
    const exit75Entry = join(root, "exit75.ts");
    writeFileSync(
      exit75Entry,
      `
import { existsSync, writeFileSync } from "node:fs";
if (!existsSync(${JSON.stringify(flag75)})) {
  writeFileSync(${JSON.stringify(flag75)}, "1");
  process.exit(75);
}
console.log("restarted-after-update");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );
    const sup75 = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: exit75Entry,
        updatedRestartDelayMs: 20,
        gracefulStopTimeoutMs: 300,
      }),
    );
    await sup75.start();
    await waitFor(
      () =>
        sup75.status().state === "running" &&
        sup75.logs().some((l) => l.message.includes("restarted-after-update")),
    );
    expect(sup75.status().restartAttempt).toBe(0);
    await sup75.stop();

    const crashCount = join(root, "crash.count");
    const crashEntry = join(root, "crash.ts");
    writeFileSync(
      crashEntry,
      `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(crashCount)}, "c"); process.exit(1);`,
    );
    const supCrash = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: crashEntry,
        backoffBaseMs: 20,
        backoffMaxMs: 60,
        maxCrashRestarts: 3,
        random: () => 0.5,
      }),
    );
    await supCrash.start();
    await waitFor(() => supCrash.status().state === "failed");
    expect(readFileSync(crashCount, "utf8").length).toBe(3);
    expect(supCrash.status().restartAttempt).toBe(3);
  });

  test("reaps full process tree: stubborn SIGTERM child, detached job group, AND surviving descendant after parent exits 0", async () => {
    writePairedRunnerConfig(runnerHome, "http://127.0.0.1:4000");

    // 1. Stubborn child ignoring SIGTERM + same-group grandchild + detached job-group descendant.
    const sameGroupFile = join(root, "same-group.pid");
    const detachedJobFile = join(root, "detached-job.pid");
    const stubbornEntry = join(root, "stubborn-tree.ts");
    writeFileSync(
      stubbornEntry,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
const job = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
writeFileSync(${JSON.stringify(sameGroupFile)}, String(gc.pid));
writeFileSync(${JSON.stringify(detachedJobFile)}, String(job.pid));
console.log("tree-ready");
setInterval(() => {}, 1000);
`,
    );

    const supTree = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: stubbornEntry,
        gracefulStopTimeoutMs: 120,
      }),
    );
    const st = await supTree.start();
    const rootPid = st.pid as number;
    await waitFor(
      () =>
        supTree.logs().some((l) => l.message.includes("tree-ready")) &&
        Bun.file(sameGroupFile).size > 0 &&
        Bun.file(detachedJobFile).size > 0,
    );
    const gcPid = Number(readFileSync(sameGroupFile, "utf8").trim());
    const jobPid = Number(readFileSync(detachedJobFile, "utf8").trim());
    expect(isPidAlive(rootPid)).toBe(true);
    expect(isPidAlive(gcPid)).toBe(true);
    expect(isPidAlive(jobPid)).toBe(true);

    await supTree.stop();
    expect(isPidAlive(rootPid)).toBe(false);
    expect(isPidAlive(gcPid)).toBe(false);
    if (process.platform === "linux") {
      expect(isPidAlive(jobPid)).toBe(false);
    }

    // 2. Regression: direct child forks a same-group stubborn descendant and exits 0 immediately;
    // unexpected-exit cleanup MUST kill the survivor before transitioning to stopped.
    const orphanPidFile = join(root, "orphan-after-exit0.pid");
    const fastExitEntry = join(root, "fast-exit-with-descendant.ts");
    writeFileSync(
      fastExitEntry,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const survivor = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
survivor.unref();
writeFileSync(${JSON.stringify(orphanPidFile)}, String(survivor.pid));
process.exit(0);
`,
    );
    const supExit0 = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: fastExitEntry,
        gracefulStopTimeoutMs: 100,
      }),
    );
    await supExit0.start();
    await waitFor(() => supExit0.status().state === "stopped", 4_000);
    const survivorPid = Number(readFileSync(orphanPidFile, "utf8").trim());
    expect(survivorPid).toBeGreaterThan(0);
    // Must already be dead by the time state transitioned to stopped!
    expect(isPidAlive(survivorPid)).toBe(false);

    // 3. Same-group survivor also reaped when stop() is called right after direct child exits 0.
    const stopOrphanFile = join(root, "orphan-on-stop.pid");
    const exitOnTermEntry = join(root, "exit0-leave-descendant.ts");
    writeFileSync(
      exitOnTermEntry,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const survivor = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
survivor.unref();
writeFileSync(${JSON.stringify(stopOrphanFile)}, String(survivor.pid));
process.on("SIGTERM", () => process.exit(0));
console.log("ready-for-stop");
setInterval(() => {}, 1000);
`,
    );
    const supStopOrphan = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: exitOnTermEntry,
        gracefulStopTimeoutMs: 120,
      }),
    );
    await supStopOrphan.start();
    await waitFor(
      () =>
        supStopOrphan.logs().some((l) => l.message.includes("ready-for-stop")) &&
        Bun.file(stopOrphanFile).size > 0,
    );
    const stopSurvivorPid = Number(readFileSync(stopOrphanFile, "utf8").trim());
    expect(isPidAlive(stopSurvivorPid)).toBe(true);

    await supStopOrphan.stop();
    // stop() MUST NOT return until the surviving descendant is reaped (ESRCH).
    expect(isPidAlive(stopSurvivorPid)).toBe(false);
  });

  test("redacts oversized stdout lines without leaking trailing secret fragments", async () => {
    writePairedRunnerConfig(runnerHome, "http://127.0.0.1:4000");
    const secretTail = ["tail", "secret", "fragment", "887766"].join("_");
    const entry = join(root, "oversized-log.ts");
    writeFileSync(
      entry,
      `
const pad = "x".repeat(70000);
process.stdout.write("Authorization: Bearer " + pad + ${JSON.stringify(secretTail)} + "\\n");
process.stdout.write("after-oversized\\n");
process.exit(0);
`,
    );

    const sup = track(new RunnerSupervisor({ runnerHome, runnerEntry: entry }));
    await sup.start();
    await waitFor(() => sup.status().state === "stopped");
    await waitFor(() => sup.logs().some((l) => l.message === "after-oversized"));

    for (const item of sup.logs()) {
      expect(item.message).not.toContain(secretTail);
    }
  });

  test("integrates with the real apps/runner/src/main.ts CLI: explicit pairing, zero prompt leaks in logs, autoUpdate=false persisted, and exit 2", async () => {
    const devCode = ["dev", "real", "code", "01"].join("_");
    const runnerTok = ["vanr", "real", "runner", "tok01"].join("_");
    const userCode = "XYZ789";
    let sessionAttempts = 0;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/v1/runner-pairings") {
          return Response.json({
            deviceCode: devCode,
            userCode,
            verificationUrl: `${url.origin}/pair?code=${userCode}`,
            expiresIn: 30,
            interval: 0.05,
          });
        }
        if (req.method === "POST" && url.pathname === "/api/v1/runner-pairings/token") {
          return Response.json({
            token: runnerTok,
            runnerId: "runner_real_cli",
            name: "Real CLI Runner",
            workspace: { id: "ws_real", name: "Real Workspace" },
          });
        }
        if (req.method === "POST" && url.pathname === "/api/v1/runners/session") {
          sessionAttempts++;
          return Response.json(
            { error: { code: "runner.revoked", message: "revoked in test" } },
            { status: 401 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const serverUrl = `http://127.0.0.1:${server.port}`;
      const prompts: { userCode?: string; verificationUrl?: string }[] = [];

      const sup = track(
        new RunnerSupervisor({
          runnerHome,
          autoUpdate: false,
          gracefulStopTimeoutMs: 1_000,
        }),
      );

      const pairRes = await sup.pair({
        serverUrl,
        name: "Real CLI Runner",
        exec: false,
        timeoutMs: 10_000,
        onPrompt: (p) => prompts.push(p),
      });

      expect(pairRes.paired).toBe(true);
      expect(pairRes.runnerId).toBe("runner_real_cli");
      expect(pairRes.workspaceId).toBe("ws_real");
      expect(pairRes.userCode).toBe("XYZ·789");
      expect(pairRes.verificationUrl).toBe(`${serverUrl}/pair?code=${userCode}`);
      expect(prompts.length).toBeGreaterThanOrEqual(1);

      // Verify D5-5: persisted runnerHome/config.json has autoUpdate: false!
      const persisted = JSON.parse(readFileSync(join(runnerHome, "config.json"), "utf8")) as {
        autoUpdate: boolean;
      };
      expect(persisted.autoUpdate).toBe(false);

      // Verify pairing confirmation codes and verification URL NEVER entered LogRingBuffer!
      const allLogs = sup.logs().map((l) => l.message);
      expect(allLogs.some((m) => m.includes("Runner pairing prompt displayed"))).toBe(true);
      for (const msg of allLogs) {
        expect(msg).not.toContain(userCode);
        expect(msg).not.toContain("XYZ·789");
        expect(msg).not.toContain(`/pair?code=${userCode}`);
        expect(msg).not.toContain(runnerTok);
        expect(msg).not.toContain(devCode);
      }

      // Real runner starts, calls /api/v1/runners/session, gets 401, exits 2 -> terminal auth_required.
      await sup.start();
      await waitFor(() => sup.status().state === "auth_required", 8_000);
      expect(sessionAttempts).toBe(1);
      expect(sup.status().lastExitCode).toBe(2);
      expect(sup.status().pid).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  test("pair() rejects bad inputs and reaps hung pairing processes on timeout", async () => {
    const hungEntry = join(root, "hung-pair.ts");
    writeFileSync(hungEntry, `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`);
    const sup = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: hungEntry,
        gracefulStopTimeoutMs: 80,
      }),
    );

    await expect(sup.pair({ serverUrl: "http://evil.example.com" })).rejects.toThrow(RunnerPairError);

    let err: unknown;
    try {
      await sup.pair({ serverUrl: "http://127.0.0.1:4000", timeoutMs: 120 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RunnerPairError);
    expect((err as RunnerPairError).code).toBe("timeout");
    expect(sup.status().state).toBe("unpaired");
    expect(sup.status().pid).toBeNull();
  });

  test("Linux subreaper reaps detached setsid job AND its grandchild on unexpected runner exit 0 BEFORE transitioning to stopped", async () => {
    if (process.platform !== "linux") return;
    writePairedRunnerConfig(runnerHome, "http://127.0.0.1:4000");

    const pidsFile = join(root, "unexpected-tree.json");
    const grandPidFile = join(root, "grandchild.pid");
    const grandScript = join(root, "grandchild.ts");
    const detachedJobScript = join(root, "detached-job.ts");
    const runnerScript = join(root, "unexpected-exit-runner.ts");

    writeFileSync(grandScript, `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`);
    writeFileSync(
      detachedJobScript,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const grand = spawn(process.execPath, [${JSON.stringify(grandScript)}], { stdio: "ignore" });
writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
    );
    writeFileSync(
      runnerScript,
      `
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const sameGroup = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
const detachedJob = spawn(process.execPath, [${JSON.stringify(detachedJobScript)}], {
  stdio: "ignore",
  detached: true,
});
detachedJob.unref();
while (!existsSync(${JSON.stringify(grandPidFile)}) || !readFileSync(${JSON.stringify(grandPidFile)}, "utf8").trim()) {
  await new Promise((r) => setTimeout(r, 10));
}
const grandPid = Number(readFileSync(${JSON.stringify(grandPidFile)}, "utf8").trim());
writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({
  runnerPid: process.pid,
  sameGroupPid: sameGroup.pid,
  detachedJobPid: detachedJob.pid,
  grandPid,
}));
// Runner exits 0 unexpectedly on its own while same-group child, detached setsid job, and grandchild remain alive.
process.exit(0);
`,
    );

    const observed: { aliveAtStopped: Record<string, boolean> | null } = { aliveAtStopped: null };
    const sup = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: runnerScript,
        gracefulStopTimeoutMs: 200,
      }),
    );

    sup.subscribe((st) => {
      if (st.state === "stopped" && Bun.file(pidsFile).size > 0 && !observed.aliveAtStopped) {
        const pids = JSON.parse(readFileSync(pidsFile, "utf8")) as {
          runnerPid: number;
          sameGroupPid: number;
          detachedJobPid: number;
          grandPid: number;
        };
        observed.aliveAtStopped = {
          runner: isPidAlive(pids.runnerPid),
          sameGroup: isPidAlive(pids.sameGroupPid),
          detachedJob: isPidAlive(pids.detachedJobPid),
          grand: isPidAlive(pids.grandPid),
        };
      }
    });

    await sup.start();
    await waitFor(() => sup.status().state === "stopped", 6_000);

    expect(observed.aliveAtStopped).toEqual({
      runner: false,
      sameGroup: false,
      detachedJob: false,
      grand: false,
    });
  });

  test("cancelPairing() and dispose() immediately kill and reap an in-flight pairing process without waiting on timeout", async () => {
    const pairPidFile = join(root, "slow-pair.pid");
    const slowPairEntry = join(root, "slow-pair.ts");
    writeFileSync(
      slowPairEntry,
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pairPidFile)}, String(process.pid));
console.log("Code: CAN·999");
console.log("Open http://127.0.0.1:4000/pair?code=CAN999");
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
    );

    const sup = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: slowPairEntry,
        gracefulStopTimeoutMs: 150,
      }),
    );

    let promptSeen = false;
    const pairPromise = sup.pair({
      serverUrl: "http://127.0.0.1:4000",
      timeoutMs: 60_000,
      onPrompt: () => {
        promptSeen = true;
      },
    });
    // Attach catch immediately so unhandled rejection never fires during shutdown race.
    const pairOutcome = pairPromise.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    await waitFor(() => promptSeen && Bun.file(pairPidFile).size > 0, 4_000);
    const pairChildPid = Number(readFileSync(pairPidFile, "utf8").trim());
    const subreaperPid = sup.status().pid as number;
    expect(isPidAlive(pairChildPid)).toBe(true);

    const t0 = Date.now();
    await sup.dispose();
    const elapsedMs = Date.now() - t0;

    const outcome = await pairOutcome;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.err).toBeInstanceOf(RunnerPairError);
      expect((outcome.err as RunnerPairError).code).toBe("cancelled");
    }
    expect(elapsedMs).toBeLessThan(2_000);
    expect(isPidAlive(pairChildPid)).toBe(false);
    expect(isPidAlive(subreaperPid)).toBe(false);
  });

  test("redacts multiline and folded continuation credentials across child stdout and stderr without corrupting normal logs", async () => {
    writePairedRunnerConfig(runnerHome, "http://127.0.0.1:4000");

    const nextLineAuth = ["next", "line", "bearer", "val1"].join("_");
    const foldedAuth = ["folded", "cont", "bearer", "val2"].join("_");
    const cookieCont = ["cookie", "cont", "secret", "val3"].join("_");
    const sameIndentCookie = ["same", "indent", "cookie", "val3b"].join("_");
    const stderrCookie = ["stderr", "same", "cookie", "val3c"].join("_");
    const cookieNamedTok = ["cookie", "tok", "out", "val3d"].join("_");
    const cookieNamedOther = ["cookie", "other", "out", "val3e"].join("_");
    const cookieNamedMore = ["cookie", "more", "out", "val3f"].join("_");
    const errCookieNamedTok = ["cookie", "tok", "err", "val3g"].join("_");
    const errCookieNamedOther = ["cookie", "other", "err", "val3h"].join("_");
    const errCookieNamedMore = ["cookie", "more", "err", "val3i"].join("_");
    const jsonNextLine = ["json", "next", "tok", "val4"].join("_");
    const unclosedQuoteCont = ["unclosed", "quote", "val5"].join("_");
    const mixedQuoteHead = ["mixed", "sq", "head", "val5b"].join("_");
    const mixedQuoteCont = ["mixed", "sq", "cont", "val5c"].join("_");
    const stderrMixedCont = ["stderr", "sq", "cont", "val5d"].join("_");
    const pemBegin = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
    const pemEnd = ["-----END", "PRIVATE", "KEY-----"].join(" ");
    const pemBody = ["MIIE", "fake", "pem", "body", "val6"].join("_");
    const stderrCont = ["stderr", "folded", "key", "val7"].join("_");

    const entry = join(root, "multiline-secrets.ts");
    writeFileSync(
      entry,
      `
process.stdout.write("Authorization:\\n");
process.stdout.write("  Bearer " + ${JSON.stringify(nextLineAuth)} + "\\n");
process.stdout.write("  " + ${JSON.stringify(foldedAuth)} + "\\n");
process.stdout.write("Host: app.vanr.dev\\n");
process.stdout.write("Cookie: session=abc;\\n");
process.stdout.write("  refresh=" + ${JSON.stringify(cookieCont)} + ";\\n");
process.stdout.write("same_indent=" + ${JSON.stringify(sameIndentCookie)} + "\\n");
process.stdout.write("Cookie: sid=pop1\\n");
process.stdout.write("token=" + ${JSON.stringify(cookieNamedTok)} + "; other=" + ${JSON.stringify(cookieNamedOther)} + "\\n");
process.stdout.write("more=" + ${JSON.stringify(cookieNamedMore)} + "\\n");
process.stdout.write("X-Status: ok\\n");
process.stdout.write("{\\n");
process.stdout.write("\\"token\\":\\n");
process.stdout.write("  \\"" + ${JSON.stringify(jsonNextLine)} + "\\",\\n");
process.stdout.write("  \\"status\\": \\"healthy\\"\\n");
process.stdout.write("}\\n");
process.stdout.write("\\"secret\\": \\"partA\\n");
process.stdout.write(${JSON.stringify(unclosedQuoteCont)} + "\\"\\n");
process.stdout.write("password='" + ${JSON.stringify(mixedQuoteHead)} + "\\"dq\\n");
process.stdout.write(${JSON.stringify(mixedQuoteCont)} + "'\\n");
process.stdout.write(${JSON.stringify(pemBegin)} + "\\n");
process.stdout.write(${JSON.stringify(pemBody)} + "\\n");
process.stdout.write(${JSON.stringify(pemEnd)} + "\\n");
process.stderr.write("Cookie: sid=xyz;\\n");
process.stderr.write("other=" + ${JSON.stringify(stderrCookie)} + "\\n");
process.stderr.write("Cookie: sid=pop2\\n");
process.stderr.write("token=" + ${JSON.stringify(errCookieNamedTok)} + "; other=" + ${JSON.stringify(errCookieNamedOther)} + "\\n");
process.stderr.write("more=" + ${JSON.stringify(errCookieNamedMore)} + "\\n");
process.stderr.write("X-Status: err-ok\\n");
process.stderr.write("password='head\\"dq\\n");
process.stderr.write(${JSON.stringify(stderrMixedCont)} + "'\\n");
process.stderr.write("X-API-Key: head1\\\\\\n");
process.stderr.write(${JSON.stringify(stderrCont)} + "\\n");
process.stdout.write("after-multiline-check\\n");
process.exit(0);
`,
    );

    const sup = track(new RunnerSupervisor({ runnerHome, runnerEntry: entry }));
    await sup.start();
    await waitFor(() => sup.status().state === "stopped", 4_000);
    await waitFor(() => sup.logs().some((l) => l.message === "after-multiline-check"), 4_000);

    const messages = sup.logs().map((l) => l.message);
    for (const secret of [
      nextLineAuth,
      foldedAuth,
      cookieCont,
      sameIndentCookie,
      stderrCookie,
      cookieNamedTok,
      cookieNamedOther,
      cookieNamedMore,
      errCookieNamedTok,
      errCookieNamedOther,
      errCookieNamedMore,
      jsonNextLine,
      unclosedQuoteCont,
      mixedQuoteHead,
      mixedQuoteCont,
      stderrMixedCont,
      pemBody,
      stderrCont,
    ]) {
      for (const msg of messages) {
        expect(msg).not.toContain(secret);
      }
    }
    expect(messages.some((m) => m.includes("Host: app.vanr.dev"))).toBe(true);
    expect(messages.some((m) => m === "X-Status: ok")).toBe(true);
    expect(messages.some((m) => m === "X-Status: err-ok")).toBe(true);
    expect(messages.some((m) => m.includes('"status": "healthy"'))).toBe(true);
    expect(messages.some((m) => m === "after-multiline-check")).toBe(true);
  });
});
