import { describe, expect, test } from "bun:test";
import type { BrowserPolicy } from "@vanr/core/browser-policy";
import type { RunnerFrame } from "@vanr/core/runner-protocol";
import { CdpBrowser } from "./cdp";
import { RunnerClient } from "./client";

const agent = { id: "agt_order_1", handle: "lia" };

function policy(level: BrowserPolicy["level"], driver: BrowserPolicy["driver"] = "agent"): BrowserPolicy {
  return { driver, level, sites: [], privateRanges: [] };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeBrowser() {
  return new CdpBrowser({
    chrome: "/bin/false",
    home: "/tmp/cdp-order-test",
    access: {} as never,
    secrets: {} as never,
  });
}

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    agent,
    watchOnly: false,
    view: 0,
    stream: null as { fps: number; sessionId: string; gate: { stop: () => void } } | null,
    policy: policy("free"),
    op: null as BrowserPolicy | null,
    lock: Promise.resolve(),
    cdp: { closed: false, send: async () => ({}) },
    pages: [{ sessionId: "p1", targetId: "t1", url: "https://example.com" }],
    active: 0,
    blocked: [],
    dialogs: [],
    asking: [],
    unwinding: new Set<Promise<void>>(),
    signal: null,
    send: () => true,
    guard: { setRanges: () => {} },
    ...overrides,
  };
}

function makeClientWithBrowser(browser: CdpBrowser, masksGate: () => Promise<[string, string][]>) {
  const sent: RunnerFrame[] = [];
  const c = Object.create(RunnerClient.prototype) as Record<string, unknown>;
  Object.assign(c, {
    ws: { readyState: WebSocket.OPEN, send: (s: string) => sent.push(JSON.parse(s)) },
    inflight: new Map<string, AbortController>(),
    terminals: new Map(),
    maskState: { kind: "empty" },
    heldFrames: [],
    reading: null,
    readFailures: 0,
    access: { requireTool: () => {} },
    secrets: { masks: masksGate },
    browser,
    opts: { log: () => {} },
  });
  const call = (name: string, ...args: unknown[]) =>
    (Reflect.get(c, name) as (...a: unknown[]) => unknown).call(c, ...args);
  return { sent, call };
}

describe("CdpBrowser cross-pool ordering", () => {
  test("live_view.stop during pending session launch prevents live_view.start from starting a stream", async () => {
    const b = makeBrowser();
    const launchGate = deferred<Record<string, unknown>>();
    const sessions = Reflect.get(b, "sessions") as Map<string, Record<string, unknown>>;
    const starting = Reflect.get(b, "starting") as Map<string, Promise<unknown>>;
    const launching = Reflect.get(b, "launching") as Map<string, unknown>;
    const startStreamCalls: number[] = [];
    const fakeSession = makeSession();

    starting.set(agent.id, launchGate.promise);
    launching.set(agent.id, agent);
    Reflect.set(b, "startStream", async (s: Record<string, unknown>, fps: number) => {
      startStreamCalls.push(fps);
      s.stream = { fps };
      return { streaming: true };
    });

    const startPromise = b.handle(
      "live_view.start",
      agent,
      { fps: 1, policy: policy("free"), view: 10 },
      () => true,
    );

    const stopResult = await b.handle("live_view.stop", agent, { view: 10 }, () => true);
    expect(stopResult).toEqual({ streaming: false });

    sessions.set(agent.id, fakeSession);
    starting.delete(agent.id);
    launching.delete(agent.id);
    launchGate.resolve(fakeSession);

    const startResult = await startPromise;
    expect(startResult).toEqual({ streaming: false });
    expect(startStreamCalls).toEqual([]);
    expect(fakeSession.stream).toBeNull();
  });

  test("browser.policy applied while browser.act waits on s.lock is not overwritten by stale policy", async () => {
    const b = makeBrowser();
    const lockGate = deferred<void>();
    const sessions = Reflect.get(b, "sessions") as Map<string, Record<string, unknown>>;
    const seenOpPolicies: BrowserPolicy[] = [];
    const fakeSession = makeSession({ lock: lockGate.promise });
    sessions.set(agent.id, fakeSession);

    Reflect.set(b, "holding", async (_s: unknown, fn: () => Promise<unknown>) => fn());
    Reflect.set(b, "act", async (s: { op: BrowserPolicy | null }) => {
      if (s.op) seenOpPolicies.push(s.op);
      return { ok: true, url: "https://example.com", title: "ok" };
    });
    Reflect.set(b, "withEvidence", async (_s: unknown, r: unknown) => r);
    Reflect.set(b, "forAgent", async (_s: unknown, r: unknown) => r);

    const queuedAct = b.handle("browser.act", agent, { action: "read", policy: policy("free") }, () => true);
    await Promise.resolve();

    const policyRes = await b.handle("browser.policy", agent, { policy: policy("strict") }, () => true);
    expect(policyRes).toEqual({ applied: true });
    expect(fakeSession.policy.level).toBe("strict");

    lockGate.resolve();
    await queuedAct;

    expect(fakeSession.policy.level).toBe("strict");
    expect(seenOpPolicies.map((p) => p.level)).toEqual(["strict"]);
  });

  test("RunnerClient arrival order survives secrets.masks reordering for live_view.stop and browser.policy", async () => {
    const b = makeBrowser();
    const sessions = Reflect.get(b, "sessions") as Map<string, Record<string, unknown>>;
    const fakeSession = makeSession();
    sessions.set(agent.id, fakeSession);

    const startStreamCalls: number[] = [];
    const seenOpPolicies: BrowserPolicy[] = [];
    Reflect.set(b, "startStream", async (s: Record<string, unknown>, fps: number) => {
      startStreamCalls.push(fps);
      s.stream = { fps };
      return { streaming: true };
    });
    Reflect.set(b, "holding", async (_s: unknown, fn: () => Promise<unknown>) => fn());
    Reflect.set(b, "act", async (s: { op: BrowserPolicy | null }) => {
      if (s.op) seenOpPolicies.push(s.op);
      return { ok: true, url: "https://example.com", title: "ok" };
    });
    Reflect.set(b, "withEvidence", async (_s: unknown, r: unknown) => r);
    Reflect.set(b, "forAgent", async (_s: unknown, r: unknown) => r);

    const firstStartMask = deferred<[string, string][]>();
    const firstActMask = deferred<[string, string][]>();
    let callNum = 0;
    const { sent, call } = makeClientWithBrowser(b, () => {
      callNum += 1;
      if (callNum === 1) return firstStartMask.promise;
      if (callNum === 3) return firstActMask.promise;
      return Promise.resolve([]);
    });

    const startReq = call("onRequest", {
      type: "request",
      id: "req_start_1",
      op: "live_view.start",
      agent,
      stream: false,
      args: { fps: 1, policy: policy("free"), view: 1 },
    }) as Promise<void>;
    await call("onRequest", {
      type: "request",
      id: "req_stop_1",
      op: "live_view.stop",
      agent,
      stream: false,
      args: { view: 1 },
    });
    firstStartMask.resolve([]);
    await startReq;

    expect(startStreamCalls).toEqual([]);
    expect(fakeSession.stream).toBeNull();
    expect(sent.find((f) => f.type === "result" && f.id === "req_start_1")).toMatchObject({
      ok: true,
      data: { streaming: false },
    });

    const actReq = call("onRequest", {
      type: "request",
      id: "req_act_1",
      op: "browser.act",
      agent,
      stream: false,
      args: { action: "read", policy: policy("free") },
    }) as Promise<void>;
    await call("onRequest", {
      type: "request",
      id: "req_policy_1",
      op: "browser.policy",
      agent,
      stream: false,
      args: { policy: policy("strict") },
    });
    firstActMask.resolve([]);
    await actReq;

    expect(fakeSession.policy.level).toBe("strict");
    expect(seenOpPolicies.map((p) => p.level)).toEqual(["strict"]);
  });

  test("browser.policy applied while browser.act waits on unwinding prevents stale policy and honors person_driving", async () => {
    const b = makeBrowser();
    const unwindGate = deferred<void>();
    const sessions = Reflect.get(b, "sessions") as Map<string, Record<string, unknown>>;
    const fakeSession = makeSession({ unwinding: new Set([unwindGate.promise]) });
    sessions.set(agent.id, fakeSession);

    const seenOpPolicies: BrowserPolicy[] = [];
    Reflect.set(b, "holding", async (_s: unknown, fn: () => Promise<unknown>) => fn());
    Reflect.set(b, "act", async (s: { op: BrowserPolicy | null }) => {
      if (s.op) seenOpPolicies.push(s.op);
      return { ok: true, url: "https://example.com", title: "ok" };
    });
    Reflect.set(b, "withEvidence", async (_s: unknown, r: unknown) => r);
    Reflect.set(b, "forAgent", async (_s: unknown, r: unknown) => r);

    const actUnderPerson = b
      .handle("browser.act", agent, { action: "read", policy: policy("free") }, () => true)
      .catch((err: unknown) => err);
    await Promise.resolve();
    await Promise.resolve();

    const policyRes = await b.handle(
      "browser.policy",
      agent,
      { policy: policy("strict", "person") },
      () => true,
    );
    expect(policyRes).toEqual({ applied: true });

    unwindGate.resolve();
    const err = await actUnderPerson;
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: string }).code).toBe("person_driving");
    expect(seenOpPolicies).toEqual([]);
    expect(fakeSession.policy.level).toBe("strict");
    expect(fakeSession.policy.driver).toBe("person");

    const unwindGate2 = deferred<void>();
    fakeSession.policy = policy("free", "agent");
    fakeSession.unwinding = new Set([unwindGate2.promise]);

    const actUnderStrict = b.handle(
      "browser.act",
      agent,
      { action: "read", policy: policy("free") },
      () => true,
    );
    await Promise.resolve();
    await Promise.resolve();

    await b.handle("browser.policy", agent, { policy: policy("strict", "agent") }, () => true);
    unwindGate2.resolve();
    await actUnderStrict;

    expect(fakeSession.policy.level).toBe("strict");
    expect(seenOpPolicies.map((p) => p.level)).toEqual(["strict"]);
  });

  test("live_view.stop during activate tab switch does not restart the stopped stream", async () => {
    const b = makeBrowser();
    const activateGate = deferred<void>();
    const sessions = Reflect.get(b, "sessions") as Map<string, Record<string, unknown>>;
    const startStreamCalls: number[] = [];
    const initialStream = { fps: 1, sessionId: "p1", gate: { stop: () => {} } };
    const fakeSession = makeSession({
      view: 5,
      stream: initialStream,
      pages: [
        { sessionId: "p1", targetId: "t1", url: "https://example.com/1" },
        { sessionId: "p2", targetId: "t2", url: "https://example.com/2" },
      ],
      cdp: {
        closed: false,
        send: async (method: string) => {
          if (method === "Target.activateTarget") await activateGate.promise;
          return {};
        },
      },
    });
    sessions.set(agent.id, fakeSession);

    Reflect.set(b, "startStream", async (s: Record<string, unknown>, fps: number) => {
      startStreamCalls.push(fps);
      s.stream = { fps };
      return { streaming: true };
    });

    const activatePromise = (Reflect.get(b, "activate") as (s: unknown, idx: number) => Promise<void>).call(
      b,
      fakeSession,
      1,
    );
    await Promise.resolve();

    const stopResult = await b.handle("live_view.stop", agent, { view: 5 }, () => true);
    expect(stopResult).toEqual({ streaming: false });
    expect(fakeSession.stream).toBeNull();

    activateGate.resolve();
    await activatePromise;

    expect(startStreamCalls).toEqual([]);
    expect(fakeSession.stream).toBeNull();
  });

  test("late startScreencast cleanup does not stop a replacement stream on the same sessionId", async () => {
    const b = makeBrowser();
    const sessions = Reflect.get(b, "sessions") as Map<string, Record<string, unknown>>;
    const firstStartGate = deferred<void>();
    let chromeStreaming = false;
    let startCount = 0;
    const fakeSession = makeSession({
      cdp: {
        closed: false,
        send: async (method: string) => {
          if (method === "Page.startScreencast") {
            startCount += 1;
            const n = startCount;
            if (n === 1) await firstStartGate.promise;
            chromeStreaming = true;
            return {};
          }
          if (method === "Page.stopScreencast") {
            chromeStreaming = false;
            return {};
          }
          return {};
        },
      },
    });
    sessions.set(agent.id, fakeSession);

    const start1 = b.handle(
      "live_view.start",
      agent,
      { fps: 1, policy: policy("free"), view: 1 },
      () => true,
    );
    while (startCount < 1) await Promise.resolve();

    const stop1 = await b.handle("live_view.stop", agent, { view: 1 }, () => true);
    expect(stop1).toEqual({ streaming: false });

    const start2 = await b.handle(
      "live_view.start",
      agent,
      { fps: 1, policy: policy("free"), view: 2 },
      () => true,
    );
    expect(start2).toEqual({ streaming: true, fps: 1 });
    expect(chromeStreaming).toBe(true);

    firstStartGate.resolve();
    const res1 = await start1;
    expect(res1).toEqual({ streaming: true });
    expect(fakeSession.view).toBe(2);
    expect(fakeSession.stream).not.toBeNull();
    expect(chromeStreaming).toBe(true);
  });

  test("stale browser.policy delayed in secrets.masks does not overwrite a newer confirmed person policy", async () => {
    const b = makeBrowser();
    const sessions = Reflect.get(b, "sessions") as Map<string, Record<string, unknown>>;
    const fakeSession = makeSession();
    sessions.set(agent.id, fakeSession);

    const seenOpPolicies: BrowserPolicy[] = [];
    Reflect.set(b, "holding", async (_s: unknown, fn: () => Promise<unknown>) => fn());
    Reflect.set(b, "act", async (s: { op: BrowserPolicy | null }) => {
      if (s.op) seenOpPolicies.push(s.op);
      return { ok: true, url: "https://example.com", title: "ok" };
    });
    Reflect.set(b, "withEvidence", async (_s: unknown, r: unknown) => r);
    Reflect.set(b, "forAgent", async (_s: unknown, r: unknown) => r);

    const actMask = deferred<[string, string][]>();
    const stalePolicyMask = deferred<[string, string][]>();
    let callNum = 0;
    const { sent, call } = makeClientWithBrowser(b, () => {
      callNum += 1;
      if (callNum === 1) return actMask.promise;
      if (callNum === 2) return stalePolicyMask.promise;
      return Promise.resolve([]);
    });

    const actReq = call("onRequest", {
      type: "request",
      id: "req_act_stale",
      op: "browser.act",
      agent,
      stream: false,
      args: { action: "read", policy: policy("free", "agent") },
    }) as Promise<void>;
    const stalePolicyReq = call("onRequest", {
      type: "request",
      id: "req_policy_stale",
      op: "browser.policy",
      agent,
      stream: false,
      args: { policy: policy("free", "agent") },
    }) as Promise<void>;
    await call("onRequest", {
      type: "request",
      id: "req_policy_person",
      op: "browser.policy",
      agent,
      stream: false,
      args: { policy: policy("strict", "person") },
    });

    expect(fakeSession.policy).toMatchObject({ level: "strict", driver: "person" });

    stalePolicyMask.resolve([]);
    await stalePolicyReq;
    expect(fakeSession.policy).toMatchObject({ level: "strict", driver: "person" });

    actMask.resolve([]);
    await actReq;
    expect(seenOpPolicies).toEqual([]);
    expect(sent.find((f) => f.type === "result" && f.id === "req_act_stale")).toMatchObject({
      ok: false,
      error: { code: "person_driving" },
    });
  });
});
