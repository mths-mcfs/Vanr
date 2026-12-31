import { describe, expect, test } from "bun:test";
import {
  BindingResolutionError,
  BROWSER_TASK_ACTIONS,
  BROWSER_TASK_MAX_TIMEOUT_MS,
  type BrowserTaskAction,
  collectBindings,
  PROCESS_SPEC_V2_VERSION,
  PROCESS_SPEC_VERSION,
  resolveBrowserTaskConfig,
  STEP_KINDS,
  validateProcessSpec,
} from "./process-spec.ts";

function validConfigFor(action: BrowserTaskAction): Record<string, unknown> {
  const base = {
    profileId: "bprof_1",
    action,
    url: "https://portal.example.com/orders",
  };
  switch (action) {
    case "click":
    case "check":
      return { ...base, selector: "#target" };
    case "fill":
    case "select":
      return { ...base, selector: "#field", text: "value" };
    case "upload":
      return { ...base, selector: "input[type=file]", text: "reports/q4.pdf" };
    case "press":
      return { ...base, key: "Enter" };
    default:
      return base;
  }
}

function specWithBrowser(
  browserConfig: Record<string, unknown>,
  opts: {
    version?: 1 | 2;
    upstream?: boolean;
    contextSteps?: string[];
  } = {},
) {
  const version = opts.version ?? PROCESS_SPEC_V2_VERSION;
  const steps: Record<string, unknown>[] = [];
  const edges: Record<string, unknown>[] = [];
  if (opts.upstream) {
    steps.push({
      id: "fetch",
      title: "Fetch",
      kind: "deterministic_code",
      config: { source: "{}" },
    });
    edges.push({ from: "fetch", to: "browse" });
  }
  steps.push({
    id: "browse",
    title: "Browse portal",
    kind: "browser_task",
    ...(opts.contextSteps ? { context: { steps: opts.contextSteps } } : {}),
    config: browserConfig,
  });
  return {
    version,
    name: "Browser workflow",
    triggers: [{ kind: "manual" }],
    entry: opts.upstream ? "fetch" : "browse",
    steps,
    edges,
  };
}

describe("browser_task ProcessSpec schema and bindings", () => {
  test("STEP_KINDS includes browser_task and validates all browser actions with required fields", () => {
    expect(STEP_KINDS).toContain("browser_task");
    for (const action of BROWSER_TASK_ACTIONS) {
      const res = validateProcessSpec(specWithBrowser(validConfigFor(action)));
      expect(res.ok).toBe(true);
    }
  });

  test("validates v1 literal browser_task and rejects bindings in v1", () => {
    const okV1 = validateProcessSpec(
      specWithBrowser(
        {
          profileId: "bprof_1",
          action: "fill",
          url: "https://portal.example.com/login",
          headed: true,
          selector: "#email",
          text: "ops@example.com",
          timeoutMs: 30_000,
          instructions: "Fill account email",
          submits: false,
          irreversible: false,
        },
        { version: PROCESS_SPEC_VERSION },
      ),
    );
    expect(okV1.ok).toBe(true);

    const bindingInV1 = validateProcessSpec(
      specWithBrowser(
        {
          profileId: "bprof_1",
          action: "read",
          url: { fromInput: "targetUrl" },
        },
        { version: PROCESS_SPEC_VERSION },
      ),
    );
    expect(bindingInV1.ok).toBe(false);
    if (!bindingInV1.ok) {
      expect(bindingInV1.issues.some((i) => i.code === "schema")).toBe(true);
    }
  });

  test("rejects invalid URLs, schemes, bounds, runner-incompatible action configs, and unknown fields", () => {
    const badConfigs: Record<string, unknown>[] = [
      { profileId: "", action: "read", url: "https://portal.example.com" },
      { profileId: "bprof_1", action: "read", url: "javascript:alert(1)" },
      { profileId: "bprof_1", action: "read", url: "file:///etc/passwd" },
      { profileId: "bprof_1", action: "read", url: "ftp://portal.example.com/file" },
      { profileId: "bprof_1", action: "read", url: "not a url" },
      { profileId: "bprof_1", action: "read", url: " https://portal.example.com " },
      { profileId: "bprof_1", action: "read", url: "https://portal.example.com", timeoutMs: 0 },
      {
        profileId: "bprof_1",
        action: "read",
        url: "https://portal.example.com",
        timeoutMs: BROWSER_TASK_MAX_TIMEOUT_MS + 1,
      },
      { profileId: "bprof_1", action: "read", url: "https://portal.example.com", extraField: true },
      {
        profileId: "bprof_1",
        action: "read",
        url: { fromInput: "url", default: "javascript:alert(1)" },
      },
      { profileId: "bprof_1", action: "click", url: "https://portal.example.com" },
      { profileId: "bprof_1", action: "check", url: "https://portal.example.com" },
      { profileId: "bprof_1", action: "fill", url: "https://portal.example.com", selector: "#a" },
      { profileId: "bprof_1", action: "select", url: "https://portal.example.com", selector: "#a" },
      { profileId: "bprof_1", action: "upload", url: "https://portal.example.com", selector: "#file" },
      { profileId: "bprof_1", action: "upload", url: "https://portal.example.com", text: "doc.pdf" },
      { profileId: "bprof_1", action: "press", url: "https://portal.example.com" },
      {
        profileId: "bprof_1",
        action: "press",
        url: "https://portal.example.com",
        key: "k".repeat(41),
      },
      {
        profileId: "bprof_1",
        action: "fill",
        url: "https://portal.example.com",
        selector: "#a",
        text: "   ",
      },
    ];
    for (const cfg of badConfigs) {
      const res = validateProcessSpec(specWithBrowser(cfg));
      expect(res.ok).toBe(false);
    }
  });

  test("enforces validateSpecBindings and collectBindings for v2 browser_task", () => {
    const config = {
      profileId: "bprof_1",
      action: "fill",
      url: { fromStep: "fetch", path: "portalUrl", default: "https://portal.example.com" },
      selector: { fromInput: "selector" },
      text: { fromStep: "fetch", path: "value" },
    };
    const collected = collectBindings(config, ["steps", 1, "config"]);
    expect(collected.map((c) => c.path)).toEqual([
      ["steps", 1, "config", "url"],
      ["steps", 1, "config", "selector"],
      ["steps", 1, "config", "text"],
    ]);

    const missingCtx = validateProcessSpec(specWithBrowser(config, { upstream: true }));
    expect(missingCtx.ok).toBe(false);
    if (!missingCtx.ok) {
      expect(missingCtx.issues.map((i) => i.code)).toEqual([
        "binding_missing_context_step",
        "binding_missing_context_step",
      ]);
      expect(missingCtx.issues[0]?.path).toEqual(["steps", 1, "config", "url"]);
    }

    const withCtx = validateProcessSpec(specWithBrowser(config, { upstream: true, contextSteps: ["fetch"] }));
    expect(withCtx.ok).toBe(true);

    const unknownStep = validateProcessSpec(
      specWithBrowser(
        {
          profileId: "bprof_1",
          action: "read",
          url: { fromStep: "ghost", path: "url" },
        },
        { upstream: true },
      ),
    );
    expect(unknownStep.ok).toBe(false);
    if (!unknownStep.ok) {
      expect(unknownStep.issues.some((i) => i.code === "unknown_step")).toBe(true);
    }

    const notUpstream = validateProcessSpec({
      version: PROCESS_SPEC_V2_VERSION,
      name: "Order",
      triggers: [{ kind: "manual" }],
      entry: "browse",
      steps: [
        {
          id: "browse",
          title: "Browse",
          kind: "browser_task",
          config: {
            profileId: "bprof_1",
            action: "read",
            url: { fromStep: "later", path: "url" },
          },
        },
        {
          id: "later",
          title: "Later",
          kind: "deterministic_code",
          config: { source: "{}" },
        },
      ],
      edges: [{ from: "browse", to: "later" }],
    });
    expect(notUpstream.ok).toBe(false);
    if (!notUpstream.ok) {
      expect(notUpstream.issues.some((i) => i.code === "binding_not_upstream")).toBe(true);
    }
  });

  test("resolveBrowserTaskConfig resolves input and step bindings and fails closed on invalid URLs or values", () => {
    const resolved = resolveBrowserTaskConfig(
      {
        profileId: "bprof_1",
        action: "fill",
        url: { fromInput: "portal.url" },
        selector: { fromInput: "missing", default: "#code" },
        text: { fromStep: "fetch", path: "order.id" },
        instructions: { fromStep: "fetch", path: "note" },
        headed: true,
        timeoutMs: 15_000,
        submits: true,
      },
      {
        input: { portal: { url: "https://portal.example.com/order/42" } },
        steps: { fetch: { order: { id: "ORD-42" }, note: "Enter code" } },
      },
      true,
    );
    expect(resolved).toEqual({
      profileId: "bprof_1",
      action: "fill",
      url: "https://portal.example.com/order/42",
      selector: "#code",
      text: "ORD-42",
      instructions: "Enter code",
      headed: true,
      timeoutMs: 15_000,
      submits: true,
    });

    for (const badInput of [
      {},
      { url: "https://portal.example.com/\0bad" },
      { url: "file:///etc/passwd" },
      { url: "javascript:alert(1)" },
      { url: " https://portal.example.com " },
      { url: "not-a-url" },
      { url: 123 },
    ]) {
      expect(() =>
        resolveBrowserTaskConfig(
          { profileId: "bprof_1", action: "read", url: { fromInput: "url" } },
          { input: badInput, steps: {} },
          true,
        ),
      ).toThrow(BindingResolutionError);
    }

    expect(() =>
      resolveBrowserTaskConfig(
        { profileId: "bprof_1", action: "press", url: "https://portal.example.com", key: { fromInput: "k" } },
        { input: { k: "x".repeat(41) }, steps: {} },
        true,
      ),
    ).toThrow(BindingResolutionError);

    expect(() =>
      resolveBrowserTaskConfig(
        { profileId: "bprof_1", action: "read", url: { fromInput: "url" } },
        { input: { url: "https://portal.example.com" }, steps: {} },
        false,
      ),
    ).toThrow(BindingResolutionError);
  });
});
