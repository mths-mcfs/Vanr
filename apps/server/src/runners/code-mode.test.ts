// Server integration tests for Wave 3 PR-3G: Runner Local Code Mode (`codeMode: true`, `runner_code_mode`).
// Verifies capability negotiation, backwards compatibility with legacy 0.2.0 runners, full server gate /
// RiskTracker / approvalPolicyFor / audit / redaction pipeline, and fail-closed refusal on disconnect or swap.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealSecret } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { RiskTracker } from "@vanr/engine/effects";
import { CODE_MODE_FEATURE, RUNNER_PROTOCOL } from "@vanr/engine/runner-protocol";
import { RunnerClient } from "@vanr/runner/client";
import { type DeviceStart, pair } from "@vanr/runner/pair";
import { eq } from "drizzle-orm";
import { pairFake, requests } from "../../test/fake-runner";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { mintSession, type ProtocolRunner } from "../../test/protocol-runner";
import { memberOf, type Person, seedWorkspace } from "../../test/seed";
import { passThroughSandbox, seedAgent, toolRun } from "../../test/tool-run";
import type { ApprovalOutcome, ApprovalRequest, ToolContext } from "../runtime/tools";
import type { RunningServer } from "../server";
import { environmentToolsFor, RUNNER_CODE_MODE_TOOL } from "./agent-tools";

let server: RunningServer;
const clients: RunnerClient[] = [];
const homes: string[] = [];
const fakes: ProtocolRunner[] = [];

beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);

afterAll(async () => {
  for (const c of clients) await c.stop();
  for (const f of fakes) await f.close();
  await server.stop();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
}, SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@runner-code-mode.test`;

async function api(who: Person, method: string, path: string, payload?: unknown) {
  const res = await who.browser.json(path, method, payload);
  return { status: res.status, body: res.status === 204 ? null : await body(res) };
}

async function setup(opts: { codeMode?: boolean } = {}) {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "CodeModeWs");
  const ws = `/api/v1/workspaces/${workspaceId}`;
  const caio = await memberOf(server, workspaceId, "Caio", email("caio"), "admin");
  const lia = await seedAgent(server, workspaceId, ana, { name: "Lia", channels: [general] });
  const home = mkdtempSync(join(tmpdir(), "srv-cm-runner-"));
  homes.push(home);
  let confirmed: Promise<unknown> = Promise.resolve();
  const config = await pair({
    server: server.url,
    home,
    workDir: join(home, "work"),
    print: () => {},
    onCode: (start: DeviceStart) => {
      confirmed = api(ana, "POST", `${ws}/runner-pairings/${start.userCode}/confirm`, {});
    },
    sleep: async () => {
      await confirmed;
    },
  });
  const runner = new RunnerClient({
    sandbox: passThroughSandbox(),
    home,
    executors: [],
    browser: null,
    backoffBaseMs: 50,
    ...(opts.codeMode !== undefined ? { codeMode: opts.codeMode } : {}),
  });
  clients.push(runner);
  runner.start();
  await runner.ready();
  const lent = await api(ana, "PUT", `${ws}/agents/${lia.id}/environment/target`, {
    runnerId: config.runnerId,
  });
  expect(lent.status).toBe(200);

  const toolsForLia = async () => {
    const [agent] = await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, lia.id));
    if (!agent) throw new Error("agent gone");
    return { agent, tools: await environmentToolsFor({ deps: server.deps, agent }) };
  };

  const ask = async (tool: string, input: unknown, over: Partial<ToolContext> = {}) => {
    const { agent, tools } = await toolsForLia();
    const run = await toolRun(server, { workspaceId, agent, channelId: general, asker: caio, tools });
    const risk = over.risk ?? new RiskTracker();
    const decisions: Parameters<ToolContext["recordDecision"]>[0][] = [];
    const out = await run.call(tool, input, {
      risk,
      recordDecision: async (d) => {
        decisions.push(d);
      },
      ...over,
    });
    return {
      result: out.content,
      isError: out.isError,
      cards: run.cards,
      risk,
      decisions,
    };
  };

  return { workspaceId, ws, general, ana, caio, lia, home, config, runner, toolsForLia, ask };
}

const approve =
  (asked: ApprovalRequest[]) =>
  async (req: ApprovalRequest): Promise<ApprovalOutcome> => {
    asked.push(req);
    return {
      id: "apv_cm_test",
      decision: "approved",
      reason: null,
      byName: "Ana",
      payloadHash: req.payloadHash,
    };
  };

describe("server runner local code mode", () => {
  test(
    "capability negotiation: 0.3.0 runner exposes runner_code_mode; legacy 0.2.0 runner omits it and keeps code_eval + direct tools",
    async () => {
      const t = await setup();
      expect(server.deps.runners.hasCodeMode(t.config.runnerId)).toBe(true);
      expect(server.deps.runners.has(t.config.runnerId, CODE_MODE_FEATURE)).toBe(true);
      const { tools } = await t.toolsForLia();
      expect(tools.map((x) => x.name)).toContain(RUNNER_CODE_MODE_TOOL);
      expect(tools.map((x) => x.name)).toContain("code_eval");

      // Switch Lia to a legacy 0.2.0 runner that does NOT advertise `codeMode: true`.
      const legacy = await pairFake(server, t.ana, t.workspaceId, { open: fakes });
      expect(server.deps.runners.hasCodeMode(legacy.runnerId)).toBe(false);
      expect(server.deps.runners.has(legacy.runnerId, CODE_MODE_FEATURE)).toBe(false);
      expect(
        (
          await api(t.ana, "PUT", `${t.ws}/agents/${t.lia.id}/environment/target`, {
            runnerId: legacy.runnerId,
          })
        ).status,
      ).toBe(200);

      const { tools: legacyTools } = await t.toolsForLia();
      expect(legacyTools.map((x) => x.name)).not.toContain(RUNNER_CODE_MODE_TOOL);
      expect(legacyTools.map((x) => x.name)).toContain("code_eval");
      expect(legacyTools.map((x) => x.name)).toContain("execute_code");
      expect(legacyTools.map((x) => x.name)).toContain("read_file");

      // Existing runner tools keep working seamlessly on legacy 0.2.0 runners.
      const cmd = await t.ask(
        "execute_code",
        { command: "echo legacy-ok" },
        { requestApproval: approve([]) },
      );
      expect(cmd.isError).toBe(false);
      expect(cmd.result).toContain("legacy-ok");
      expect(requests(legacy.runner, "code.mode")).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "executes multi-file script + undo end to end, records gate_decisions audit, raises RiskTracker flags, and enforces approvalPolicyFor",
    async () => {
      const t = await setup();
      const ran = await t.ask(RUNNER_CODE_MODE_TOOL, {
        code: `
          await write("demo/a.txt", "alpha beta");
          const r = await read("demo/a.txt");
          const g = await grep("beta");
          const gl = await glob("**/*.txt");
          await edit("demo/a.txt", "beta", "gamma");
          const after = await read("demo/a.txt");
          const u = await undo();
          console.log("done-cm");
          return { before: r.content, after: after.content, matches: g.matches.length, files: gl.matches, reverted: u.revertedCount };
        `,
      });
      expect(ran.isError).toBe(false);
      expect(ran.result).toContain("Untrusted provenance (host-verified)");
      expect(ran.result).toContain("alpha gamma");
      expect(ran.result).toContain("done-cm");
      expect(ran.result).toContain("undo: 1 call(s), 2 journaled write/edit op(s) reverted");
      // RiskTracker recorded C (external environment) and A (read output).
      expect(ran.risk.flags.has("C")).toBe(true);
      expect(ran.risk.flags.has("A")).toBe(true);

      // Audit hook (`recordDecision`) recorded the gate allow decision.
      expect(ran.decisions.some((d) => d.tool === RUNNER_CODE_MODE_TOOL && d.decision.kind === "allow")).toBe(
        true,
      );

      // Configure agent deny rules (`deny command: curl`, `deny path: blocked`) -> runner enforces them fail-closed!
      expect(
        (
          await api(t.ana, "PUT", `${t.ws}/agents/${t.lia.id}/environment/approval`, {
            mode: "auto",
            rules: [
              { kind: "command", prefix: "curl", action: "deny" },
              { kind: "path", prefix: "blocked", action: "deny" },
            ],
          })
        ).status,
      ).toBe(200);
      const policyCheck = await t.ask(RUNNER_CODE_MODE_TOOL, {
        code: `
          const c = await bash("curl https://example.com").catch((e) => e.name + ":" + e.code);
          const p = await write("blocked/secret.txt", "x").catch((e) => e.name + ":" + e.code);
          const d = await bash("rm -rf nope").catch((e) => e.name + ":" + e.code);
          return { c, p, d };
        `,
      });
      expect(policyCheck.isError).toBe(false);
      expect(policyCheck.result).toContain("PermissionDenied:policy_denied");
      expect(policyCheck.result).toContain("PermissionDenied:approval_required");

      // Workspace `requireApproval: true` forces `mode: "manual"` in `approvalPolicyFor` -> workspace writes fail closed!
      expect((await api(t.ana, "PUT", `${t.ws}/sandbox-settings`, { requireApproval: true })).status).toBe(
        200,
      );
      const manualCheck = await t.ask(RUNNER_CODE_MODE_TOOL, {
        code: `
          const w = await write("should-fail.txt", "x").catch((e) => e.name + ":" + e.code);
          const b = await bash("echo hi").catch((e) => e.name + ":" + e.code);
          return { w, b };
        `,
      });
      expect(manualCheck.isError).toBe(false);
      expect(manualCheck.result).toContain('"w": "PermissionDenied:approval_required"');
      expect(manualCheck.result).toContain('"b": "PermissionDenied:approval_required"');
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "enforces Rule of Two approval with delivered secrets and redacts both runner and server secrets before truncation",
    async () => {
      const t = await setup();
      // Deliver an agent secret to the runner so hasSecrets(ctx) raises B.
      const askedSecret = await t.ask("request_secret", { name: "RUNNER_API_KEY", purpose: "Test secret" });
      const reqMeta = askedSecret.cards.find((c) => (c.meta as { secretRequest?: unknown }).secretRequest)
        ?.meta as { secretRequest: { id: string; publicKey: string } };
      const runnerMaskFixture = ["rn", "mask", "fixture", "991122"].join("-");
      const box = await sealSecret(reqMeta.secretRequest.publicKey, runnerMaskFixture, {
        requestId: reqMeta.secretRequest.id,
        workspaceId: t.workspaceId,
        name: "RUNNER_API_KEY",
        target: "env",
      });
      expect(
        (await api(t.caio, "POST", `${t.ws}/secret-requests/${reqMeta.secretRequest.id}/deliver`, { box }))
          .status,
      ).toBe(200);

      // In a run that ALREADY has flag A (untrusted content), calling runner_code_mode (B + C) MUST ask a person!
      const { agent, tools } = await t.toolsForLia();
      const run = await toolRun(server, {
        workspaceId: t.workspaceId,
        agent,
        channelId: t.general,
        asker: t.caio,
        tools,
      });
      const risk = new RiskTracker([{ flag: "A", source: "read external page" }]);
      const approvals: ApprovalRequest[] = [];
      const serverMaskFixture = ["srv", "ephemeral", "fixture", "334455"].join("-");
      const out = await run.call(
        RUNNER_CODE_MODE_TOOL,
        {
          code: `
            const b = await bash("printf '%s' \\"$RUNNER_API_KEY\\"");
            const s = ["srv", "ephemeral", "fixture", "334455"].join("-");
            console.log("server-secret:", s);
            return {
              runnerMaskedBeforeVm: b.stdout === "[secret:RUNNER_API_KEY]",
              bashOut: b.stdout,
              rawServerSecret: s,
            };
          `,
        },
        {
          risk,
          requestApproval: approve(approvals),
          knownSecrets: () => [serverMaskFixture],
        },
      );
      expect(approvals).toHaveLength(1);
      expect(approvals[0]?.gateReason).toBe("rule_of_two");
      expect(approvals[0]?.flags).toEqual(["A", "B", "C"]);
      expect(out.isError).toBe(false);
      // Runner masked the agent secret before QuickJS saw it; server redacted the server secret too.
      expect(out.content).toContain('"runnerMaskedBeforeVm": true');
      expect(out.content).not.toContain(runnerMaskFixture);
      expect(out.content).not.toContain(serverMaskFixture);
      expect(out.content).toContain("[redacted]");
    },
    2 * SERVER_TEST_MS,
  );

  test(
    "fails closed when runner disconnects, swaps to a legacy runner, disables commands, or returns malformed data",
    async () => {
      const t = await setup();

      // 1. Runner swaps to a legacy runner without codeMode between check and dispatch -> canceled, zero code.mode sent.
      const hub = server.deps.runners;
      const legacySent: string[] = [];
      const fakeSocket = {
        data: { runnerId: t.config.runnerId, closed: false },
        send: (s: string) => legacySent.push(s),
        close() {},
      };
      const origHas = hub.hasCodeMode.bind(hub);
      let swapped = false;
      const spy = spyOn(hub, "hasCodeMode").mockImplementation((id) => {
        const val = origHas(id);
        if (!swapped && id === t.config.runnerId) {
          swapped = true;
          hub.register(id, fakeSocket as never, [], { codeMode: false });
        }
        return val;
      });
      const afterSwap = await t.ask(
        RUNNER_CODE_MODE_TOOL,
        { code: "return 1;" },
        { signal: AbortSignal.timeout(3_000) },
      );
      spy.mockRestore();
      expect(afterSwap.isError).toBe(true);
      expect(legacySent).toEqual([]);

      // 2. Fresh runner with commands disabled -> fails closed before RPC.
      const t2 = await setup();
      const callsSpy = spyOn(server.deps.runners, "call");
      expect(
        (
          await api(t2.ana, "POST", `${t2.ws}/runners/${t2.config.runnerId}/access/reduce`, {
            disableTool: "commands",
          })
        ).status,
      ).toBe(200);
      callsSpy.mockClear();
      const disabled = await t2.ask(RUNNER_CODE_MODE_TOOL, { code: "return 1;" });
      expect(disabled.isError).toBe(true);
      expect(disabled.result).toBe("Commands are turned off on this runner.");
      expect(callsSpy).not.toHaveBeenCalled();
      callsSpy.mockRestore();

      // 3. Runner disconnects -> fails closed as offline.
      await t2.runner.stop();
      const offline = await t2.ask(RUNNER_CODE_MODE_TOOL, { code: "return 1;" });
      expect(offline.isError).toBe(true);

      // 4. Runner sending features:[CODE_MODE_FEATURE] WITHOUT explicit `codeMode: true` does NOT opt in.
      const pairRes = await body(
        await fetch(`${server.url}/api/v1/runner-pairings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ os: "linux", arch: "x64", hostname: "spoof", version: "0.2.0" }),
        }),
      );
      expect(
        (await api(t.ana, "POST", `${t.ws}/runner-pairings/${pairRes.userCode}/confirm`, {})).status,
      ).toBe(200);
      const tokenRes = await body(
        await fetch(`${server.url}/api/v1/runner-pairings/token`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deviceCode: pairRes.deviceCode }),
        }),
      );
      const minted = await mintSession(server.url, tokenRes.token as string);
      expect(minted.status).toBe(200);
      const spoofWs = new WebSocket(`${server.url.replace(/^http/, "ws")}/api/v1/runners/connect`);
      await new Promise((resolve, reject) => {
        spoofWs.addEventListener("open", resolve, { once: true });
        spoofWs.addEventListener("error", reject, { once: true });
      });
      const welcomed = new Promise<void>((resolve) => {
        spoofWs.addEventListener("message", (ev) => {
          if (JSON.parse(String(ev.data)).type === "welcome") resolve();
        });
      });
      spoofWs.send(
        JSON.stringify({
          type: "hello",
          session: minted.body.session,
          version: "0.2.0",
          protocol: RUNNER_PROTOCOL,
          os: "linux",
          arch: "x64",
          hostname: "spoof",
          workDir: null,
          paused: false,
          access: { folders: [], tools: { browser: false, claude: false, codex: false, commands: true } },
          browser: false,
          executors: [],
          cli: {},
          jobs: [],
          features: [CODE_MODE_FEATURE],
          sandbox: { state: "off", engine: null, reason: null },
        }),
      );
      await welcomed;
      expect(server.deps.runners.hasCodeMode(tokenRes.runnerId as string)).toBe(false);
      expect(server.deps.runners.has(tokenRes.runnerId as string, CODE_MODE_FEATURE)).toBe(false);
      spoofWs.close();

      // 5. Malformed `code.mode` result from a runner fails closed via schema validation.
      const t3 = await setup();
      const callSpy = spyOn(server.deps.runners, "call").mockResolvedValueOnce({ bogus: true } as never);
      const malformed = await t3.ask(RUNNER_CODE_MODE_TOOL, { code: "return 1;" });
      callSpy.mockRestore();
      expect(malformed.isError).toBe(true);
      expect(malformed.result).toContain("malformed Code Mode result");
    },
    2 * SERVER_TEST_MS,
  );
});
