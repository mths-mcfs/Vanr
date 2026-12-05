import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRunnerEnv,
  inspectRunnerPairing,
  RUNNER_AUTO_UPDATE_ENV,
  RUNNER_HOME_ENV,
  RunnerPairError,
  RunnerSupervisor,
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

  test("D5-5: refuses to spawn when unpaired, incomplete, or symlinked (never auto-pairs)", async () => {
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

    // Incomplete config (missing token) is also rejected as unpaired.
    mkdirSync(runnerHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(runnerHome, "config.json"), JSON.stringify({ server: "http://127.0.0.1:4000" }));
    expect(inspectRunnerPairing(runnerHome).paired).toBe(false);
    expect((await sup.start()).state).toBe("unpaired");

    // Symlinked runner config is rejected.
    const realTarget = join(root, "real-cfg.json");
    writeFileSync(
      realTarget,
      JSON.stringify({ server: "http://127.0.0.1:4000", token: ["tok", "link", "1"].join("_") }),
    );
    rmSync(join(runnerHome, "config.json"));
    symlinkSync(realTarget, join(runnerHome, "config.json"));
    expect(inspectRunnerPairing(runnerHome).reason).toBe("symlink_rejected");
    expect((await sup.start()).state).toBe("unpaired");
  });

  test("builds clean allowlisted child env without leaking arbitrary host secrets", async () => {
    const hostSecret = ["host", "secret", "val", "999"].join("-");
    const env = buildRunnerEnv({
      runnerHome,
      autoUpdate: false,
      baseEnv: {
        PATH: "/usr/bin",
        HOME: "/home/alice",
        HOST_SECRET_API_KEY: hostSecret,
        AWS_SECRET_ACCESS_KEY: hostSecret,
      },
    });
    expect(env[RUNNER_HOME_ENV]).toBe(runnerHome);
    expect(env[RUNNER_AUTO_UPDATE_ENV]).toBe("0");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOST_SECRET_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();

    // Verify with a real spawned child process.
    writePairedRunnerConfig(runnerHome, "http://127.0.0.1:4000");
    const envOut = join(root, "child-env.json");
    const entry = join(root, "env-runner.ts");
    writeFileSync(
      entry,
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({
  home: process.env[${JSON.stringify(RUNNER_HOME_ENV)}] ?? null,
  autoUpdate: process.env[${JSON.stringify(RUNNER_AUTO_UPDATE_ENV)}] ?? null,
  leaked: process.env.HOST_SECRET_API_KEY ?? null,
}));
setInterval(() => {}, 1000);
`,
    );

    const sup = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: entry,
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
      autoUpdate: string | null;
      leaked: string | null;
    };
    expect(seen.home).toBe(runnerHome);
    expect(seen.autoUpdate).toBe("0");
    expect(seen.leaked).toBeNull();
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

    // Three concurrent starts spawn only one child.
    const [s1, s2, s3] = await Promise.all([sup.start(), sup.start(), sup.start()]);
    expect(s1.state).toBe("running");
    expect(s1.pid).not.toBeNull();
    expect(s2.pid).toBe(s1.pid);
    expect(s3.pid).toBe(s1.pid);
    await waitFor(() => Bun.file(spawnLog).size > 0);
    const firstPids = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
    expect(firstPids).toHaveLength(1);

    // Concurrent restart + stop leaves runner cleanly stopped with zero live PIDs.
    const [restarted, stopped] = await Promise.all([sup.restart(), sup.stop()]);
    expect(restarted.state).toBe("running");
    expect(restarted.pid).not.toBeNull();
    expect(restarted.pid).not.toBe(s1.pid);
    expect(stopped.state).toBe("stopped");
    expect(stopped.pid).toBeNull();

    expect(isPidAlive(s1.pid as number)).toBe(false);
    expect(isPidAlive(restarted.pid as number)).toBe(false);

    const loggedPids = readFileSync(spawnLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((p) => Number(p));
    for (const pid of loggedPids) {
      expect(isPidAlive(pid)).toBe(false);
    }
  });

  test("handles exit code state machine (0 stopped, 2 auth_required, 3 outdated, 75 controlled restart, crash circuit breaker)", async () => {
    writePairedRunnerConfig(runnerHome, "http://127.0.0.1:4000");

    // Exit 0 -> stopped without restart.
    const exit0Entry = join(root, "exit0.ts");
    writeFileSync(exit0Entry, `console.log("clean bye"); process.exit(0);`);
    const sup0 = track(new RunnerSupervisor({ runnerHome, runnerEntry: exit0Entry }));
    await sup0.start();
    await waitFor(() => sup0.status().state === "stopped");
    expect(sup0.status().lastExitCode).toBe(0);

    // Exit 2 -> terminal auth_required (no crash-loop).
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

    // Exit 3 -> terminal outdated (no crash-loop).
    const exit3Entry = join(root, "exit3.ts");
    writeFileSync(exit3Entry, `process.exit(3);`);
    const sup3 = track(new RunnerSupervisor({ runnerHome, runnerEntry: exit3Entry, backoffBaseMs: 20 }));
    await sup3.start();
    await waitFor(() => sup3.status().state === "outdated");
    expect(sup3.status().lastExitCode).toBe(3);

    // Exit 75 -> immediate controlled restart into healthy running process.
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

    // Unexpected crash -> exponential backoff up to circuit breaker -> terminal failed.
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

  test("reaps real child cleanly on SIGTERM and escalates stubborn SIGTERM-ignoring child to SIGKILL with zero orphans", async () => {
    writePairedRunnerConfig(runnerHome, "http://127.0.0.1:4000");

    // 1. Graceful SIGTERM child.
    const gracefulEntry = join(root, "graceful.ts");
    writeFileSync(
      gracefulEntry,
      `
console.log("graceful-ready");
process.on("SIGTERM", () => {
  console.log("graceful-sigterm");
  process.exit(0);
});
setInterval(() => {}, 1000);
`,
    );
    const supGraceful = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: gracefulEntry,
        gracefulStopTimeoutMs: 1_000,
      }),
    );
    const st1 = await supGraceful.start();
    const gracefulPid = st1.pid as number;
    expect(gracefulPid).toBeGreaterThan(0);
    await waitFor(() => supGraceful.logs().some((l) => l.message.includes("graceful-ready")));
    expect(isPidAlive(gracefulPid)).toBe(true);

    const stopped1 = await supGraceful.stop();
    expect(stopped1.state).toBe("stopped");
    expect(isPidAlive(gracefulPid)).toBe(false);

    // 2. Stubborn child that ignores SIGTERM and spawns a grandchild in the same process group.
    const grandchildPidFile = join(root, "grandchild.pid");
    const stubbornEntry = join(root, "stubborn.ts");
    writeFileSync(
      stubbornEntry,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  console.log("ignoring-sigterm");
});
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
console.log("stubborn-ready");
setInterval(() => {}, 1000);
`,
    );

    const supStubborn = track(
      new RunnerSupervisor({
        runnerHome,
        runnerEntry: stubbornEntry,
        gracefulStopTimeoutMs: 120,
      }),
    );
    const st2 = await supStubborn.start();
    const stubbornPid = st2.pid as number;
    expect(stubbornPid).toBeGreaterThan(0);
    await waitFor(
      () =>
        supStubborn.logs().some((l) => l.message.includes("stubborn-ready")) &&
        Bun.file(grandchildPidFile).size > 0,
    );
    const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    expect(isPidAlive(stubbornPid)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    const stopped2 = await supStubborn.stop();
    expect(stopped2.state).toBe("stopped");
    expect(stopped2.lastSignal).toBe("SIGKILL");
    expect(isPidAlive(stubbornPid)).toBe(false);
    // Process group kill also reaps the grandchild so zero orphans remain.
    await waitFor(() => !isPidAlive(grandchildPid), 1_000);
    expect(isPidAlive(grandchildPid)).toBe(false);
  });

  test("live mock Vanr server round-trip: explicit pair -> redacted logs -> start -> connected -> clean SIGTERM reap", async () => {
    const issuedDeviceCode = ["pair", "live", "device", "01"].join("_");
    const issuedRunnerToken = ["vanr", "live", "runner", "tok99"].join("_");
    const issuedSession = ["sess", "live", "99"].join("_");
    const seenSessions: string[] = [];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/v1/runner-pairings") {
          return Response.json({
            deviceCode: issuedDeviceCode,
            userCode: "ABC123",
            verificationUrl: `${url.origin}/pair?code=ABC123`,
            expiresIn: 60,
            interval: 1,
          });
        }
        if (req.method === "POST" && url.pathname === "/api/v1/runner-pairings/token") {
          const body = (await req.json()) as { deviceCode?: string };
          if (body.deviceCode !== issuedDeviceCode) {
            return Response.json({ error: "access_denied" }, { status: 400 });
          }
          return Response.json({
            token: issuedRunnerToken,
            runnerId: "runner_live_1",
            name: "Desktop Embedded",
            workspace: { id: "ws_live_1", name: "Live Workspace" },
          });
        }
        if (req.method === "POST" && url.pathname === "/api/v1/runners/session") {
          const auth = req.headers.get("authorization") ?? "";
          seenSessions.push(auth);
          if (auth !== `Bearer ${issuedRunnerToken}`) {
            return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
          }
          return Response.json({ session: issuedSession, credential: issuedRunnerToken });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const serverUrl = `http://127.0.0.1:${server.port}`;
      const liveStub = join(root, "live-runner-stub.ts");
      writeFileSync(
        liveStub,
        `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.VANR_RUNNER_HOME;
const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string) => rest.find((a) => a.startsWith(name + "="))?.slice(name.length + 1);

if (cmd === "pair") {
  const srv = flag("--server");
  const startRes = await fetch(srv + "/api/v1/runner-pairings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: flag("--name") ?? "Desktop" }),
  });
  const started = await startRes.json();
  console.log("Code: " + started.userCode);
  console.log("Open " + started.verificationUrl + " and confirm this environment.");
  const tokRes = await fetch(srv + "/api/v1/runner-pairings/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceCode: started.deviceCode }),
  });
  const body = await tokRes.json();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    server: srv,
    runnerId: body.runnerId,
    name: body.name,
    token: body.token,
    workspaceId: body.workspace.id,
    workspaceName: body.workspace.name,
  }), { mode: 0o600 });
  // Intentionally emit token in stdout to verify LogRingBuffer redacts it before storage.
  console.log("paired Bearer " + body.token + " deviceCode=" + started.deviceCode);
  process.exit(0);
}

if (cmd === "start") {
  const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  const res = await fetch(cfg.server + "/api/v1/runners/session", {
    method: "POST",
    headers: { authorization: "Bearer " + cfg.token, "content-type": "application/json" },
    body: JSON.stringify({ runnerId: cfg.runnerId }),
  });
  if (!res.ok) process.exit(2);
  console.log("runner-connected workspace=" + cfg.workspaceId);
  process.on("SIGTERM", () => {
    console.log("runner-graceful-exit");
    process.exit(0);
  });
  setInterval(() => {}, 1000);
}
`,
      );

      const sup = track(
        new RunnerSupervisor({
          runnerHome,
          runnerEntry: liveStub,
          gracefulStopTimeoutMs: 1_000,
        }),
      );

      // Must start unpaired before explicit pair().
      expect((await sup.start()).state).toBe("unpaired");

      const prompts: { userCode?: string; verificationUrl?: string }[] = [];
      const pairCode = ["pair", "user", "ABC123"].join("_");
      const pairRes = await sup.pair({
        serverUrl,
        code: pairCode,
        name: "Desktop Embedded",
        timeoutMs: 10_000,
        onPrompt: (p) => prompts.push(p),
      });

      expect(pairRes.paired).toBe(true);
      expect(pairRes.serverUrl).toBe(serverUrl);
      expect(pairRes.runnerId).toBe("runner_live_1");
      expect(pairRes.workspaceId).toBe("ws_live_1");
      expect(pairRes.userCode).toBe("ABC123");
      expect(pairRes.verificationUrl).toBe(`${serverUrl}/pair?code=ABC123`);
      expect(prompts.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(pairRes)).not.toContain(issuedRunnerToken);

      // Start embedded runner and verify live connection to mock server.
      const running = await sup.start();
      expect(running.state).toBe("running");
      const pid = running.pid as number;
      await waitFor(() => sup.logs().some((l) => l.message.includes("runner-connected workspace=ws_live_1")));
      expect(seenSessions).toEqual([`Bearer ${issuedRunnerToken}`]);

      // Logs must never store raw tokens or pairing secrets.
      for (const entry of sup.logs()) {
        expect(entry.message).not.toContain(issuedRunnerToken);
        expect(entry.message).not.toContain(issuedDeviceCode);
        expect(entry.message).not.toContain(pairCode);
      }

      const stopped = await sup.stop();
      expect(stopped.state).toBe("stopped");
      expect(isPidAlive(pid)).toBe(false);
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
    await expect(sup.pair({ serverUrl: "http://127.0.0.1:4000", code: "--injected-flag" })).rejects.toThrow(
      RunnerPairError,
    );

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

  test("integrates with the real apps/runner/src/main.ts CLI for pairing and exit-code/SIGTERM handling", async () => {
    const devCode = ["dev", "real", "code", "01"].join("_");
    const runnerTok = ["vanr", "real", "runner", "tok01"].join("_");
    let sessionAttempts = 0;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/v1/runner-pairings") {
          return Response.json({
            deviceCode: devCode,
            userCode: "XYZ789",
            verificationUrl: `${url.origin}/pair?code=XYZ789`,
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
      // Omit runnerEntry so resolveRunnerEntry picks the real monorepo apps/runner/src/main.ts.
      const sup = track(
        new RunnerSupervisor({
          runnerHome,
          gracefulStopTimeoutMs: 1_000,
        }),
      );

      const pairRes = await sup.pair({
        serverUrl,
        name: "Real CLI Runner",
        exec: false,
        timeoutMs: 10_000,
      });

      expect(pairRes.paired).toBe(true);
      expect(pairRes.runnerId).toBe("runner_real_cli");
      expect(pairRes.workspaceId).toBe("ws_real");
      expect(pairRes.userCode).toBe("XYZ·789");
      expect(pairRes.verificationUrl).toBe(`${serverUrl}/pair?code=XYZ789`);

      // Real runner starts, calls /api/v1/runners/session, gets 401, exits 2 -> terminal auth_required.
      await sup.start();
      await waitFor(() => sup.status().state === "auth_required", 8_000);
      expect(sessionAttempts).toBe(1);
      expect(sup.status().lastExitCode).toBe(2);
      expect(sup.status().pid).toBeNull();
      for (const entry of sup.logs()) {
        expect(entry.message).not.toContain(runnerTok);
      }
    } finally {
      server.stop(true);
    }
  });
});
