import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserPolicy } from "@vanr/core/browser-policy";
import type { AgentRef, SectorScope } from "@vanr/core/runner-protocol";
import { type Access, type Principal, RunnerError, sectorPrincipal } from "./access";
import {
  browserProfileDir,
  DEFAULT_MAX_CONCURRENT_BROWSERS,
  ensureProfileDir,
  type HumanTimeoutEvent,
  resolveHeadedMode,
  resolveProfileRequest,
  sessionKey,
  validateBrowserConfig,
  validateLeaseOwner,
  validateProfileId,
} from "./browser-profiles";
import { CdpBrowser, type CdpBrowserOptions } from "./cdp";
import { OpLedger } from "./op-ledger";
import type { SecretStore } from "./secrets";

const rootDir = mkdtempSync(join(tmpdir(), "browser-profiles-test-"));
const spawnsDir = join(rootDir, "spawns");
mkdirSync(spawnsDir);

interface SpawnRecord {
  pid: number;
  args: string[];
}

const spawnRecords = (): SpawnRecord[] =>
  readdirSync(spawnsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(spawnsDir, f), "utf8")) as SpawnRecord);

const pidRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const clearSpawns = () => {
  for (const f of readdirSync(spawnsDir)) rmSync(join(spawnsDir, f), { force: true });
};

afterAll(() => {
  for (const r of spawnRecords()) {
    if (pidRunning(r.pid)) {
      try {
        process.kill(r.pid, "SIGKILL");
      } catch {}
    }
  }
  rmSync(rootDir, { recursive: true, force: true });
});

const fakeChromeScript = join(rootDir, "fake-chrome.ts");
writeFileSync(
  fakeChromeScript,
  `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(spawnsDir)} + "/" + process.pid + ".json", JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }));
const delay = Number(process.env.FAKE_LAUNCH_DELAY_MS ?? "0");
const fail = process.env.FAKE_ATTACH === "fail";
const server = Bun.serve({
  port: 0,
  fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no")),
  websocket: {
    message(ws, raw) {
      const m = JSON.parse(String(raw));
      const reply = (body) => ws.send(JSON.stringify({ id: m.id, ...body }));
      if (m.method === "Target.setAutoAttach" && !m.sessionId) {
        if (fail) return reply({ error: { message: "Attach denied" } });
        reply({ result: {} });
        return ws.send(JSON.stringify({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S1",
            targetInfo: { targetId: "T1", type: "page", url: "about:blank", title: "Blank" },
            waitingForDebugger: false,
          },
        }));
      }
      if (m.method === "Page.createIsolatedWorld") return reply({ result: { executionContextId: 1 } });
      if (m.method === "Runtime.evaluate") return reply({ result: { result: { value: { url: "about:blank", title: "Blank" } } } });
      if (m.method === "Page.getFrameTree") return reply({ result: { frameTree: { frame: { id: "T1", loaderId: "L1", url: "about:blank" } } } });
      if (m.method === "Page.captureScreenshot") return reply({ result: { data: "" } });
      if (m.method === "Browser.close") {
        reply({ result: {} });
        setTimeout(() => process.exit(0), 10);
        return;
      }
      reply({ result: {} });
    },
  },
});
const announce = () => console.error("DevTools listening on ws://127.0.0.1:" + server.port + "/devtools/browser/x");
if (delay > 0) setTimeout(announce, delay);
else announce();
`,
);

const fakeChrome = join(rootDir, "chrome");
writeFileSync(fakeChrome, `#!/bin/sh\nexec "${process.execPath}" "${fakeChromeScript}" "$@"\n`);
chmodSync(fakeChrome, 0o755);

const fresh = (prefix: string) => mkdtempSync(join(rootDir, `${prefix}-`));
const agent: AgentRef = { id: "agt_0123456789abcdef", handle: "lia" };
const agent2: AgentRef = { id: "agt_fedcba9876543210", handle: "neo" };
const scope = (sectorId: string, workspaceId = "workspace_1"): SectorScope => ({
  workspaceId,
  sectorId,
  secretAllowlist: [],
  folders: [],
});
const policy = (driver: "agent" | "person" = "agent"): BrowserPolicy => ({
  driver,
  level: "free",
  sites: [],
  privateRanges: [],
});
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => (e instanceof RunnerError ? e.code : String(e)),
  );
const syncCodeOf = (fn: () => unknown) => codeOf(Promise.resolve().then(fn));

function makeBrowser(extra: Partial<CdpBrowserOptions> = {}) {
  const home = fresh("home");
  const browser = new CdpBrowser({
    chrome: fakeChrome,
    home,
    access: {} as Access,
    secrets: { values: async () => [], known: async () => [] } as unknown as SecretStore,
    ...extra,
  });
  return { home, browser };
}

describe("profileId, leaseOwner, sessionKey and directory isolation", () => {
  test.each([
    ["crm", true],
    ["erp_prod-01", true],
    ["a".repeat(64), true],
    ["", false],
    [".", false],
    ["..", false],
    ["../escape", false],
    ["a/b", false],
    ["a\\b", false],
    ["a b", false],
    ["a:b", false],
    ["a\0b", false],
    ["a".repeat(65), false],
    [123, false],
    [null, false],
  ])("validateProfileId(%p) -> valid=%s", (value, valid) => {
    if (valid) {
      expect(validateProfileId(value)).toBe(value as string);
    } else {
      expect(() => validateProfileId(value)).toThrow(RunnerError);
      try {
        validateProfileId(value);
      } catch (err) {
        expect((err as RunnerError).code).toBe("bad_request");
      }
    }
  });

  test.each([
    ["run_001", true],
    ["sector:sec_a:step.1", true],
    ["", false],
    ["../bad", false],
    ["owner/1", false],
    ["a".repeat(129), false],
  ])("validateLeaseOwner(%p) -> valid=%s", (value, valid) => {
    if (valid) expect(validateLeaseOwner(value)).toBe(value as string);
    else expect(() => validateLeaseOwner(value)).toThrow(RunnerError);
  });

  test("resolveProfileRequest rejects conflicting profileId or leaseOwner", () => {
    const p: Principal = { ...agent, scope: scope("sec_a"), profileId: "crm", leaseOwner: "run_1" };
    expect(resolveProfileRequest(p, { profileId: "crm", leaseOwner: "run_1" })).toMatchObject({
      profileId: "crm",
      leaseOwner: "run_1",
      key: "profile:sector:workspace_1/sec_a:crm",
    });
    expect(() => resolveProfileRequest(p, { profileId: "erp" })).toThrow(/Conflicting profileId/);
    expect(() => resolveProfileRequest(p, { leaseOwner: "run_2" })).toThrow(/Conflicting leaseOwner/);
  });

  test("sessionKey preserves legacy agent.id and isolates sector/profile combinations", () => {
    expect(sessionKey(agent)).toBe(agent.id);
    const keys = [
      sessionKey(sectorPrincipal(scope("sec_a"), "crm")),
      sessionKey(sectorPrincipal(scope("sec_a"), "erp")),
      sessionKey(sectorPrincipal(scope("sec_b"), "crm")),
      sessionKey({ ...agent, profileId: "crm" }),
      sessionKey(agent),
    ];
    expect(new Set(keys).size).toBe(5);
    expect(sessionKey({ ...agent, scope: scope("sec_a"), profileId: "crm" })).toBe(
      sessionKey(sectorPrincipal(scope("sec_a"), "crm")),
    );
  });

  test("browserProfileDir isolates directories and rejects symlink escapes and bad scope IDs", () => {
    const home = fresh("dirs");
    const sectorCrm = ensureProfileDir(home, sectorPrincipal(scope("sec_a"), "crm"));
    const sectorErp = ensureProfileDir(home, sectorPrincipal(scope("sec_a"), "erp"));
    const sectorLegacy = ensureProfileDir(home, sectorPrincipal(scope("sec_a")));
    const otherSectorCrm = ensureProfileDir(home, sectorPrincipal(scope("sec_b"), "crm"));
    const agentCrm = ensureProfileDir(home, { ...agent, profileId: "crm" });
    const agentLegacy = ensureProfileDir(home, agent);

    const all = [sectorCrm, sectorErp, sectorLegacy, otherSectorCrm, agentCrm, agentLegacy];
    expect(new Set(all).size).toBe(6);
    expect(sectorCrm).toEndWith(join("browser", ".sectors", "workspace_1", "sec_a", "profiles", "crm"));
    expect(agentCrm).toEndWith(join("browser", "profiles", "lia-89abcdef", "crm"));

    const outside = fresh("outside");
    const escapeBase = join(home, "browser", ".sectors", "workspace_1", "sec_a", "profiles");
    symlinkSync(outside, join(escapeBase, "escaped"));
    expect(() => browserProfileDir(home, sectorPrincipal(scope("sec_a"), "escaped"))).toThrow(
      /leaves the browser root/,
    );
    expect(() => ensureProfileDir(home, sectorPrincipal(scope("sec_a"), "escaped"))).toThrow(
      /leaves the browser root/,
    );

    expect(() => browserProfileDir(home, sectorPrincipal(scope("../bad"), "crm"))).toThrow(RunnerError);
    expect(() =>
      browserProfileDir(home, { id: "sector:sec_a", handle: "sector", sector: true, profileId: "crm" }),
    ).toThrow(RunnerError);
  });

  test("validateBrowserConfig and resolveHeadedMode fail closed on invalid inputs", async () => {
    expect(validateBrowserConfig()).toMatchObject({
      maxConcurrentBrowsers: DEFAULT_MAX_CONCURRENT_BROWSERS,
      defaultHeaded: false,
    });
    for (const bad of [
      { maxConcurrentBrowsers: 0 },
      { maxConcurrentBrowsers: -1 },
      { maxConcurrentBrowsers: 1.5 },
      { maxConcurrentBrowsers: Number.NaN },
      { humanWaitTimeoutMs: 0 },
      { humanWaitTimeoutMs: -5 },
      { humanWaitTimeoutMs: 2.2 },
      { headed: true, headless: true },
      { headed: false, headless: false },
    ]) {
      expect(await syncCodeOf(() => validateBrowserConfig(bad))).toBe("bad_request");
    }
    expect(await syncCodeOf(() => resolveHeadedMode(false, { headed: "yes" }))).toBe("bad_request");
    expect(await syncCodeOf(() => resolveHeadedMode(false, { headed: true, headless: true }))).toBe(
      "bad_request",
    );
  });
});

describe("OpLedger profileId isolation", () => {
  test("distinct profileIds do not collide and omitted profileId stays backwards-compatible", async () => {
    const ledger = new OpLedger(fresh("ledger"));
    const signal = new AbortController().signal;
    let runs = 0;
    const base = { scope: "workspace_1/sec_a", agentId: "sector:sec_a", op: "browser.open", key: "step_1" };

    expect(await ledger.once(base, { url: "https://a.test" }, signal, async () => ({ n: ++runs }))).toEqual({
      n: 1,
    });
    expect(
      await ledger.once({ ...base, profileId: "crm" }, { url: "https://a.test" }, signal, async () => ({
        n: ++runs,
      })),
    ).toEqual({ n: 2 });
    expect(
      await ledger.once({ ...base, profileId: "erp" }, { url: "https://a.test" }, signal, async () => ({
        n: ++runs,
      })),
    ).toEqual({ n: 3 });

    expect(
      await ledger.once({ ...base, profileId: "crm" }, { url: "https://a.test" }, signal, async () => ({
        n: ++runs,
      })),
    ).toEqual({ n: 2 });
    expect(
      await codeOf(
        ledger.once({ ...base, profileId: "crm" }, { url: "https://other.test" }, signal, async () => ({
          n: ++runs,
        })),
      ),
    ).toBe("bad_request");
    expect(
      await codeOf(
        ledger.once({ ...base, profileId: "../bad" }, { url: "https://a.test" }, signal, async () => ({
          n: ++runs,
        })),
      ),
    ).toBe("bad_request");
    expect(runs).toBe(3);
  });
});

describe("CdpBrowser profile isolation, concurrency, leases, timeout and display", () => {
  test("two profiles in the same sector run concurrently with isolated user-data-dirs and cross-sector access is blocked", async () => {
    clearSpawns();
    const { home, browser } = makeBrowser({ maxConcurrentBrowsers: 2 });
    try {
      const crm = sectorPrincipal(scope("sec_a"), "crm");
      const erp = sectorPrincipal(scope("sec_a"));
      await Promise.all([
        browser.handle("live_view.start", crm, { fps: 1, policy: policy() }, () => true),
        browser.handle("live_view.start", erp, { fps: 1, policy: policy(), profileId: "erp" }, () => true),
      ]);

      const spawns = spawnRecords();
      expect(spawns).toHaveLength(2);
      const userDataDirs = spawns
        .map((s) => s.args.find((a) => a.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length))
        .sort();
      expect(userDataDirs).toEqual(
        [
          join(home, "browser", ".sectors", "workspace_1", "sec_a", "profiles", "crm"),
          join(home, "browser", ".sectors", "workspace_1", "sec_a", "profiles", "erp"),
        ].sort(),
      );
      expect(existsSync(userDataDirs[0] as string)).toBe(true);
      expect(existsSync(userDataDirs[1] as string)).toBe(true);

      const otherSectorCrm = sectorPrincipal(scope("sec_b"), "crm");
      expect(
        await codeOf(
          browser.handle(
            "browser.inspect",
            otherSectorCrm,
            { action: "click", policy: policy() },
            () => true,
          ),
        ),
      ).toBe("not_found");
      expect(
        await codeOf(
          browser.handle(
            "browser.inspect",
            { ...agent, profileId: "crm" },
            { action: "click", policy: policy() },
            () => true,
          ),
        ),
      ).toBe("not_found");

      await browser.handle("browser.close", otherSectorCrm, {}, () => true);
      await browser.handle("browser.close", { ...agent, profileId: "crm" }, {}, () => true);
      for (const s of spawns) expect(pidRunning(s.pid)).toBe(true);

      expect(
        await codeOf(
          browser.handle(
            "browser.open",
            sectorPrincipal(scope("sec_a")),
            {
              url: "https://a.test",
              policy: policy(),
              profileId: "../escape",
            },
            () => true,
          ),
        ),
      ).toBe("bad_request");
    } finally {
      await browser.close();
    }
  }, 15_000);

  test("maxConcurrentBrowsers blocks excess parallel launches, counts human-driven sessions, and frees slots on close or failure", async () => {
    clearSpawns();
    process.env.FAKE_LAUNCH_DELAY_MS = "80";
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 2 });
    try {
      const results = await Promise.all([
        codeOf(
          browser.handle(
            "live_view.start",
            sectorPrincipal(scope("sec_a"), "p1"),
            { fps: 1, policy: policy("person") },
            () => true,
          ),
        ),
        codeOf(
          browser.handle(
            "live_view.start",
            sectorPrincipal(scope("sec_a"), "p2"),
            { fps: 1, policy: policy() },
            () => true,
          ),
        ),
        codeOf(
          browser.handle(
            "live_view.start",
            sectorPrincipal(scope("sec_a"), "p3"),
            { fps: 1, policy: policy() },
            () => true,
          ),
        ),
      ]);
      expect(results.filter((r) => r === "ok")).toHaveLength(2);
      expect(results.filter((r) => r === "no_slot")).toHaveLength(1);
      expect(spawnRecords()).toHaveLength(2);

      await browser.handle("browser.close", sectorPrincipal(scope("sec_a"), "p1"), {}, () => true);
      expect(
        await codeOf(
          browser.handle(
            "live_view.start",
            sectorPrincipal(scope("sec_a"), "p3"),
            { fps: 1, policy: policy() },
            () => true,
          ),
        ),
      ).toBe("ok");
    } finally {
      delete process.env.FAKE_LAUNCH_DELAY_MS;
      await browser.close();
    }

    clearSpawns();
    process.env.FAKE_ATTACH = "fail";
    const { browser: failing } = makeBrowser({ maxConcurrentBrowsers: 1 });
    try {
      expect(
        await codeOf(
          failing.handle(
            "live_view.start",
            sectorPrincipal(scope("sec_a"), "bad"),
            { fps: 1, policy: policy() },
            () => true,
          ),
        ),
      ).not.toBe("ok");
      delete process.env.FAKE_ATTACH;
      expect(
        await codeOf(
          failing.handle(
            "live_view.start",
            sectorPrincipal(scope("sec_a"), "good"),
            { fps: 1, policy: policy() },
            () => true,
          ),
        ),
      ).toBe("ok");
    } finally {
      delete process.env.FAKE_ATTACH;
      await failing.close();
    }
  }, 15_000);

  test("profile exclusivity rejects conflicting owners and human wait timeout closes Chrome and releases lease + slot", async () => {
    clearSpawns();
    const timeouts: HumanTimeoutEvent[] = [];
    const { browser } = makeBrowser({
      maxConcurrentBrowsers: 1,
      humanWaitTimeoutMs: 300,
      onHumanTimeout: (ev) => timeouts.push(ev),
    });
    try {
      const p1: Principal = { ...agent, scope: scope("sec_a"), profileId: "crm", leaseOwner: "run_1" };
      const p2: Principal = { ...agent2, scope: scope("sec_a"), profileId: "crm", leaseOwner: "run_2" };
      const sectorCrm = sectorPrincipal(scope("sec_a"), "crm");

      await browser.handle("live_view.start", p1, { fps: 1, policy: policy("agent") }, () => true);

      expect(
        await codeOf(
          browser.handle("browser.inspect", p2, { action: "click", policy: policy() }, () => true),
        ),
      ).toBe("no_slot");
      expect(await codeOf(browser.handle("browser.close", p2, { driver: "agent" }, () => true))).toBe(
        "no_slot",
      );

      await browser.handle("browser.policy", sectorCrm, { policy: policy("person") }, () => true);
      expect(
        await codeOf(
          browser.handle("browser.inspect", p1, { action: "click", policy: policy() }, () => true),
        ),
      ).toBe("person_driving");
      expect(await codeOf(browser.handle("browser.close", p1, { driver: "agent" }, () => true))).toBe(
        "person_driving",
      );

      await Bun.sleep(120);
      await browser.handle("browser.policy", sectorCrm, { policy: policy("agent") }, () => true);
      await Bun.sleep(80);
      await browser.handle("browser.policy", sectorCrm, { policy: policy("person") }, () => true);
      await Bun.sleep(180);
      expect(timeouts).toHaveLength(0);
      await browser.handle("browser.policy", sectorCrm, { policy: policy("agent") }, () => true);
      await Bun.sleep(380);
      expect(timeouts).toHaveLength(0);
      expect(spawnRecords()).toHaveLength(1);
      const firstPid = spawnRecords()[0]?.pid as number;
      expect(pidRunning(firstPid)).toBe(true);
      expect(
        await codeOf(
          browser.handle("browser.inspect", p2, { action: "click", policy: policy() }, () => true),
        ),
      ).toBe("no_slot");

      await browser.handle("browser.policy", sectorCrm, { policy: policy("person") }, () => true);
      const deadline = Date.now() + 2500;
      while (timeouts.length === 0 && Date.now() < deadline) await Bun.sleep(20);
      expect(timeouts).toEqual([
        {
          sessionKey: "profile:sector:workspace_1/sec_a:crm",
          agentId: agent.id,
          profileId: "crm",
          timeoutMs: 300,
        },
      ]);

      const exitDeadline = Date.now() + 2500;
      while (pidRunning(firstPid) && Date.now() < exitDeadline) await Bun.sleep(20);
      expect(pidRunning(firstPid)).toBe(false);

      expect(
        await codeOf(browser.handle("live_view.start", p2, { fps: 1, policy: policy("agent") }, () => true)),
      ).toBe("ok");
    } finally {
      await browser.close();
    }
  }, 15_000);

  test("capabilities reports display and headed mode fails closed without spawning Chrome on headless hosts", async () => {
    clearSpawns();
    const { browser: headlessHost } = makeBrowser({
      maxConcurrentBrowsers: 1,
      headless: false,
      displayDeps: { platform: "linux", env: {}, exists: () => false },
    });
    try {
      const caps = headlessHost.capabilities();
      expect(caps).toEqual({
        headed: false,
        display: {
          available: false,
          kind: "none",
          display: null,
          headlessOnly: true,
          reason: "No graphical display detected (WAYLAND_DISPLAY and DISPLAY are unset)",
        },
        maxConcurrentBrowsers: 1,
      });

      let caught: unknown;
      try {
        await headlessHost.handle(
          "live_view.start",
          sectorPrincipal(scope("sec_a"), "crm"),
          { fps: 1, policy: policy() },
          () => true,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RunnerError);
      expect((caught as RunnerError).code).toBe("unsupported");
      expect((caught as RunnerError).message).toMatch(/WAYLAND_DISPLAY.*DISPLAY/);
      expect(spawnRecords()).toHaveLength(0);

      expect(
        await codeOf(
          headlessHost.handle(
            "live_view.start",
            sectorPrincipal(scope("sec_a"), "crm"),
            { fps: 1, policy: policy(), headless: true },
            () => true,
          ),
        ),
      ).toBe("ok");
      expect(spawnRecords()).toHaveLength(1);
      expect(spawnRecords()[0]?.args).toContain("--headless=new");
    } finally {
      await headlessHost.close();
    }

    clearSpawns();
    const { browser: headedHost } = makeBrowser({
      headed: true,
      displayDeps: {
        platform: "linux",
        env: { DISPLAY: ":0" },
        exists: (p) => p === "/tmp/.X11-unix/X0",
      },
    });
    try {
      expect(headedHost.capabilities().headed).toBe(true);
      await headedHost.handle(
        "live_view.start",
        sectorPrincipal(scope("sec_a"), "crm"),
        { fps: 1, policy: policy() },
        () => true,
      );
      expect(spawnRecords()).toHaveLength(1);
      expect(spawnRecords()[0]?.args).not.toContain("--headless=new");
    } finally {
      await headedHost.close();
    }
  }, 15_000);
});
