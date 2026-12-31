import { describe, expect, it } from "bun:test";
import type {
  BrowserInterventionDecisionPayload,
  BrowserProfile,
  BrowserSessionLease,
  EffectClass,
  SectorPolicy,
} from "@vanr/contract";
import { BROWSER_HEADED_FEATURE, SECTOR_BROWSER_FEATURE } from "@vanr/core/runner-protocol";
import {
  BROWSER_TASK_ACTIONS,
  type BrowserTaskAction,
  type BrowserTaskPreconditionsInput,
  type BrowserTaskRefusalCode,
  classifyBrowserTaskEffect,
  DEFAULT_SECTOR_PROCESS_BROWSER_LEVEL,
  resolveSectorProcessBrowserPolicy,
  type SectorBrowserPort,
  validateBrowserTaskPreconditions,
  verifyBrowserResumeState,
} from "./browser-step";

const SECTOR_ID = "sec_1";
const RUNNER_ID = "run_1";
const PROFILE_ID = "prof_1";
const LEASE_ID = "lease_1";
const BASE_NOW = Date.parse("2026-12-31T12:00:00.000Z");
const FUTURE_EXPIRY = "2026-12-31T12:30:00.000Z";
const PAST_EXPIRY = "2026-12-31T11:59:59.000Z";

function makeProfile(overrides: Partial<BrowserProfile> = {}): BrowserProfile {
  return {
    id: PROFILE_ID,
    createdAt: "2026-12-01T00:00:00.000Z",
    createdBy: "usr_1",
    headed: false,
    label: "Portal",
    lastUsedAt: null,
    portalDomains: ["portal.example.com"],
    profileKey: "portal-main",
    runnerId: RUNNER_ID,
    sectorId: SECTOR_ID,
    status: "active",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeRunner(
  overrides: Partial<{ id: string; connected: boolean; features: readonly string[] }> = {},
) {
  return {
    id: RUNNER_ID,
    connected: true,
    features: [SECTOR_BROWSER_FEATURE, BROWSER_HEADED_FEATURE],
    ...overrides,
  };
}

function makePolicy(browser: SectorPolicy["browser"]): SectorPolicy {
  return { browser };
}

function makeLease(overrides: Partial<BrowserSessionLease> = {}): BrowserSessionLease {
  return {
    id: LEASE_ID,
    acquiredAt: "2026-12-31T11:50:00.000Z",
    expiresAt: FUTURE_EXPIRY,
    generation: 3,
    headed: false,
    holderRunId: "proc_run_1",
    humanWaitUntil: FUTURE_EXPIRY,
    pageFingerprint: "fp_abc123",
    profileId: PROFILE_ID,
    releasedAt: null,
    runnerId: RUNNER_ID,
    sectorId: SECTOR_ID,
    state: "waiting_human",
    ...overrides,
  };
}

function makePayload(
  overrides: Partial<BrowserInterventionDecisionPayload> = {},
): BrowserInterventionDecisionPayload {
  return {
    actionLabel: "Continue",
    effectClass: "K3",
    generation: 3,
    instructions: "Complete login",
    interventionId: "int_1",
    kind: "login",
    leaseId: LEASE_ID,
    pageFingerprint: "fp_abc123",
    processRunId: "proc_run_1",
    profileId: PROFILE_ID,
    runnerId: RUNNER_ID,
    stepId: "step_1",
    url: "https://portal.example.com/step-1",
    ...overrides,
  };
}

function makePreconditions(
  overrides: Partial<BrowserTaskPreconditionsInput> = {},
): BrowserTaskPreconditionsInput {
  return {
    sectorId: SECTOR_ID,
    sectorPolicy: makePolicy({
      level: "strict",
      sites: [{ pattern: "portal.example.com", access: "write" }],
    }),
    profile: makeProfile(),
    runner: makeRunner(),
    action: "read",
    url: "https://portal.example.com/dashboard",
    ...overrides,
  };
}

describe("resolveSectorProcessBrowserPolicy", () => {
  it("fails closed to strict with empty sites and privateRanges when policy is absent", () => {
    expect(DEFAULT_SECTOR_PROCESS_BROWSER_LEVEL).toBe("strict");
    expect(resolveSectorProcessBrowserPolicy()).toEqual({
      driver: "agent",
      level: "strict",
      sites: [],
      privateRanges: [],
    });
    expect(resolveSectorProcessBrowserPolicy(null, "person")).toEqual({
      driver: "person",
      level: "strict",
      sites: [],
      privateRanges: [],
    });
    expect(resolveSectorProcessBrowserPolicy({})).toEqual({
      driver: "agent",
      level: "strict",
      sites: [],
      privateRanges: [],
    });
  });

  it("preserves configured level and deep-copies sites while keeping privateRanges empty", () => {
    const sites = [{ pattern: "portal.example.com", access: "write" as const }];
    const policy = resolveSectorProcessBrowserPolicy(makePolicy({ level: "free", sites }), "agent");
    expect(policy).toEqual({
      driver: "agent",
      level: "free",
      sites: [{ pattern: "portal.example.com", access: "write" }],
      privateRanges: [],
    });
    const first = policy.sites[0];
    if (!first) throw new Error("Expected cloned site rule");
    first.access = "read";
    policy.sites.push({ pattern: "other.example.com", access: "read" });
    expect(sites).toEqual([{ pattern: "portal.example.com", access: "write" }]);
  });
});

describe("classifyBrowserTaskEffect", () => {
  it.each<{
    label: string;
    input: {
      action: BrowserTaskAction;
      url: string;
      sensitive?: boolean;
      submits?: boolean;
      irreversible?: boolean;
    };
    expected: EffectClass;
  }>([
    { label: "read on normal site", input: { action: "read", url: "https://example.com" }, expected: "K0" },
    {
      label: "screenshot on normal site",
      input: { action: "screenshot", url: "https://example.com" },
      expected: "K0",
    },
    {
      label: "scroll on normal site",
      input: { action: "scroll", url: "https://example.com" },
      expected: "K0",
    },
    { label: "wait on normal site", input: { action: "wait", url: "https://example.com" }, expected: "K0" },
    {
      label: "navigate on normal site",
      input: { action: "navigate", url: "https://example.com" },
      expected: "K0",
    },
    { label: "click on normal site", input: { action: "click", url: "https://example.com" }, expected: "K2" },
    { label: "fill on normal site", input: { action: "fill", url: "https://example.com" }, expected: "K2" },
    {
      label: "select on normal site",
      input: { action: "select", url: "https://example.com" },
      expected: "K2",
    },
    { label: "check on normal site", input: { action: "check", url: "https://example.com" }, expected: "K2" },
    { label: "press on normal site", input: { action: "press", url: "https://example.com" }, expected: "K2" },
    {
      label: "upload on normal site",
      input: { action: "upload", url: "https://example.com" },
      expected: "K3",
    },
    {
      label: "submits flag escalates read",
      input: { action: "read", url: "https://example.com", submits: true },
      expected: "K3",
    },
    {
      label: "irreversible flag escalates click",
      input: { action: "click", url: "https://example.com", irreversible: true },
      expected: "K3",
    },
    {
      label: "sensitive flag escalates navigate",
      input: { action: "navigate", url: "https://example.com", sensitive: true },
      expected: "K3",
    },
    {
      label: "sensitive domain escalates read",
      input: { action: "read", url: "https://www.itau.com.br/home" },
      expected: "K3",
    },
    {
      label: "invalid url with read stays K0",
      input: { action: "read", url: "not-a-url" },
      expected: "K0",
    },
    {
      label: "non-http url with click stays K2",
      input: { action: "click", url: "file:///tmp/a" },
      expected: "K2",
    },
  ])("$label -> $expected", ({ input, expected }) => {
    expect(classifyBrowserTaskEffect(input)).toBe(expected);
  });
});

describe("validateBrowserTaskPreconditions", () => {
  it("allows valid active profile, connected runner, features, and allowlisted write action", () => {
    const result = validateBrowserTaskPreconditions(
      makePreconditions({
        action: "click",
        url: "https://portal.example.com/items",
        headed: false,
      }),
    );
    expect(result).toEqual({
      ok: true,
      policy: {
        driver: "agent",
        level: "strict",
        sites: [{ pattern: "portal.example.com", access: "write" }],
        privateRanges: [],
      },
      effectClass: "K2",
      headed: false,
      normalizedUrl: "https://portal.example.com/items",
    });
  });

  it("allows read and navigate on read-only allowlisted site and allows headed when supported", () => {
    const base = {
      sectorPolicy: makePolicy({
        level: "strict",
        sites: [{ pattern: "portal.example.com", access: "read" }],
      }),
      profile: makeProfile({ headed: true }),
    };
    const nav = validateBrowserTaskPreconditions(makePreconditions({ ...base, action: "navigate" }));
    expect(nav.ok).toBe(true);
    if (nav.ok) {
      expect(nav.headed).toBe(true);
      expect(nav.effectClass).toBe("K0");
    }
    const read = validateBrowserTaskPreconditions(makePreconditions({ ...base, action: "read" }));
    expect(read.ok).toBe(true);
  });

  it("allows unlisted site under balanced policy for read but refuses click as read_only", () => {
    const balanced = makePolicy({ level: "balanced", sites: [] });
    expect(
      validateBrowserTaskPreconditions(
        makePreconditions({ sectorPolicy: balanced, url: "https://docs.example.org", action: "read" }),
      ).ok,
    ).toBe(true);
    expect(
      validateBrowserTaskPreconditions(
        makePreconditions({ sectorPolicy: balanced, url: "https://docs.example.org", action: "click" }),
      ),
    ).toMatchObject({ ok: false, outcome: "refused", code: "read_only" });
  });

  it.each<{
    label: string;
    overrides: Partial<BrowserTaskPreconditionsInput>;
    code: BrowserTaskRefusalCode;
  }>([
    { label: "missing profile", overrides: { profile: null }, code: "profile_missing" },
    {
      label: "wrong sector profile",
      overrides: { profile: makeProfile({ sectorId: "sec_other" }) },
      code: "profile_wrong_sector",
    },
    {
      label: "archived profile",
      overrides: { profile: makeProfile({ status: "archived" }) },
      code: "profile_inactive",
    },
    {
      label: "disabled profile",
      overrides: { profile: makeProfile({ status: "disabled" }) },
      code: "profile_inactive",
    },
    { label: "missing runner", overrides: { runner: null }, code: "runner_offline" },
    {
      label: "offline runner",
      overrides: { runner: makeRunner({ connected: false }) },
      code: "runner_offline",
    },
    {
      label: "runner mismatch",
      overrides: { runner: makeRunner({ id: "run_other" }) },
      code: "runner_mismatch",
    },
    {
      label: "missing browser feature",
      overrides: { runner: makeRunner({ features: [BROWSER_HEADED_FEATURE] }) },
      code: "missing_browser_feature",
    },
    {
      label: "task requests headed without headed feature",
      overrides: {
        headed: true,
        runner: makeRunner({ features: [SECTOR_BROWSER_FEATURE] }),
      },
      code: "missing_headed_feature",
    },
    {
      label: "profile requires headed without headed feature",
      overrides: {
        profile: makeProfile({ headed: true }),
        runner: makeRunner({ features: [SECTOR_BROWSER_FEATURE] }),
      },
      code: "missing_headed_feature",
    },
    { label: "invalid url", overrides: { url: "not a url" }, code: "invalid_url" },
    { label: "file scheme", overrides: { url: "file:///etc/passwd" }, code: "scheme_blocked" },
    { label: "javascript scheme", overrides: { url: "javascript:alert(1)" }, code: "scheme_blocked" },
    { label: "about:blank scheme", overrides: { url: "about:blank" }, code: "scheme_blocked" },
    {
      label: "chrome-error scheme",
      overrides: { url: "chrome-error://chromewebdata/" },
      code: "scheme_blocked",
    },
    {
      label: "loopback ip blocked even with free policy",
      overrides: {
        sectorPolicy: makePolicy({ level: "free", sites: [{ pattern: "localhost", access: "write" }] }),
        url: "http://127.0.0.1:8080/admin",
      },
      code: "private_network_blocked",
    },
    {
      label: "cloud metadata ip blocked even with free policy",
      overrides: {
        sectorPolicy: makePolicy({ level: "free", sites: [] }),
        url: "http://169.254.169.254/latest/meta-data/",
      },
      code: "private_network_blocked",
    },
    {
      label: "domain outside allowlist with missing sectorPolicy defaults to strict",
      overrides: { sectorPolicy: undefined, url: "https://portal.example.com/dashboard" },
      code: "site_not_allowed",
    },
    {
      label: "domain outside strict allowlist",
      overrides: { url: "https://unlisted.example.org/page" },
      code: "site_not_allowed",
    },
    {
      label: "write action on read-only site rule",
      overrides: {
        sectorPolicy: makePolicy({
          level: "strict",
          sites: [{ pattern: "portal.example.com", access: "read" }],
        }),
        action: "fill",
      },
      code: "read_only",
    },
  ])("refuses $label with $code", ({ overrides, code }) => {
    const result = validateBrowserTaskPreconditions(makePreconditions(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.outcome).toBe("refused");
      if (result.outcome === "refused") {
        expect(result.code).toBe(code);
        expect(result.message.length).toBeGreaterThan(0);
      }
    }
  });

  it.each<{ url: string; category: string }>([
    { url: "https://www.itau.com.br/empresas", category: "bank" },
    { url: "https://mail.google.com/mail/u/0/", category: "email" },
    { url: "https://acesso.gov.br/login", category: "identity" },
    { url: "https://conectesus.saude.gov.br/", category: "health" },
  ])("requires human intervention for sensitive site $url ($category)", ({ url, category }) => {
    const result = validateBrowserTaskPreconditions(
      makePreconditions({
        sectorPolicy: makePolicy({ level: "free", sites: [] }),
        action: "read",
        url,
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      outcome: "intervention_required",
      reason: "sensitive_site",
      category,
      effectClass: "K3",
      normalizedUrl: url,
    });
  });
});

describe("verifyBrowserResumeState", () => {
  it.each<{
    label: string;
    lease: BrowserSessionLease;
    payload: BrowserInterventionDecisionPayload;
    currentUrl: string | null;
    currentPageFingerprint: string | null;
  }>([
    {
      label: "waiting_human lease with same origin, different path, and matching fingerprint",
      lease: makeLease({ state: "waiting_human" }),
      payload: makePayload({ url: "https://portal.example.com/step-1", pageFingerprint: "fp_abc123" }),
      currentUrl: "https://portal.example.com/step-2",
      currentPageFingerprint: "fp_abc123",
    },
    {
      label: "active lease with null expected url and fingerprint",
      lease: makeLease({ state: "active", pageFingerprint: null }),
      payload: makePayload({ url: null, pageFingerprint: null }),
      currentUrl: null,
      currentPageFingerprint: null,
    },
    {
      label: "waiting_human lease when payload processRunId is null",
      lease: makeLease({ state: "waiting_human", holderRunId: null }),
      payload: makePayload({ processRunId: null }),
      currentUrl: "https://portal.example.com/step-1",
      currentPageFingerprint: "fp_abc123",
    },
  ])("accepts $label", ({ lease, payload, currentUrl, currentPageFingerprint }) => {
    expect(
      verifyBrowserResumeState({
        lease,
        payload,
        expectedSectorId: SECTOR_ID,
        currentUrl,
        currentPageFingerprint,
        now: BASE_NOW,
      }),
    ).toEqual({ ok: true });
  });

  it.each<{
    label: string;
    lease: BrowserSessionLease | null;
    payload?: BrowserInterventionDecisionPayload;
    expectedSectorId?: string;
    currentUrl?: string | null;
    currentPageFingerprint?: string | null;
    now?: number;
    reason:
      | "lease_missing"
      | "lease_mismatch"
      | "stale_generation"
      | "lease_inactive"
      | "lease_expired"
      | "page_changed";
  }>([
    { label: "missing lease", lease: null, reason: "lease_missing" },
    {
      label: "mismatched leaseId",
      lease: makeLease({ id: "lease_other" }),
      reason: "lease_mismatch",
    },
    {
      label: "mismatched profileId",
      lease: makeLease({ profileId: "prof_other" }),
      reason: "lease_mismatch",
    },
    {
      label: "mismatched runnerId",
      lease: makeLease({ runnerId: "run_other" }),
      reason: "lease_mismatch",
    },
    {
      label: "mismatched sectorId",
      lease: makeLease({ sectorId: "sec_other" }),
      reason: "lease_mismatch",
    },
    {
      label: "mismatched holderRunId when payload has processRunId",
      lease: makeLease({ holderRunId: "proc_run_other" }),
      reason: "lease_mismatch",
    },
    {
      label: "null holderRunId when payload has processRunId",
      lease: makeLease({ holderRunId: null }),
      reason: "lease_mismatch",
    },
    {
      label: "non-null holderRunId when payload processRunId is null",
      lease: makeLease({ holderRunId: "proc_run_1" }),
      payload: makePayload({ processRunId: null }),
      reason: "lease_mismatch",
    },
    {
      label: "mismatched lease pageFingerprint when payload has null",
      lease: makeLease({ pageFingerprint: "fp_abc123" }),
      payload: makePayload({ pageFingerprint: null }),
      reason: "lease_mismatch",
    },
    {
      label: "mismatched lease pageFingerprint when payload differs",
      lease: makeLease({ pageFingerprint: "fp_abc123" }),
      payload: makePayload({ pageFingerprint: "fp_other" }),
      reason: "lease_mismatch",
    },
    {
      label: "stale generation",
      lease: makeLease({ generation: 4 }),
      payload: makePayload({ generation: 3 }),
      reason: "stale_generation",
    },
    {
      label: "non-integer matching generation",
      lease: makeLease({ generation: 3.5 }),
      payload: makePayload({ generation: 3.5 }),
      reason: "stale_generation",
    },
    {
      label: "expired lease state",
      lease: makeLease({ state: "expired" }),
      reason: "lease_inactive",
    },
    {
      label: "released lease state",
      lease: makeLease({ state: "released" }),
      reason: "lease_inactive",
    },
    {
      label: "unknown runtime lease state",
      lease: makeLease({ state: "revoked" as BrowserSessionLease["state"] }),
      reason: "lease_inactive",
    },
    {
      label: "waiting_human lease with non-null releasedAt",
      lease: makeLease({ state: "waiting_human", releasedAt: PAST_EXPIRY }),
      reason: "lease_inactive",
    },
    {
      label: "active lease with non-null releasedAt",
      lease: makeLease({ state: "active", releasedAt: PAST_EXPIRY }),
      reason: "lease_inactive",
    },
    {
      label: "expired timestamp",
      lease: makeLease({ expiresAt: PAST_EXPIRY }),
      reason: "lease_expired",
    },
    {
      label: "waiting_human with null humanWaitUntil",
      lease: makeLease({ state: "waiting_human", humanWaitUntil: null }),
      reason: "lease_expired",
    },
    {
      label: "waiting_human with past humanWaitUntil",
      lease: makeLease({ state: "waiting_human", humanWaitUntil: PAST_EXPIRY }),
      reason: "lease_expired",
    },
    {
      label: "waiting_human at exact humanWaitUntil boundary",
      lease: makeLease({ state: "waiting_human", humanWaitUntil: FUTURE_EXPIRY }),
      now: Date.parse(FUTURE_EXPIRY),
      reason: "lease_expired",
    },
    {
      label: "waiting_human with invalid humanWaitUntil",
      lease: makeLease({ state: "waiting_human", humanWaitUntil: "not-a-timestamp" }),
      reason: "lease_expired",
    },
    {
      label: "exact expiry boundary",
      lease: makeLease({ expiresAt: FUTURE_EXPIRY }),
      now: Date.parse(FUTURE_EXPIRY),
      reason: "lease_expired",
    },
    {
      label: "invalid expiresAt",
      lease: makeLease({ expiresAt: "not-a-timestamp" }),
      reason: "lease_expired",
    },
    {
      label: "NaN now timestamp",
      lease: makeLease(),
      now: Number.NaN,
      reason: "lease_expired",
    },
    {
      label: "changed pageFingerprint",
      lease: makeLease(),
      currentPageFingerprint: "fp_other",
      reason: "page_changed",
    },
    {
      label: "missing currentPageFingerprint when expected",
      lease: makeLease(),
      currentPageFingerprint: null,
      reason: "page_changed",
    },
    {
      label: "empty pageFingerprint even when both empty",
      lease: makeLease({ pageFingerprint: "" }),
      payload: makePayload({ pageFingerprint: "" }),
      currentPageFingerprint: "",
      reason: "page_changed",
    },
    {
      label: "changed origin host",
      lease: makeLease(),
      currentUrl: "https://evil.example.com/step-1",
      reason: "page_changed",
    },
    {
      label: "changed origin scheme",
      lease: makeLease(),
      currentUrl: "http://portal.example.com/step-1",
      reason: "page_changed",
    },
    {
      label: "changed origin port",
      lease: makeLease(),
      currentUrl: "https://portal.example.com:8443/step-1",
      reason: "page_changed",
    },
    {
      label: "missing currentUrl when payload has url",
      lease: makeLease(),
      currentUrl: null,
      reason: "page_changed",
    },
    {
      label: "invalid currentUrl when payload has url",
      lease: makeLease(),
      currentUrl: "not-a-url",
      reason: "page_changed",
    },
    {
      label: "non-http currentUrl when payload has url",
      lease: makeLease(),
      currentUrl: "javascript:alert(1)",
      reason: "page_changed",
    },
    {
      label: "non-http payload url",
      lease: makeLease(),
      payload: makePayload({ url: "file:///tmp/page.html" }),
      currentUrl: "https://portal.example.com/step-1",
      reason: "page_changed",
    },
  ])("rejects $label with $reason and requires reapproval", (row) => {
    const result = verifyBrowserResumeState({
      lease: row.lease,
      payload: row.payload ?? makePayload(),
      expectedSectorId: row.expectedSectorId ?? SECTOR_ID,
      currentUrl: row.currentUrl === undefined ? "https://portal.example.com/step-1" : row.currentUrl,
      currentPageFingerprint:
        row.currentPageFingerprint === undefined ? "fp_abc123" : row.currentPageFingerprint,
      now: row.now ?? BASE_NOW,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe(row.reason);
      expect(result.requireReapproval).toBe(true);
      expect(result.message.length).toBeGreaterThan(0);
    }
  });
});

describe("SectorBrowserPort contract", () => {
  it("exports the exact task action set and supports untrusted completed results", async () => {
    expect(BROWSER_TASK_ACTIONS).toEqual([
      "read",
      "click",
      "fill",
      "select",
      "check",
      "press",
      "scroll",
      "wait",
      "screenshot",
      "upload",
      "navigate",
    ]);
    const port: SectorBrowserPort = {
      async executeTask(input) {
        return {
          kind: "completed",
          result: {
            output: { url: input.url },
            risk: { readExternal: true, sources: [input.url] },
          },
          url: input.url,
          pageFingerprint: "fp_1",
        };
      },
      async verifyResume(input) {
        return verifyBrowserResumeState(input);
      },
    };
    const outcome = await port.executeTask({
      ctx: {
        workspaceId: "ws_1",
        sectorId: SECTOR_ID,
        processId: "proc_1",
        runId: "run_1",
        version: 1,
        stepId: "step_1",
        attempt: 1,
        input: {},
        steps: {},
        trigger: "manual",
        actor: null,
        untrusted: true,
        risk: { flags: ["A"], reasons: [] },
        signal: new AbortController().signal,
      },
      profileId: PROFILE_ID,
      action: "read",
      url: "https://portal.example.com",
      idempotencyKey: "idem_browser_1",
    });
    expect(outcome.kind).toBe("completed");
    if (outcome.kind === "completed") {
      expect(outcome.result.risk.readExternal).toBe(true);
      expect(outcome.result.risk.sources).toEqual(["https://portal.example.com"]);
    }
  });
});
