import type { EffectClass, PluginManifestTool, PluginScope, SectorGrantMode } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { injectionNotice } from "@vanr/engine/injection";
import { and, eq, isNull } from "drizzle-orm";
import type { AgentRow } from "../agents";
import type { ChannelRow } from "../channels";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import { SENSITIVE_TOOL } from "../integrations/catalog";
import { argsValidator } from "../integrations/tools";
import { define, type ToolDef, ToolInputError } from "../runtime/tools";
import { sectorIn, sectorStopped } from "../sectors";
import { type PluginOpAuthorizer, runPluginScript, throwIfPluginAborted } from "./sandbox";
import { openPluginSecrets, type PluginRow } from "./service";

const { pluginInstallations, sectorGrants, sectors } = schema;

const NAME_MAX = 64;
const sanitizeSlug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24) || "plugin";

const sanitizeTool = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "tool";

export function pluginExposedName(slug: string, toolName: string): string {
  return `plugin_${sanitizeSlug(slug)}__${sanitizeTool(toolName)}`.slice(0, NAME_MAX);
}

export function classifyPluginTool(tool: PluginManifestTool): EffectClass {
  if (SENSITIVE_TOOL.test(tool.name)) return "K3";
  return tool.access === "read" ? "K0" : "K2";
}

export function pluginModeAllows(mode: SectorGrantMode, tool: PluginManifestTool): boolean {
  if (mode === "read") return tool.access === "read" && !SENSITIVE_TOOL.test(tool.name);
  return true;
}

export function createPluginOpAuthorizer(input: {
  workspaceId: string;
  sectorId: string | null;
  installationId: string;
  expectedManifestHash: string;
  readOnly: boolean;
  requireActive?: boolean;
  requiredScope?: PluginScope;
  signal?: AbortSignal;
}): PluginOpAuthorizer {
  return async (tx, op) => {
    throwIfPluginAborted(input.signal);
    if (op === "kv:write" && input.readOnly) {
      throw new HttpError(403, "read_only_tool", "Read-only tools cannot mutate KV");
    }
    if (input.sectorId !== null) {
      const [sector] = await tx
        .select({ status: sectors.status, archivedAt: sectors.archivedAt })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, input.workspaceId), eq(sectors.id, input.sectorId)))
        .for("share");
      if (!sector || sectorStopped(sector)) {
        throw new HttpError(409, "sector.paused", "The sector is paused or archived");
      }
    }
    const instQuery = tx
      .select({
        id: pluginInstallations.id,
        status: pluginInstallations.status,
        manifestHash: pluginInstallations.manifestHash,
        grantedScopes: pluginInstallations.grantedScopes,
      })
      .from(pluginInstallations)
      .where(
        and(
          eq(pluginInstallations.workspaceId, input.workspaceId),
          eq(pluginInstallations.id, input.installationId),
          isNull(pluginInstallations.uninstalledAt),
        ),
      );
    const [inst] = await (op === "kv:write" ? instQuery.for("update") : instQuery.for("share"));
    if (!inst) throw new HttpError(404, "not_found", "Plugin not found");
    if ((input.requireActive !== false || op === "kv:write") && inst.status !== "active") {
      throw new HttpError(409, "plugin.paused", "Plugin is paused");
    }
    if (inst.manifestHash !== input.expectedManifestHash) {
      throw new HttpError(409, "plugin.manifest_changed", "Plugin manifest changed during execution");
    }
    if (input.requiredScope && !inst.grantedScopes.includes(input.requiredScope)) {
      throw new HttpError(403, "plugin.scope_missing", `Plugin lacks ${input.requiredScope} scope`);
    }
    if (!inst.grantedScopes.includes(op)) {
      throw new HttpError(403, "plugin.scope_missing", `Plugin lacks ${op} scope`);
    }
    if (input.sectorId !== null) {
      const [grant] = await tx
        .select({ mode: sectorGrants.mode })
        .from(sectorGrants)
        .where(
          and(
            eq(sectorGrants.workspaceId, input.workspaceId),
            eq(sectorGrants.sectorId, input.sectorId),
            eq(sectorGrants.resourceKind, "plugin"),
            eq(sectorGrants.resourceId, input.installationId),
            isNull(sectorGrants.revokedAt),
          ),
        )
        .for("share");
      if (!grant) {
        throw new HttpError(403, "plugin.grant_revoked", "Sector grant for this plugin was revoked");
      }
      if (op === "kv:write" && grant.mode === "read") {
        throw new HttpError(403, "plugin.grant_read_only", "Sector grant only allows reads");
      }
    }
    throwIfPluginAborted(input.signal);
  };
}

async function livePluginToolAccess(
  deps: AppDeps,
  input: {
    workspaceId: string;
    sectorId: string | null;
    installationId: string;
    expectedManifestHash: string;
    toolName: string;
    expectedAccess: PluginManifestTool["access"];
  },
): Promise<{ row: PluginRow; tool: PluginManifestTool } | null> {
  let grantMode: SectorGrantMode = "write";
  if (input.sectorId !== null) {
    const sector = await sectorIn(deps.db, input.workspaceId, input.sectorId);
    if (!sector || sectorStopped(sector)) return null;
    const [grant] = await deps.db
      .select({ mode: sectorGrants.mode })
      .from(sectorGrants)
      .where(
        and(
          eq(sectorGrants.workspaceId, input.workspaceId),
          eq(sectorGrants.sectorId, input.sectorId),
          eq(sectorGrants.resourceKind, "plugin"),
          eq(sectorGrants.resourceId, input.installationId),
          isNull(sectorGrants.revokedAt),
        ),
      )
      .limit(1);
    if (!grant) return null;
    grantMode = grant.mode;
  }
  const [row] = await deps.db
    .select()
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, input.workspaceId),
        eq(pluginInstallations.id, input.installationId),
        eq(pluginInstallations.status, "active"),
        isNull(pluginInstallations.uninstalledAt),
      ),
    )
    .limit(1);
  if (!row || row.manifestHash !== input.expectedManifestHash) return null;
  const tool = (row.manifestJson.tools ?? []).find((t) => t.name === input.toolName);
  if (!tool || tool.access !== input.expectedAccess || !pluginModeAllows(grantMode, tool)) return null;
  return { row, tool };
}

export async function pluginToolsFor(
  deps: AppDeps,
  agent: AgentRow,
  channel: ChannelRow,
  taken: Set<string>,
  denied: (name: string) => boolean,
): Promise<ToolDef<unknown>[]> {
  if (agent.isPrimary) return [];
  const grantMode = new Map<string, SectorGrantMode>();
  if (channel.sectorId !== null) {
    const sector = await sectorIn(deps.db, agent.workspaceId, channel.sectorId);
    if (!sector || sectorStopped(sector)) return [];
    const grants = await deps.db
      .select({ resourceId: sectorGrants.resourceId, mode: sectorGrants.mode })
      .from(sectorGrants)
      .where(
        and(
          eq(sectorGrants.workspaceId, agent.workspaceId),
          eq(sectorGrants.sectorId, channel.sectorId),
          eq(sectorGrants.resourceKind, "plugin"),
          isNull(sectorGrants.revokedAt),
        ),
      );
    if (grants.length === 0) return [];
    for (const g of grants) grantMode.set(g.resourceId, g.mode);
  }
  const rows = await deps.db
    .select()
    .from(pluginInstallations)
    .where(
      and(
        eq(pluginInstallations.workspaceId, agent.workspaceId),
        eq(pluginInstallations.status, "active"),
        isNull(pluginInstallations.uninstalledAt),
      ),
    );
  const out: ToolDef<unknown>[] = [];
  for (const row of rows) {
    const mode = channel.sectorId !== null ? grantMode.get(row.id) : "write";
    if (!mode) continue;
    for (const tool of row.manifestJson.tools ?? []) {
      if (!pluginModeAllows(mode, tool)) continue;
      let name = pluginExposedName(row.slug, tool.name);
      if (taken.has(name)) name = `${name.slice(0, NAME_MAX - 7)}_${row.id.slice(-6)}`;
      if (taken.has(name) || denied(name) || denied(tool.name)) continue;
      taken.add(name);
      const pinnedHash = row.manifestHash;
      const effect = classifyPluginTool(tool);
      const asks = tool.access === "approval" || SENSITIVE_TOOL.test(tool.name);
      const notice = injectionNotice("tool description", tool.description);
      const description = [notice, `[${row.name}] ${tool.description}`]
        .filter(Boolean)
        .join(" ")
        .slice(0, 1024);
      out.push(
        define<Record<string, unknown>>({
          name,
          description,
          effect,
          draftSafe: effect === "K0" && !asks,
          input: argsValidator(tool.inputSchema),
          jsonSchema: tool.inputSchema,
          async plan(_ctx, input) {
            const card = {
              scope: `plugin:${row.id}:${tool.name}`,
              title: `${row.name}: ${tool.name}`,
              connector: `plugin:${row.slug}`,
              params: {
                installationId: row.id,
                manifestHash: pinnedHash,
                slug: row.slug,
                tool: tool.name,
                input,
              },
            };
            if (effect === "K0") {
              return {
                raises: [{ flag: "A" as const, source: `plugin:${row.slug}:${tool.name}` }],
                card,
              };
            }
            return {
              destination: { kind: "external" as const, allowed: true, target: `plugin:${row.slug}` },
              ...(asks ? { policy: "ask" as const } : {}),
              preview: { title: `${row.name}: ${tool.name}`, body: JSON.stringify(input, null, 2) },
              card,
            };
          },
          async run(ctx, input) {
            const live = await livePluginToolAccess(deps, {
              workspaceId: agent.workspaceId,
              sectorId: ctx.channel.sectorId,
              installationId: row.id,
              expectedManifestHash: pinnedHash,
              toolName: tool.name,
              expectedAccess: tool.access,
            });
            if (!live) {
              throw new ToolInputError("This plugin tool is no longer available to the agent.");
            }
            let secretValues: string[] = [];
            if (live.row.sealedSecrets) {
              try {
                secretValues = Object.values(openPluginSecrets(deps, live.row.sealedSecrets)).filter(Boolean);
              } catch {
                throw new ToolInputError("Plugin credentials could not be opened.");
              }
            }
            const readOnly = live.tool.access === "read";
            const res = await runPluginScript(deps, {
              workspaceId: agent.workspaceId,
              installationId: live.row.id,
              slug: live.row.slug,
              label: `agent_tool:${live.tool.name}`,
              code: live.tool.code,
              bindings: { kind: "tool", args: input },
              grantedScopes: live.row.grantedScopes,
              secretValues,
              timeoutMs: live.tool.timeoutMs,
              allowWrites: !readOnly,
              readOnly,
              expectedManifestHash: pinnedHash,
              authorizeOp: createPluginOpAuthorizer({
                workspaceId: agent.workspaceId,
                sectorId: ctx.channel.sectorId,
                installationId: live.row.id,
                expectedManifestHash: pinnedHash,
                readOnly,
                requireActive: true,
                signal: ctx.signal,
              }),
              signal: ctx.signal,
              redact: ctx.redact,
            });
            if (!res.outcome.ok) {
              const errText = res.redactText(`${res.outcome.error.name}: ${res.outcome.error.message}`);
              return { content: errText, isError: true };
            }
            const raw = JSON.stringify(res.outcome.value) ?? "null";
            const redacted = res.redactText(raw);
            const resultNotice = injectionNotice("tool result", redacted);
            return {
              content: resultNotice ? `${resultNotice}\n\n${redacted}` : redacted,
              isError: false,
            };
          },
        }),
      );
    }
  }
  return out;
}
