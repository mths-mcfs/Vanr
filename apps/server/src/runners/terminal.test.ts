// Live HTTP + WebSocket + POSIX Bun.Terminal integration tests for interactive terminal keyboard takeover.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import {
  INTERACTIVE_TERMINAL_FEATURE,
  RUNNER_PROTOCOL,
  type ServerFrame,
  serverFrame,
  TERMINAL_INPUT_MAX_BYTES,
} from "@vanr/engine/runner-protocol";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { RunnerClient } from "../../../runner/src/client";
import { writeConfig } from "../../../runner/src/config";
import { ptyAvailable } from "../../../runner/src/ops";
import { type CommandSandbox, sandboxOff } from "../../../runner/src/sandbox";
import { type Browser, SERVER_TEST_MS, settle, signedIn, startTestServer } from "../../test/harness";
import { swapPrincipal } from "../../test/principal";
import { mintSession } from "../../test/protocol-runner";
import type { AppEnv } from "../context";
import { createWorkspace, joinWorkspace } from "../members";
import { registerRunners } from "../routes/runners";
import { mayStopRun } from "../run-access";
import type { RunningServer } from "../server";
import { registerWorkspaceScope } from "../workspace-scope";

let server: RunningServer;
const clockAheadMs = 0;
const tmpDir = mkdtempSync(join(tmpdir(), "vanr-terminal-route-"));
const openSockets: WebSocket[] = [];
const liveClients: RunnerClient[] = [];

beforeAll(async () => {
  server = await startTestServer({ now: () => new Date(Date.now() + clockAheadMs) });
}, SERVER_TEST_MS);

afterAll(async () => {
  for (const client of liveClients) await client.stop();
  for (const ws of openSockets) ws.close();
  await server.stop();
  rmSync(tmpDir, { recursive: true, force: true });
}, SERVER_TEST_MS);

let seq = 0;
const nextEmail = (prefix: string) => `${prefix}${++seq}@terminal.test`;

async function api(
  actor: { browser: Browser },
  method: string,
  path: string,
  payload?: unknown,
  extraHeaders?: Record<string, string>,
) {
  const res = extraHeaders
    ? await actor.browser.fetch(path, {
        method,
        headers: { "content-type": "application/json", ...extraHeaders },
        body:
          payload === undefined
            ? method === "GET" || method === "DELETE"
              ? undefined
              : "{}"
            : JSON.stringify(payload),
      })
    : await actor.browser.json(path, method, payload);
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: test helper inspects JSON payloads directly
  const body: any = text ? JSON.parse(text) : null;
  return { status: res.status, headers: res.headers, body };
}

async function waitForTerminalStatus(
  actor: { browser: Browser },
  ws: string,
  runId: string,
  predicate: (body: {
    active?: boolean;
    interactive?: boolean;
    attemptId?: string | null;
    reason?: string;
  }) => boolean,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  let last = await api(actor, "GET", `${ws}/runs/${runId}/terminal`);
  while (!predicate(last.body ?? {})) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for terminal status; last=${JSON.stringify(last.body)}`);
    }
    await Bun.sleep(15);
    last = await api(actor, "GET", `${ws}/runs/${runId}/terminal`);
  }
  return last;
}

async function connectMockRunner(
  credential: string,
  features: string[],
  sandbox: { state: "off" | "on"; engine: "bubblewrap" | null; reason: string | null } = {
    state: "off",
    engine: null,
    reason: null,
  },
) {
  const minted = await mintSession(server.url, credential);
  expect(minted.status).toBe(200);
  const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/api/v1/runners/connect`);
  openSockets.push(ws);
  const frames: ServerFrame[] = [];
  const waiters: { match: (f: ServerFrame) => boolean; resolve: (f: ServerFrame) => void }[] = [];
  ws.addEventListener("message", (ev) => {
    const parsed = serverFrame.parse(JSON.parse(String(ev.data)));
    for (const w of [...waiters]) {
      if (w.match(parsed)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(parsed);
        return;
      }
    }
    frames.push(parsed);
  });
  const next = (match: (f: ServerFrame) => boolean, timeoutMs = 5000) => {
    const existing = frames.find(match);
    if (existing) {
      frames.splice(frames.indexOf(existing), 1);
      return Promise.resolve(existing);
    }
    return new Promise<ServerFrame>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs);
      waiters.push({
        match,
        resolve: (f) => {
          clearTimeout(timer);
          resolve(f);
        },
      });
    });
  };
  await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve(), { once: true }));
  ws.send(
    JSON.stringify({
      type: "hello",
      session: minted.body.session,
      version: "0.2.0",
      protocol: RUNNER_PROTOCOL,
      os: process.platform,
      arch: process.arch,
      hostname: "mock-host",
      workDir: "/tmp/work",
      paused: false,
      access: { folders: [], tools: { claude: false, codex: false, commands: true, browser: false } },
      browser: false,
      executors: [],
      cli: {},
      jobs: [],
      sandbox,
      features,
    }),
  );
  await next((f) => f.type === "welcome");
  return {
    next,
    send: (frame: unknown) => ws.send(JSON.stringify(frame)),
    close: () => ws.close(),
  };
}

async function pairRunner(
  ownerActor: { browser: Browser },
  workspaceId: string,
  name: string,
): Promise<{ runnerId: string; credential: string }> {
  const start = await fetch(`${server.url}/api/v1/runner-pairings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hostname: name,
      os: process.platform,
      arch: process.arch,
      name,
      version: "0.2.0",
    }),
  });
  const started = (await start.json()) as { deviceCode: string; userCode: string };
  const confirm = await api(
    ownerActor,
    "POST",
    `/api/v1/workspaces/${workspaceId}/runner-pairings/${started.userCode}/confirm`,
    { name },
  );
  expect(confirm.status).toBe(200);
  const poll = await fetch(`${server.url}/api/v1/runner-pairings/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceCode: started.deviceCode }),
  });
  const token = (await poll.json()) as { runnerId: string; token: string };
  return { runnerId: token.runnerId, credential: token.token };
}

async function setupFixture() {
  const owner = await signedIn(server, "Owner", nextEmail("owner"));
  const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
    name: "Terminal Test",
    context: "",
    user: owner.user,
  });
  const admin = await signedIn(server, "Admin", nextEmail("admin"));
  const initiator = await signedIn(server, "Initiator", nextEmail("initiator"));
  const agentOwner = await signedIn(server, "AgentOwner", nextEmail("agent-owner"));
  const viewer = await signedIn(server, "Viewer", nextEmail("viewer"));
  const outsider = await signedIn(server, "Outsider", nextEmail("outsider"));
  await joinWorkspace(server.deps.db, { workspaceId, userId: admin.user.id, name: "Admin", role: "admin" });
  await joinWorkspace(server.deps.db, {
    workspaceId,
    userId: initiator.user.id,
    name: "Initiator",
    role: "member",
  });
  await joinWorkspace(server.deps.db, {
    workspaceId,
    userId: agentOwner.user.id,
    name: "AgentOwner",
    role: "member",
  });
  await joinWorkspace(server.deps.db, {
    workspaceId,
    userId: viewer.user.id,
    name: "Viewer",
    role: "member",
  });
  await joinWorkspace(server.deps.db, {
    workspaceId,
    userId: outsider.user.id,
    name: "Outsider",
    role: "member",
  });

  // Private channel that outsider cannot read.
  const privateChannelId = newId("ch");
  await server.deps.db.insert(schema.channels).values({
    id: privateChannelId,
    workspaceId,
    name: `priv-${++seq}`,
    visibility: "private",
    createdBy: owner.user.id,
  });
  await server.deps.db.insert(schema.channelMemberships).values([
    { channelId: privateChannelId, memberType: "person", memberId: owner.user.id },
    { channelId: privateChannelId, memberType: "person", memberId: initiator.user.id },
  ]);

  const agentId = newId("agt");
  await swapPrincipal(server.deps.db, {
    id: agentId,
    workspaceId,
    name: "Builder",
    handle: `builder${++seq}`,
    model: "claude-haiku-5-5",
    ownerUserId: agentOwner.user.id,
    visibilityMode: "everyone",
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });

  const makeRun = async (channelId: string, initiatedBy = initiator.user.id) => {
    const sourceMessageId = newId("msg");
    await server.deps.db.insert(schema.messages).values({
      id: sourceMessageId,
      workspaceId,
      channelId,
      authorKind: "person",
      authorId: initiatedBy,
      body: "run interactive command",
    });
    const runId = newId("run");
    await server.deps.db.insert(schema.runs).values({
      id: runId,
      workspaceId,
      agentId,
      channelId,
      sourceMessageId,
      status: "running",
      what: "Interactive command",
      model: "claude-haiku-5-5",
    });
    return runId;
  };

  return {
    workspaceId,
    defaultChannelId,
    privateChannelId,
    agentId,
    ws: `/api/v1/workspaces/${workspaceId}`,
    owner,
    admin,
    initiator,
    agentOwner,
    viewer,
    outsider,
    makeRun,
  };
}

describe("interactive live terminal HTTP endpoints", () => {
  test("live POSIX Bun.Terminal end-to-end: takeover, resize, stdin input, output, and zero keystrokes in logs", async () => {
    if (!ptyAvailable()) return;
    const fx = await setupFixture();
    const runId = await fx.makeRun(fx.defaultChannelId);
    // Initiator pairs their own runner so they satisfy both D5-1 initiator and runner-use checks.
    const paired = await pairRunner(fx.initiator, fx.workspaceId, "live-pty");
    const home = join(tmpDir, `runner-${++seq}`);
    writeConfig(home, {
      server: server.url,
      runnerId: paired.runnerId,
      name: "live-pty",
      token: paired.credential,
      workspaceId: fx.workspaceId,
      workspaceName: "Terminal Test",
      workDir: join(tmpDir, `work-${seq}`),
      access: { folders: [], tools: { claude: false, codex: false, commands: true, browser: false } },
      paused: false,
      maxConcurrentJobs: 2,
      jobMaxSeconds: 60,
      sandbox: false,
      autoUpdate: false,
    });
    const client = new RunnerClient({
      home,
      executors: [],
      browser: null,
      sandbox: sandboxOff(),
      backoffBaseMs: 20,
    });
    liveClients.push(client);
    client.start();
    await client.ready();
    expect(server.deps.runners.has(paired.runnerId, INTERACTIVE_TERMINAL_FEATURE)).toBe(true);

    const attemptId = newId("ta");
    const execPromise = server.deps.runners.call<"exec", { exitCode: number | null; stdout: string }>(
      paired.runnerId,
      "exec",
      {
        command: 'read -r answer && stty size && echo "GOT:$answer"',
        pty: { cols: 80, rows: 24 },
        interactive: true,
        timeoutSeconds: 15,
      },
      {
        agent: { id: fx.agentId, handle: "builder" },
        onOutput: () => {},
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId,
          initiatedBy: fx.initiator.user.id,
        },
      },
    );

    // Wait for runner to confirm live POSIX PTY ready.
    const deadline = Date.now() + 5000;
    while (!server.deps.runners.getTerminalStatus(fx.workspaceId, runId).interactive) {
      if (Date.now() > deadline) throw new Error("timed out waiting for interactive PTY ready");
      await Bun.sleep(15);
    }

    // Channel viewer and cancel-only agent owner both receive 403 (D5-1).
    expect(
      mayStopRun(
        { userId: fx.agentOwner.user.id, role: "member" },
        { ownerUserId: fx.agentOwner.user.id, initiatedBy: fx.initiator.user.id },
      ),
    ).toBe(true);
    const viewerStatus = await api(fx.viewer, "GET", `${fx.ws}/runs/${runId}/terminal`);
    expect(viewerStatus.status).toBe(200);
    expect(viewerStatus.headers.get("cache-control")).toBe("no-store");
    expect("leaseId" in viewerStatus.body).toBe(false);
    expect(viewerStatus.body).toMatchObject({
      active: true,
      interactive: true,
      attemptId,
      canTakeover: false,
      heldByMe: false,
    });
    expect(
      (
        await api(fx.viewer, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId,
          leaseId: "lease-viewer",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(fx.agentOwner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId,
          leaseId: "lease-owner",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(fx.agentOwner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
          attemptId,
          leaseId: "lease-owner",
          data: "x",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(fx.agentOwner, "POST", `${fx.ws}/runs/${runId}/terminal/resize`, {
          attemptId,
          leaseId: "lease-owner",
          cols: 90,
          rows: 30,
        })
      ).status,
    ).toBe(403);

    const leaseId = "lease-tab-1";
    const typedInput = "interactive-probe-input-98765";
    const capturedLogs: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      capturedLogs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      // Initiator acquires keyboard takeover; admin cannot steal while initiator holds lease.
      const take = await api(fx.initiator, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
        action: "acquire",
        attemptId,
        leaseId,
      });
      expect(take.status).toBe(200);
      expect("leaseId" in take.body).toBe(false);
      expect(take.body).toMatchObject({
        interactive: true,
        attemptId,
        heldByMe: true,
        canTakeover: true,
      });
      // Other users never see any leaseId field.
      const adminStatus = await api(fx.admin, "GET", `${fx.ws}/runs/${runId}/terminal`);
      expect("leaseId" in adminStatus.body).toBe(false);
      expect(adminStatus.body).toMatchObject({ heldByMe: false });
      expect(
        (
          await api(fx.admin, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
            action: "acquire",
            attemptId,
            leaseId: "lease-admin",
          })
        ).status,
      ).toBe(409);

      // Resize PTY and send live keystroke while capturing stderr audit logs.
      const resizeRes = await api(fx.initiator, "POST", `${fx.ws}/runs/${runId}/terminal/resize`, {
        attemptId,
        leaseId,
        cols: 124,
        rows: 38,
      });
      expect(resizeRes.status).toBe(200);
      expect(resizeRes.body).toMatchObject({ cols: 124, rows: 38 });

      const inputRes = await api(fx.initiator, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
        attemptId,
        leaseId,
        data: `${typedInput}\n`,
      });
      expect(inputRes.status).toBe(200);
      expect(inputRes.body.ok).toBe(true);
    } finally {
      process.stderr.write = origWrite;
    }

    // Audit log records takeover lifecycle only — zero per-keystroke/resize telemetry and zero raw keystrokes.
    const auditLog = capturedLogs.join("");
    expect(auditLog).toContain("runner.terminal_takeover");
    expect(auditLog).toContain(fx.initiator.user.id);
    expect(auditLog).toContain(runId);
    expect(auditLog).not.toContain("runner.terminal_input");
    expect(auditLog).not.toContain("runner.terminal_resize");
    expect(auditLog).not.toContain(typedInput);

    const execResult = await execPromise;
    expect(execResult.exitCode).toBe(0);
    expect(execResult.stdout).toContain("38 124");
    expect(execResult.stdout).toContain(`GOT:${typedInput}`);

    // Once command exits, terminal endpoints return 409.
    expect(
      (
        await api(fx.initiator, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId,
          leaseId,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(fx.initiator, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
          attemptId,
          leaseId,
          data: "late\n",
        })
      ).status,
    ).toBe(409);
  }, 20_000);

  test("enforces attemptId binding across sequential attempts and per-tab leaseId across two tabs of same user", async () => {
    const fx = await setupFixture();
    const runId = await fx.makeRun(fx.defaultChannelId, fx.owner.user.id);
    const paired = await pairRunner(fx.owner, fx.workspaceId, "lease-attempt-runner");
    const runner = await connectMockRunner(paired.credential, [INTERACTIVE_TERMINAL_FEATURE]);

    // Attempt A becomes ready and Tab 1 acquires it.
    const attemptA = newId("ta");
    const callA = server.deps.runners.call(
      paired.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId: attemptA,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const reqA = await runner.next((f) => f.type === "request");
    const reqAId = reqA.type === "request" ? reqA.id : "";
    runner.send({
      type: "output",
      id: reqAId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.owner,
      fx.ws,
      runId,
      (s) => s.interactive === true && s.attemptId === attemptA,
    );

    const tab1 = "lease-tab-1";
    const tab2 = "lease-tab-2";
    const acq1 = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
      action: "acquire",
      attemptId: attemptA,
      leaseId: tab1,
    });
    expect(acq1.status).toBe(200);
    expect("leaseId" in acq1.body).toBe(false);
    expect(acq1.body).toMatchObject({ attemptId: attemptA, heldByMe: true });

    // Major 2: GET /terminal NEVER discloses leaseId; Tab 2 of the SAME user (no header or different
    // X-Terminal-Lease-Id) gets heldByMe: false, while Tab 1 sending its own X-Terminal-Lease-Id gets heldByMe: true.
    const tab2NoHeader = await api(fx.owner, "GET", `${fx.ws}/runs/${runId}/terminal`);
    expect(tab2NoHeader.status).toBe(200);
    expect("leaseId" in tab2NoHeader.body).toBe(false);
    expect(tab2NoHeader.body).toMatchObject({
      attemptId: attemptA,
      controllerUserId: fx.owner.user.id,
      heldByMe: false,
    });
    const tab2WrongHeader = await api(fx.owner, "GET", `${fx.ws}/runs/${runId}/terminal`, undefined, {
      "x-terminal-lease-id": tab2,
    });
    expect("leaseId" in tab2WrongHeader.body).toBe(false);
    expect(tab2WrongHeader.body).toMatchObject({
      attemptId: attemptA,
      controllerUserId: fx.owner.user.id,
      heldByMe: false,
    });
    // Minor 5: query-string ?leaseId= fallback is NOT accepted on GET /terminal.
    const tab1QueryOnly = await api(fx.owner, "GET", `${fx.ws}/runs/${runId}/terminal?leaseId=${tab1}`);
    expect(tab1QueryOnly.status).toBe(200);
    expect("leaseId" in tab1QueryOnly.body).toBe(false);
    expect(tab1QueryOnly.body).toMatchObject({
      attemptId: attemptA,
      controllerUserId: fx.owner.user.id,
      heldByMe: false,
    });
    const tab1WithHeader = await api(fx.owner, "GET", `${fx.ws}/runs/${runId}/terminal`, undefined, {
      "x-terminal-lease-id": tab1,
    });
    expect("leaseId" in tab1WithHeader.body).toBe(false);
    expect(tab1WithHeader.body).toMatchObject({
      attemptId: attemptA,
      controllerUserId: fx.owner.user.id,
      heldByMe: true,
    });
    // POST /terminal/status (used by @vanr/client to pass leaseId in JSON body) matches identically.
    const tab1PostStatus = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/status`, {
      leaseId: tab1,
    });
    expect(tab1PostStatus.status).toBe(200);
    expect(tab1PostStatus.headers.get("cache-control")).toBe("no-store");
    expect("leaseId" in tab1PostStatus.body).toBe(false);
    expect(tab1PostStatus.body).toMatchObject({
      attemptId: attemptA,
      controllerUserId: fx.owner.user.id,
      heldByMe: true,
    });
    const tab2PostStatus = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/status`, {
      leaseId: tab2,
    });
    expect("leaseId" in tab2PostStatus.body).toBe(false);
    expect(tab2PostStatus.body).toMatchObject({
      attemptId: attemptA,
      controllerUserId: fx.owner.user.id,
      heldByMe: false,
    });

    // Same user + same leaseId retry is idempotent (200).
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId: attemptA,
          leaseId: tab1,
        })
      ).status,
    ).toBe(200);

    // Same user in a SECOND tab (distinct leaseId) is rejected with 409 on acquire, input, resize, and release.
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId: attemptA,
          leaseId: tab2,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
          attemptId: attemptA,
          leaseId: tab2,
          data: "wrong-tab\n",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/resize`, {
          attemptId: attemptA,
          leaseId: tab2,
          cols: 100,
          rows: 30,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "release",
          attemptId: attemptA,
          leaseId: tab2,
        })
      ).status,
    ).toBe(409);

    // Finish Attempt A and start Attempt B on the SAME run, acquired by the same user.
    runner.send({ type: "result", id: reqAId, ok: true, data: { exitCode: 0 } });
    await callA;

    const attemptB = newId("ta");
    const callB = server.deps.runners.call(
      paired.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId: attemptB,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const reqB = await runner.next((f) => f.type === "request");
    const reqBId = reqB.type === "request" ? reqB.id : "";
    runner.send({
      type: "output",
      id: reqBId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.owner,
      fx.ws,
      runId,
      (s) => s.interactive === true && s.attemptId === attemptB,
    );

    const acqB = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
      action: "acquire",
      attemptId: attemptB,
      leaseId: tab1,
    });
    expect(acqB.status).toBe(200);

    // Late input, resize, and release carrying Attempt A's attemptId all fail with 409 and leave Attempt B intact.
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
          attemptId: attemptA,
          leaseId: tab1,
          data: "stale-a\n",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/resize`, {
          attemptId: attemptA,
          leaseId: tab1,
          cols: 111,
          rows: 33,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "release",
          attemptId: attemptA,
          leaseId: tab1,
        })
      ).status,
    ).toBe(409);

    // Attempt B is still held by tab1 and accepts valid Attempt B input.
    const statusB = await api(fx.owner, "GET", `${fx.ws}/runs/${runId}/terminal`, undefined, {
      "x-terminal-lease-id": tab1,
    });
    expect(statusB.headers.get("cache-control")).toBe("no-store");
    expect("leaseId" in statusB.body).toBe(false);
    expect(statusB.body).toMatchObject({ attemptId: attemptB, heldByMe: true });
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
          attemptId: attemptB,
          leaseId: tab1,
          data: "for-b\n",
        })
      ).status,
    ).toBe(200);
    const forwarded = await runner.next((f) => f.type === "terminal.input");
    expect(forwarded).toEqual({ type: "terminal.input", requestId: reqBId, data: "for-b\n" });

    runner.send({ type: "result", id: reqBId, ok: true, data: { exitCode: 0 } });
    await callB;
  }, 20_000);

  test("persists zero human keystrokes into run_events.data.content or run_events.data.terminal on real execute_code run", async () => {
    if (!ptyAvailable()) return;
    const fx = await setupFixture();
    // Add the agent to the default channel so @mention triggers a real runtime execute_code run.
    await server.deps.db.insert(schema.channelMemberships).values({
      channelId: fx.defaultChannelId,
      memberType: "agent",
      memberId: fx.agentId,
    });
    const [agentRow] = await server.deps.db
      .select({ handle: schema.agents.handle })
      .from(schema.agents)
      .where(eq(schema.agents.id, fx.agentId));
    const handle = agentRow?.handle ?? "";

    const paired = await pairRunner(fx.owner, fx.workspaceId, "persist-guard-pty");
    const home = join(tmpDir, `runner-${++seq}`);
    writeConfig(home, {
      server: server.url,
      runnerId: paired.runnerId,
      name: "persist-guard-pty",
      token: paired.credential,
      workspaceId: fx.workspaceId,
      workspaceName: "Terminal Test",
      workDir: join(tmpDir, `work-${seq}`),
      access: { folders: [], tools: { claude: false, codex: false, commands: true, browser: false } },
      paused: false,
      maxConcurrentJobs: 2,
      jobMaxSeconds: 60,
      sandbox: false,
      autoUpdate: false,
    });
    const sandboxOn: CommandSandbox = {
      status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
      wrap: async (input) => ({ command: input.command, blocked: () => [], release: () => {} }),
      close: async () => {},
    };
    const client = new RunnerClient({
      home,
      executors: [],
      browser: null,
      sandbox: sandboxOn,
      backoffBaseMs: 20,
    });
    liveClients.push(client);
    client.start();
    await client.ready();
    expect(
      (
        await api(fx.owner, "PUT", `${fx.ws}/agents/${fx.agentId}/environment/target`, {
          runnerId: paired.runnerId,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(fx.owner, "PUT", `${fx.ws}/agents/${fx.agentId}/environment/approval`, {
          mode: "auto",
          rules: [],
        })
      ).status,
    ).toBe(200);

    const humanEntry = "human-entry-must-not-persist-77119";
    const command = "printf 'PRE-PROMPT\\n'; read -r answer && printf 'ECHOED:%s\\n' \"$answer\"";
    const posted = await api(fx.owner, "POST", `${fx.ws}/channels/${fx.defaultChannelId}/messages`, {
      body: `@${handle} [[tool:execute_code ${JSON.stringify({ command, interactive: true })}]]`,
      clientId: `persist-${seq}`,
    });
    expect(posted.status).toBe(201);

    // Wait for the run to spawn and report interactive PTY ready.
    const deadline = Date.now() + 10_000;
    let runId = "";
    let attemptId = "";
    while (Date.now() < deadline) {
      if (!runId) {
        const [run] = await server.deps.db
          .select({ id: schema.runs.id })
          .from(schema.runs)
          .where(eq(schema.runs.sourceMessageId, posted.body.id));
        if (run) runId = run.id;
      }
      if (runId) {
        const st = server.deps.runners.getTerminalStatus(fx.workspaceId, runId);
        if (st.interactive && st.attemptId) {
          attemptId = st.attemptId;
          break;
        }
      }
      await Bun.sleep(20);
    }
    expect(runId).toBeTruthy();
    expect(attemptId).toBeTruthy();

    // Give PRE-PROMPT a brief moment to flush before human input starts omitting output.
    await Bun.sleep(80);
    const leaseId = "lease-persist-test";
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId,
          leaseId,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
          attemptId,
          leaseId,
          data: `${humanEntry}\n`,
        })
      ).status,
    ).toBe(200);

    await settle(server);

    const events = await server.deps.db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, runId))
      .orderBy(asc(schema.runEvents.seq));
    const toolResult = events.find((e) => e.kind === "tool_result")?.data ?? {};
    expect(toolResult.isError).toBe(false);
    const savedContent = String(toolResult.content ?? "");
    const savedTerminal = String(toolResult.terminal ?? "");
    expect(savedContent).toContain("[interactive output omitted after human keyboard input]");
    expect(savedContent).not.toContain(humanEntry);
    expect(savedContent).not.toContain("ECHOED:");
    expect(savedTerminal).toContain("[interactive output omitted after human keyboard input]");
    expect(savedTerminal).not.toContain(humanEntry);
    expect(savedTerminal).not.toContain("ECHOED:");
  }, 20_000);

  test("rejects 409 for secret-masked, pipe-fallback, older runner, and 404 for unreadable private run", async () => {
    const fx = await setupFixture();
    const publicRun = await fx.makeRun(fx.defaultChannelId);
    const privateRun = await fx.makeRun(fx.privateChannelId);

    // Outsider cannot see private channel run -> 404.
    expect((await api(fx.outsider, "GET", `${fx.ws}/runs/${privateRun}/terminal`)).status).toBe(404);
    expect(
      (
        await api(fx.outsider, "POST", `${fx.ws}/runs/${privateRun}/terminal/takeover`, {
          action: "acquire",
          attemptId: "ta_priv",
          leaseId: "lease-out",
        })
      ).status,
    ).toBe(404);

    // Older runner without INTERACTIVE_TERMINAL_FEATURE -> 409.
    const oldPaired = await pairRunner(fx.admin, fx.workspaceId, "old-runner");
    const oldRunner = await connectMockRunner(oldPaired.credential, []);
    const oldAttemptId = newId("ta");
    const oldCall = server.deps.runners.call(
      oldPaired.runnerId,
      "exec",
      { command: "sleep 5", pty: { cols: 80, rows: 24 } },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId: publicRun,
          attemptId: oldAttemptId,
          initiatedBy: fx.admin.user.id,
        },
      },
    );
    const oldReq = await oldRunner.next((f) => f.type === "request");
    const oldStatus = await api(fx.admin, "GET", `${fx.ws}/runs/${publicRun}/terminal`);
    expect(oldStatus.body).toMatchObject({ active: true, interactive: false, reason: "older_runner" });
    expect(
      (
        await api(fx.admin, "POST", `${fx.ws}/runs/${publicRun}/terminal/takeover`, {
          action: "acquire",
          attemptId: oldAttemptId,
          leaseId: "lease-old",
        })
      ).status,
    ).toBe(409);
    oldRunner.send({
      type: "result",
      id: oldReq.type === "request" ? oldReq.id : "",
      ok: true,
      data: { exitCode: 0 },
    });
    await oldCall;

    // Runner with INTERACTIVE_TERMINAL_FEATURE reporting secrets or pipe fallback -> 409.
    const newPaired = await pairRunner(fx.admin, fx.workspaceId, "new-runner");
    const newRunner = await connectMockRunner(newPaired.credential, [INTERACTIVE_TERMINAL_FEATURE]);

    for (const reason of ["secrets", "pipe"] as const) {
      const attId = newId("ta");
      const call = server.deps.runners.call(
        newPaired.runnerId,
        "exec",
        { command: "echo hi", pty: { cols: 80, rows: 24 }, interactive: true },
        {
          terminal: {
            workspaceId: fx.workspaceId,
            runId: publicRun,
            attemptId: attId,
            initiatedBy: fx.admin.user.id,
          },
        },
      );
      const req = await newRunner.next((f) => f.type === "request");
      const reqId = req.type === "request" ? req.id : "";
      newRunner.send({
        type: "output",
        id: reqId,
        stream: "stdout",
        chunk: "",
        terminal: { state: "closed", interactive: false, reason },
      });
      const st = await waitForTerminalStatus(
        fx.admin,
        fx.ws,
        publicRun,
        (s) => s.active === true && s.interactive === false && s.attemptId === attId && s.reason === reason,
      );
      expect(st.body).toMatchObject({ active: true, interactive: false, reason });
      expect(
        (
          await api(fx.admin, "POST", `${fx.ws}/runs/${publicRun}/terminal/takeover`, {
            action: "acquire",
            attemptId: attId,
            leaseId: "lease-fb",
          })
        ).status,
      ).toBe(409);
      newRunner.send({ type: "result", id: reqId, ok: true, data: { exitCode: 0 } });
      await call;
    }

    // Revocation mid-lease: admin holds lease, then is demoted to member on owner's runner -> 403 and lease released.
    const revAttemptId = newId("ta");
    const call = server.deps.runners.call(
      newPaired.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId: publicRun,
          attemptId: revAttemptId,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const req = await newRunner.next((f) => f.type === "request");
    const reqId = req.type === "request" ? req.id : "";
    newRunner.send({
      type: "output",
      id: reqId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.admin,
      fx.ws,
      publicRun,
      (s) => s.interactive === true && s.attemptId === revAttemptId,
    );
    // Oversized input (> 4 KB) is rejected with 400.
    expect(
      (
        await api(fx.admin, "POST", `${fx.ws}/runs/${publicRun}/terminal/takeover`, {
          action: "acquire",
          attemptId: revAttemptId,
          leaseId: "lease-admin",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(fx.admin, "POST", `${fx.ws}/runs/${publicRun}/terminal/input`, {
          attemptId: revAttemptId,
          leaseId: "lease-admin",
          data: "€".repeat(TERMINAL_INPUT_MAX_BYTES),
        })
      ).status,
    ).toBe(400);

    // Major 2: Open an SSE stream BEFORE demoting admin; once demoted, new live output MUST NOT be
    // delivered, the open SSE stream closes immediately, and the lease is released automatically.
    const adminStream = await fx.admin.browser.fetch(
      `${fx.ws}/runs/${publicRun}/terminal/stream?attemptId=${encodeURIComponent(revAttemptId)}`,
      { method: "GET", headers: { "x-terminal-lease-id": "lease-admin" } },
    );
    expect(adminStream.status).toBe(200);
    const adminReader = adminStream.body?.getReader();
    expect(adminReader).toBeDefined();
    const adminDecoder = new TextDecoder();
    const firstRead = await adminReader?.read();
    expect(firstRead?.done).toBe(false);
    expect(adminDecoder.decode(firstRead?.value ?? new Uint8Array())).toContain(": connected");

    // Demote admin to member (not initiator of this run) -> open SSE stream sees zero post-demotion
    // chunks, closes cleanly, and releases the lease so owner can immediately take over.
    await server.deps.db
      .update(schema.members)
      .set({ role: "member" })
      .where(
        and(eq(schema.members.workspaceId, fx.workspaceId), eq(schema.members.userId, fx.admin.user.id)),
      );
    server.deps.runners.pushTerminalLiveOutput(
      fx.workspaceId,
      publicRun,
      revAttemptId,
      "POST-DEMOTION-SECRET\n",
    );
    let postDemotionText = "";
    let adminStreamClosed = false;
    const demoteDeadline = Date.now() + 5000;
    try {
      while (Date.now() < demoteDeadline) {
        const next = await adminReader?.read();
        if (!next || next.done) {
          adminStreamClosed = true;
          break;
        }
        if (next.value) postDemotionText += adminDecoder.decode(next.value, { stream: true });
      }
    } catch {
      adminStreamClosed = true;
    }
    expect(adminStreamClosed).toBe(true);
    expect(postDemotionText).not.toContain("POST-DEMOTION-SECRET");
    // Lease was already released by the SSE revalidation gate so owner can acquire immediately.
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${publicRun}/terminal/takeover`, {
          action: "acquire",
          attemptId: revAttemptId,
          leaseId: "lease-owner",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(fx.admin, "POST", `${fx.ws}/runs/${publicRun}/terminal/input`, {
          attemptId: revAttemptId,
          leaseId: "lease-admin",
          data: "hi",
        })
      ).status,
    ).toBe(403);

    newRunner.send({ type: "result", id: reqId, ok: true, data: { exitCode: 0 } });
    await call;
  }, 20_000);

  test("refuses archived agent with 409 agent.archived on takeover acquire, input, and resize while allowing release", async () => {
    const fx = await setupFixture();
    const runId = await fx.makeRun(fx.defaultChannelId, fx.owner.user.id);
    const paired = await pairRunner(fx.owner, fx.workspaceId, "archived-agent-runner");
    const runner = await connectMockRunner(paired.credential, [INTERACTIVE_TERMINAL_FEATURE]);

    const attemptId = newId("ta");
    const leaseId = "lease-archived";
    const call = server.deps.runners.call(
      paired.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const req = await runner.next((f) => f.type === "request");
    const reqId = req.type === "request" ? req.id : "";
    runner.send({
      type: "output",
      id: reqId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.owner,
      fx.ws,
      runId,
      (s) => s.interactive === true && s.attemptId === attemptId,
    );

    // Acquire lease while agent is active.
    const acquired = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
      action: "acquire",
      attemptId,
      leaseId,
    });
    expect(acquired.status).toBe(200);
    expect(acquired.body.heldByMe).toBe(true);

    // Archive the agent mid-session.
    await server.deps.db
      .update(schema.agents)
      .set({ archivedAt: new Date() })
      .where(and(eq(schema.agents.id, fx.agentId), eq(schema.agents.workspaceId, fx.workspaceId)));

    // Status marks canTakeover false; input, resize, and acquire all return 409 agent.archived.
    const statusAfter = await api(fx.owner, "GET", `${fx.ws}/runs/${runId}/terminal`);
    expect(statusAfter.status).toBe(200);
    expect(statusAfter.body.canTakeover).toBe(false);

    // Stale leaseId on a failing input transaction must NOT clear the active holder's lease.
    const staleInputRes = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
      attemptId,
      leaseId: "lease-stale-l1",
      data: "stale\n",
    });
    expect([staleInputRes.status, staleInputRes.body?.error?.code]).toEqual([409, "agent.archived"]);
    const statusAfterStale = await api(fx.owner, "GET", `${fx.ws}/runs/${runId}/terminal`, undefined, {
      "x-terminal-lease-id": leaseId,
    });
    expect("leaseId" in statusAfterStale.body).toBe(false);
    expect(statusAfterStale.body).toMatchObject({ heldByMe: true });

    const inputRes = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
      attemptId,
      leaseId,
      data: "hi\n",
    });
    expect([inputRes.status, inputRes.body?.error?.code]).toEqual([409, "agent.archived"]);
    const statusAfterMatching = await api(fx.owner, "GET", `${fx.ws}/runs/${runId}/terminal`, undefined, {
      "x-terminal-lease-id": leaseId,
    });
    expect("leaseId" in statusAfterMatching.body).toBe(false);
    expect(statusAfterMatching.body).toMatchObject({ heldByMe: false, controllerUserId: null });

    // Lease was cleared when input hit archived agent; resize and re-acquire also refuse with agent.archived.
    const resizeRes = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/resize`, {
      attemptId,
      leaseId,
      cols: 100,
      rows: 30,
    });
    expect([resizeRes.status, resizeRes.body?.error?.code]).toEqual([409, "agent.archived"]);

    const acquireRes = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
      action: "acquire",
      attemptId,
      leaseId,
    });
    expect([acquireRes.status, acquireRes.body?.error?.code]).toEqual([409, "agent.archived"]);

    const streamRes = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/stream`, {
      attemptId,
      leaseId,
    });
    expect([streamRes.status, streamRes.body?.error?.code]).toEqual([409, "agent.archived"]);

    // Releasing an existing lease stays open cleanly even after archival.
    const releaseRes = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
      action: "release",
      attemptId,
      leaseId,
    });
    expect(releaseRes.status).toBe(200);
    expect(releaseRes.body).toMatchObject({ heldByMe: false, canTakeover: false });

    runner.send({ type: "result", id: reqId, ok: true, data: { exitCode: 0 } });
    await call;
  }, 20_000);

  test("streams live-only post-input prompts exclusively to active controller on real POSIX PTY while persisting zero post-input text", async () => {
    if (!ptyAvailable()) return;
    const fx = await setupFixture();
    await server.deps.db.insert(schema.channelMemberships).values({
      channelId: fx.defaultChannelId,
      memberType: "agent",
      memberId: fx.agentId,
    });
    const [agentRow] = await server.deps.db
      .select({ handle: schema.agents.handle })
      .from(schema.agents)
      .where(eq(schema.agents.id, fx.agentId));
    const handle = agentRow?.handle ?? "";

    const paired = await pairRunner(fx.owner, fx.workspaceId, "live-stream-pty");
    const home = join(tmpDir, `runner-${++seq}`);
    writeConfig(home, {
      server: server.url,
      runnerId: paired.runnerId,
      name: "live-stream-pty",
      token: paired.credential,
      workspaceId: fx.workspaceId,
      workspaceName: "Terminal Test",
      workDir: join(tmpDir, `work-${seq}`),
      access: { folders: [], tools: { claude: false, codex: false, commands: true, browser: false } },
      paused: false,
      maxConcurrentJobs: 2,
      jobMaxSeconds: 60,
      sandbox: false,
      autoUpdate: false,
    });
    const sandboxOn: CommandSandbox = {
      status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
      wrap: async (input) => ({ command: input.command, blocked: () => [], release: () => {} }),
      close: async () => {},
    };
    const client = new RunnerClient({
      home,
      executors: [],
      browser: null,
      sandbox: sandboxOn,
      backoffBaseMs: 20,
    });
    liveClients.push(client);
    client.start();
    await client.ready();
    expect(
      (
        await api(fx.owner, "PUT", `${fx.ws}/agents/${fx.agentId}/environment/target`, {
          runnerId: paired.runnerId,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(fx.owner, "PUT", `${fx.ws}/agents/${fx.agentId}/environment/approval`, {
          mode: "auto",
          rules: [],
        })
      ).status,
    ).toBe(200);

    const keystroke1 = "first-secret-step-4411";
    const keystroke2 = "y";
    const followUpPrompt = "Confirm deploy? [y/N]: ";
    const command =
      "printf 'PRE-PROMPT\\n'; read -r step1 && printf 'Confirm deploy? [y/N]: ' && read -r step2 && printf 'DEPLOYED:%s:%s\\n' \"$step1\" \"$step2\"";
    const posted = await api(fx.owner, "POST", `${fx.ws}/channels/${fx.defaultChannelId}/messages`, {
      body: `@${handle} [[tool:execute_code ${JSON.stringify({ command, interactive: true })}]]`,
      clientId: `live-stream-${seq}`,
    });
    expect(posted.status).toBe(201);

    const deadline = Date.now() + 10_000;
    let runId = "";
    let attemptId = "";
    while (Date.now() < deadline) {
      if (!runId) {
        const [run] = await server.deps.db
          .select({ id: schema.runs.id })
          .from(schema.runs)
          .where(eq(schema.runs.sourceMessageId, posted.body.id));
        if (run) runId = run.id;
      }
      if (runId) {
        const st = server.deps.runners.getTerminalStatus(fx.workspaceId, runId);
        if (st.interactive && st.attemptId) {
          attemptId = st.attemptId;
          break;
        }
      }
      await Bun.sleep(20);
    }
    expect(runId).toBeTruthy();
    expect(attemptId).toBeTruthy();

    await Bun.sleep(80);
    const leaseId = "lease-live-op";
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId,
          leaseId,
        })
      ).status,
    ).toBe(200);

    // (b) Unauthorized viewer (403) and second tab with wrong leaseId (409) are rejected on /terminal/stream.
    const viewerStream = await fx.viewer.browser.fetch(
      `${fx.ws}/runs/${runId}/terminal/stream?attemptId=${encodeURIComponent(attemptId)}`,
      { method: "GET", headers: { "x-terminal-lease-id": leaseId } },
    );
    expect(viewerStream.status).toBe(403);
    const wrongTabStream = await fx.owner.browser.fetch(
      `${fx.ws}/runs/${runId}/terminal/stream?attemptId=${encodeURIComponent(attemptId)}`,
      { method: "GET", headers: { "x-terminal-lease-id": "lease-other-tab" } },
    );
    expect(wrongTabStream.status).toBe(409);
    const wrongTabPost = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/stream`, {
      attemptId,
      leaseId: "lease-other-tab",
    });
    expect(wrongTabPost.status).toBe(409);

    // Minor 5: query-string ?leaseId= without X-Terminal-Lease-Id header is rejected (400).
    const queryLeaseStream = await fx.owner.browser.fetch(
      `${fx.ws}/runs/${runId}/terminal/stream?attemptId=${encodeURIComponent(attemptId)}&leaseId=${encodeURIComponent(leaseId)}`,
      { method: "GET" },
    );
    expect(queryLeaseStream.status).toBe(400);

    // (a) Authorized holding operator opens live-only SSE stream via GET + X-Terminal-Lease-Id header.
    const streamRes = await fx.owner.browser.fetch(
      `${fx.ws}/runs/${runId}/terminal/stream?attemptId=${encodeURIComponent(attemptId)}`,
      { method: "GET", headers: { "x-terminal-lease-id": leaseId } },
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("cache-control")).toBe("no-store");
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
    expect(streamRes.body).not.toBeNull();
    const reader = streamRes.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();
    let sseBuf = "";
    let liveText = "";
    const readMoreUntil = async (predicate: () => boolean, timeoutMs = 8000) => {
      const until = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > until) {
          throw new Error(`timed out waiting for live SSE output; liveText=${JSON.stringify(liveText)}`);
        }
        const remaining = Math.max(50, until - Date.now());
        const step = await Promise.race([
          reader?.read(),
          Bun.sleep(remaining).then(() => ({ done: false, value: undefined, timedOut: true })),
        ]);
        if (!step || ("timedOut" in step && step.timedOut)) continue;
        if (step.done) break;
        if (step.value) {
          sseBuf += decoder.decode(step.value, { stream: true });
          const frames = sseBuf.split(/\r?\n\r?\n/);
          sseBuf = frames.pop() ?? "";
          for (const frame of frames) {
            const lines = frame
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart());
            if (!lines.length) continue;
            const parsed = JSON.parse(lines.join("\n")) as { offset: number; data: string };
            liveText += parsed.data;
          }
        }
      }
    };

    // Send keystroke 1 -> process prints follow-up prompt -> operator receives it live over SSE!
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
          attemptId,
          leaseId,
          data: `${keystroke1}\n`,
        })
      ).status,
    ).toBe(200);
    await readMoreUntil(() => liveText.includes(followUpPrompt));
    expect(liveText).toContain(followUpPrompt);

    // Send keystroke 2 -> command prints final DEPLOYED:... tail, drains to SSE BEFORE EOF, then closes cleanly.
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
          attemptId,
          leaseId,
          data: `${keystroke2}\n`,
        })
      ).status,
    ).toBe(200);
    // Drain all remaining SSE events until stream closes on attempt exit and assert final tail arrived!
    let closedCleanly = false;
    const closeDeadline = Date.now() + 8000;
    while (Date.now() < closeDeadline) {
      const next = await reader?.read();
      if (!next || next.done) {
        closedCleanly = true;
        break;
      }
      if (next.value) {
        sseBuf += decoder.decode(next.value, { stream: true });
        const frames = sseBuf.split(/\r?\n\r?\n/);
        sseBuf = frames.pop() ?? "";
        for (const frame of frames) {
          const lines = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart());
          if (!lines.length) continue;
          const parsed = JSON.parse(lines.join("\n")) as { offset: number; data: string };
          liveText += parsed.data;
        }
      }
    }
    expect(closedCleanly).toBe(true);
    expect(liveText).toContain(`DEPLOYED:${keystroke1}:${keystroke2}`);
    await settle(server);

    // (c) Persisted run_events contain ZERO follow-up prompt text and ZERO typed keystrokes.
    const events = await server.deps.db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, runId))
      .orderBy(asc(schema.runEvents.seq));
    const toolResult = events.find((e) => e.kind === "tool_result")?.data ?? {};
    expect(toolResult.isError).toBe(false);
    const savedContent = String(toolResult.content ?? "");
    const savedTerminal = String(toolResult.terminal ?? "");
    expect(savedContent).toContain("[interactive output omitted after human keyboard input]");
    expect(savedContent).not.toContain(followUpPrompt);
    expect(savedContent).not.toContain(keystroke1);
    expect(savedContent).not.toContain("DEPLOYED:");
    expect(savedTerminal).toContain("[interactive output omitted after human keyboard input]");
    expect(savedTerminal).not.toContain(followUpPrompt);
    expect(savedTerminal).not.toContain(keystroke1);
    expect(savedTerminal).not.toContain("DEPLOYED:");
  }, 20_000);

  test("omits post-input blocked domains from run_events and skips askForDomains when human keyboard input occurred", async () => {
    const fx = await setupFixture();
    await server.deps.db.insert(schema.channelMemberships).values({
      channelId: fx.defaultChannelId,
      memberType: "agent",
      memberId: fx.agentId,
    });
    const [agentRow] = await server.deps.db
      .select({ handle: schema.agents.handle })
      .from(schema.agents)
      .where(eq(schema.agents.id, fx.agentId));
    const handle = agentRow?.handle ?? "";

    const paired = await pairRunner(fx.owner, fx.workspaceId, "blocked-omit-runner");
    const runner = await connectMockRunner(paired.credential, [INTERACTIVE_TERMINAL_FEATURE], {
      state: "on",
      engine: "bubblewrap",
      reason: null,
    });
    expect(
      (
        await api(fx.owner, "PUT", `${fx.ws}/agents/${fx.agentId}/environment/target`, {
          runnerId: paired.runnerId,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(fx.owner, "PUT", `${fx.ws}/agents/${fx.agentId}/environment/approval`, {
          mode: "auto",
          rules: [],
        })
      ).status,
    ).toBe(200);

    const posted = await api(fx.owner, "POST", `${fx.ws}/channels/${fx.defaultChannelId}/messages`, {
      body: `@${handle} [[tool:execute_code ${JSON.stringify({ command: "read -r host", interactive: true })}]]`,
      clientId: `blocked-omit-${seq}`,
    });
    expect(posted.status).toBe(201);

    const req = await runner.next((f) => f.type === "request" && f.op === "exec");
    const reqId = req.type === "request" ? req.id : "";
    runner.send({
      type: "output",
      id: reqId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });

    const deadline = Date.now() + 8000;
    let runId = "";
    let attemptId = "";
    while (Date.now() < deadline) {
      if (!runId) {
        const [run] = await server.deps.db
          .select({ id: schema.runs.id })
          .from(schema.runs)
          .where(eq(schema.runs.sourceMessageId, posted.body.id));
        if (run) runId = run.id;
      }
      if (runId) {
        const st = await api(fx.owner, "GET", `${fx.ws}/runs/${runId}/terminal`);
        if (st.body?.interactive && st.body?.attemptId) {
          attemptId = st.body.attemptId;
          break;
        }
      }
      await Bun.sleep(20);
    }
    expect(runId).toBeTruthy();
    expect(attemptId).toBeTruthy();

    const leaseId = "lease-blocked-omit";
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId,
          leaseId,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
          attemptId,
          leaseId,
          data: "curl https://secret-host.example\n",
        })
      ).status,
    ).toBe(200);
    await runner.next((f) => f.type === "terminal.input");

    // Runner finishes with a blocked hostname derived from human keyboard input.
    runner.send({
      type: "result",
      id: reqId,
      ok: true,
      data: {
        exitCode: 0,
        stdout: "blocked secret-host.example",
        stderr: "",
        blocked: ["secret-host.example"],
      },
    });
    await settle(server);

    const events = await server.deps.db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, runId))
      .orderBy(asc(schema.runEvents.seq));
    const toolResult = events.find((e) => e.kind === "tool_result")?.data ?? {};
    expect(String(toolResult.content ?? "")).toContain(
      "[interactive output omitted after human keyboard input]",
    );
    expect(String(toolResult.content ?? "")).not.toContain("secret-host.example");
    expect(String(toolResult.terminal ?? "")).not.toContain("secret-host.example");

    const domainRows = await server.deps.db
      .select()
      .from(schema.networkRequests)
      .where(
        and(
          eq(schema.networkRequests.workspaceId, fx.workspaceId),
          eq(schema.networkRequests.agentId, fx.agentId),
        ),
      );
    expect(domainRows).toEqual([]);
  }, 20_000);

  test("gates initialChunks replay on demotion before ReadableStream.start and closes with zero bytes leaked", async () => {
    const fx = await setupFixture();
    const runId = await fx.makeRun(fx.defaultChannelId, fx.owner.user.id);
    const paired = await pairRunner(fx.admin, fx.workspaceId, "initial-chunks-gate-runner");
    const runner = await connectMockRunner(paired.credential, [INTERACTIVE_TERMINAL_FEATURE]);

    const attemptId = newId("ta");
    const leaseId = "lease-initial-gate";
    const call = server.deps.runners.call(
      paired.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const req = await runner.next((f) => f.type === "request");
    const reqId = req.type === "request" ? req.id : "";
    runner.send({
      type: "output",
      id: reqId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.admin,
      fx.ws,
      runId,
      (s) => s.interactive === true && s.attemptId === attemptId,
    );

    expect(
      (
        await api(fx.admin, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId,
          leaseId,
        })
      ).status,
    ).toBe(200);
    server.deps.runners.pushTerminalLiveOutput(fx.workspaceId, runId, attemptId, "BUFFERED-INITIAL-SECRET\n");

    // Demote admin strictly AFTER withActiveTerminalAgent subscribes (returning initialChunks) and
    // BEFORE ReadableStream.start() runs: initialChunks MUST go through revalidateStreamAccess().
    const origTx = server.deps.db.transaction.bind(server.deps.db);
    let intercepted = false;
    server.deps.db.transaction = (async (...args: Parameters<typeof origTx>) => {
      const result = await origTx(...args);
      if (!intercepted) {
        intercepted = true;
        await server.deps.db
          .update(schema.members)
          .set({ role: "member" })
          .where(
            and(eq(schema.members.workspaceId, fx.workspaceId), eq(schema.members.userId, fx.admin.user.id)),
          );
      }
      return result;
    }) as typeof server.deps.db.transaction;

    try {
      let bodyText = "";
      try {
        const streamRes = await fx.admin.browser.fetch(`${fx.ws}/runs/${runId}/terminal/stream`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ attemptId, leaseId, afterOffset: 0 }),
        });
        expect(streamRes.status).toBe(200);
        bodyText = await streamRes.text();
      } catch {
        // Expected: controller.error() aborts the HTTP response stream immediately on revocation.
      }
      expect(bodyText).not.toContain("BUFFERED-INITIAL-SECRET");
    } finally {
      server.deps.db.transaction = origTx;
    }

    // Lease must have been released automatically when initial replay failed access revalidation.
    const statusAfter = server.deps.runners.getTerminalStatus(fx.workspaceId, runId);
    expect(statusAfter.controllerUserId).toBeNull();

    runner.send({ type: "result", id: reqId, ok: true, data: { exitCode: 0 } });
    await call;
  }, 20_000);

  test("immediately closes SSE with zero drain on runner revocation and revalidates originalRunnerId during normal exit drain", async () => {
    const fx = await setupFixture();
    const runId = await fx.makeRun(fx.defaultChannelId, fx.owner.user.id);

    // Part A: runner disconnect/revocation closes hub with lease_ended -> immediate close, zero drain.
    const pairedA = await pairRunner(fx.owner, fx.workspaceId, "revoke-immediate-runner");
    const runnerA = await connectMockRunner(pairedA.credential, [INTERACTIVE_TERMINAL_FEATURE]);
    const attemptA = newId("ta");
    const leaseA = "lease-revoke-a";
    const callA = server.deps.runners.call(
      pairedA.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId: attemptA,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const callAErr = callA.catch((err: unknown) => err);
    const reqA = await runnerA.next((f) => f.type === "request");
    const reqAId = reqA.type === "request" ? reqA.id : "";
    runnerA.send({
      type: "output",
      id: reqAId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.owner,
      fx.ws,
      runId,
      (s) => s.interactive === true && s.attemptId === attemptA,
    );
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId: attemptA,
          leaseId: leaseA,
        })
      ).status,
    ).toBe(200);
    const streamA = await fx.owner.browser.fetch(`${fx.ws}/runs/${runId}/terminal/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attemptId: attemptA, leaseId: leaseA, afterOffset: 0 }),
    });
    expect(streamA.status).toBe(200);
    const readerA = streamA.body?.getReader();
    const decoder = new TextDecoder();
    const firstA = await readerA?.read();
    expect(decoder.decode(firstA?.value ?? new Uint8Array())).toContain(": connected");

    // Push a live chunk and immediately revoke/close the runner connection on the hub before deliveryChain drains.
    server.deps.runners.pushTerminalLiveOutput(fx.workspaceId, runId, attemptA, "MUST-NOT-DRAIN-ON-REVOKE\n");
    server.deps.runners.close(pairedA.runnerId, null);
    let restA = "";
    try {
      for (;;) {
        const next = await readerA?.read();
        if (!next || next.done) break;
        if (next.value) restA += decoder.decode(next.value, { stream: true });
      }
    } catch {
      // Expected: controller.error() aborts the stream immediately on abnormal disconnect.
    }
    expect(restA).not.toContain("MUST-NOT-DRAIN-ON-REVOKE");
    expect(await callAErr).toBeInstanceOf(Error);

    // Part B: normal exit clears hub entry (session.runnerId === null), yet revalidateStreamAccess MUST
    // still check originalRunnerId against the runners table so a revoked runner blocks final chunk drain.
    const pairedB = await pairRunner(fx.owner, fx.workspaceId, "revoke-drain-runner");
    const runnerB = await connectMockRunner(pairedB.credential, [INTERACTIVE_TERMINAL_FEATURE]);
    const attemptB = newId("ta");
    const leaseB = "lease-revoke-b";
    const callB = server.deps.runners.call(
      pairedB.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId: attemptB,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const reqB = await runnerB.next((f) => f.type === "request");
    const reqBId = reqB.type === "request" ? reqB.id : "";
    runnerB.send({
      type: "output",
      id: reqBId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.owner,
      fx.ws,
      runId,
      (s) => s.interactive === true && s.attemptId === attemptB,
    );
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId: attemptB,
          leaseId: leaseB,
        })
      ).status,
    ).toBe(200);
    const streamB = await fx.owner.browser.fetch(`${fx.ws}/runs/${runId}/terminal/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attemptId: attemptB, leaseId: leaseB, afterOffset: 0 }),
    });
    expect(streamB.status).toBe(200);
    const readerB = streamB.body?.getReader();
    const firstB = await readerB?.read();
    expect(decoder.decode(firstB?.value ?? new Uint8Array())).toContain(": connected");

    // Mark runnerB revoked in DB, push final chunk, then end normally (clearing session.runnerId to null).
    await server.deps.db
      .update(schema.runners)
      .set({ revokedAt: new Date() })
      .where(eq(schema.runners.id, pairedB.runnerId));
    server.deps.runners.pushTerminalLiveOutput(
      fx.workspaceId,
      runId,
      attemptB,
      "REVOKED-RUNNER-FINAL-CHUNK\n",
    );
    runnerB.send({ type: "result", id: reqBId, ok: true, data: { exitCode: 0 } });
    await callB;
    let restB = "";
    try {
      for (;;) {
        const next = await readerB?.read();
        if (!next || next.done) break;
        if (next.value) restB += decoder.decode(next.value, { stream: true });
      }
    } catch {
      // Expected: controller.error() aborts the stream when originalRunnerId is revoked.
    }
    expect(restB).not.toContain("REVOKED-RUNNER-FINAL-CHUNK");
  }, 20_000);

  test("fails closed cleanly without stranding SSE when DB access revalidation rejects", async () => {
    const fx = await setupFixture();
    const runId = await fx.makeRun(fx.defaultChannelId, fx.owner.user.id);
    const paired = await pairRunner(fx.owner, fx.workspaceId, "db-reject-runner");
    const runner = await connectMockRunner(paired.credential, [INTERACTIVE_TERMINAL_FEATURE]);

    const attemptId = newId("ta");
    const leaseId = "lease-db-reject";
    const call = server.deps.runners.call(
      paired.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const req = await runner.next((f) => f.type === "request");
    const reqId = req.type === "request" ? req.id : "";
    runner.send({
      type: "output",
      id: reqId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.owner,
      fx.ws,
      runId,
      (s) => s.interactive === true && s.attemptId === attemptId,
    );
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId,
          leaseId,
        })
      ).status,
    ).toBe(200);
    const streamRes = await fx.owner.browser.fetch(`${fx.ws}/runs/${runId}/terminal/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attemptId, leaseId, afterOffset: 0 }),
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body?.getReader();
    const decoder = new TextDecoder();
    const first = await reader?.read();
    expect(decoder.decode(first?.value ?? new Uint8Array())).toContain(": connected");

    // Inject a DB rejection on the next select() call inside revalidateStreamAccess (session/member query).
    const origSelect = server.deps.db.select.bind(server.deps.db);
    let injected = false;
    server.deps.db.select = ((...args: Parameters<typeof origSelect>) => {
      if (!injected) {
        injected = true;
        return {
          from: () => ({
            where: () => Promise.reject(new Error("simulated transient db error")),
          }),
        };
      }
      return origSelect(...args);
    }) as typeof server.deps.db.select;

    let bodyAfter = "";
    let closedCleanly = false;
    try {
      server.deps.runners.pushTerminalLiveOutput(fx.workspaceId, runId, attemptId, "CHUNK-DURING-DB-ERROR\n");
      const deadline = Date.now() + 5000;
      try {
        while (Date.now() < deadline) {
          const next = await reader?.read();
          if (!next || next.done) {
            closedCleanly = true;
            break;
          }
          if (next.value) bodyAfter += decoder.decode(next.value, { stream: true });
        }
      } catch {
        closedCleanly = true;
      }
    } finally {
      server.deps.db.select = origSelect;
    }

    expect(injected).toBe(true);
    expect(closedCleanly).toBe(true);
    expect(bodyAfter).not.toContain("CHUNK-DURING-DB-ERROR");
    expect(server.deps.runners.getTerminalStatus(fx.workspaceId, runId).controllerUserId).toBeNull();

    runner.send({ type: "result", id: reqId, ok: true, data: { exitCode: 0 } });
    await call;
  }, 20_000);

  test("preserves final chunk drain on pre-start normal exit and when an in-flight heartbeat overlaps normal exit", async () => {
    const fx = await setupFixture();
    const runId = await fx.makeRun(fx.defaultChannelId, fx.owner.user.id);

    // Part A: normal exit arrives AFTER subscribeTerminalLiveOutput and BEFORE ReadableStream.start().
    const pairedA = await pairRunner(fx.owner, fx.workspaceId, "pre-start-exit-runner");
    const runnerA = await connectMockRunner(pairedA.credential, [INTERACTIVE_TERMINAL_FEATURE]);
    const attemptA = newId("ta");
    const leaseA = "lease-pre-start";
    const callA = server.deps.runners.call(
      pairedA.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId: attemptA,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const reqA = await runnerA.next((f) => f.type === "request");
    const reqAId = reqA.type === "request" ? reqA.id : "";
    runnerA.send({
      type: "output",
      id: reqAId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.owner,
      fx.ws,
      runId,
      (s) => s.interactive === true && s.attemptId === attemptA,
    );
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId: attemptA,
          leaseId: leaseA,
        })
      ).status,
    ).toBe(200);
    server.deps.runners.pushTerminalLiveOutput(fx.workspaceId, runId, attemptA, "PRE-START-INITIAL\n");

    const origTx = server.deps.db.transaction.bind(server.deps.db);
    let intercepted = false;
    server.deps.db.transaction = (async (...args: Parameters<typeof origTx>) => {
      const result = await origTx(...args);
      if (!intercepted) {
        intercepted = true;
        // Push one more live chunk and complete the terminal normally BEFORE ReadableStream.start() runs.
        server.deps.runners.pushTerminalLiveOutput(fx.workspaceId, runId, attemptA, "PRE-START-FINAL\n");
        runnerA.send({
          type: "output",
          id: reqAId,
          stream: "stdout",
          chunk: "",
          terminal: { state: "closed", interactive: false, reason: "exited" },
        });
        runnerA.send({ type: "result", id: reqAId, ok: true, data: { exitCode: 0 } });
        await callA;
      }
      return result;
    }) as typeof server.deps.db.transaction;

    try {
      const resA = await fx.owner.browser.fetch(`${fx.ws}/runs/${runId}/terminal/stream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attemptId: attemptA, leaseId: leaseA, afterOffset: 0 }),
      });
      expect(resA.status).toBe(200);
      const textA = await resA.text();
      expect(textA).toContain("PRE-START-INITIAL");
      expect(textA).toContain("PRE-START-FINAL");
    } finally {
      server.deps.db.transaction = origTx;
    }

    // Part B: in-flight heartbeat overlaps final chunk + normal exit -> final chunk STILL drains before EOF.
    const pairedB = await pairRunner(fx.owner, fx.workspaceId, "heartbeat-overlap-runner");
    const runnerB = await connectMockRunner(pairedB.credential, [INTERACTIVE_TERMINAL_FEATURE]);
    const attemptB = newId("ta");
    const leaseB = "lease-hb-overlap";
    const callB = server.deps.runners.call(
      pairedB.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId: attemptB,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const reqB = await runnerB.next((f) => f.type === "request");
    const reqBId = reqB.type === "request" ? reqB.id : "";
    runnerB.send({
      type: "output",
      id: reqBId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.owner,
      fx.ws,
      runId,
      (s) => s.interactive === true && s.attemptId === attemptB,
    );
    expect(
      (
        await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId: attemptB,
          leaseId: leaseB,
        })
      ).status,
    ).toBe(200);
    const resB = await fx.owner.browser.fetch(`${fx.ws}/runs/${runId}/terminal/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attemptId: attemptB, leaseId: leaseB, afterOffset: 0 }),
    });
    expect(resB.status).toBe(200);
    const readerB = resB.body?.getReader();
    const decoder = new TextDecoder();
    const firstB = await readerB?.read();
    expect(decoder.decode(firstB?.value ?? new Uint8Array())).toContain(": connected");

    // Pause the next select() call (the 2s heartbeat's first DB query) so we deterministically overlap
    // final chunk + normal exit while the heartbeat's revalidateStreamAccess(true) is mid-flight.
    let heartbeatEntered = () => {};
    const waitHeartbeat = new Promise<void>((resolve) => {
      heartbeatEntered = resolve;
    });
    let releaseHeartbeat = () => {};
    const heartbeatGate = new Promise<void>((resolve) => {
      releaseHeartbeat = resolve;
    });
    const origSelect = server.deps.db.select.bind(server.deps.db);
    let pausedOnce = false;
    server.deps.db.select = ((...args: Parameters<typeof origSelect>) => {
      const builder = origSelect(...args);
      if (!pausedOnce) {
        pausedOnce = true;
        const origFrom = builder.from.bind(builder);
        builder.from = ((...fromArgs: Parameters<typeof origFrom>) => {
          const query = origFrom(...fromArgs);
          const origWhere = query.where.bind(query);
          query.where = ((...whereArgs: Parameters<typeof origWhere>) => {
            const p = origWhere(...whereArgs);
            heartbeatEntered();
            return heartbeatGate.then(() => p) as ReturnType<typeof origWhere>;
          }) as typeof query.where;
          return query;
        }) as typeof builder.from;
      }
      return builder;
    }) as typeof server.deps.db.select;

    try {
      await waitHeartbeat;
      // Heartbeat is now mid-flight awaiting DB. Push final chunk and close terminal normally.
      server.deps.runners.pushTerminalLiveOutput(
        fx.workspaceId,
        runId,
        attemptB,
        "HEARTBEAT-OVERLAP-FINAL\n",
      );
      runnerB.send({
        type: "output",
        id: reqBId,
        stream: "stdout",
        chunk: "",
        terminal: { state: "closed", interactive: false, reason: "exited" },
      });
      runnerB.send({ type: "result", id: reqBId, ok: true, data: { exitCode: 0 } });
      await callB;
      // Unblock the in-flight heartbeat: it sees the cleared lease, must NOT abort drain, and final chunk arrives!
      releaseHeartbeat();
      let restB = "";
      for (;;) {
        const next = await readerB?.read();
        if (!next || next.done) break;
        if (next.value) restB += decoder.decode(next.value, { stream: true });
      }
      expect(restB).toContain("HEARTBEAT-OVERLAP-FINAL");
    } finally {
      releaseHeartbeat();
      server.deps.db.select = origSelect;
    }
  }, 20_000);

  test("discards unread chunks already buffered in ReadableStream controller when revoked before slow reader pulls", async () => {
    const fx = await setupFixture();
    const runId = await fx.makeRun(fx.defaultChannelId, fx.owner.user.id);
    const paired = await pairRunner(fx.admin, fx.workspaceId, "paused-reader-revoke-runner");
    const runner = await connectMockRunner(paired.credential, [INTERACTIVE_TERMINAL_FEATURE]);

    const attemptId = newId("ta");
    const leaseId = "lease-paused-revoke";
    const call = server.deps.runners.call(
      paired.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId,
          initiatedBy: fx.owner.user.id,
        },
      },
    );
    const req = await runner.next((f) => f.type === "request");
    const reqId = req.type === "request" ? req.id : "";
    runner.send({
      type: "output",
      id: reqId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    await waitForTerminalStatus(
      fx.admin,
      fx.ws,
      runId,
      (s) => s.interactive === true && s.attemptId === attemptId,
    );
    expect(
      (
        await api(fx.admin, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
          action: "acquire",
          attemptId,
          leaseId,
        })
      ).status,
    ).toBe(200);

    // Invoke the real route handler on a local Hono app so we hold the exact server-side Response
    // ReadableStream without pulling from its reader yet (simulating a paused/slow reader with chunks
    // sitting inside controller's internal queue).
    const localApp = new Hono<AppEnv>();
    localApp.use("*", async (c, next) => {
      c.set("deps", server.deps);
      c.set("user", {
        id: fx.admin.user.id,
        email: fx.admin.user.email,
        name: fx.admin.user.name,
        image: fx.admin.user.image ?? null,
      });
      c.set("sessionId", null);
      await next();
    });
    registerWorkspaceScope(localApp);
    registerRunners(localApp);
    const res = await localApp.request(`http://localhost${fx.ws}/runs/${runId}/terminal/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attemptId, leaseId, afterOffset: 0 }),
    });
    expect(res.status).toBe(200);

    // Enqueue a chunk into the server ReadableStream controller while nobody is reading yet.
    server.deps.runners.pushTerminalLiveOutput(
      fx.workspaceId,
      runId,
      attemptId,
      "UNREAD-BUFFERED-CHUNK-BEFORE-REVOKE\n",
    );
    // Allow deliveryChain's revalidateStreamAccess() to complete and call controller.enqueue(...)
    // so the chunk is genuinely sitting inside the ReadableStream controller's internal queue.
    await Bun.sleep(100);

    // Now demote admin and trigger another chunk so revokeAndClose() runs controller.error(...).
    await server.deps.db
      .update(schema.members)
      .set({ role: "member" })
      .where(
        and(eq(schema.members.workspaceId, fx.workspaceId), eq(schema.members.userId, fx.admin.user.id)),
      );
    server.deps.runners.pushTerminalLiveOutput(
      fx.workspaceId,
      runId,
      attemptId,
      "TRIGGER-REVOKE-AFTER-DEMOTION\n",
    );
    // Wait for revokeAndClose() to release the lease and error the ReadableStream controller.
    const waitDeadline = Date.now() + 5000;
    while (
      Date.now() < waitDeadline &&
      server.deps.runners.getTerminalStatus(fx.workspaceId, runId).controllerUserId !== null
    ) {
      await Bun.sleep(15);
    }
    expect(server.deps.runners.getTerminalStatus(fx.workspaceId, runId).controllerUserId).toBeNull();

    // Now the paused reader finally pulls: the errored ReadableStream MUST reject and discard the
    // unread buffered chunk instead of delivering it!
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    let pulled = "";
    let errored = false;
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const next = await reader?.read();
        if (!next || next.done) break;
        if (next.value) pulled += decoder.decode(next.value, { stream: true });
      }
    } catch {
      errored = true;
    }
    expect(errored).toBe(true);
    expect(pulled).not.toContain("UNREAD-BUFFERED-CHUNK-BEFORE-REVOKE");
    expect(pulled).not.toContain("TRIGGER-REVOKE-AFTER-DEMOTION");

    runner.send({ type: "result", id: reqId, ok: true, data: { exitCode: 0 } });
    await call;
  }, 20_000);
});
