// An agent's memory and its own identity for the fake server: memory notes and files with their
// versions, the agent's accounts on services and its per-channel rules. Like the server, the rules a
// person sees are only those on channels they may read, and a save replaces only those. Never part of
// the production build.
import type * as T from "@vanr/contract";
import { can, DEFAULT_MCP_SCOPES, MCP_SCOPES } from "@vanr/contract";
import type { FakeAgentRow } from "./fake-agents.ts";
import type { FilesHost, FilesReply } from "./fake-files.ts";

type Scope = { workspaceId: string; user: T.User; role: T.Role };
type Host = FilesHost & {
  agents: () => FakeAgentRow[];
  /** Whether a person may read a channel (a member of a private one, anyone for a public one). */
  readsChannel: (userId: string, channelId: string) => boolean;
  /** Whether the channel exists (any visibility). */
  channelExists: (channelId: string) => boolean;
};
type Rule = T.ChannelAccessRule & { agentId: string };

const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string) => reply(status, { error: { code, message } });
const forbidden = () => fail(403, "forbidden", "Forbidden");
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

export const FAKE_CATALOG: T.ConnectorCatalog = {
  nativeScopes: [],
  connectors: [
    {
      id: "linear",
      label: "Linear",
      accentColor: null,
      askServerUrl: false,
      auth: "oauth",
      authMethods: ["oauth", "api_key"],
      available: true,
      category: "work",
      description: "Issues and projects",
      iconUrl: null,
      kind: "hosted_mcp",
      oauthReady: true,
      scopes: [],
      serverUrl: null,
      tools: [],
    },
    {
      id: "stripe",
      label: "Stripe",
      accentColor: null,
      askServerUrl: false,
      auth: "api_key",
      authMethods: ["api_key"],
      available: true,
      category: "finance",
      description: "Payments",
      iconUrl: null,
      kind: "api_key",
      oauthReady: false,
      scopes: [],
      serverUrl: null,
      tools: [],
    },
  ],
};

export class FakeAgentAccess {
  memories: T.Memory[] = [];
  versions: T.MemoryVersion[] = [];
  /** The agents' own accounts, by agent id. */
  accounts = new Map<string, T.Connection[]>();
  /** The own accounts connected with a key (no sign-in to widen). */
  keyed = new Set<string>();
  /** The workspace's shared connections; `pending`: an OAuth that hasn't come back, which access doesn't count. */
  shared: (T.Connection & { workspaceId: string; pending?: boolean })[] = [];
  rules: Rule[] = [];
  /** Each agent's own mailbox, by agent id, and whether this server has a mailbox provider. */
  inboxes = new Map<string, T.AgentMailInboxView>();
  inboxAvailable = true;
  /** The tokens for the product's MCP server, each of one person in one workspace. */
  mcpTokens: (T.McpToken & { workspaceId: string; userId: string })[] = [];
  private mcpTokenSeq = 0;
  /** Simulates an older server that ignores `scopes` and omits `scopes` from MCP token responses. */
  legacyMcpTokens = false;
  /** External channel bridges (Chatwoot, UAZAPI, Z-API) by workspace. */
  externalBridges: (T.ExternalChannelBridge & { workspaceId: string })[] = [];
  private externalBridgeSeq = 0;

  constructor(private readonly host: Host) {}

  clear(): void {
    this.memories = [];
    this.versions = [];
    this.accounts = new Map();
    this.keyed = new Set();
    this.shared = [];
    this.rules = [];
    this.inboxes = new Map();
    this.inboxAvailable = true;
    this.mcpTokens = [];
    this.mcpTokenSeq = 0;
    this.legacyMcpTokens = false;
    this.externalBridges = [];
    this.externalBridgeSeq = 0;
  }

  seed(): void {
    this.clear();
    const at = this.host.now().toISOString();
    const note = (id: string, kind: T.MemoryKind, body: string, extra: Partial<T.Memory> = {}): T.Memory => ({
      id,
      about: null,
      agentId: "agt_scout",
      archived: false,
      createdAt: at,
      editorUserId: null,
      kind,
      lastUsedAt: null,
      origin: { at, by: null, channel: "#general", name: null },
      path: null,
      pinned: false,
      replaces: null,
      scope: "agent",
      sha256: id,
      source: null,
      text: body,
      untrustedSource: false,
      updatedAt: at,
      uses: 0,
      verified: false,
      ...extra,
    });
    this.memories = [
      note("mem_paper", "fact", "The shop orders paper on Mondays.", { about: "paper", uses: 3 }),
      note("mem_tone", "preference", "Ana prefers short answers.", { about: "tone", pinned: true }),
      note("mem_late", "decision", "Late orders go to Jonas.", { editorUserId: "usr_ana" }),
      note("mem_old", "lesson", "The old printer jams on card stock.", { archived: true }),
      note("mem_file", "fact", "# Acme\nPrefers matte.", { path: "clients/acme.md" }),
    ];
    this.versions = this.memories.map((memory) => ({
      id: `mv_${memory.id}_1`,
      memoryId: memory.id,
      seq: 1,
      op: "create",
      text: memory.text,
      path: memory.path,
      archived: memory.archived,
      author: { id: null, type: "agent" },
      approvedByUserId: null,
      createdAt: at,
      reason: "",
      restoredFromSeq: null,
      runId: null,
      sha256: memory.sha256,
    }));
    this.accounts.set("agt_scout", [
      {
        id: "con_scout_linear",
        connector: "linear",
        label: "Linear",
        accountDisplayName: "scout@birchwood.example",
        createdAt: at,
        revokedAt: null,
        status: "active",
        scopeRequest: null,
      },
    ]);
    this.shared = [
      {
        id: "con_github",
        workspaceId: "workspace_birchwood",
        connector: "linear",
        label: "Team Linear",
        accountDisplayName: null,
        createdAt: at,
        revokedAt: null,
        status: "active",
      },
    ];
    this.rules = [
      { agentId: "agt_scout", channelId: "ch_general", connectionId: "*", level: "read" },
      { agentId: "agt_scout", channelId: "ch_secret", connectionId: "con_github", level: "off" },
    ];
  }

  /** As the server: whoever manages agents sees every rule; anyone else, the rules on channels they read. */
  private sees(scope: Scope, channelId: string): boolean {
    return (
      (can(scope.role, "manage_agents") && this.host.channelExists(channelId)) ||
      this.host.readsChannel(scope.user.id, channelId)
    );
  }

  private visible(scope: Scope, agentId: string): T.ChannelAccessRule[] {
    return this.rules
      .filter((rule) => rule.agentId === agentId && this.sees(scope, rule.channelId))
      .map(({ agentId: _agent, ...rest }) => rest);
  }

  private version(memory: T.Memory, op: T.MemoryVersion["op"], userId: string): void {
    const seq = Math.max(0, ...this.versions.filter((v) => v.memoryId === memory.id).map((v) => v.seq)) + 1;
    this.versions.push({
      id: `mv_${memory.id}_${seq}`,
      memoryId: memory.id,
      seq,
      op,
      text: memory.text,
      path: memory.path,
      archived: memory.archived,
      author: { id: userId, type: "person" },
      approvedByUserId: null,
      createdAt: this.host.now().toISOString(),
      reason: "",
      restoredFromSeq: null,
      runId: null,
      sha256: memory.sha256,
    });
  }

  operations(): Record<string, (params: Record<string, unknown>, session: string | undefined) => FilesReply> {
    const within =
      (handler: (scope: Scope, params: Record<string, unknown>) => FilesReply) =>
      (params: Record<string, unknown>, session: string | undefined) => {
        const scope = this.host.scope(params, session);
        return "status" in scope ? scope : handler(scope, params);
      };
    const agentOf = (scope: Scope, id: unknown) =>
      this.host.agents().find((agent) => agent.workspaceId === scope.workspaceId && agent.id === text(id));
    const editor = (scope: Scope, agent: FakeAgentRow) =>
      can(scope.role, "manage_agents") || agent.ownerUserId === scope.user.id;
    const withAgent = (
      handler: (scope: Scope, agent: FakeAgentRow, params: Record<string, unknown>) => FilesReply,
      edit = false,
    ) =>
      within((scope, params) => {
        const agent = agentOf(scope, params.agentId);
        if (agent === undefined) return fail(404, "not_found", "Agent not found");
        if (edit && !editor(scope, agent)) return forbidden();
        return handler(scope, agent, params);
      });
    // The three edits of a note share one route on the server; one handler answers them all.
    const patchMemory = within((scope, params) => {
      const memory = this.memories.find((each) => each.id === text(params.memoryId));
      const agent = memory === undefined ? undefined : agentOf(scope, memory.agentId);
      if (memory === undefined || agent === undefined) return fail(404, "not_found", "Memory not found");
      if (!editor(scope, agent)) return forbidden();
      const expected = text(params.expectedSha256);
      if (expected !== undefined && expected !== memory.sha256) {
        return fail(409, "memory.changed", "The memory changed since it was read");
      }
      if (text(params.text) !== undefined) {
        memory.text = text(params.text) ?? memory.text;
        memory.sha256 = `${memory.id}-${this.versions.length + 1}`;
        memory.editorUserId = scope.user.id;
        this.version(memory, "update", scope.user.id);
      }
      if (typeof params.pinned === "boolean") memory.pinned = params.pinned;
      if (typeof params.archived === "boolean") {
        memory.archived = params.archived;
        this.version(memory, params.archived ? "archive" : "unarchive", scope.user.id);
      }
      memory.updatedAt = this.host.now().toISOString();
      return reply(200, memory);
    });

    const inboxOf = (agent: FakeAgentRow): T.AgentMailInboxView =>
      this.inboxes.get(agent.id) ?? { available: this.inboxAvailable, inbox: null, messages: [] };
    const tokenView = ({
      workspaceId: _w,
      userId: _u,
      ...token
    }: (typeof this.mcpTokens)[number]): T.McpToken =>
      this.legacyMcpTokens ? ({ ...token, scopes: undefined } as unknown as T.McpToken) : token;
    const mine = (scope: Scope) =>
      this.mcpTokens.filter(
        (each) => each.workspaceId === scope.workspaceId && each.userId === scope.user.id,
      );

    return {
      // The agent's own mailbox: only whoever edits the agent sees or changes it, as on the server.
      getAgentMailInbox: withAgent((_scope, agent) => reply(200, inboxOf(agent)), true),
      createAgentMailInbox: withAgent((_scope, agent) => {
        const view = inboxOf(agent);
        if (!this.inboxAvailable)
          return fail(409, "agent_mail_inbox.unavailable", "Agent mailboxes are not configured");
        if (view.inbox !== null) return fail(409, "agent_mail_inbox.exists", "This agent has a mailbox");
        const inbox: T.AgentMailInbox = {
          id: `inb_${agent.id}`,
          agentId: agent.id,
          address: `${agent.handle}@inbox.test`,
          provider: "memory",
          dailySendCap: 20,
          createdAt: this.host.now().toISOString(),
        };
        this.inboxes.set(agent.id, { available: true, inbox, messages: [] });
        return reply(201, inbox);
      }, true),
      deleteAgentMailInbox: withAgent((_scope, agent) => {
        if (inboxOf(agent).inbox === null) return fail(404, "not_found", "No mailbox");
        this.inboxes.delete(agent.id);
        return reply(204, null);
      }, true),

      listMcpTokens: within((scope) => reply(200, mine(scope).map(tokenView))),
      createMcpToken: within((scope, params) => {
        const name = text(params.name)?.trim() ?? "";
        if (!name) return fail(400, "invalid_request", "A name is required");
        let scopes: T.McpScope[] = [...DEFAULT_MCP_SCOPES];
        if (!this.legacyMcpTokens && params.scopes !== undefined) {
          if (
            !Array.isArray(params.scopes) ||
            params.scopes.length === 0 ||
            !params.scopes.every(
              (each) => typeof each === "string" && MCP_SCOPES.includes(each as T.McpScope),
            )
          ) {
            return fail(400, "invalid_request", "Pick at least one valid scope");
          }
          const picked = new Set(params.scopes as T.McpScope[]);
          scopes = MCP_SCOPES.filter((each) => picked.has(each));
        }
        if (mine(scope).length >= 10) return fail(409, "mcp.too_many_tokens", "At most 10 tokens");
        const seq = ++this.mcpTokenSeq;
        const token = `vanrmcp_fake${seq}abcd`;
        const at = this.host.now();
        const row = {
          id: `mcpt_${seq}`,
          workspaceId: scope.workspaceId,
          userId: scope.user.id,
          name,
          hint: token.slice(-4),
          scopes,
          createdAt: at.toISOString(),
          expiresAt: new Date(at.getTime() + 90 * 86_400_000).toISOString(),
          lastUsedAt: null,
        };
        this.mcpTokens.unshift(row);
        return reply(201, { ...tokenView(row), token });
      }),
      revokeMcpToken: within((scope, params) => {
        const at = this.mcpTokens.findIndex(
          (each) =>
            each.id === text(params.tokenId) &&
            each.workspaceId === scope.workspaceId &&
            each.userId === scope.user.id,
        );
        if (at < 0) return fail(404, "not_found", "Token not found");
        this.mcpTokens.splice(at, 1);
        return reply(204, null);
      }),

      listExternalChannelBridges: within((scope) => {
        if (!can(scope.role, "configure")) return forbidden();
        const bridges = this.externalBridges
          .filter((each) => each.workspaceId === scope.workspaceId)
          .map(({ workspaceId: _w, ...bridge }) => bridge);
        return reply(200, { bridges });
      }),
      createExternalChannelBridge: within((scope, params) => {
        if (!can(scope.role, "configure")) return forbidden();
        const provider = text(params.provider) as T.ExternalChannelProvider | undefined;
        const label = text(params.label)?.trim() ?? "";
        const channelId = text(params.channelId)?.trim() ?? "";
        const agentId = text(params.agentId)?.trim() ?? "";
        const baseUrl = text(params.baseUrl)?.trim().replace(/\/+$/, "") ?? "";
        const apiToken = text(params.apiToken)?.trim() ?? "";
        if (!provider || !label || !channelId || !agentId || !baseUrl || !apiToken) {
          return fail(400, "invalid_request", "Missing required fields");
        }
        const seq = ++this.externalBridgeSeq;
        const id = `ecb_${seq}`;
        const at = this.host.now().toISOString();
        const allowlist = Array.isArray(params.allowlist)
          ? params.allowlist.filter(
              (each): each is string => typeof each === "string" && each.trim().length > 0,
            )
          : [];
        const bridge: T.ExternalChannelBridge = {
          id,
          provider,
          label,
          channelId,
          agentId,
          baseUrl,
          allowlist,
          autoReplyEnabled: params.autoReplyEnabled === true,
          enabled: params.enabled !== false,
          version: 1,
          webhookUrl: `https://vanr.test/api/v1/hooks/external-channels/${id}`,
          webhookSecretConfigured: true,
          apiTokenConfigured: true,
          createdAt: at,
          updatedAt: at,
        };
        this.externalBridges.unshift({ ...bridge, workspaceId: scope.workspaceId });
        const webhookSecret = text(params.webhookSecret)?.trim() || `test-bridge-webhook-secret-${seq}`;
        const tokenizedWebhookUrl =
          provider === "chatwoot"
            ? null
            : `https://vanr.test/api/v1/hooks/external-channels/${id}/${encodeURIComponent(webhookSecret)}`;
        return reply(201, { bridge, webhookSecret, tokenizedWebhookUrl });
      }),
      updateExternalChannelBridge: within((scope, params) => {
        if (!can(scope.role, "configure")) return forbidden();
        const found = this.externalBridges.find(
          (each) => each.id === text(params.bridgeId) && each.workspaceId === scope.workspaceId,
        );
        if (!found) return fail(404, "not_found", "External channel bridge not found");
        const nextBase = text(params.baseUrl)?.trim().replace(/\/+$/, "");
        if (nextBase && nextBase !== found.baseUrl && !text(params.apiToken)?.trim()) {
          return fail(400, "invalid_request", "Changing baseUrl requires providing a new API token");
        }
        if (typeof params.label === "string" && params.label.trim()) found.label = params.label.trim();
        if (typeof params.channelId === "string" && params.channelId.trim())
          found.channelId = params.channelId;
        if (typeof params.agentId === "string" && params.agentId.trim()) found.agentId = params.agentId;
        if (nextBase) found.baseUrl = nextBase;
        if (Array.isArray(params.allowlist)) {
          found.allowlist = params.allowlist.filter(
            (each): each is string => typeof each === "string" && each.trim().length > 0,
          );
        }
        if (typeof params.autoReplyEnabled === "boolean") found.autoReplyEnabled = params.autoReplyEnabled;
        if (typeof params.enabled === "boolean") found.enabled = params.enabled;
        found.version += 1;
        found.updatedAt = this.host.now().toISOString();
        const { workspaceId: _w, ...bridge } = found;
        return reply(200, { bridge });
      }),
      deleteExternalChannelBridge: within((scope, params) => {
        if (!can(scope.role, "configure")) return forbidden();
        const at = this.externalBridges.findIndex(
          (each) => each.id === text(params.bridgeId) && each.workspaceId === scope.workspaceId,
        );
        if (at < 0) return fail(404, "not_found", "External channel bridge not found");
        this.externalBridges.splice(at, 1);
        return reply(204, null);
      }),
      testExternalChannelBridge: within((scope, params) => {
        if (!can(scope.role, "configure")) return forbidden();
        const found = this.externalBridges.find(
          (each) => each.id === text(params.bridgeId) && each.workspaceId === scope.workspaceId,
        );
        if (!found) return fail(404, "not_found", "External channel bridge not found");
        return reply(200, { ok: true, status: 200, message: "Connection verified" });
      }),
      rotateExternalChannelSecret: within((scope, params) => {
        if (!can(scope.role, "configure")) return forbidden();
        const found = this.externalBridges.find(
          (each) => each.id === text(params.bridgeId) && each.workspaceId === scope.workspaceId,
        );
        if (!found) return fail(404, "not_found", "External channel bridge not found");
        found.version += 1;
        found.updatedAt = this.host.now().toISOString();
        const { workspaceId: _w, ...bridge } = found;
        const webhookSecret =
          text(params.webhookSecret)?.trim() || `test-rotated-webhook-secret-${++this.externalBridgeSeq}`;
        const tokenizedWebhookUrl =
          found.provider === "chatwoot"
            ? null
            : `https://vanr.test/api/v1/hooks/external-channels/${found.id}/${encodeURIComponent(webhookSecret)}`;
        return reply(200, {
          bridge,
          webhookSecret,
          tokenizedWebhookUrl,
        });
      }),

      listAgentMemories: withAgent((_scope, agent) =>
        reply(200, { memories: this.memories.filter((memory) => memory.agentId === agent.id) }),
      ),
      updateMemory: patchMemory,
      updateMemoryText: patchMemory,
      setMemoryPinned: patchMemory,
      setMemoryArchived: patchMemory,
      revertMemory: within((scope, params) => {
        const memory = this.memories.find((each) => each.id === text(params.memoryId));
        const agent = memory === undefined ? undefined : agentOf(scope, memory.agentId);
        if (memory === undefined || agent === undefined) return fail(404, "not_found", "Memory not found");
        if (!editor(scope, agent)) return forbidden();
        const first = this.versions.find((each) => each.memoryId === memory.id && each.seq === 1);
        memory.text = first?.text ?? memory.text;
        memory.editorUserId = null;
        this.version(memory, "restore", scope.user.id);
        return reply(200, memory);
      }),
      listMemoryVersions: within((scope, params) => {
        // A note of another workspace's agent does not exist here, history included.
        const memory = this.memories.find((each) => each.id === text(params.memoryId));
        if (memory === undefined || agentOf(scope, memory.agentId) === undefined) {
          return fail(404, "not_found", "Memory not found");
        }
        return reply(200, { versions: this.versions.filter((each) => each.memoryId === memory.id) });
      }),

      getConnectorCatalog: () => reply(200, FAKE_CATALOG),
      listConnectors: within((scope) =>
        reply(200, {
          connections: this.shared
            .filter((each) => each.workspaceId === scope.workspaceId)
            .map(({ workspaceId: _workspace, ...rest }) => rest),
        }),
      ),
      getAgentIdentity: withAgent((scope, agent) =>
        reply(200, {
          connections: this.accounts.get(agent.id) ?? [],
          channels: this.visible(scope, agent.id),
        }),
      ),
      createAgentIdentityConnection: withAgent((_scope, agent, params) => {
        const connector = FAKE_CATALOG.connectors.find((each) => each.id === text(params.connector));
        if (connector === undefined) return fail(400, "connector.unknown", "Unknown connector");
        const own = this.accounts.get(agent.id) ?? [];
        if (own.some((each) => each.connector === connector.id)) {
          return fail(409, "identity.already_connected", "The agent already has an account there");
        }
        const key = text(params.apiKey);
        if (key === undefined)
          return reply(200, { status: "oauth", consentUrl: `https://${connector.id}.example/consent` });
        const connection: T.Connection = {
          id: this.host.id("con"),
          connector: connector.id,
          label: connector.label,
          accountDisplayName: null,
          createdAt: this.host.now().toISOString(),
          revokedAt: null,
          status: "active",
          scopeRequest: null,
        };
        this.accounts.set(agent.id, [...own, connection]);
        this.keyed.add(connection.id);
        return reply(200, { status: "connected", connection });
      }, true),
      revokeAgentIdentity: withAgent((_scope, agent) => {
        const revoked = (this.accounts.get(agent.id) ?? []).length;
        this.accounts.set(agent.id, []);
        return reply(200, { revoked });
      }, true),
      setAgentIdentityChannels: withAgent((scope, agent, params) => {
        const asked = Array.isArray(params.channels) ? (params.channels as T.ChannelAccessRule[]) : [];
        const hidden = asked.find((rule) => !this.sees(scope, rule.channelId));
        if (hidden !== undefined) return fail(400, "identity.unknown_channel", "Unknown channel");
        // Rules on channels hidden from this person stay as they are.
        this.rules = [
          ...this.rules.filter((rule) => rule.agentId !== agent.id || !this.sees(scope, rule.channelId)),
          ...asked.map((rule) => ({ ...rule, agentId: agent.id })),
        ];
        return reply(200, { channels: this.visible(scope, agent.id) });
      }, true),
    };
  }
}
