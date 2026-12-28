import type * as T from "@vanr/contract";
import { can } from "@vanr/contract";
import { PLUGIN_CATALOG, pluginCatalogEntry } from "@vanr/engine/plugin-catalog";
import type { FilesHost, FilesReply } from "./fake-files.ts";

type FakePluginRow = {
  installation: T.PluginInstallation;
  workspaceId: string;
  secrets: Map<string, string>;
  kv: Map<string, T.PluginKvEntry>;
  tokens: (T.PluginToken & { revoked: boolean })[];
  deliveries: T.PluginWebhookDelivery[];
};

const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string): FilesReply =>
  reply(status, { error: { code, message } });

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function parseBody<V>(raw: unknown): V {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as V;
    } catch {
      return {} as V;
    }
  }
  return (raw ?? {}) as V;
}

export class FakePlugins {
  private readonly host: FilesHost;
  private rows: FakePluginRow[] = [];
  private seq = 1;

  constructor(host: FilesHost) {
    this.host = host;
  }

  clear(): void {
    this.rows = [];
    this.seq = 1;
  }

  private find(workspaceId: string, pluginId: string): FakePluginRow | null {
    return (
      this.rows.find((row) => row.workspaceId === workspaceId && row.installation.id === pluginId) ?? null
    );
  }

  operations(): Record<
    string,
    (params: Record<string, unknown>, session: string | undefined, raw: unknown) => FilesReply
  > {
    return {
      getPluginCatalog: (_params, session) => {
        if (!session) return fail(401, "unauthorized", "Sign in to continue");
        return reply(200, { entries: [...PLUGIN_CATALOG] });
      },

      listPlugins: (params, session) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        return reply(200, {
          plugins: this.rows
            .filter((row) => row.workspaceId === scope.workspaceId)
            .map((row) => row.installation),
        });
      },

      getPlugin: (params, session) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        return reply(200, found.installation);
      },

      installPlugin: (params, session, raw) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Admin required");
        const input = parseBody<T.PluginInstallInput>(raw);
        const manifest = input.catalogSlug ? pluginCatalogEntry(input.catalogSlug)?.manifest : input.manifest;
        if (!manifest) return fail(400, "plugin.invalid_manifest", "Invalid plugin manifest");
        if (
          this.rows.some((r) => r.workspaceId === scope.workspaceId && r.installation.slug === manifest.slug)
        ) {
          return fail(409, "plugin.already_installed", "Plugin already installed");
        }
        const now = this.host.now().toISOString();
        const id = `plg_${this.seq++}`;
        const secrets = new Map<string, string>(Object.entries(input.secrets ?? {}));
        const grantedScopes = input.grantedScopes
          ? input.grantedScopes.filter((s) => manifest.permissions.includes(s))
          : [...manifest.permissions];
        const installation: T.PluginInstallation = {
          id,
          slug: manifest.slug,
          name: manifest.name,
          version: manifest.version,
          description: manifest.description,
          status: "active",
          manifest,
          manifestHash: `fakehash_${id}`,
          grantedScopes,
          secretKeys: [...secrets.keys()].sort(),
          provisioned: { connectionIds: [], skillIds: [] },
          hasUi: manifest.ui !== undefined,
          hasDeskAdapter: manifest.deskAdapter !== undefined,
          toolCount: manifest.tools?.length ?? 0,
          hookCount: manifest.hooks?.length ?? 0,
          webhookCount: manifest.webhooks?.length ?? 0,
          installedBy: scope.user.id,
          createdAt: now,
          updatedAt: now,
        };
        this.rows.push({
          installation,
          workspaceId: scope.workspaceId,
          secrets,
          kv: new Map(),
          tokens: [],
          deliveries: [],
        });
        return reply(201, installation);
      },

      updatePlugin: (params, session, raw) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Admin required");
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        const input = parseBody<T.PluginPatchInput>(raw);
        if (input.status) found.installation.status = input.status;
        if (input.grantedScopes) {
          found.installation.grantedScopes = input.grantedScopes.filter((s) =>
            found.installation.manifest.permissions.includes(s),
          );
        }
        found.installation.updatedAt = this.host.now().toISOString();
        return reply(200, found.installation);
      },

      uninstallPlugin: (params, session) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Admin required");
        const pluginId = str(params.pluginId);
        const idx = this.rows.findIndex(
          (row) => row.workspaceId === scope.workspaceId && row.installation.id === pluginId,
        );
        if (idx === -1) return fail(404, "not_found", "Plugin not found");
        this.rows.splice(idx, 1);
        return reply(204, null);
      },

      setPluginSecrets: (params, session, raw) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Admin required");
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        const input = parseBody<T.PluginSecretsInput>(raw);
        for (const [k, v] of Object.entries(input.secrets ?? {})) {
          if (v === null) found.secrets.delete(k);
          else found.secrets.set(k, v);
        }
        found.installation.secretKeys = [...found.secrets.keys()].sort();
        found.installation.updatedAt = this.host.now().toISOString();
        return reply(200, found.installation);
      },

      listPluginTokens: (params, session) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Admin required");
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        return reply(200, {
          tokens: found.tokens.filter((t) => !t.revoked).map(({ revoked: _, ...tok }) => tok),
        });
      },

      createPluginToken: (params, session, raw) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Admin required");
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        const input = parseBody<T.PluginTokenInput>(raw);
        const now = this.host.now();
        const id = `plgt_${this.seq++}`;
        const rawToken = `vanrplg_fake_${id}`;
        const tok: T.PluginToken = {
          id,
          installationId: found.installation.id,
          name: input.name,
          hint: rawToken.slice(-4),
          scopes: [...input.scopes],
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 90 * 86_400_000).toISOString(),
          lastUsedAt: null,
        };
        found.tokens.push({ ...tok, revoked: false });
        return reply(201, { ...tok, token: rawToken });
      },

      revokePluginToken: (params, session) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Admin required");
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        const tokenId = str(params.tokenId);
        const tok = found.tokens.find((t) => t.id === tokenId && !t.revoked);
        if (!tok) return fail(404, "not_found", "Token not found");
        tok.revoked = true;
        return reply(204, null);
      },

      listPluginKv: (params, session) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        return reply(200, { entries: [...found.kv.values()] });
      },

      putPluginKv: (params, session, raw) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        const key = str(params.kvKey);
        const body = parseBody<T.PluginKvPutInput>(raw);
        const entry: T.PluginKvEntry = {
          key,
          value: body.value ?? null,
          updatedAt: this.host.now().toISOString(),
        };
        found.kv.set(key, entry);
        return reply(200, entry);
      },

      deletePluginKv: (params, session) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Admin required");
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        found.kv.delete(str(params.kvKey));
        return reply(204, null);
      },

      listPluginWebhookDeliveries: (params, session) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Admin required");
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        return reply(200, { deliveries: found.deliveries });
      },

      createPluginUiSession: (params, session) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        const ui = found.installation.manifest.ui;
        if (!ui || found.installation.status !== "active") {
          return fail(400, "plugin.ui_unavailable", "Plugin UI is unavailable");
        }
        const expiresAt = new Date(this.host.now().getTime() + 15 * 60_000).toISOString();
        const res: T.PluginUiSession = {
          installationId: found.installation.id,
          pluginSlug: found.installation.slug,
          pluginName: found.installation.name,
          title: ui.title,
          description: ui.description ?? null,
          slot: ui.slot,
          html: ui.html ?? null,
          url: null,
          allowTools: [...(ui.allowTools ?? [])],
          allowKv: ui.allowKv === true && found.installation.grantedScopes.includes("kv:read"),
          allowKvWrite: ui.allowKv === true && found.installation.grantedScopes.includes("kv:write"),
          sessionToken: `uisess_${found.installation.id}`,
          expiresAt,
        };
        return reply(200, res);
      },

      invokePluginTool: (params, session, raw) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        const input = parseBody<T.PluginToolInvokeInput>(raw);
        const tool = found.installation.manifest.tools?.find((item) => item.name === input.tool);
        if (!tool) return fail(404, "plugin.tool_not_found", "Tool not found");
        if (tool.name === "pulse_record_note") {
          const text = typeof input.args?.text === "string" ? input.args.text.trim() : "";
          const notes = (found.kv.get("notes")?.value as { text: string; at: string }[] | undefined) ?? [];
          const next = [{ text, at: this.host.now().toISOString() }, ...notes];
          found.kv.set("notes", { key: "notes", value: next, updatedAt: this.host.now().toISOString() });
          const body = JSON.stringify({ ok: true, count: next.length });
          return reply(200, { ok: true, content: body, isError: false, card: null, durationMs: 4 });
        }
        const notes = (found.kv.get("notes")?.value as { text: string; at: string }[] | undefined) ?? [];
        const card: T.PluginCard = {
          $schema: "vanr.card.v1",
          title: found.installation.name,
          subtitle: `${found.kv.size} keys stored`,
          tone: "info",
          metrics: [{ label: "Notes", value: String(notes.length) }],
        };
        return reply(200, {
          ok: true,
          content: JSON.stringify(card),
          isError: false,
          card,
          durationMs: 3,
        });
      },

      applyPluginProcessTemplate: (params, session, raw) => {
        const scope = this.host.scope(params, session);
        if ("status" in scope) return scope;
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Admin required");
        const found = this.find(scope.workspaceId, str(params.pluginId));
        if (!found) return fail(404, "not_found", "Plugin not found");
        const idx = Number(params.templateIndex);
        const template = Number.isInteger(idx)
          ? found.installation.manifest.processTemplates?.[idx]
          : undefined;
        if (!template) return fail(404, "not_found", "Process template not found");
        const input = parseBody<T.PluginProcessTemplateApplyInput>(raw);
        if (!input.sectorId || input.sectorId.trim() === "") {
          return fail(400, "invalid_request", "sectorId is required");
        }
        const res: T.PluginProcessTemplateApplyResult = {
          processId: `proc_plg_${this.seq++}`,
          sectorId: input.sectorId,
          name: input.name?.trim() || template.name,
          version: 1,
        };
        return reply(201, res);
      },
    };
  }
}
