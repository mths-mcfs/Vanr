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
import { and, eq } from "drizzle-orm";
import { RunnerClient } from "../../../runner/src/client";
import { writeConfig } from "../../../runner/src/config";
import { ptyAvailable } from "../../../runner/src/ops";
import { sandboxOff } from "../../../runner/src/sandbox";
import { type Browser, SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { mintSession } from "../../test/protocol-runner";
import { createWorkspace, joinWorkspace } from "../members";
import { mayStopRun } from "../run-access";
import type { RunningServer } from "../server";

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

async function api(actor: { browser: Browser }, method: string, path: string, payload?: unknown) {
  const res = await actor.browser.json(path, method, payload);
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: test helper inspects JSON payloads directly
  const body: any = text ? JSON.parse(text) : null;
  return { status: res.status, body };
}

async function connectMockRunner(credential: string, features: string[]) {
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
      sandbox: { state: "off", engine: null, reason: null },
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
  await server.deps.db.insert(schema.agents).values({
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
          attemptId: newId("ta"),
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
    expect(viewerStatus.body).toMatchObject({ active: true, interactive: true, canTakeover: false });
    expect(
      (await api(fx.viewer, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, { action: "acquire" }))
        .status,
    ).toBe(403);
    expect(
      (await api(fx.agentOwner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, { action: "acquire" }))
        .status,
    ).toBe(403);
    expect(
      (await api(fx.agentOwner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, { data: "x" })).status,
    ).toBe(403);
    expect(
      (await api(fx.agentOwner, "POST", `${fx.ws}/runs/${runId}/terminal/resize`, { cols: 90, rows: 30 }))
        .status,
    ).toBe(403);

    // Initiator acquires keyboard takeover; admin cannot steal while initiator holds lease.
    const take = await api(fx.initiator, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
      action: "acquire",
    });
    expect(take.status).toBe(200);
    expect(take.body).toMatchObject({ interactive: true, heldByMe: true, canTakeover: true });
    expect(
      (await api(fx.admin, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, { action: "acquire" })).status,
    ).toBe(409);

    // Resize PTY and send live keystroke while capturing stderr audit logs.
    const resizeRes = await api(fx.initiator, "POST", `${fx.ws}/runs/${runId}/terminal/resize`, {
      cols: 124,
      rows: 38,
    });
    expect(resizeRes.status).toBe(200);
    expect(resizeRes.body).toMatchObject({ cols: 124, rows: 38 });

    const typedInput = "interactive-probe-input-98765";
    const capturedLogs: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      capturedLogs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      const inputRes = await api(fx.initiator, "POST", `${fx.ws}/runs/${runId}/terminal/input`, {
        data: `${typedInput}\n`,
      });
      expect(inputRes.status).toBe(200);
      expect(inputRes.body.ok).toBe(true);
    } finally {
      process.stderr.write = origWrite;
    }

    // Verify audit log recorded operatorId, runId, event, and byte count — and NEVER the raw keystrokes.
    const auditLog = capturedLogs.join("");
    expect(auditLog).toContain("runner.terminal_input");
    expect(auditLog).toContain(fx.initiator.user.id);
    expect(auditLog).toContain(runId);
    expect(auditLog).toContain(`"bytes":${Buffer.byteLength(`${typedInput}\n`, "utf8")}`);
    expect(auditLog).not.toContain(typedInput);

    const execResult = await execPromise;
    expect(execResult.exitCode).toBe(0);
    expect(execResult.stdout).toContain("38 124");
    expect(execResult.stdout).toContain(`GOT:${typedInput}`);

    // Once command exits, terminal endpoints return 409.
    expect(
      (await api(fx.initiator, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, { action: "acquire" }))
        .status,
    ).toBe(409);
    expect(
      (await api(fx.initiator, "POST", `${fx.ws}/runs/${runId}/terminal/input`, { data: "late\n" })).status,
    ).toBe(409);
  }, 20_000);

  test("rejects 409 for secret-masked, pipe-fallback, older runner, and 404 for unreadable private run", async () => {
    const fx = await setupFixture();
    const publicRun = await fx.makeRun(fx.defaultChannelId);
    const privateRun = await fx.makeRun(fx.privateChannelId);

    // Outsider cannot see private channel run -> 404.
    expect((await api(fx.outsider, "GET", `${fx.ws}/runs/${privateRun}/terminal`)).status).toBe(404);
    expect(
      (await api(fx.outsider, "POST", `${fx.ws}/runs/${privateRun}/terminal/takeover`, { action: "acquire" }))
        .status,
    ).toBe(404);

    // Older runner without INTERACTIVE_TERMINAL_FEATURE -> 409.
    const oldPaired = await pairRunner(fx.admin, fx.workspaceId, "old-runner");
    const oldRunner = await connectMockRunner(oldPaired.credential, []);
    const oldCall = server.deps.runners.call(
      oldPaired.runnerId,
      "exec",
      { command: "sleep 5", pty: { cols: 80, rows: 24 } },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId: publicRun,
          attemptId: newId("ta"),
          initiatedBy: fx.admin.user.id,
        },
      },
    );
    const oldReq = await oldRunner.next((f) => f.type === "request");
    const oldStatus = await api(fx.admin, "GET", `${fx.ws}/runs/${publicRun}/terminal`);
    expect(oldStatus.body).toMatchObject({ active: true, interactive: false, reason: "older_runner" });
    expect(
      (await api(fx.admin, "POST", `${fx.ws}/runs/${publicRun}/terminal/takeover`, { action: "acquire" }))
        .status,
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
      const call = server.deps.runners.call(
        newPaired.runnerId,
        "exec",
        { command: "echo hi", pty: { cols: 80, rows: 24 }, interactive: true },
        {
          terminal: {
            workspaceId: fx.workspaceId,
            runId: publicRun,
            attemptId: newId("ta"),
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
      await Bun.sleep(20);
      const st = await api(fx.admin, "GET", `${fx.ws}/runs/${publicRun}/terminal`);
      expect(st.body).toMatchObject({ active: true, interactive: false, reason });
      expect(
        (await api(fx.admin, "POST", `${fx.ws}/runs/${publicRun}/terminal/takeover`, { action: "acquire" }))
          .status,
      ).toBe(409);
      newRunner.send({ type: "result", id: reqId, ok: true, data: { exitCode: 0 } });
      await call;
    }

    // Revocation mid-lease: admin holds lease, then is demoted to member on owner's runner -> 403 and lease released.
    const call = server.deps.runners.call(
      newPaired.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId: publicRun,
          attemptId: newId("ta"),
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
    await Bun.sleep(20);
    // Oversized input (> 4 KB) is rejected with 400.
    expect(
      (await api(fx.admin, "POST", `${fx.ws}/runs/${publicRun}/terminal/takeover`, { action: "acquire" }))
        .status,
    ).toBe(200);
    expect(
      (
        await api(fx.admin, "POST", `${fx.ws}/runs/${publicRun}/terminal/input`, {
          data: "€".repeat(TERMINAL_INPUT_MAX_BYTES),
        })
      ).status,
    ).toBe(400);

    // Demote admin to member (not initiator of this run) -> 403 and lease is released for owner.
    await server.deps.db
      .update(schema.members)
      .set({ role: "member" })
      .where(
        and(eq(schema.members.workspaceId, fx.workspaceId), eq(schema.members.userId, fx.admin.user.id)),
      );
    expect(
      (await api(fx.admin, "POST", `${fx.ws}/runs/${publicRun}/terminal/input`, { data: "hi" })).status,
    ).toBe(403);
    expect(
      (await api(fx.owner, "POST", `${fx.ws}/runs/${publicRun}/terminal/takeover`, { action: "acquire" }))
        .status,
    ).toBe(200);

    newRunner.send({ type: "result", id: reqId, ok: true, data: { exitCode: 0 } });
    await call;
  }, 20_000);

  test("refuses archived agent with 409 agent.archived on takeover acquire, input, and resize while allowing release", async () => {
    const fx = await setupFixture();
    const runId = await fx.makeRun(fx.defaultChannelId, fx.owner.user.id);
    const paired = await pairRunner(fx.owner, fx.workspaceId, "archived-agent-runner");
    const runner = await connectMockRunner(paired.credential, [INTERACTIVE_TERMINAL_FEATURE]);

    const call = server.deps.runners.call(
      paired.runnerId,
      "exec",
      { command: "cat", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        terminal: {
          workspaceId: fx.workspaceId,
          runId,
          attemptId: newId("ta"),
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
    await Bun.sleep(20);

    // Acquire lease while agent is active.
    const acquired = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
      action: "acquire",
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

    const inputRes = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/input`, { data: "hi\n" });
    expect([inputRes.status, inputRes.body?.error?.code]).toEqual([409, "agent.archived"]);

    // Lease was cleared when input hit archived agent; resize and re-acquire also refuse with agent.archived.
    const resizeRes = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/resize`, {
      cols: 100,
      rows: 30,
    });
    expect([resizeRes.status, resizeRes.body?.error?.code]).toEqual([409, "agent.archived"]);

    const acquireRes = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
      action: "acquire",
    });
    expect([acquireRes.status, acquireRes.body?.error?.code]).toEqual([409, "agent.archived"]);

    // Releasing an existing lease stays open cleanly even after archival.
    const releaseRes = await api(fx.owner, "POST", `${fx.ws}/runs/${runId}/terminal/takeover`, {
      action: "release",
    });
    expect(releaseRes.status).toBe(200);
    expect(releaseRes.body).toMatchObject({ heldByMe: false, canTakeover: false });

    runner.send({ type: "result", id: reqId, ok: true, data: { exitCode: 0 } });
    await call;
  }, 20_000);
});
