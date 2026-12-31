import { describe, expect, test } from "bun:test";
import type { PluginManifest } from "@vanr/contract";
import { PLUGIN_CATALOG, pluginCatalogEntry } from "./plugin-catalog.ts";
import { parsePluginCard, pluginManifestHash, validatePluginManifest } from "./plugin-manifest.ts";

function baseManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    manifestVersion: 1,
    slug: "sample-plugin",
    name: "Sample Plugin",
    version: "1.0.0",
    description: "Plugin de teste para validacao de manifesto.",
    permissions: [],
    ...overrides,
  };
}

const VALID_PROCESS_SPEC = {
  version: 1,
  name: "Fluxo simples",
  triggers: [{ kind: "manual" }],
  entry: "step_a",
  steps: [
    {
      id: "step_a",
      title: "Etapa inicial",
      kind: "deterministic_code",
      config: { source: "return { ok: true };" },
    },
  ],
  edges: [],
};

describe("validatePluginManifest", () => {
  test("accepts every built-in catalog entry and exposes lookup by slug", () => {
    expect(PLUGIN_CATALOG.map((entry) => entry.slug)).toEqual(["workspace-pulse", "telegram-desk-bridge"]);
    expect(pluginCatalogEntry("crm-sync-pack")).toBeNull();
    for (const entry of PLUGIN_CATALOG) {
      expect(JSON.stringify(entry).toLowerCase()).not.toContain("example.com");
      const result = validatePluginManifest(entry.manifest);
      expect(result.ok, `${entry.slug}: ${result.ok ? "" : result.problems.join("; ")}`).toBe(true);
      if (result.ok) {
        expect(result.hash).toMatch(/^[a-f0-9]{64}$/);
        expect(result.hash).toBe(pluginManifestHash(result.manifest));
      }
      const lookedUp = pluginCatalogEntry(entry.slug);
      expect(lookedUp).toEqual(entry);
      expect(lookedUp).not.toBe(entry);
    }
    expect(pluginCatalogEntry("does-not-exist")).toBeNull();
    expect(Object.isFrozen(PLUGIN_CATALOG)).toBe(true);
    expect(Object.isFrozen(PLUGIN_CATALOG[0]?.manifest)).toBe(true);
    const pulseCopy = pluginCatalogEntry("workspace-pulse");
    expect(pulseCopy).not.toBeNull();
    if (pulseCopy) {
      pulseCopy.manifest.name = "Mutated";
      if (pulseCopy.manifest.tools?.[0]) {
        pulseCopy.manifest.tools[0].inputSchema.extra = true;
      }
      expect(pluginCatalogEntry("workspace-pulse")?.manifest.name).toBe("Workspace Pulse");
      expect(pluginCatalogEntry("workspace-pulse")?.manifest.tools?.[0]?.inputSchema).not.toHaveProperty(
        "extra",
      );
      expect(pulseCopy.manifest.ui?.html).toContain("if (event.source !== window.parent) return;");
    }
  });

  test("deep-copies nested inputSchema and rejects non-JSON or oversized schemas", () => {
    const nested: Record<string, unknown> = { type: "object", properties: { limit: { type: "number" } } };
    const validated = validatePluginManifest(
      baseManifest({
        tools: [
          {
            name: "read_data",
            description: "Read",
            access: "read",
            inputSchema: nested,
            code: "return 1;",
          },
        ],
      }),
    );
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      (nested.properties as Record<string, unknown>).limit = { type: "string" };
      expect(pluginManifestHash(validated.manifest)).toBe(validated.hash);
      expect(pluginManifestHash(JSON.parse(JSON.stringify(validated.manifest)) as PluginManifest)).toBe(
        validated.hash,
      );
      const props = validated.manifest.tools?.[0]?.inputSchema.properties as
        | Record<string, Record<string, unknown>>
        | undefined;
      expect(props?.limit?.type).toBe("number");
    }

    const sparse = validatePluginManifest(
      baseManifest({
        tools: [
          {
            name: "sparse_arr",
            description: "Sparse",
            access: "read",
            inputSchema: { enum: new Array(1) },
            code: "return 1;",
          },
        ],
      }),
    );
    expect(sparse.ok).toBe(false);
    if (!sparse.ok) expect(sparse.problems.join(" | ")).toContain("sparse array");

    const multibyteOversized = validatePluginManifest(
      baseManifest({
        tools: [
          {
            name: "multibyte",
            description: "Multibyte",
            access: "read",
            inputSchema: { description: "界".repeat(6_000) },
            code: "return 1;",
          },
        ],
      }),
    );
    expect(multibyteOversized.ok).toBe(false);
    if (!multibyteOversized.ok) expect(multibyteOversized.problems.join(" | ")).toContain("16384 bytes");

    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 15; i++) deep = { child: deep };
    const tooDeep = validatePluginManifest(
      baseManifest({
        tools: [{ name: "deep", description: "Deep", access: "read", inputSchema: deep, code: "return 1;" }],
      }),
    );
    expect(tooDeep.ok).toBe(false);
    if (!tooDeep.ok) expect(tooDeep.problems.join(" | ")).toContain("max JSON depth");

    const withUndefined = validatePluginManifest(
      baseManifest({
        tools: [
          {
            name: "undef",
            description: "Undef",
            access: "read",
            inputSchema: { type: "object", extra: undefined },
            code: "return 1;",
          },
        ],
      }),
    );
    expect(withUndefined.ok).toBe(false);
  });

  test("computes a deterministic canonical hash independent of key order", () => {
    const first = validatePluginManifest({
      permissions: ["kv:read"],
      description: "Hash deterministico.",
      version: "1.2.3",
      name: "Hash Test",
      slug: "hash-test",
      manifestVersion: 1,
    });
    const second = validatePluginManifest({
      manifestVersion: 1,
      slug: "hash-test",
      name: "Hash Test",
      version: "1.2.3",
      description: "Hash deterministico.",
      permissions: ["kv:read"],
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.hash).toBe(second.hash);
    }
  });

  test("rejects invalid core fields, unknown keys, and dangerous URLs", () => {
    const cases: [string, unknown, string][] = [
      ["bad slug uppercase", baseManifest({ slug: "BadSlug" }), "slug"],
      ["bad slug single char", baseManifest({ slug: "a" }), "slug"],
      ["bad version", baseManifest({ version: "1.0" }), "version"],
      ["leading zero version", baseManifest({ version: "01.02.03" }), "version"],
      ["empty prerelease identifier", baseManifest({ version: "1.0.0-.." }), "version"],
      ["bad accent color", baseManifest({ accentColor: "blue" }), "accentColor"],
      ["unknown root property", { ...baseManifest(), extra: true }, "Unrecognized"],
      ["wrong manifest version", { ...baseManifest(), manifestVersion: 2 }, "manifestVersion"],
      [
        "javascript connector url",
        baseManifest({
          connectors: [
            {
              id: "crm",
              label: "CRM",
              serverUrl: "javascript:alert(1)",
              auth: "none",
            },
          ],
        }),
        "http or https",
      ],
      [
        "newline in connector url",
        baseManifest({
          connectors: [
            {
              id: "crm",
              label: "CRM",
              serverUrl: "https://example.com/\nfoo",
              auth: "none",
            },
          ],
        }),
        "http or https",
      ],
      [
        "newline in webhook url",
        baseManifest({
          permissions: ["events:subscribe"],
          webhooks: [
            {
              name: "hook_nl",
              url: "https://example.com/hook\r\nx",
              events: ["issue.created"],
            },
          ],
        }),
        "http or https",
      ],
      [
        "data webhook url",
        baseManifest({
          permissions: ["events:subscribe"],
          webhooks: [
            {
              name: "hook_a",
              url: "data:text/plain,hello",
              events: ["issue.created"],
            },
          ],
        }),
        "http or https",
      ],
      [
        "file ui url",
        baseManifest({
          ui: {
            title: "Painel",
            slot: "app",
            url: "file:///etc/passwd",
          },
        }),
        "http or https",
      ],
      [
        "vbscript ui url",
        baseManifest({
          ui: {
            title: "Painel",
            slot: "app",
            url: "vbscript:msgbox(1)",
          },
        }),
        "http or https",
      ],
      [
        "timeout below minimum",
        baseManifest({
          tools: [
            {
              name: "fast",
              description: "Fast tool",
              access: "read",
              inputSchema: { type: "object" },
              code: "return 1;",
              timeoutMs: 99,
            },
          ],
        }),
        "timeoutMs",
      ],
      [
        "timeout above maximum",
        baseManifest({
          tools: [
            {
              name: "slow",
              description: "Slow tool",
              access: "read",
              inputSchema: { type: "object" },
              code: "return 1;",
              timeoutMs: 10_001,
            },
          ],
        }),
        "timeoutMs",
      ],
      [
        "code over limit",
        baseManifest({
          tools: [
            {
              name: "huge",
              description: "Huge tool",
              access: "read",
              inputSchema: { type: "object" },
              code: "x".repeat(32_001),
            },
          ],
        }),
        "code",
      ],
      [
        "html over limit",
        baseManifest({
          ui: {
            title: "Huge UI",
            slot: "app",
            html: "a".repeat(128_001),
          },
        }),
        "html",
      ],
    ];

    for (const [label, raw, fragment] of cases) {
      const result = validatePluginManifest(raw);
      expect(result.ok, label).toBe(false);
      if (!result.ok) {
        expect(result.problems.join(" | "), label).toContain(fragment);
      }
    }
  });

  test("enforces defensive collection caps and unique identifiers", () => {
    const duplicateTools = validatePluginManifest(
      baseManifest({
        tools: [
          { name: "ping", description: "A", access: "read", inputSchema: {}, code: "return 1;" },
          { name: "ping", description: "B", access: "read", inputSchema: {}, code: "return 2;" },
        ],
      }),
    );
    expect(duplicateTools.ok).toBe(false);
    if (!duplicateTools.ok) expect(duplicateTools.problems.join(" | ")).toContain("duplicate identifier");

    const tooManyConnectors = validatePluginManifest(
      baseManifest({
        connectors: Array.from({ length: 6 }, (_, i) => ({
          id: `conn_${i}`,
          label: `Conn ${i}`,
          serverUrl: "https://example.com/mcp",
          auth: "none" as const,
        })),
      }),
    );
    expect(tooManyConnectors.ok).toBe(false);

    const oauthConnector = validatePluginManifest(
      baseManifest({
        connectors: [
          {
            id: "oauth_conn",
            label: "OAuth Conn",
            serverUrl: "https://example.com/mcp",
            auth: "oauth" as unknown as "api_key",
          },
        ],
      }),
    );
    expect(oauthConnector.ok).toBe(false);

    const duplicateHooks = validatePluginManifest(
      baseManifest({
        permissions: ["events:subscribe"],
        hooks: [
          { name: "on_issue", events: ["issue.created"], code: "return 1;" },
          { name: "on_issue", events: ["issue.updated"], code: "return 2;" },
        ],
      }),
    );
    expect(duplicateHooks.ok).toBe(false);
    if (!duplicateHooks.ok) expect(duplicateHooks.problems.join(" | ")).toContain("hooks");

    const duplicateSkills = validatePluginManifest(
      baseManifest({
        skills: [
          { name: "shared-guide", description: "Skill A", body: "Body A" },
          { name: "shared-guide", description: "Skill B", body: "Body B" },
        ],
      }),
    );
    expect(duplicateSkills.ok).toBe(false);
    if (!duplicateSkills.ok) expect(duplicateSkills.problems.join(" | ")).toContain("skills");

    expect(validatePluginManifest(baseManifest({ version: "1.2.3-rc.1+build.42" })).ok).toBe(true);
  });

  test("enforces permission consistency, ui invariants, skills, and process specs", () => {
    const rejected: [string, PluginManifest, string][] = [
      [
        "hook without events:subscribe",
        baseManifest({ hooks: [{ name: "track", events: ["issue.*"], code: "return 1;" }] }),
        "events:subscribe",
      ],
      [
        "webhook without events:subscribe",
        baseManifest({
          webhooks: [{ name: "notify", url: "https://example.com/hook", events: ["issue.created"] }],
        }),
        "events:subscribe",
      ],
      [
        "deskAdapter without desk:bridge",
        baseManifest({
          deskAdapter: { platformLabel: "Custom", inboundCode: "return null;", outboundCode: "return {};" },
        }),
        "desk:bridge",
      ],
      [
        "ui.allowKv without kv:read",
        baseManifest({ ui: { title: "Panel", slot: "app", html: "<p>ok</p>", allowKv: true } }),
        "kv:read",
      ],
      [
        "ui.allowTools unknown tool",
        baseManifest({
          ui: { title: "Panel", slot: "app", html: "<p>ok</p>", allowTools: ["missing_tool"] },
        }),
        "missing_tool",
      ],
      [
        "ui with remote url rejected",
        baseManifest({
          ui: { title: "Panel", slot: "app", html: "<p>ok</p>", url: "https://example.com/app" },
        }),
        "remote UI frames are not supported",
      ],
      ["ui without html", baseManifest({ ui: { title: "Panel", slot: "app" } }), "inline 'html'"],
      [
        "invalid process template spec",
        baseManifest({
          processTemplates: [{ name: "Quebrado", spec: { ...VALID_PROCESS_SPEC, entry: "missing_step" } }],
        }),
        "processTemplates[0].spec",
      ],
      [
        "non-canonical inputSchema",
        baseManifest({
          tools: [
            {
              name: "bad_schema",
              description: "Non-finite schema",
              access: "read",
              inputSchema: { bad: Number.NaN },
              code: "return 1;",
            },
          ],
        }),
        "not canonical JSON",
      ],
    ];
    for (const [label, manifest, fragment] of rejected) {
      const result = validatePluginManifest(manifest);
      expect(result.ok, label).toBe(false);
      if (!result.ok) expect(result.problems.join(" | "), label).toContain(fragment);
    }

    expect(
      validatePluginManifest(
        baseManifest({ processTemplates: [{ name: "Simples", spec: VALID_PROCESS_SPEC }] }),
      ).ok,
    ).toBe(true);
  });
});

describe("parsePluginCard", () => {
  test("accepts valid declarative cards and safe internal/http links", () => {
    const card = parsePluginCard({
      $schema: "vanr.card.v1",
      title: "Resumo",
      subtitle: "Ultimas 24h",
      tone: "info",
      metrics: [{ label: "Total", value: "42", delta: "+3", tone: "success" }],
      fields: [{ label: "Origem", value: "Workspace Pulse" }],
      table: {
        columns: ["Evento", "Qtd"],
        rows: [["issue.created", "12"]],
      },
      links: [
        { label: "Externo", href: "https://example.com" },
        { label: "Interno", href: "/settings/plugins" },
      ],
      callout: "Tudo normal.",
    });
    expect(card).not.toBeNull();
    expect(card?.title).toBe("Resumo");
  });

  test("rejects malformed cards, unsafe links, mismatched columns, and oversized sections", () => {
    expect(parsePluginCard({ title: "Sem schema" })).toBeNull();
    expect(
      parsePluginCard({
        $schema: "vanr.card.v1",
        title: "Link ruim",
        links: [{ label: "XSS", href: "javascript:alert(1)" }],
      }),
    ).toBeNull();
    expect(
      parsePluginCard({
        $schema: "vanr.card.v1",
        title: "Protocol relative",
        links: [{ label: "Evil", href: "//evil.example/path" }],
      }),
    ).toBeNull();
    expect(
      parsePluginCard({
        $schema: "vanr.card.v1",
        title: "Backslash relative",
        links: [{ label: "Evil", href: "/\\evil.example/path" }],
      }),
    ).toBeNull();
    expect(
      parsePluginCard({
        $schema: "vanr.card.v1",
        title: "Control char",
        links: [{ label: "Evil", href: "/settings\nplugins" }],
      }),
    ).toBeNull();
    expect(
      parsePluginCard({
        $schema: "vanr.card.v1",
        title: "Absolute control char",
        links: [{ label: "Evil", href: "https://example.com/path\nnext" }],
      }),
    ).toBeNull();
    expect(
      parsePluginCard({
        $schema: "vanr.card.v1",
        title: "Colunas erradas",
        table: { columns: ["A", "B"], rows: [["only-one"]] },
      }),
    ).toBeNull();
    expect(
      parsePluginCard({
        $schema: "vanr.card.v1",
        title: "Metricas demais",
        metrics: Array.from({ length: 9 }, (_, i) => ({ label: `M${i}`, value: "1" })),
      }),
    ).toBeNull();
    expect(
      parsePluginCard({
        $schema: "vanr.card.v1",
        title: "Extra",
        unknownField: true,
      }),
    ).toBeNull();
  });
});
