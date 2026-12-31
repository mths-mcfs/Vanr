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
  MAX_HUMAN_WAIT_TIMEOUT_MS,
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
const slowTerm = Number(process.env.FAKE_SLOW_SIGTERM_MS ?? "0");
if (slowTerm > 0) {
  process.on("SIGTERM", () => {
    setTimeout(() => process.exit(0), slowTerm);
  });
}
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
        if (slowTerm === 0) setTimeout(() => process.exit(0), 10);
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
    expect(agentCrm).toEndWith(join("browser", "profiles", agent.id, "crm"));

    const suffixA = browserProfileDir(home, { id: "agt_a12345678", handle: "dup", profileId: "crm" });
    const suffixB = browserProfileDir(home, { id: "agt_b12345678", handle: "dup", profileId: "crm" });
    expect(suffixA).not.toBe(suffixB);
    expect(suffixA).toEndWith(join("browser", "profiles", "agt_a12345678", "crm"));
    expect(suffixB).toEndWith(join("browser", "profiles", "agt_b12345678", "crm"));
    const dashA = browserProfileDir(home, { id: "b-c", handle: "a", profileId: "crm" });
    const dashB = browserProfileDir(home, { id: "c", handle: "a-b", profileId: "crm" });
    expect(dashA).not.toBe(dashB);

    const outside = fresh("outside");
    const escapeBase = join(home, "browser", ".sectors", "workspace_1", "sec_a", "profiles");
    symlinkSync(outside, join(escapeBase, "escaped"));
    expect(() => browserProfileDir(home, sectorPrincipal(scope("sec_a"), "escaped"))).toThrow(
      /leaves the browser root/,
    );
    expect(() => ensureProfileDir(home, sectorPrincipal(scope("sec_a"), "escaped"))).toThrow(
      /leaves the browser root/,
    );

    symlinkSync(sectorCrm, join(escapeBase, "sales"));
    expect(() => browserProfileDir(home, sectorPrincipal(scope("sec_a"), "sales"))).toThrow(
      /leaves the browser root/,
    );
    expect(() => ensureProfileDir(home, sectorPrincipal(scope("sec_a"), "sales"))).toThrow(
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
    expect(validateBrowserConfig({ humanWaitTimeoutMs: MAX_HUMAN_WAIT_TIMEOUT_MS })).toMatchObject({
      humanWaitTimeoutMs: MAX_HUMAN_WAIT_TIMEOUT_MS,
    });
    for (const bad of [
      { maxConcurrentBrowsers: 0 },
      { maxConcurrentBrowsers: -1 },
      { maxConcurrentBrowsers: 1.5 },
      { maxConcurrentBrowsers: Number.NaN },
      { humanWaitTimeoutMs: 0 },
      { humanWaitTimeoutMs: -5 },
      { humanWaitTimeoutMs: 2.2 },
      { humanWaitTimeoutMs: MAX_HUMAN_WAIT_TIMEOUT_MS + 1 },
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
      displayDeps: { platform: "linux", env: {}, isSocket: () => false },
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
        isSocket: (p) => p === "/tmp/.X11-unix/X0",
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

  test("agent browser.close rejects when a person drives an in-flight launch or hands off before deletion", async () => {
    clearSpawns();
    process.env.FAKE_LAUNCH_DELAY_MS = "80";
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 2 });
    try {
      const personProfile = sectorPrincipal(scope("sec_a"), "human");
      const startPerson = browser.handle(
        "live_view.start",
        personProfile,
        { fps: 1, policy: policy("person") },
        () => true,
      );
      await Bun.sleep(15);
      expect(
        await codeOf(browser.handle("browser.close", personProfile, { driver: "agent" }, () => true)),
      ).toBe("person_driving");
      await startPerson;
      const personPid = spawnRecords()[0]?.pid as number;
      expect(pidRunning(personPid)).toBe(true);

      const handoffProfile = sectorPrincipal(scope("sec_a"), "handoff");
      await browser.handle(
        "live_view.start",
        handoffProfile,
        { fps: 1, policy: policy("agent") },
        () => true,
      );
      const handoffPid = spawnRecords().find((r) => r.pid !== personPid)?.pid as number;
      expect(pidRunning(handoffPid)).toBe(true);
      const startingMap = Reflect.get(browser, "starting") as Map<string, Promise<unknown>>;
      let releaseLaunch: () => void = () => {};
      const key = sessionKey(handoffProfile);
      startingMap.set(
        key,
        new Promise<void>((resolve) => {
          releaseLaunch = resolve;
        }),
      );
      const agentClose = browser.handle("browser.close", handoffProfile, { driver: "agent" }, () => true);
      await Bun.sleep(10);
      await browser.handle("browser.policy", handoffProfile, { policy: policy("person") }, () => true);
      startingMap.delete(key);
      releaseLaunch();
      expect(await codeOf(agentClose)).toBe("person_driving");
      expect(pidRunning(handoffPid)).toBe(true);

      expect(
        await codeOf(browser.handle("browser.close", handoffProfile, { driver: "person" }, () => true)),
      ).toBe("ok");
      expect(await codeOf(browser.handle("browser.close", personProfile, {}, () => true))).toBe("ok");
    } finally {
      delete process.env.FAKE_LAUNCH_DELAY_MS;
      await browser.close();
    }
  }, 15_000);

  test("concurrent close and profiled action leave no orphaned lease", async () => {
    clearSpawns();
    process.env.FAKE_LAUNCH_DELAY_MS = "80";
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 1 });
    try {
      const p1: Principal = { ...agent, scope: scope("sec_a"), profileId: "crm", leaseOwner: "run_1" };
      const p2: Principal = { ...agent2, scope: scope("sec_a"), profileId: "crm", leaseOwner: "run_2" };
      const action = browser.handle(
        "browser.open",
        p1,
        { url: "https://example.test", policy: policy() },
        () => true,
      );
      await Bun.sleep(15);
      const closing = browser.handle("browser.close", sectorPrincipal(scope("sec_a"), "crm"), {}, () => true);
      const actionCode = await codeOf(action);
      await closing;
      expect(actionCode).toBe("browser_not_running");
      expect(
        await codeOf(browser.handle("live_view.start", p2, { fps: 1, policy: policy("agent") }, () => true)),
      ).toBe("ok");
      await browser.handle("browser.close", sectorPrincipal(scope("sec_a"), "crm"), {}, () => true);

      const origSession = Reflect.get(browser, "session") as (...args: unknown[]) => Promise<unknown>;
      Object.assign(browser, {
        session: async (...args: unknown[]) => {
          const s = await origSession.apply(browser, args);
          await browser.handle("browser.close", sectorPrincipal(scope("sec_a"), "crm"), {}, () => true);
          Object.assign(browser, { session: origSession });
          return s;
        },
      });
      expect(
        await codeOf(
          browser.handle("browser.open", p1, { url: "https://example.test", policy: policy() }, () => true),
        ),
      ).toBe("browser_not_running");
      expect(
        await codeOf(browser.handle("live_view.start", p2, { fps: 1, policy: policy("agent") }, () => true)),
      ).toBe("ok");
    } finally {
      delete process.env.FAKE_LAUNCH_DELAY_MS;
      await browser.close();
    }
  }, 15_000);

  test("explicit live_view.start acquires lease on an existing ownerless profile without blocking ownerless operator calls", async () => {
    clearSpawns();
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 1 });
    try {
      const ownerless = sectorPrincipal(scope("sec_a"), "crm");
      const op1: Principal = { ...agent, scope: scope("sec_a"), profileId: "crm", leaseOwner: "op_1" };
      const op2: Principal = { ...agent2, scope: scope("sec_a"), profileId: "crm", leaseOwner: "op_2" };

      await browser.handle("live_view.start", ownerless, { fps: 1, policy: policy("agent") }, () => true);
      expect(
        await codeOf(browser.handle("live_view.start", op1, { fps: 1, policy: policy("agent") }, () => true)),
      ).toBe("ok");
      expect(
        await codeOf(browser.handle("live_view.start", op2, { fps: 1, policy: policy("agent") }, () => true)),
      ).toBe("no_slot");
      expect(
        await codeOf(browser.handle("browser.policy", ownerless, { policy: policy("person") }, () => true)),
      ).toBe("ok");
      expect(
        await codeOf(
          browser.handle("live_view.start", ownerless, { fps: 2, policy: policy("person") }, () => true),
        ),
      ).toBe("ok");
    } finally {
      await browser.close();
    }
  }, 15_000);

  test("missing Chrome executable rejects promptly with browser_not_running and frees slot", async () => {
    clearSpawns();
    const missingChrome = join(rootDir, "does-not-exist-chrome");
    const { browser } = makeBrowser({ chrome: missingChrome, maxConcurrentBrowsers: 1 });
    try {
      const startedAt = Date.now();
      const errCode = await codeOf(
        browser.handle(
          "live_view.start",
          sectorPrincipal(scope("sec_a"), "crm"),
          { fps: 1, policy: policy() },
          () => true,
        ),
      );
      expect(errCode).toBe("browser_not_running");
      expect(Date.now() - startedAt).toBeLessThan(2000);

      (Reflect.get(browser, "opts") as CdpBrowserOptions).chrome = fakeChrome;
      expect(
        await codeOf(
          browser.handle(
            "live_view.start",
            sectorPrincipal(scope("sec_a"), "crm"),
            { fps: 1, policy: policy() },
            () => true,
          ),
        ),
      ).toBe("ok");
    } finally {
      await browser.close();
    }
  }, 15_000);

  test("closed CDP connection performs full teardown before replacement launch within concurrency budget", async () => {
    clearSpawns();
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 1 });
    try {
      const p = sectorPrincipal(scope("sec_a"), "crm");
      const events: string[] = [];
      const streamEndedReasons: string[] = [];
      await browser.handle("live_view.start", p, { fps: 1, policy: policy() }, (frame) => {
        if (frame.type === "live_view.stream_ended") streamEndedReasons.push(frame.reason);
        return true;
      });
      const firstPid = spawnRecords()[0]?.pid as number;
      const sessions = Reflect.get(browser, "sessions") as Map<
        string,
        { cdp: { closed: boolean }; guard: { close: () => void } }
      >;
      const session = sessions.get(sessionKey(p));
      expect(session).toBeDefined();
      const origGuardClose = session?.guard.close.bind(session.guard);
      if (session && origGuardClose) {
        session.guard.close = () => {
          events.push("guard_closed");
          origGuardClose();
        };
      }
      const origLaunch = Reflect.get(browser, "launch") as (...args: unknown[]) => Promise<unknown>;
      Object.assign(browser, {
        launch: (...args: unknown[]) => {
          events.push("replacement_launch");
          return origLaunch.apply(browser, args);
        },
      });
      if (session) session.cdp.closed = true;

      expect(
        await codeOf(browser.handle("live_view.start", p, { fps: 1, policy: policy() }, () => true)),
      ).toBe("ok");
      expect(events.indexOf("guard_closed")).toBe(0);
      expect(events.indexOf("replacement_launch")).toBeGreaterThan(events.lastIndexOf("guard_closed"));
      expect(streamEndedReasons).toContain("error");
      const exitDeadline = Date.now() + 2500;
      while (pidRunning(firstPid) && Date.now() < exitDeadline) await Bun.sleep(20);
      expect(pidRunning(firstPid)).toBe(false);
      expect(spawnRecords()).toHaveLength(2);
    } finally {
      await browser.close();
    }
  }, 15_000);

  test("rejected explicit live_view.start claimant receives no live-view events", async () => {
    clearSpawns();
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 1 });
    try {
      const ownerless = sectorPrincipal(scope("sec_a"), "crm");
      await browser.handle("live_view.start", ownerless, { fps: 1, policy: policy("agent") }, () => true);

      const framesA: string[] = [];
      const framesB: string[] = [];
      const claimantA: Principal = { ...agent, scope: scope("sec_a"), profileId: "crm", leaseOwner: "op_1" };
      const claimantB: Principal = { ...agent2, scope: scope("sec_a"), profileId: "crm", leaseOwner: "op_2" };

      const [resA, resB] = await Promise.all([
        codeOf(
          browser.handle("live_view.start", claimantA, { fps: 1, policy: policy("person") }, (f) => {
            framesA.push(f.type);
            return true;
          }),
        ),
        codeOf(
          browser.handle("live_view.start", claimantB, { fps: 1, policy: policy("person") }, (f) => {
            framesB.push(f.type);
            return true;
          }),
        ),
      ]);
      expect([resA, resB]).toEqual(["ok", "no_slot"]);

      const sessions = Reflect.get(browser, "sessions") as Map<string, unknown>;
      const session = sessions.get(sessionKey(ownerless));
      const onEvent = Reflect.get(browser, "onEvent") as (...args: unknown[]) => void;
      onEvent.call(browser, session, "Page.javascriptDialogOpening", {
        type: "alert",
        message: "hi",
        url: "https://a.test/",
      });
      await browser.handle("browser.close", ownerless, {}, () => true);

      expect(framesA).toContain("live_view.dialog");
      expect(framesA).toContain("live_view.stream_ended");
      expect(framesB).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 15_000);

  test("watch-only replacement path does not close an unscoped person-driven launch", async () => {
    clearSpawns();
    process.env.FAKE_LAUNCH_DELAY_MS = "120";
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 2 });
    try {
      const personLive = browser.handle(
        "live_view.start",
        agent,
        { fps: 1, policy: policy("person") },
        () => true,
      );
      await Bun.sleep(20);
      const sectorAction = codeOf(
        browser.handle(
          "browser.open",
          { ...agent, scope: scope("sec_a") },
          { url: "https://example.test", policy: policy("agent") },
          () => true,
        ),
      );

      expect(await personLive).toMatchObject({ streaming: true });
      expect(await sectorAction).toBe("not_allowed");
      const sessions = Reflect.get(browser, "sessions") as Map<string, { policy: BrowserPolicy }>;
      expect(sessions.get(agent.id)?.policy.driver).toBe("person");
    } finally {
      delete process.env.FAKE_LAUNCH_DELAY_MS;
      await browser.close();
    }
  }, 15_000);

  test("slow-SIGTERM Chrome replacement retains slot until old process exits", async () => {
    clearSpawns();
    process.env.FAKE_SLOW_SIGTERM_MS = "300";
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 1 });
    try {
      const p1 = sectorPrincipal(scope("sec_a"), "crm");
      const p2 = sectorPrincipal(scope("sec_a"), "erp");
      await browser.handle("live_view.start", p1, { fps: 1, policy: policy() }, () => true);
      const firstPid = spawnRecords()[0]?.pid as number;
      const sessions = Reflect.get(browser, "sessions") as Map<string, { cdp: { closed: boolean } }>;
      const session = sessions.get(sessionKey(p1));
      if (session) session.cdp.closed = true;

      let firstAliveWhenSecondLaunched = true;
      const origLaunch = Reflect.get(browser, "launch") as (...args: unknown[]) => Promise<unknown>;
      Object.assign(browser, {
        launch: (...args: unknown[]) => {
          firstAliveWhenSecondLaunched = pidRunning(firstPid);
          return origLaunch.apply(browser, args);
        },
      });

      const replacement = browser.handle("live_view.start", p1, { fps: 1, policy: policy() }, () => true);
      await Bun.sleep(60);
      expect(
        await codeOf(browser.handle("live_view.start", p2, { fps: 1, policy: policy() }, () => true)),
      ).toBe("no_slot");
      expect(await codeOf(replacement)).toBe("ok");
      expect(firstAliveWhenSecondLaunched).toBe(false);
      expect(pidRunning(firstPid)).toBe(false);
    } finally {
      delete process.env.FAKE_SLOW_SIGTERM_MS;
      await browser.close();
    }
  }, 15_000);

  test("process exit before session registration does not register a dead session or leak a slot", async () => {
    clearSpawns();
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 1 });
    try {
      const p1 = sectorPrincipal(scope("sec_a"), "crm");
      const p2 = sectorPrincipal(scope("sec_a"), "erp");
      const origFirstPage = Reflect.get(browser, "firstPage") as (s: {
        proc: { kill: (sig: string) => void; once: (ev: string, cb: () => void) => void };
      }) => Promise<void>;
      let killedOnce = false;
      Object.assign(browser, {
        firstPage: async (s: {
          proc: { kill: (sig: string) => void; once: (ev: string, cb: () => void) => void };
        }) => {
          await origFirstPage.call(browser, s);
          if (!killedOnce) {
            killedOnce = true;
            await new Promise<void>((done) => {
              s.proc.once("exit", done);
              s.proc.kill("SIGKILL");
            });
          }
        },
      });

      expect(
        await codeOf(browser.handle("live_view.start", p1, { fps: 1, policy: policy() }, () => true)),
      ).toBe("browser_not_running");
      expect((Reflect.get(browser, "sessions") as Map<string, unknown>).size).toBe(0);
      expect(
        await codeOf(browser.handle("live_view.start", p2, { fps: 1, policy: policy() }, () => true)),
      ).toBe("ok");
    } finally {
      await browser.close();
    }
  }, 15_000);

  test("concurrent browser.close and immediate same-profile reopen never overlap processes or drop replacement slot/lease", async () => {
    clearSpawns();
    process.env.FAKE_SLOW_SIGTERM_MS = "300";
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 1 });
    try {
      const p1Owner1: Principal = { ...agent, scope: scope("sec_a"), profileId: "crm", leaseOwner: "run_1" };
      const p1Owner2: Principal = { ...agent2, scope: scope("sec_a"), profileId: "crm", leaseOwner: "run_2" };
      const p2 = sectorPrincipal(scope("sec_a"), "erp");

      await browser.handle("live_view.start", p1Owner1, { fps: 1, policy: policy() }, () => true);
      const firstPid = spawnRecords()[0]?.pid as number;

      let firstAliveAtReopenLaunch = true;
      const origLaunch = Reflect.get(browser, "launch") as (...args: unknown[]) => Promise<unknown>;
      Object.assign(browser, {
        launch: (...args: unknown[]) => {
          firstAliveAtReopenLaunch = pidRunning(firstPid);
          return origLaunch.apply(browser, args);
        },
      });

      const closing = browser.handle("browser.close", p1Owner1, {}, () => true);
      await Promise.resolve();
      const reopening = browser.handle("live_view.start", p1Owner1, { fps: 1, policy: policy() }, () => true);

      await Promise.all([closing, reopening]);
      expect(firstAliveAtReopenLaunch).toBe(false);
      expect(pidRunning(firstPid)).toBe(false);
      expect(spawnRecords().filter((r) => pidRunning(r.pid))).toHaveLength(1);

      expect(
        await codeOf(browser.handle("live_view.start", p2, { fps: 1, policy: policy() }, () => true)),
      ).toBe("no_slot");
      expect(
        await codeOf(
          browser.handle("browser.inspect", p1Owner2, { action: "click", policy: policy() }, () => true),
        ),
      ).toBe("no_slot");
    } finally {
      delete process.env.FAKE_SLOW_SIGTERM_MS;
      await browser.close();
    }
  }, 15_000);

  test("synchronous reopen inside live_view.stream_ended waits for teardown and preserves replacement lease", async () => {
    clearSpawns();
    process.env.FAKE_SLOW_SIGTERM_MS = "300";
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 1 });
    try {
      const p1Owner1: Principal = { ...agent, scope: scope("sec_a"), profileId: "crm", leaseOwner: "run_1" };
      const p1Owner2: Principal = { ...agent2, scope: scope("sec_a"), profileId: "crm", leaseOwner: "run_2" };
      let reopenPromise: Promise<unknown> | null = null;

      await browser.handle("live_view.start", p1Owner1, { fps: 1, policy: policy() }, (frame) => {
        if (frame.type === "live_view.stream_ended" && !reopenPromise) {
          reopenPromise = browser.handle(
            "live_view.start",
            p1Owner1,
            { fps: 1, policy: policy() },
            () => true,
          );
        }
        return true;
      });
      const firstPid = spawnRecords()[0]?.pid as number;

      let firstAliveAtReopenLaunch = true;
      const origLaunch = Reflect.get(browser, "launch") as (...args: unknown[]) => Promise<unknown>;
      Object.assign(browser, {
        launch: (...args: unknown[]) => {
          firstAliveAtReopenLaunch = pidRunning(firstPid);
          return origLaunch.apply(browser, args);
        },
      });

      await browser.handle("browser.close", p1Owner1, {}, () => true);
      expect(reopenPromise).not.toBeNull();
      await reopenPromise;

      expect(firstAliveAtReopenLaunch).toBe(false);
      expect(pidRunning(firstPid)).toBe(false);
      expect(spawnRecords().filter((r) => pidRunning(r.pid))).toHaveLength(1);
      expect(
        await codeOf(
          browser.handle("browser.inspect", p1Owner2, { action: "click", policy: policy() }, () => true),
        ),
      ).toBe("no_slot");
    } finally {
      delete process.env.FAKE_SLOW_SIGTERM_MS;
      await browser.close();
    }
  }, 15_000);

  test("stale browser.close without driver rejects mismatched leaseOwner even across async waits", async () => {
    clearSpawns();
    process.env.FAKE_SLOW_SIGTERM_MS = "250";
    const { browser } = makeBrowser({ maxConcurrentBrowsers: 2 });
    try {
      const sec = sectorPrincipal(scope("sec_a"));
      await browser.handle(
        "live_view.start",
        sec,
        { fps: 1, policy: policy(), profileId: "crm", leaseOwner: "bsl_1" },
        () => true,
      );
      const firstPid = spawnRecords()[0]?.pid as number;

      expect(
        await codeOf(
          browser.handle("browser.close", sec, { profileId: "crm", leaseOwner: "bsl_old" }, () => true),
        ),
      ).toBe("no_slot");
      expect(pidRunning(firstPid)).toBe(true);

      const pool = (
        Reflect.get(browser, "getPool") as () => { waitClosing: (k: string) => Promise<void> }
      ).call(browser);
      const origWaitClosing = pool.waitClosing.bind(pool);
      let releaseDelayed!: () => void;
      const holdDelayed = new Promise<void>((resolve) => {
        releaseDelayed = resolve;
      });
      let held = false;
      pool.waitClosing = async (k: string) => {
        await origWaitClosing(k);
        if (!held) {
          held = true;
          await holdDelayed;
        }
      };

      const firstClose = browser.handle(
        "browser.close",
        sec,
        { profileId: "crm", leaseOwner: "bsl_1" },
        () => true,
      );
      await Promise.resolve();
      const delayedStaleClose = codeOf(
        browser.handle("browser.close", sec, { profileId: "crm", leaseOwner: "bsl_1" }, () => true),
      );
      await firstClose;
      await browser.handle(
        "live_view.start",
        sec,
        { fps: 1, policy: policy(), profileId: "crm", leaseOwner: "bsl_next" },
        () => true,
      );
      releaseDelayed();
      expect(await delayedStaleClose).toBe("no_slot");
      expect(pidRunning(firstPid)).toBe(false);
      expect(spawnRecords().filter((r) => pidRunning(r.pid))).toHaveLength(1);
      expect(
        await codeOf(
          browser.handle(
            "browser.inspect",
            sec,
            { action: "click", policy: policy(), profileId: "crm", leaseOwner: "bsl_next" },
            () => true,
          ),
        ),
      ).toBe("ok");
    } finally {
      delete process.env.FAKE_SLOW_SIGTERM_MS;
      await browser.close();
    }
  }, 15_000);
});
