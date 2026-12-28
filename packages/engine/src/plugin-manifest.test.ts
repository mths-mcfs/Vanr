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
    expect(PLUGIN_CATALOG.map((entry) => entry.slug)).toEqual([
      "workspace-pulse",
      "crm-sync-pack",
      "telegram-desk-bridge",
    ]);
    for (const entry of PLUGIN_CATALOG) {
      const result = validatePluginManifest(entry.manifest);
      expect(result.ok, `${entry.slug}: ${result.ok ? "" : result.problems.join("; ")}`).toBe(true);
      if (result.ok) {
        expect(result.hash).toMatch(/^[a-f0-9]{64}$/);
        expect(result.hash).toBe(pluginManifestHash(result.manifest));
      }
      expect(pluginCatalogEntry(entry.slug)).toBe(entry);
    }
    expect(pluginCatalogEntry("does-not-exist")).toBeNull();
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
