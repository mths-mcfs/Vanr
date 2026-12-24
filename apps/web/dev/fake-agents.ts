// Agents for the fake server, beyond the list and the active runs it keeps itself: the team, creating
// and changing an agent, the versions of its instructions, its harness, its skills, the lab (cases, a
// test run that is still running the first time it is read and done the next, drafts from a
// description) and its finished runs, which can be drafted into a skill. The answers follow the
// server's rules on who may do what; the model's answer is the prompt repeated, as the fake model does.
// Never part of the production build.
import type * as T from "@vanr/contract";
import { CREDENTIAL_PROVIDERS, can } from "@vanr/contract";
import { findModel, MODELS, utilityModel } from "@vanr/engine/models/catalog";
import type { FilesHost, FilesReply } from "./fake-files.ts";

export type FakeAgentRow = T.Agent & { workspaceId: string };
export type FakeCredentialRow = T.Credential & { workspaceId: string };
type Scope = { workspaceId: string; user: T.User; role: T.Role };
type Host = FilesHost & {
  /** The server's agents, the list `listAgents` answers from. */
  agents: () => FakeAgentRow[];
  /** The people of a workspace, for the team. */
  people: (workspaceId: string) => { userId: string; name: string; handle: string }[];
  /** Whether the agent has a run going now (the server's active runs). */
  busy: (agentId: string) => boolean;
  /** The workspace's primary credential id, if set. */
  primaryCredentialId: (workspaceId: string) => string | null;
  /** Clears the workspace's primary credential id when that credential is revoked or purged. */
  clearPrimaryCredential: (workspaceId: string, credentialId: string) => void;
  /** The agent's test cases, shared with the control center's fake (a proposal runs the same cases). */
  cases: (agentId: string) => T.AgentTestCase[];
  /** Every test run, shared with the control center's fake, oldest first. */
  evals: () => T.AgentEval[];
};
type Extra = {
  channels: T.AgentChannel[];
  versions: T.InstructionVersion[];
  fallback: boolean;
  credentialId: string | null;
  skills: Map<string, boolean>;
};
/**
 * What the lab keeps about a run it started, beside the shared row: the two texts, the cases it started
 * with (one added meanwhile is not part of it) and how many times it was read.
 */
type LabRun = { reads: number; after: string; before: string; cases: T.AgentTestCase[] };
type FakeSkill = T.SkillDetail & { workspaceId: string };

const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string) => reply(status, { error: { code, message } });
const notFound = (what: string) => fail(404, "not_found", `${what} not found`);
const forbidden = () => fail(403, "forbidden", "Forbidden");
const archived = () => fail(409, "agent.archived", "This agent was archived");
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const words = (value: unknown) =>
  Array.isArray(value) ? value.filter((each): each is string => typeof each === "string") : [];
const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export const FAKE_MODELS: T.Model[] = [
  {
    id: "claude-haiku-5-5",
    label: "Claude Haiku 5.5",
    advisors: ["claude-opus-5-5"],
    available: true,
    inputPricePerMillion: 0.1,
    outputPricePerMillion: 0.5,
    provider: "anthropic",
  },
  {
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    advisors: [],
    available: true,
    inputPricePerMillion: 4,
    outputPricePerMillion: 20,
    provider: "anthropic",
  },
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    advisors: [],
    available: true,
    inputPricePerMillion: 2,
    outputPricePerMillion: 10,
    provider: "openai",
  },
];

// The label as the server finds it: its catalog has models the fake's list doesn't offer.
const named = (id: string, cred?: FakeCredentialRow) => {
  const custom = cred?.customModels?.find((model) => model.id === id);
  return {
    model: id,
    modelLabel:
      custom !== undefined
        ? (custom.label ?? custom.id)
        : (findModel(id)?.label ?? FAKE_MODELS.find((model) => model.id === id)?.label ?? null),
  };
};

const toCustomModelItem = (spec: T.CustomModelSpec): T.Model => ({
  id: spec.id,
  label: spec.label ?? spec.id,
  advisors: [],
  available: true,
  inputPricePerMillion: spec.inputPricePerMillion ?? 0,
  outputPricePerMillion: spec.outputPricePerMillion ?? 0,
  provider: "custom",
});

const modelsForProvider = (provider: Exclude<T.CredentialProvider, "custom">): T.Model[] => {
  const fake = FAKE_MODELS.filter((model) => model.provider === provider);
  if (fake.length > 0) return fake;
  return MODELS.filter((model) => model.provider === provider).map((model) => ({
    id: model.id,
    label: model.label,
    advisors: [],
    available: true,
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
    provider: model.provider,
  }));
};

const keyPreviewOf = (raw: string | undefined, provider: T.CredentialProvider): string => {
  const trimmed = (raw ?? "").trim();
  if (provider === "custom" && trimmed === "") return "none";
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
};

const parseCustomModels = (raw: unknown): T.CustomModelSpec[] | null => {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) return null;
  const seen = new Set<string>();
  const out: T.CustomModelSpec[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const rec = entry as Record<string, unknown>;
    const id = text(rec.id)?.trim() ?? "";
    if (id === "" || id.length > 120 || seen.has(id)) return null;
    seen.add(id);
    const label = text(rec.label)?.trim();
    const contextWindow = typeof rec.contextWindow === "number" ? rec.contextWindow : undefined;
    if (
      contextWindow !== undefined &&
      (!Number.isInteger(contextWindow) || contextWindow < 1024 || contextWindow > 2_000_000)
    ) {
      return null;
    }
    const inputPricePerMillion =
      typeof rec.inputPricePerMillion === "number" ? rec.inputPricePerMillion : undefined;
    const outputPricePerMillion =
      typeof rec.outputPricePerMillion === "number" ? rec.outputPricePerMillion : undefined;
    if (
      (inputPricePerMillion !== undefined &&
        (!Number.isFinite(inputPricePerMillion) || inputPricePerMillion < 0)) ||
      (outputPricePerMillion !== undefined &&
        (!Number.isFinite(outputPricePerMillion) || outputPricePerMillion < 0))
    ) {
      return null;
    }
    if (
      (rec.vision !== undefined && typeof rec.vision !== "boolean") ||
      (rec.reasoning !== undefined && typeof rec.reasoning !== "boolean") ||
      (rec.utility !== undefined && typeof rec.utility !== "boolean")
    ) {
      return null;
    }
    const vision = rec.vision;
    const reasoning = rec.reasoning;
    const utility = rec.utility;
    out.push({
      id,
      ...(label ? { label } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(inputPricePerMillion !== undefined ? { inputPricePerMillion } : {}),
      ...(outputPricePerMillion !== undefined ? { outputPricePerMillion } : {}),
      ...(vision !== undefined ? { vision } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(utility !== undefined ? { utility } : {}),
    });
  }
  return out;
};

const validBaseUrl = (raw: string | undefined): string | null => {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "" || trimmed.length > 500) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return trimmed;
  } catch {
    return null;
  }
};

export class FakeAgents {
  readonly extras = new Map<string, Extra>();
  credentials: FakeCredentialRow[] = [];
  skills: FakeSkill[] = [];
  /** The runs the lab started, by id. A proposal evaluation has none and is never finished here. */
  readonly labRuns = new Map<string, LabRun>();
  /** Finished runs, by agent, newest first. */
  runs: (T.Run & { workspaceId: string })[] = [];
  /** The run the next skill draft says it came from a private channel. */
  privateRuns = new Set<string>();
  /** Someone else's private drafts each agent is writing, by agent id: only how many. */
  readonly privateDrafts = new Map<string, number>();
  /** The agents no key answers: their harness offers no model. */
  readonly withoutKey = new Set<string>();
  /** Optional unavailable reason override per agent (for tests simulating e.g. `runner_old`). */
  readonly harnessReasons = new Map<string, T.HarnessUnavailableReason>();

  constructor(private readonly host: Host) {}

  clear(): void {
    this.extras.clear();
    this.labRuns.clear();
    this.credentials = [];
    this.skills = [];
    this.runs = [];
    this.privateRuns = new Set();
    this.privateDrafts.clear();
    this.withoutKey.clear();
    this.harnessReasons.clear();
  }

  hasActiveCredential(workspaceId: string, credentialId: string): boolean {
    return this.credentials.some(
      (cred) => cred.workspaceId === workspaceId && cred.id === credentialId && cred.revokedAt === null,
    );
  }

  seed(): void {
    this.clear();
    const at = this.host.now().toISOString();
    this.skills = [
      this.skill(
        "skl_release",
        "workspace_birchwood",
        "Release notes",
        "Write release notes from merged changes.",
        "custom",
      ),
      this.skill(
        "skl_invoices",
        "workspace_birchwood",
        "Invoice check",
        "Match invoices against orders.",
        "github",
      ),
    ];
    this.runs = [
      this.run("run_scout_1", "agt_scout", "Summarized the print queue", "done", at),
      this.run("run_scout_0", "agt_scout", "Checked the paper stock", "failed", at),
    ];
  }

  private skill(
    id: string,
    workspaceId: string,
    name: string,
    description: string,
    source: T.Skill["source"],
  ): FakeSkill {
    return {
      id,
      workspaceId,
      name,
      slug: name.toLowerCase().replace(/\s+/g, "-"),
      description,
      body: `# ${name}\n\n${description}`,
      autoGrantNewAgents: false,
      createdBy: "usr_ana",
      problems: [],
      source,
      sourceRunId: null,
      sourceUrl: source === "github" ? "https://github.com/birchwood/skills/tree/main/invoices" : null,
      updatedAt: this.host.now().toISOString(),
      version: 1,
      files: source === "github" ? [{ path: "SKILL.md", mime: "text/markdown", status: "ok" }] : [],
    };
  }

  private run(id: string, agentId: string, what: string, status: T.RunStatus, at: string) {
    return {
      id,
      workspaceId: "workspace_birchwood",
      agentId,
      blockedRepo: null,
      cachedTokens: 0,
      channelId: "ch_general",
      costUsd: 0.01,
      createdAt: at,
      error: null,
      errorCode: null,
      errorVars: null,
      finishedAt: at,
      inputTokens: 10,
      outputTokens: 10,
      repo: null,
      sourceMessageId: null,
      status,
      threadId: null,
      what,
    };
  }

  /** What the server keeps about an agent beyond its row; made on first use. */
  extra(agent: FakeAgentRow): Extra {
    let found = this.extras.get(agent.id);
    if (found === undefined) {
      found = {
        channels: [{ id: "ch_general", replyMode: "mention", draftFirst: false }],
        versions: [this.version(agent.id, 1, agent.instructions, "initial", null, "")],
        fallback: false,
        credentialId: null,
        skills: new Map(),
      };
      this.extras.set(agent.id, found);
    }
    return found;
  }

  private version(
    agentId: string,
    seq: number,
    body: string,
    source: T.InstructionVersion["source"],
    authorId: string | null,
    reason: string,
    restoredFromSeq: number | null = null,
  ): T.InstructionVersion {
    return {
      id: `iv_${agentId}_${seq}`,
      agentId,
      seq,
      text: body,
      source,
      reason,
      proposalId: null,
      restoredFromSeq,
      author: authorId === null ? { id: null, type: "system" } : { id: authorId, type: "person" },
      createdAt: this.host.now().toISOString(),
    };
  }

  private agentOf(scope: Scope, params: Record<string, unknown>): FakeAgentRow | undefined {
    return this.host
      .agents()
      .find((agent) => agent.workspaceId === scope.workspaceId && agent.id === text(params.agentId));
  }

  /**
   * The agent as one person sees it. Whether they may talk to it follows its audience now, for them; a
   * test can still close an agent to everyone by setting `reachable` to false on the row.
   */
  private plain(agent: FakeAgentRow, viewerId: string): T.Agent {
    const { workspaceId: _workspace, ...rest } = agent;
    const audience =
      agent.audience.mode === "everyone" ||
      agent.ownerUserId === viewerId ||
      (agent.audience.mode === "people" && agent.audience.userIds.includes(viewerId));
    return { ...rest, busy: this.host.busy(agent.id), reachable: agent.reachable && audience };
  }

  /** As the server: spend and budget only for whoever may view usage, nulls for the others. */
  private detail(agent: FakeAgentRow, scope: Scope): T.AgentDetail {
    const sees = can(scope.role, "view_usage");
    return {
      ...this.plain(agent, scope.user.id),
      budgetInherited: true,
      budgetPerMonthUsd: sees ? 50 : null,
      budgetSpentPct: sees ? 10 : null,
      channels: this.extra(agent).channels,
      costThisMonthUsd: sees ? 5 : null,
      credentialId: this.extra(agent).credentialId,
      inheritedBudgetUsd: sees ? 50 : null,
      monthRuns: sees ? this.runs.filter((run) => run.agentId === agent.id).length : null,
      monthTokens: sees ? 1000 : null,
      queuedApprovals: 0,
    };
  }

  private editor(scope: Scope, agent: FakeAgentRow): boolean {
    return can(scope.role, "manage_agents") || agent.ownerUserId === scope.user.id;
  }

  private writeVersion(
    agent: FakeAgentRow,
    body: string,
    source: T.InstructionVersion["source"],
    userId: string,
    reason: string,
    restoredFromSeq: number | null = null,
  ): T.InstructionVersion {
    const extra = this.extra(agent);
    const seq = Math.max(0, ...extra.versions.map((version) => version.seq)) + 1;
    const version = this.version(agent.id, seq, body, source, userId, reason, restoredFromSeq);
    extra.versions.push(version);
    agent.instructions = body;
    return version;
  }

  private effectiveCredential(agent: FakeAgentRow): FakeCredentialRow | undefined {
    const direct = this.extra(agent).credentialId;
    if (direct !== null) {
      return this.credentials.find(
        (cred) => cred.workspaceId === agent.workspaceId && cred.id === direct && cred.revokedAt === null,
      );
    }
    const primaryId = this.host.primaryCredentialId(agent.workspaceId);
    if (primaryId !== null) {
      return this.credentials.find(
        (cred) => cred.workspaceId === agent.workspaceId && cred.id === primaryId && cred.revokedAt === null,
      );
    }
    return undefined;
  }

  private harness(agent: FakeAgentRow): T.AgentHarness {
    const remote = (kind: T.HarnessExecutor): T.HarnessOption => ({
      kind,
      available: false,
      reason: this.harnessReasons.get(agent.id) ?? "no_environment",
      defaultModel: "",
      models: [],
    });
    const extraExecutors: T.HarnessExecutor[] =
      agent.harness.kind !== "model" && agent.harness.kind !== "claude_code" && agent.harness.kind !== "codex"
        ? [agent.harness.kind]
        : [];
    const cred = this.effectiveCredential(agent);
    let models: { label: string; value: string }[];
    let defaultModel = "claude-haiku-5-5";
    if (this.withoutKey.has(agent.id)) {
      models = [];
    } else if (cred !== undefined) {
      if (cred.provider === "custom") {
        const list = cred.customModels ?? [];
        models = list.map((model) => ({ label: model.label ?? model.id, value: model.id }));
        defaultModel = list[0]?.id ?? "";
      } else {
        const list = modelsForProvider(cred.provider);
        models = list.map((model) => ({ label: model.label, value: model.id }));
        defaultModel = list[0]?.id ?? "claude-haiku-5-5";
      }
    } else {
      const provider = FAKE_MODELS.find((model) => model.id === agent.model)?.provider ?? "anthropic";
      models = FAKE_MODELS.filter((model) => model.provider === provider).map((model) => ({
        label: model.label,
        value: model.id,
      }));
    }
    return {
      harness: agent.harness.kind,
      environment: agent.harness.environment,
      fallback: this.extra(agent).fallback,
      resolvedModel: agent.model,
      options: [
        {
          kind: "model",
          available: true,
          reason: null,
          defaultModel,
          models,
        },
        remote("claude_code"),
        remote("codex"),
        ...extraExecutors.map(remote),
      ],
      runners: [],
    };
  }

  private evaluate(item: T.AgentTestCase, instructions: string): T.AgentEvalSide {
    // The fake model repeats the prompt; a [[fail]] in the instructions makes it fail, as the real one.
    if (instructions.includes("[[fail]]")) return { pass: false, text: "", failed: ["error:fake_failure"] };
    const answer = item.input;
    const lower = answer.toLowerCase();
    const failed = [
      ...item.mustInclude
        .filter((snippet) => !lower.includes(snippet.toLowerCase()))
        .map((s) => `include:${s}`),
      ...item.mustNotInclude
        .filter((snippet) => lower.includes(snippet.toLowerCase()))
        .map((s) => `exclude:${s}`),
    ];
    return { pass: failed.length === 0, text: answer, failed };
  }

  private skillOf(scope: Scope, params: Record<string, unknown>) {
    return this.skills.find(
      (skill) => skill.workspaceId === scope.workspaceId && skill.id === text(params.skillId),
    );
  }

  private plainSkill({ body: _body, files: _files, workspaceId: _workspace, ...rest }: FakeSkill): T.Skill {
    return rest;
  }

  private detailSkill({ workspaceId: _workspace, ...rest }: FakeSkill): T.SkillDetail {
    return rest;
  }

  operations(): Record<string, (params: Record<string, unknown>, session: string | undefined) => FilesReply> {
    const within =
      (handler: (scope: Scope, params: Record<string, unknown>) => FilesReply) =>
      (params: Record<string, unknown>, session: string | undefined) => {
        const scope = this.host.scope(params, session);
        return "status" in scope ? scope : handler(scope, params);
      };
    const withAgent = (
      handler: (scope: Scope, agent: FakeAgentRow, params: Record<string, unknown>) => FilesReply,
    ) =>
      within((scope, params) => {
        const agent = this.agentOf(scope, params);
        return agent === undefined ? notFound("Agent") : handler(scope, agent, params);
      });
    const asEditor = (
      handler: (scope: Scope, agent: FakeAgentRow, params: Record<string, unknown>) => FilesReply,
    ) =>
      withAgent((scope, agent, params) =>
        this.editor(scope, agent) ? handler(scope, agent, params) : forbidden(),
      );
    // A write to an archived agent is refused, as the server does.
    const asLiveEditor = (
      handler: (scope: Scope, agent: FakeAgentRow, params: Record<string, unknown>) => FilesReply,
    ) =>
      asEditor((scope, agent, params) =>
        agent.archivedAt === null ? handler(scope, agent, params) : archived(),
      );
    const asManager = (handler: (scope: Scope, params: Record<string, unknown>) => FilesReply) =>
      within((scope, params) => (can(scope.role, "manage_agents") ? handler(scope, params) : forbidden()));
    const asCredManager = (handler: (scope: Scope, params: Record<string, unknown>) => FilesReply) =>
      within((scope, params) =>
        can(scope.role, "manage_credentials") ? handler(scope, params) : forbidden(),
      );
    const plainCredential = ({ workspaceId: _workspace, ...rest }: FakeCredentialRow): T.Credential => rest;

    return {
      listModels: (params, session) => {
        const workspaceId = text(params.workspaceId);
        const credentialId = text(params.credentialId);
        if (credentialId !== undefined && workspaceId === undefined) {
          return fail(400, "invalid_request", "workspaceId is required when filtering by credentialId");
        }
        if (workspaceId === undefined) {
          return reply(200, { models: FAKE_MODELS, defaultModel: "claude-haiku-5-5" });
        }
        const scope = this.host.scope({ workspaceId }, session);
        if ("status" in scope) return scope;
        const canManage = can(scope.role, "manage_agents") || can(scope.role, "manage_credentials");
        if (!canManage) {
          if (credentialId !== undefined) return forbidden();
          return reply(200, {
            models: FAKE_MODELS.filter((model) => model.provider === "anthropic"),
            defaultModel: "claude-haiku-5-5",
          });
        }
        if (credentialId !== undefined) {
          const cred = this.credentials.find(
            (each) =>
              each.workspaceId === scope.workspaceId && each.id === credentialId && each.revokedAt === null,
          );
          if (cred === undefined) return notFound("Credential");
          if (cred.provider === "custom") {
            const list = cred.customModels ?? [];
            return reply(200, {
              models: list.map(toCustomModelItem),
              defaultModel: list[0]?.id ?? "",
            });
          }
          const list = modelsForProvider(cred.provider);
          const preferred = utilityModel(cred.provider, "claude-haiku-5-5");
          const defaultModel = list.some((model) => model.id === preferred)
            ? preferred
            : (list[0]?.id ?? "claude-haiku-5-5");
          return reply(200, { models: list, defaultModel });
        }
        const active = this.credentials.filter(
          (each) => each.workspaceId === scope.workspaceId && each.revokedAt === null,
        );
        const primaryId = this.host.primaryCredentialId(scope.workspaceId);
        const primary = primaryId ? active.find((each) => each.id === primaryId) : undefined;
        const models: T.Model[] = [];
        const seen = new Set<string>();
        const push = (item: T.Model) => {
          if (seen.has(item.id)) return;
          seen.add(item.id);
          models.push(item);
        };
        if (primary?.provider === "custom") {
          for (const spec of primary.customModels ?? []) push(toCustomModelItem(spec));
        }
        for (const item of FAKE_MODELS) push(item);
        for (const cred of active) {
          if (cred.provider !== "custom") {
            for (const item of modelsForProvider(cred.provider)) push(item);
          }
        }
        for (const cred of active) {
          if (cred.provider === "custom" && cred.id !== primary?.id) {
            for (const spec of cred.customModels ?? []) push(toCustomModelItem(spec));
          }
        }
        let defaultModel = "claude-haiku-5-5";
        if (primary !== undefined) {
          if (primary.provider === "custom") {
            defaultModel = primary.customModels?.[0]?.id ?? "";
          } else {
            const list = modelsForProvider(primary.provider);
            const preferred = utilityModel(primary.provider, "claude-haiku-5-5");
            defaultModel = list.some((model) => model.id === preferred)
              ? preferred
              : (list[0]?.id ?? "claude-haiku-5-5");
          }
        }
        return reply(200, { models, defaultModel });
      },

      listCredentials: asCredManager((scope) =>
        reply(200, {
          credentials: this.credentials
            .filter((cred) => cred.workspaceId === scope.workspaceId)
            .map(plainCredential),
        }),
      ),

      createCredential: asCredManager((scope, params) => {
        const label = text(params.label)?.trim() ?? "";
        const rawProvider = text(params.provider);
        const provider = CREDENTIAL_PROVIDERS.find((each) => each === rawProvider);
        if (label === "" || label.length > 60 || provider === undefined) {
          return fail(400, "invalid_request", "Invalid body");
        }
        if (provider === "custom") {
          const baseUrl = validBaseUrl(text(params.baseUrl));
          if (baseUrl === null)
            return fail(400, "invalid_request", "Base URL is required for custom providers");
          const customModels = parseCustomModels(params.customModels);
          if (customModels === null) {
            return fail(400, "invalid_request", "At least one custom model is required");
          }
          const row: FakeCredentialRow = {
            id: this.host.id("cred"),
            workspaceId: scope.workspaceId,
            label,
            provider,
            keyPreview: keyPreviewOf(text(params.apiKey), provider),
            baseUrl,
            customModels,
            createdAt: this.host.now().toISOString(),
            revokedAt: null,
          };
          this.credentials.push(row);
          return reply(201, plainCredential(row));
        }
        if (params.baseUrl !== undefined || params.customModels !== undefined) {
          return fail(
            400,
            "invalid_request",
            "Base URL and custom models are only allowed for custom providers",
          );
        }
        const apiKey = text(params.apiKey)?.trim() ?? "";
        if (apiKey.length < 10 || apiKey.length > 400) {
          return fail(400, "invalid_request", "API key must be between 10 and 400 characters");
        }
        const row: FakeCredentialRow = {
          id: this.host.id("cred"),
          workspaceId: scope.workspaceId,
          label,
          provider,
          keyPreview: keyPreviewOf(apiKey, provider),
          createdAt: this.host.now().toISOString(),
          revokedAt: null,
        };
        this.credentials.push(row);
        return reply(201, plainCredential(row));
      }),

      rotateCredential: asCredManager((scope, params) => {
        const cred = this.credentials.find(
          (each) => each.workspaceId === scope.workspaceId && each.id === text(params.credentialId),
        );
        if (cred === undefined) return notFound("Credential");
        if (cred.provider === "custom") {
          if (params.baseUrl !== undefined) {
            const baseUrl = validBaseUrl(text(params.baseUrl));
            if (baseUrl === null) return fail(400, "invalid_request", "Invalid base URL");
            cred.baseUrl = baseUrl;
          }
          if (params.customModels !== undefined) {
            const customModels = parseCustomModels(params.customModels);
            if (customModels === null) return fail(400, "invalid_request", "Invalid custom models");
            cred.customModels = customModels;
          }
          if (params.apiKey !== undefined) {
            cred.keyPreview = keyPreviewOf(text(params.apiKey), "custom");
          }
          cred.revokedAt = null;
          return reply(200, plainCredential(cred));
        }
        if (params.baseUrl !== undefined || params.customModels !== undefined) {
          return fail(
            400,
            "invalid_request",
            "Base URL and custom models are only allowed for custom providers",
          );
        }
        const apiKey = text(params.apiKey)?.trim() ?? "";
        if (apiKey.length < 10 || apiKey.length > 400) {
          return fail(400, "invalid_request", "API key must be between 10 and 400 characters");
        }
        cred.keyPreview = keyPreviewOf(apiKey, cred.provider);
        cred.revokedAt = null;
        return reply(200, plainCredential(cred));
      }),

      deleteCredential: asCredManager((scope, params) => {
        const cred = this.credentials.find(
          (each) => each.workspaceId === scope.workspaceId && each.id === text(params.credentialId),
        );
        if (cred === undefined) return notFound("Credential");
        for (const agent of this.host.agents()) {
          if (agent.workspaceId === scope.workspaceId && this.extra(agent).credentialId === cred.id) {
            this.extra(agent).credentialId = null;
          }
        }
        this.host.clearPrimaryCredential(scope.workspaceId, cred.id);
        const purge = params.purge === true || params.purge === "true";
        if (purge) {
          this.credentials = this.credentials.filter((each) => each !== cred);
        } else {
          cred.revokedAt = this.host.now().toISOString();
        }
        return reply(204, null);
      }),

      getTeam: within((scope) => {
        const agents = this.host
          .agents()
          .filter((agent) => agent.workspaceId === scope.workspaceId && agent.archivedAt === null);
        const team: T.Team = {
          agents: agents.map((agent) => ({
            id: agent.id,
            name: agent.name,
            handle: agent.handle,
            role: agent.role,
            ownerUserId: agent.ownerUserId,
            busy: this.host.busy(agent.id),
            reachable: this.plain(agent, scope.user.id).reachable,
            appearance: agent.appearance,
            capabilities: [],
            useWhen: agent.instructions.split(/(?<=\.)\s/)[0] ?? "",
          })),
          people: this.host.people(scope.workspaceId).map((person) => ({
            userId: person.userId,
            name: person.name,
            handle: person.handle,
            image: null,
          })),
        };
        return reply(200, team);
      }),

      createAgent: asManager((scope, params) => {
        const name = text(params.name)?.trim() ?? "";
        const handle = text(params.handle)?.trim().toLowerCase() ?? "";
        if (name === "" || name.length > 60 || !HANDLE_RE.test(handle))
          return fail(400, "invalid_request", "Invalid body");
        const taken = [
          ...this.host
            .agents()
            .filter((agent) => agent.workspaceId === scope.workspaceId)
            .map((agent) => agent.handle),
          ...this.host.people(scope.workspaceId).map((person) => person.handle),
        ];
        if (taken.includes(handle)) return fail(409, "agent.handle_taken", "That @ is already in use");
        const audience = params.audience as T.AgentAudience | undefined;
        const agent: FakeAgentRow = {
          id: this.host.id("agt"),
          workspaceId: scope.workspaceId,
          name,
          handle,
          role: (text(params.role) ?? "assistant") as T.AgentRole,
          instructions: text(params.instructions) ?? "",
          model: text(params.model) ?? "claude-haiku-5-5",
          ownerUserId: text(params.ownerUserId) ?? scope.user.id,
          audience: audience ?? { mode: "everyone", userIds: [] },
          appearance: (params.appearance as T.AgentAppearance | undefined) ?? {
            color: "teal",
            eyes: "dots",
            adornment: "none",
          },
          advisor: null,
          archivedAt: null,
          busy: false,
          createdAt: this.host.now().toISOString(),
          harness: { environment: null, kind: "model", ...named(text(params.model) ?? "claude-haiku-5-5") },
          reachable: true,
          testModel: false,
        };
        this.host.agents().push(agent);
        const extra = this.extra(agent);
        extra.channels = words(params.channelIds).map((id) => ({
          id,
          replyMode: "mention",
          draftFirst: false,
        }));
        for (const skill of this.skills) {
          if (skill.workspaceId === scope.workspaceId && skill.autoGrantNewAgents)
            extra.skills.set(skill.id, true);
        }
        return reply(201, this.plain(agent, scope.user.id));
      }),

      getAgent: withAgent((scope, agent) => reply(200, this.detail(agent, scope))),
      // The workspace's Principal Agent: its one active agent marked primary.
      getPrincipalAgent: within((scope) => {
        const principal = this.host
          .agents()
          .find(
            (agent) =>
              agent.workspaceId === scope.workspaceId && agent.isPrimary && agent.archivedAt === null,
          );
        return principal === undefined ? notFound("Agent") : reply(200, this.detail(principal, scope));
      }),
      getPrivateDrafts: asEditor((_scope, agent) =>
        reply(200, { running: this.privateDrafts.get(agent.id) ?? 0 }),
      ),
      stopPrivateDrafts: asEditor((_scope, agent) => {
        const stopped = this.privateDrafts.get(agent.id) ?? 0;
        this.privateDrafts.delete(agent.id);
        return reply(200, { stopped });
      }),
      // The whole list of channels with each one's reply mode, as the server replaces it.
      setAgentChannels: asLiveEditor((_scope, agent, params) => {
        const list = Array.isArray(params.channels) ? params.channels : [];
        this.extra(agent).channels = list.map(
          (each: { channelId: string; replyMode: T.ReplyMode; draftFirst?: boolean }) => ({
            id: each.channelId,
            replyMode: each.replyMode,
            draftFirst: each.draftFirst ?? false,
          }),
        );
        return reply(200, { channels: this.extra(agent).channels });
      }),

      updateAgent: asEditor((scope, agent, params) => {
        if (agent.archivedAt !== null) return fail(409, "agent.archived", "This agent was archived");
        const keys = [
          "name",
          "role",
          "instructions",
          "model",
          "credentialId",
          "ownerUserId",
          "audience",
          "appearance",
        ].filter((key) => params[key] !== undefined);
        if (
          !can(scope.role, "manage_agents") &&
          keys.some((key) => key !== "appearance" && key !== "audience")
        ) {
          return forbidden();
        }
        const nextCredentialId =
          params.credentialId === undefined
            ? this.extra(agent).credentialId
            : params.credentialId === null
              ? null
              : (text(params.credentialId) ?? null);
        let nextCred: FakeCredentialRow | undefined;
        if (nextCredentialId !== null) {
          nextCred = this.credentials.find(
            (cred) =>
              cred.workspaceId === scope.workspaceId &&
              cred.id === nextCredentialId &&
              cred.revokedAt === null,
          );
          if (nextCred === undefined) return fail(400, "invalid_request", "Credential not found or revoked");
        }
        const nextModel = text(params.model) ?? agent.model;
        if (params.credentialId !== undefined || params.model !== undefined) {
          const targetCred =
            nextCred ??
            (nextCredentialId === null
              ? (() => {
                  const primaryId = this.host.primaryCredentialId(scope.workspaceId);
                  return primaryId
                    ? this.credentials.find(
                        (cred) =>
                          cred.workspaceId === scope.workspaceId &&
                          cred.id === primaryId &&
                          cred.revokedAt === null,
                      )
                    : undefined;
                })()
              : undefined);
          if (targetCred !== undefined) {
            const runs =
              targetCred.provider === "custom"
                ? (targetCred.customModels ?? []).some((model) => model.id === nextModel)
                : modelsForProvider(targetCred.provider).some((model) => model.id === nextModel) ||
                  findModel(nextModel)?.provider === targetCred.provider;
            if (!runs) return fail(400, "invalid_request", "The agent's credential does not run this model");
          }
        }
        const instructions = text(params.instructions);
        if (instructions !== undefined && instructions !== agent.instructions) {
          this.writeVersion(
            agent,
            instructions,
            "edit",
            scope.user.id,
            text(params.instructionsReason) ?? "",
          );
        }
        if (text(params.name) !== undefined) agent.name = text(params.name)?.trim() ?? agent.name;
        if (text(params.role) !== undefined) agent.role = text(params.role) as T.AgentRole;
        if (text(params.ownerUserId) !== undefined)
          agent.ownerUserId = text(params.ownerUserId) ?? agent.ownerUserId;
        if (params.credentialId !== undefined) this.extra(agent).credentialId = nextCredentialId;
        if (text(params.model) !== undefined || params.credentialId !== undefined) {
          agent.model = nextModel;
          // As on the server: on the model harness, the answering model and its label follow the agent's model.
          if (agent.harness.kind === "model") {
            agent.harness = { ...agent.harness, ...named(agent.model, this.effectiveCredential(agent)) };
          }
        }
        if (params.audience !== undefined) agent.audience = params.audience as T.AgentAudience;
        if (params.appearance !== undefined) agent.appearance = params.appearance as T.AgentAppearance;
        return reply(200, this.plain(agent, scope.user.id));
      }),

      deleteAgent: asManager((scope, params) => {
        const agent = this.agentOf(scope, params);
        if (agent === undefined) return notFound("Agent");
        agent.archivedAt = this.host.now().toISOString();
        return reply(204, null);
      }),

      listAgentInstructionVersions: withAgent((_scope, agent) =>
        reply(200, { versions: [...this.extra(agent).versions].reverse() }),
      ),

      restoreAgentInstructionVersion: asManager((scope, params) => {
        const agent = this.agentOf(scope, params);
        if (agent === undefined) return notFound("Agent");
        if (agent.archivedAt !== null) return archived();
        const old = this.extra(agent).versions.find(
          (version) => version.id === text(params.instructionVersionId),
        );
        if (old === undefined) return notFound("Version");
        return reply(
          200,
          this.writeVersion(agent, old.text, "restore", scope.user.id, text(params.reason) ?? "", old.seq),
        );
      }),

      getAgentRuntime: withAgent((_scope, agent) => reply(200, this.harness(agent))),

      setAgentRuntime: asLiveEditor((scope, agent, params) => {
        const harness = text(params.harness) as T.HarnessKind | undefined;
        const model = text(params.model);
        const manager = can(scope.role, "manage_agents");
        if (!manager && (harness !== agent.harness.kind || (model !== undefined && model !== agent.model))) {
          return forbidden();
        }
        if (harness !== undefined && harness !== "model") {
          return fail(409, "harness.unavailable", "This harness is not available on the agent's environment");
        }
        if (manager && model !== undefined) {
          agent.model = model;
          agent.harness = {
            ...agent.harness,
            ...(harness !== undefined && { kind: harness }),
            ...named(model, this.effectiveCredential(agent)),
          };
        }
        if (typeof params.fallback === "boolean") this.extra(agent).fallback = params.fallback;
        return reply(200, this.harness(agent));
      }),

      getAgentInbox: withAgent((_scope, agent) =>
        reply(200, {
          waiting: [],
          recent: this.runs
            .filter((run) => run.agentId === agent.id)
            .map((run) => ({
              at: run.createdAt,
              channelId: run.channelId,
              runId: run.id,
              status: run.status,
              threadId: null,
              what: run.what,
            })),
        }),
      ),

      listRuns: within((scope, params) =>
        reply(200, {
          runs: this.runs
            .filter(
              (run) =>
                run.workspaceId === scope.workspaceId &&
                (params.agentId === undefined || run.agentId === params.agentId),
            )
            .map(({ workspaceId: _workspace, ...rest }) => rest),
        }),
      ),

      createRunSkillDraft: asManager((scope, params) => {
        const run = this.runs.find(
          (candidate) => candidate.workspaceId === scope.workspaceId && candidate.id === text(params.runId),
        );
        // A sector's own run has no agent to write the draft, as on the server.
        if (run === undefined || run.agentId === null) return notFound("Run");
        const draft: T.SkillDraft = {
          agentId: run.agentId,
          runId: run.id,
          name: run.what,
          description: `Do what this run did: ${run.what.toLowerCase()}.`,
          body: `# ${run.what}\n\n1. Read the request.\n2. ${run.what}.`,
          fromPrivate: this.privateRuns.has(run.id),
          testModel: true,
        };
        return reply(200, draft);
      }),

      listAgentSkills: withAgent((scope, agent) =>
        reply(200, {
          skills: this.skills
            .filter((skill) => skill.workspaceId === scope.workspaceId)
            .map((skill) => ({
              ...this.plainSkill(skill),
              enabled: this.extra(agent).skills.get(skill.id) ?? false,
            })),
        }),
      ),

      setAgentSkills: asLiveEditor((scope, agent, params) => {
        const asked = Array.isArray(params.skills)
          ? (params.skills as { id: string; enabled: boolean }[])
          : [];
        if (
          asked.some(
            (each) =>
              !this.skills.some((skill) => skill.id === each.id && skill.workspaceId === scope.workspaceId),
          )
        ) {
          return fail(400, "invalid_request", "Unknown skill");
        }
        for (const each of asked) this.extra(agent).skills.set(each.id, each.enabled);
        return reply(200, {
          skills: this.skills
            .filter((skill) => skill.workspaceId === scope.workspaceId)
            .map((skill) => ({
              ...this.plainSkill(skill),
              enabled: this.extra(agent).skills.get(skill.id) ?? false,
            })),
        });
      }),

      listSkills: within((scope) =>
        reply(200, {
          skills: this.skills
            .filter((skill) => skill.workspaceId === scope.workspaceId)
            .map((skill) => this.plainSkill(skill)),
        }),
      ),
      getSkill: within((scope, params) => {
        const skill = this.skillOf(scope, params);
        return skill === undefined ? notFound("Skill") : reply(200, this.detailSkill(skill));
      }),
      getSkillSkillMd: within((scope, params) => {
        const skill = this.skillOf(scope, params);
        if (skill === undefined) return notFound("Skill");
        return reply(200, {
          name: skill.slug,
          markdown: `---\nname: ${skill.slug}\ndescription: ${skill.description}\n---\n\n${skill.body}`,
          files: [],
        });
      }),
      createSkill: asManager((scope, params) => {
        const name = text(params.name)?.trim() ?? "";
        if (name === "" || text(params.body) === undefined)
          return fail(400, "invalid_request", "Invalid body");
        if (this.skills.some((skill) => skill.workspaceId === scope.workspaceId && skill.name === name)) {
          return fail(409, "skill.name_taken", "A skill with that name exists");
        }
        const run = this.runs.find((candidate) => candidate.id === text(params.sourceRunId));
        if (run !== undefined && this.privateRuns.has(run.id) && params.shareFromPrivate !== true) {
          return fail(409, "skill.private_source", "Confirm sharing a skill made from a private run");
        }
        const skill: FakeSkill = {
          ...this.skill(
            this.host.id("skl"),
            scope.workspaceId,
            name,
            text(params.description) ?? "",
            "custom",
          ),
          body: text(params.body) ?? "",
          autoGrantNewAgents: params.autoGrantNewAgents === true,
          sourceRunId: run?.id ?? null,
        };
        this.skills.push(skill);
        return reply(201, this.detailSkill(skill));
      }),
      importSkill: asManager((scope, params) => {
        const url = text(params.url) ?? "";
        if (!url.startsWith("https://github.com/"))
          return fail(400, "skill.import_url", "Use a GitHub address");
        const name = url.split("/").filter(Boolean).pop() ?? "imported";
        const skill = {
          ...this.skill(this.host.id("skl"), scope.workspaceId, name, `Imported from ${url}`, "github"),
          sourceUrl: url,
        };
        this.skills.push(skill);
        return reply(201, this.detailSkill(skill));
      }),
      updateSkill: asManager((scope, params) => {
        const skill = this.skillOf(scope, params);
        if (skill === undefined) return notFound("Skill");
        if (text(params.name) !== undefined) skill.name = text(params.name)?.trim() ?? skill.name;
        if (text(params.description) !== undefined) skill.description = text(params.description) ?? "";
        if (text(params.body) !== undefined) skill.body = text(params.body) ?? "";
        if (typeof params.autoGrantNewAgents === "boolean")
          skill.autoGrantNewAgents = params.autoGrantNewAgents;
        skill.version += 1;
        return reply(200, this.detailSkill(skill));
      }),
      reimportSkill: asManager((scope, params) => {
        const skill = this.skillOf(scope, params);
        if (skill === undefined) return notFound("Skill");
        skill.version += 1;
        return reply(200, this.detailSkill(skill));
      }),
      deleteSkill: asManager((scope, params) => {
        const skill = this.skillOf(scope, params);
        if (skill === undefined) return notFound("Skill");
        this.skills = this.skills.filter((candidate) => candidate !== skill);
        return reply(204, null);
      }),

      listAgentTestCases: asLiveEditor((_scope, agent) => reply(200, { cases: this.host.cases(agent.id) })),
      createAgentTestCase: asLiveEditor((_scope, agent, params) => {
        const input = text(params.input)?.trim() ?? "";
        if (input === "") return fail(400, "invalid_request", "Invalid body");
        const cases = this.host.cases(agent.id);
        if (cases.length >= 50)
          return fail(409, "agent_test_case.full", "An agent holds up to 50 test cases");
        const at = this.host.now().toISOString();
        const item: T.AgentTestCase = {
          id: this.host.id("tcs"),
          agentId: agent.id,
          input,
          mustInclude: words(params.mustInclude),
          mustNotInclude: words(params.mustNotInclude),
          createdAt: at,
          updatedAt: at,
        };
        cases.push(item);
        return reply(201, item);
      }),
      deleteAgentTestCase: asLiveEditor((_scope, agent, params) => {
        const cases = this.host.cases(agent.id);
        const at = cases.findIndex((item) => item.id === text(params.testCaseId));
        if (at >= 0) cases.splice(at, 1);
        return reply(204, null);
      }),
      createAgentEval: asLiveEditor((scope, agent, params) => {
        if (!can(scope.role, "manage_agents")) return forbidden();
        const cases = this.host.cases(agent.id);
        if (cases.length === 0) return fail(409, "agent_eval.no_cases", "Add a test case first");
        if (this.host.evals().some((row) => row.agentId === agent.id && row.status === "running")) {
          return fail(409, "agent_eval.running", "A test run is already going");
        }
        const row: T.AgentEval = {
          id: this.host.id("evl"),
          agentId: agent.id,
          costUsd: 0,
          createdAt: this.host.now().toISOString(),
          done: 0,
          error: null,
          finishedAt: null,
          proposalId: null,
          results: [],
          status: "running",
          summary: null,
          total: cases.length,
        };
        this.host.evals().push(row);
        this.labRuns.set(row.id, {
          reads: 0,
          cases: [...cases],
          before: agent.instructions,
          after: text(params.instructions) ?? "",
        });
        return reply(201, row);
      }),
      listAgentEvals: asLiveEditor((_scope, agent, params) =>
        reply(200, {
          evals: this.host
            .evals()
            .filter((row) => row.agentId === agent.id)
            .filter((row) => params.proposalId === undefined || row.proposalId === params.proposalId)
            .reverse(),
        }),
      ),
      getAgentEval: asLiveEditor((_scope, agent, params) => {
        const row = this.host
          .evals()
          .find((candidate) => candidate.agentId === agent.id && candidate.id === text(params.evalId));
        if (row === undefined) return notFound("Test run");
        const lab = this.labRuns.get(row.id);
        if (lab !== undefined) {
          lab.reads += 1;
          // Still running the first time it is read; done from the second read on.
          if (row.status === "running" && lab.reads > 1) this.finish(row, lab);
        }
        return reply(200, row);
      }),

      createAgentDraft: asManager((_scope, params) => {
        const description = text(params.description)?.trim() ?? "";
        if (description === "") return fail(400, "invalid_request", "Invalid body");
        const draft: T.AgentDraft = {
          name: "Courier",
          handle: "courier",
          role: "support",
          instructions: `You help with this: ${description}`,
          model: "claude-haiku-5-5",
          skillIds: ["skl_release"],
          testModel: true,
          why: "A support agent fits what you described.",
        };
        return reply(200, draft);
      }),
    };
  }

  /** Ends a running test run now, with its results. */
  finish(row: T.AgentEval, lab: LabRun): void {
    const results = lab.cases.map((item) => ({
      caseId: item.id,
      input: item.input,
      before: this.evaluate(item, lab.before),
      after: this.evaluate(item, lab.after),
    }));
    row.results = results;
    row.done = results.length;
    row.status = "done";
    row.finishedAt = this.host.now().toISOString();
    row.summary = {
      cases: results.length,
      beforePass: results.filter((result) => result.before.pass).length,
      afterPass: results.filter((result) => result.after.pass).length,
      regressions: results.filter((result) => result.before.pass && !result.after.pass).length,
    };
  }
}
